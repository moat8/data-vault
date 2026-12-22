import { randomUUID } from "node:crypto";
import type { SourceCredential } from "../../connections/source-credential.js";
import type { VaultScope } from "../../../platform/db/scope/vault-scope.js";
import { isRenewable } from "../auth-kind.js";
import type { CredentialCell } from "../credential-authorizer.js";
import {
  CredentialCannotBeRenewed,
  type CredentialProbe,
  type CredentialRenewal,
  CredentialRenewalUnavailable,
  type RenewedCredential,
  renewalEndsConnection,
} from "../credential-renewal.js";
import type { SourceSession } from "../source-session.js";
import { HttpResponseError, type HttpRequest, type HttpResponse } from "../transport.js";

/**
 * **How a token reaches a vendored worker, and how a `401` inside somebody else's Source reaches
 * our renewal**.
 *
 * The vendor's Source-to-token contract is two methods — `get_token()` and `force_refresh()` — and
 * this is our half of it, on this side of the pipe. The worker's implementation of their protocol
 * holds no token at all: it asks, over the same two descriptors everything else crosses on, and
 * this is what answers.
 *
 * ## ⚠ Why the door is a module-private map and not a member of `SourceSession`
 *
 * `source-session.ts` states the property this file could most easily have broken: *nothing in that
 * type's transitive graph is, contains, returns or accepts a `SourceCredential`, a secret, **a
 * token** or a store that could produce one*, and `test/extractor-cannot-reach-a-secret.test.ts`
 * walks the graph to keep it true. A `session.token()` would have been the obvious place to put
 * this and would have made that sentence false for every Source in the catalog — to serve one, and
 * to serve it in a way no Extractor was ever supposed to be able to use.
 *
 * So an authority is **attached beside** a session rather than onto it. The map below is private to
 * this module, so the only way to reach an authority is to import this file, and
 * `test/vendored-credential-custody.test.ts` fails the build when a third file in `src/` does —
 * the same enforcement `revealSourceSecret` has in `test/source-credential.test.ts` and
 * `VaultScope` has in `platform/db/scope/`. The type graph an Extractor is handed gains **nothing**
 * from this ticket, which is the point: the check that guards custody did not have to be relaxed to
 * let the token through.
 *
 * The honesty of that claim is the one `vault-scope.ts` and `source-session.ts` already make: a
 * plugin author who imports this module by name can call `vendoredAuthorityOf`. What the structure
 * buys is that there is **no accident** — no default, no convenience overload, nothing an Extractor
 * receives that leads here.
 *
 * ## What the worker can and cannot do with what it gets
 *
 * It gets a **string**, on demand, and a way to say *that one is dead, give me another*. It never
 * receives the `SourceCredential` the string came out of, so it cannot reach the refresh token
 * beside it in the same secret document; it performs no authorization-code exchange, because it has
 * no client secret and no token endpoint to POST to; and it stores nothing, because the process is
 * gone with the job.
 */

export interface VendoredAuthority {
  /** New rows receive generation markers; legacy rows retain their access-token contract. */
  readonly runtimeSigned?: boolean;
  /** A marker actually carried by this request, rather than the generation at response time. */
  presented?(headers: Readonly<Record<string, string>>): string | undefined;
  sanitizeResponse?(response: HttpResponse): HttpResponse;
  /**
   * The value the worker presents: a nonsecret marker in Runtime-signed mode, a legacy access token
   * otherwise. Neither exposes the stored Credential.
   *
   * Called by our implementation of the vendor's `get_token()`, which is what every adopted Source
   * calls before it builds its own `Authorization` header.
   */
  token(): Promise<string>;

  /**
   * **What a `401` inside a vendored Source arrives at** — the vendor's `force_refresh()`, answered
   * by the Runtime's single-flight renewal.
   *
   * `refused` is the token the refused request left with, when the caller knows it. If a renewal has
   * replaced it since, the replacement comes back and nothing is exchanged: the vendor sends requests in parallel, and every one that left before the first
   * renewal meets a `401` of its own.
   *
   * Returns the token the retry must carry. Throws when the credential cannot be renewed without
   * the user, which for an `oauth2-access-only` Source such as `linear` is not a failure of this
   * mechanism but the honest end of it: Linear issues no refresh token, `isRenewable` answers
   * `false`, and a Connection whose access token died is a Connection that needs a browser.
   *
   * ⚠ **It may settle after the read that asked has ended**, because the channel answers a token
   * question without awaiting it — the same shape a request's answer has [`worker-channel.ts`]. That
   * is deliberate rather than tolerated: a renewal's real effect is the **write**, and rule 1 of
   * `credential-renewal.ts` is that a rotated refresh token is persisted before anything spends the
   * access token beside it. Abandoning an exchange half way because the read was killed is exactly
   * how an account is lost. What lands late touches only this read's own cell, which nothing is
   * reading any more.
   */
  renew(refused?: string): Promise<string>;
}

/** Thrown when a vendored read was begun without an authority, which is a runtime bug and not a state. */
export class VendoredAuthorityMissing extends Error {
  constructor(sourceType: string) {
    super(
      `the ${sourceType} read was started with no token authority — a vendored Source is handed its token across ` +
        "the channel, so a session built without one can authenticate nothing",
    );
    this.name = "VendoredAuthorityMissing";
  }
}

export interface CredentialAuthorityInput {
  readonly admit?: () => Promise<void>;
  readonly runtimeSigned?: boolean;
  /**
   * The read's own credential, held so that a renewal reaches the transport as well as the worker.
   *
   * ⚠ Its `AuthKind` comes off the cell rather than beside it: two fields for one fact is two things
   * a caller can get out of step, and the one that decides *may this be renewed* must be the one the
   * signing closure was built from.
   */
  readonly cell: CredentialCell;
  /** Asked about every token a renewal mints [`CredentialRenewalRequest.probe`]. */
  readonly probe: CredentialProbe;
  /** The Runtime's renewal — `SingleFlightCredentialRenewal` in a real read, and that is the point. */
  readonly renewal: CredentialRenewal;
  readonly scope: VaultScope;
  readonly connectionId: string;
  /** The attachment episode this read began under [`CredentialRenewalRequest.episode`]. */
  readonly episode: Date | null;
  /**
   * Told when a renewal landed, so the read holding this credential does not go on holding a spent
   * one. A rotating provider (Atlassian) invalidates the old refresh token the moment a new one is
   * issued, so a later `credentialStale` renewed from the stale copy would ask the provider to
   * spend a token it had already retired.
   */
  readonly onRenewed?: (renewed: RenewedCredential) => void;
  /**
   * Told when a renewal ended the Connection [`renewalEndsConnection`]. The worker can only report
   * `credentialStale`, so without this the read would renew again from a grant the provider has
   * just refused, instead of breaking the Connection.
   */
  readonly onBroken?: (error: unknown) => void;
}

/**
 * **The binding** — a token out of the read's own credential, and a renewal through the Runtime's.
 *
 * It composes over whatever `CredentialRenewal` the module bound, which is how it inherits
 * single-flight per Connection without knowing the property exists: `SingleFlightCredentialRenewal`
 * wraps the real implementation at `IngestionModule`, and two vendored reads of one Connection that
 * both meet a `401` join **one** exchange rather than racing to spend a single-use refresh token.
 */
export class CredentialVendoredAuthority implements VendoredAuthority {
  readonly #input: CredentialAuthorityInput;
  readonly runtimeSigned: boolean;
  #generation: SourceCredential | undefined;
  #marker = "";
  readonly #tokens = new Set<string>();
  /** A token a renewal in this read handed over with no `expires_at`. See `renew`. */
  #renewedWithoutExpiry: string | undefined;

  constructor(input: CredentialAuthorityInput) {
    this.#input = input;
    this.runtimeSigned = input.runtimeSigned === true;
  }

  async token(): Promise<string> {
    await this.#input.admit?.();
    return this.runtimeSigned ? this.#currentMarker() : this.#input.cell.accessToken;
  }

  #currentMarker(): string {
    const credential = this.#input.cell.credential;
    if (this.#generation !== credential) {
      this.#generation = credential;
      this.#tokens.add(this.#input.cell.accessToken);
      this.#marker = `moat8-generation:${randomUUID()}`;
    }
    return this.#marker;
  }

  presented(headers: Readonly<Record<string, string>>): string | undefined {
    if (!this.runtimeSigned) return undefined;
    return Object.entries(headers).find(([name]) => name.toLowerCase() === "x-moat8-worker-authority")?.[1];
  }

  /** Applied by the guarded transport after budget admission; the internal header never leaves. */
  readonly authorize = (request: HttpRequest): HttpRequest => {
    if (!this.runtimeSigned) return this.#input.cell.authorize(request);
    if (this.presented(request.headers ?? {}) !== this.#currentMarker()) {
      const body = new Uint8Array();
      throw new HttpResponseError(request, { status: 401, headers: {}, body, text: () => "", json: () => { throw new Error("no provider response"); } });
    }
    const headers = Object.fromEntries(Object.entries(request.headers ?? {}).filter(([name]) => name.toLowerCase() !== "x-moat8-worker-authority"));
    const signed = this.#input.cell.authorize({ ...request, headers });
    for (const [name, value] of Object.entries(signed.headers ?? {})) {
      const previous = Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
      if (value !== previous) {
        this.#tokens.add(value);
        // Basic encodes key:X, so removing only the raw key leaves a decodable credential echo.
        this.#tokens.add(value.split(/\s+/).at(-1)!);
      }
    }
    return signed;
  };

  sanitizeResponse(response: HttpResponse): HttpResponse {
    if (!this.runtimeSigned) return response;
    const redact = (text: string): string => {
      for (const token of this.#tokens) if (token) text = text.replaceAll(token, "[credential redacted]");
      return text;
    };
    const headers = Object.fromEntries(Object.entries(response.headers)
      .filter(([name]) => !["authorization", "cookie", "set-cookie", "location"].includes(name.toLowerCase()))
      .map(([name, value]) => [name, redact(value)]));
    // Decode JSON string literals separately so escaped token characters are redacted without
    // parsing numeric provider IDs through JS Number (which would round int64 identities).
    const text = new TextDecoder("utf-8", { fatal: true }).decode(response.body);
    const body = Buffer.from(redact(text.replace(/"(?:[^"\\]|\\.)*"/g, (literal) => {
      try {
        const value = JSON.parse(literal) as string;
        const safe = redact(value);
        return value === safe ? literal : JSON.stringify(safe);
      } catch { return literal; }
    })));
    return { status: response.status, headers, body, text: () => body.toString("utf8"), json: <T>() => JSON.parse(body.toString("utf8")) as T };
  }

  async renew(refused?: string): Promise<string> {
    await this.#input.admit?.();
    const { cell, connectionId, episode, probe, renewal, scope } = this.#input;
    const authKind = cell.authKind;
    if (this.runtimeSigned && refused !== undefined && refused !== this.#currentMarker()) return this.#currentMarker();
    // ⚠ Asked **before** the exchange, because "renewal is impossible" is a declaration the runtime
    // reads rather than a failure it discovers. Sending an access-only credential to
    // `Oauth2RefreshCredentialRenewal` would earn `CredentialRenewalNotBuilt` and say something
    // less true on the way.
    if (!isRenewable(authKind)) throw new CredentialCannotBeRenewed(connectionId, authKind.kind);
    // The refused request left with a token a renewal has since replaced: not a renewal at all.
    if (!this.runtimeSigned && refused !== undefined && refused !== cell.accessToken) return cell.accessToken;
    // Whether a refused token is renewed again is `CredentialRenewal`'s decision, by its
    // `expires_at`  — except a token this read was handed
    // with none. The runtime's ladder bounds a native read's renewals; a vendored one renews below
    // it, once per `401`, so that token counts as not yet expired: the read ends, nothing is POSTed,
    // and the ladder decides what happens next.
    if (cell.accessToken === this.#renewedWithoutExpiry) {
      throw new CredentialRenewalUnavailable(
        connectionId,
        "the provider refused a token this read's renewal had just handed over, with no expiry to wait out",
      );
    }

    let renewed: RenewedCredential;
    try {
      renewed = await renewal.renew({
        scope,
        connectionId,
        episode,
        authKind,
        // The credential this read is on *now* — which, after a first renewal, is not the one the
        // read started with.
        current: cell.credential,
        admit: this.#input.admit,
        probe,
      });
    } catch (error) {
      if (renewalEndsConnection(error)) this.#input.onBroken?.(error);
      throw error;
    }
    cell.replace(renewed.credential);
    if (renewed.credential.expiresAt === undefined) this.#renewedWithoutExpiry = cell.accessToken;
    this.#input.onRenewed?.(renewed);
    await this.#input.admit?.();
    return this.runtimeSigned ? this.#currentMarker() : cell.accessToken;
  }
}

/**
 * A fixed token and no renewal.
 *
 * For a caller that has one token and no Connection behind it — the boot probe, and the tests that
 * drive the channel without a runtime. `renew()` refuses rather than returning the same string
 * twice, because a `force_refresh` answered with the dead token is a Source retrying its way into
 * the same `401` for ever.
 */
export function staticVendoredAuthority(token: string): VendoredAuthority {
  return {
    token: async () => token,
    renew: async () => {
      throw new CredentialCannotBeRenewed("(none)", "static");
    },
  };
}

/**
 * ⚠ **The door.** Private to this module by construction: a `WeakMap` keyed on the session, so an
 * authority is reachable only by code that imports this file, and never by anything holding a
 * `SourceSession`. See the header for why it is not a member.
 *
 * Weak so that a session which fell out of use takes its authority with it — nothing here is a
 * lifetime of its own, and a strong map would be a table of live tokens keyed by dead reads.
 */
const AUTHORITIES = new WeakMap<SourceSession, VendoredAuthority>();

/** Called by `SourceRuntime` when it builds a session, and by nothing else in `src/`. */
export function attachVendoredAuthority(session: SourceSession, authority: VendoredAuthority): void {
  AUTHORITIES.set(session, authority);
}

/** Called by `vendored-read.ts` when it starts a worker, and by nothing else in `src/`. */
export function vendoredAuthorityOf(session: SourceSession): VendoredAuthority | undefined {
  return AUTHORITIES.get(session);
}
