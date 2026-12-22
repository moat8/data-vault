import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { sourceCredentialForTest } from "../src/modules/connections/source-credential.testing.js";
import type { SourceCredential } from "../src/modules/connections/source-credential.js";
import { vaultScopeForTest } from "../src/platform/db/scope/vault-scope.testing.js";
import type { AuthKind } from "../src/modules/ingestion/auth-kind.js";
import { CredentialCell } from "../src/modules/ingestion/credential-authorizer.js";
import type { CredentialRenewal, CredentialRenewalRequest, RenewedCredential } from "../src/modules/ingestion/credential-renewal.js";
import {
  CredentialProbeRefused,
  CredentialRenewalUnavailable,
  SingleFlightCredentialRenewal,
} from "../src/modules/ingestion/credential-renewal.js";
import { FetchHttpTransport, type HttpRequest, type HttpTransport } from "../src/modules/ingestion/transport.js";
import {
  CredentialVendoredAuthority,
  attachVendoredAuthority,
  staticVendoredAuthority,
} from "../src/modules/ingestion/vendored/vendored-authority.js";
import { encodeJob } from "../src/modules/ingestion/vendored/worker-protocol.js";
import { airweaveBackendDir, beginForkRead, describeWithFork } from "./support/airweave-fork.js";
import { LINEAR_AUTH_ERROR_BODY, startFakeLinear } from "./support/fake-linear.js";
import { type ProviderHandler, startFakeProvider } from "./support/fake-vendored-provider.js";
import { beginRead, collectEntities } from "./support/vendored-worker.js";

/**
 * Our token, our renewal, their 401.**.
 *
 * A vendored Source is handed an access token as a *value* and never a secret; our own
 * implementation of the vendor's two-method token protocol declares refresh support and delegates
 * to the Runtime's single-flight renewal; and a `401` **inside one of their Source classes** reaches
 * our `force_refresh` and the retry carries the new token — with no connector edited to achieve it.
 *
 * ## ⚠ Which claims can honestly be made on `linear`, and which cannot
 *
 * `linear` is **`oauth2-access-only`**: Linear issues no refresh token, the vendor's own catalogue
 * records the same fact, and `isRenewable` therefore answers `false`. For that Source a `401` is
 * truthfully *a Connection that needs the user*, not a renewal — so *"the retry goes out with the
 * new token"* and *"renewal is single-flight"* are proved here on the **general vendored path**
 * with a **renewable** credential, and `linear`'s own access-only ending is asserted separately as
 * the different thing it is.
 *
 * The renewable path is exercised two ways, and both matter:
 *
 * - `vendored.token-probe` — a Source-shaped exerciser that reproduces `linear.py`'s own 401 dance
 *   and can *report* what its token provider told it, which no vendor Source can;
 * - the **real forked `LinearSource`**, driven under a renewable credential against
 *   `fake-linear.ts`, so the branch that runs is the vendor's own
 *   (`if response.status_code == 401 and self.auth.supports_refresh: … force_refresh()`), and the
 *   only evidence is what a socket somebody else is listening on actually received.
 *
 * ## What "no secret is representable inside the worker" is shown by
 *
 * `fixture.custody`, which walks — from **inside** the worker — the process environment, the job it
 * was handed and the token provider it was given, and reports every string any of them leads to.
 * The tests below plant a client secret, a refresh token and an encryption key on this side and
 * fail if one appears. The same report carries the access token, which is legitimately reachable
 * and is what proves the walk is not simply blind — the falsification half of
 * `extractor-cannot-reach-a-secret.test.ts`'s own argument.
 */

/** Distinctive enough that a hit is never a coincidence, in either direction. */
const ACCESS_TOKEN = "at-the-token-this-read-was-given";
const RENEWED_TOKEN = "at-the-token-the-renewal-produced";
const REFRESH_TOKEN = "rt-the-secret-beside-it-in-the-same-document";
const CLIENT_SECRET = "cs-the-secret-that-would-mint-a-new-grant";
const ENCRYPTION_KEY = "ek-the-secret-that-decrypts-every-credential";

/** A renewable Source's declaration — the one `isRenewable` answers `true` for. */
const RENEWABLE: AuthKind = {
  kind: "oauth2-refresh",
  authorizationEndpoint: "https://provider.invalid/authorize",
  tokenEndpoint: "https://provider.invalid/token",
  scopes: ["read"],
  oauthClient: { from: "config", key: "vendored-probe" },
  apiHosts: ["provider.invalid"],
};

/** `linear`'s own, verbatim: the kind that cannot be renewed without the user. */
const ACCESS_ONLY: AuthKind = {
  kind: "oauth2-access-only",
  authorizationEndpoint: "https://linear.app/oauth/authorize",
  tokenEndpoint: "https://api.linear.app/oauth/token",
  scopes: ["read"],
  oauthClient: { from: "config", key: "linear" },
  apiHosts: ["api.linear.app"],
};

/** A stored secret in the shape an `AuthKind` writes: the token **and** the secret beside it. */
function credentialWith(accessToken: string, kind: AuthKind["kind"] = "oauth2-refresh", expiresAt?: Date): SourceCredential {
  return sourceCredentialForTest({
    kind,
    ...(expiresAt ? { expiresAt } : {}),
    connectionId: "00000000-0000-7000-8000-00000000c001",
    secret: JSON.stringify({ accessToken, refreshToken: REFRESH_TOKEN }),
  });
}

/**
 * A renewal that mints a new access token and counts how many times it actually ran.
 *
 * ⚠ It is **wrapped in the real `SingleFlightCredentialRenewal`** wherever this file uses it, never
 * imitated: the property under test is the wrapper's, and a hand-rolled de-duplication in a test
 * would be a test of itself.
 */
class CountingRenewal implements CredentialRenewal {
  runs = 0;
  /** The `expires_at` every renewed credential carries; none unless a test sets one. */
  expiresAt: Date | undefined;
  readonly seen: CredentialRenewalRequest[] = [];
  /** Held open until `release()` is called, so two callers can be made to overlap on purpose. */
  #gate: Promise<void> = Promise.resolve();
  #open: (() => void) | undefined;

  hold(): void {
    this.#gate = new Promise<void>((resolve) => {
      this.#open = resolve;
    });
  }

  release(): void {
    this.#open?.();
  }

  async renew(request: CredentialRenewalRequest): Promise<RenewedCredential> {
    this.runs += 1;
    this.seen.push(request);
    await this.#gate;
    return { credential: credentialWith(RENEWED_TOKEN, request.authKind.kind, this.expiresAt) };
  }
}

interface Custody {
  readonly cell: CredentialCell;
  readonly renewal: CountingRenewal;
  /** The real wrapper, shared by every authority over this Credential. Never imitated — see above. */
  readonly flight: SingleFlightCredentialRenewal;
  readonly authority: CredentialVendoredAuthority;
}

/**
 * One read's credential, its renewal, and an authority that carries both to a worker.
 *
 * `shared` is what the two concurrency tests need: several authorities over **one** Credential and
 * **one** `SingleFlightCredentialRenewal`, which is the shape two overlapping reads of a Connection
 * actually have.
 */
function custodyFor(authKind: AuthKind = RENEWABLE, shared?: Custody): Custody {
  const cell = shared?.cell ?? new CredentialCell(authKind, credentialWith(ACCESS_TOKEN, authKind.kind));
  const renewal = shared?.renewal ?? new CountingRenewal();
  // ⚠ **One wrapper, named once.** Two instances over one inner renewal de-duplicate nothing, which
  // is a way of writing this that passes every test except the two the wrapper exists for.
  const flight = shared?.flight ?? new SingleFlightCredentialRenewal(renewal);
  return {
    cell,
    renewal,
    flight,
    authority: new CredentialVendoredAuthority({
      cell,
      probe: async () => undefined,
      renewal: flight,
      scope: vaultScopeForTest(),
      connectionId: "connection-1",
      episode: new Date("2026-08-01T00:00:00.000Z"),
    }),
  };
}

/** What `fixture.custody` reports back from inside the worker. */
interface CustodyReport {
  readonly token: string | null;
  readonly refreshed: string | null;
  readonly refusal: { readonly kind: string; readonly reason: string } | null;
  readonly supportsRefresh: boolean;
  readonly authSurface: string[];
  readonly jobFields: string[];
  readonly environmentNames: string[];
  readonly reachable: string[];
  readonly retainedByTheProvider: string[];
}

async function custodyReport(authority: CredentialVendoredAuthority): Promise<CustodyReport> {
  const read = beginRead({ source: "fixture.custody", config: {}, cursor: null }, { authority });
  const [report] = (await collectEntities(read)) as unknown as CustodyReport[];
  if (report === undefined) throw new Error("the custody probe yielded nothing");
  return report;
}

describe("the token a vendored worker is handed", () => {
  it("is not on the job line at all, so a worker that never asks never holds one", () => {
    // ⚠ Structural rather than a scan for a particular string: the job frame has six fields and
    // none of them is a token, so there is no value a future edit could put in one by accident.
    const line = encodeJob({ source: "linear", config: { anything: "at all" }, cursor: { page: 2 }, selection: [], experimental: false });

    expect(Object.keys(JSON.parse(line) as object).sort()).toEqual(["config", "cursor", "deferred_files", "experimental", "kind", "selection", "source"]);
    expect(line).not.toContain("token");
  });

  it("comes from the Runtime's own credential, asked for across the channel", async () => {
    const { authority } = custodyFor();

    const report = await custodyReport(authority);

    // The value the Source got is the one this read's Credential carries — not a placeholder, not
    // an empty string, and not something the worker made up.
    expect(report.token).toBe(ACCESS_TOKEN);
    // Our implementation of their protocol declares refresh support, which is what sends a Source
    // into `force_refresh()` on a 401 instead of into their `SourceAuthError` branch.
    expect(report.supportsRefresh).toBe(true);
    // Four members and no fifth. Anything else here is something a Source could call.
    expect(report.authSurface).toEqual(["force_refresh", "get_token", "provider_kind", "supports_refresh"]);
    expect(report.jobFields).toEqual(["config", "cursor", "deferred_files", "experimental", "selection", "source"]);
  });

  it("⚠ leads to no secret of ours — walked from inside the worker, not asserted about", async () => {
    // The environment this process holds, as a real deployment holds it. The channel builds the
    // child's environment rather than inheriting one, and this is where that either holds or does
    // not [`worker-channel.ts`, `fork-environment.ts`].
    process.env.CREDENTIAL_ENCRYPTION_KEY = ENCRYPTION_KEY;
    process.env.GOOGLE_SOURCE_CLIENT_SECRET = CLIENT_SECRET;
    try {
      const { authority } = custodyFor();

      const report = await custodyReport(authority);

      // **The falsification first.** The walk reaches the access token this Source is holding — it
      // asked for it and is about to put it in a header, exactly as any Source does — so a clean
      // result below means the scan works rather than that it stopped at the first frame.
      expect(report.reachable).toContain(ACCESS_TOKEN);
      expect(report.reachable.length).toBeGreaterThan(20);

      // ⚠ And a property that falls out of *asking* rather than being sent: the token **provider**
      // retains nothing. A Source constructed and never asked has no token anywhere in this
      // process, so there is no window in which one sits there unused.
      expect(report.retainedByTheProvider).not.toContain(ACCESS_TOKEN);

      // ⚠⚠ **And it reaches nothing else.** The refresh token sits beside the access token in the
      // *same decrypted document* on our side, which is exactly why its absence here is the
      // assertion worth making: what crosses is the value, never the document it came out of.
      for (const secret of [REFRESH_TOKEN, CLIENT_SECRET, ENCRYPTION_KEY]) {
        expect(report.reachable.filter((found) => found.includes(secret))).toEqual([]);
      }
      expect(report.environmentNames).not.toContain("CREDENTIAL_ENCRYPTION_KEY");
      expect(report.environmentNames).not.toContain("GOOGLE_SOURCE_CLIENT_SECRET");
    } finally {
      delete process.env.CREDENTIAL_ENCRYPTION_KEY;
      delete process.env.GOOGLE_SOURCE_CLIENT_SECRET;
    }
  });

  it("reaches our renewal when the worker asks for a refresh, and comes back with the new one", async () => {
    const { authority, cell, renewal } = custodyFor();

    const report = await custodyReport(authority);

    expect(report.refreshed).toBe(RENEWED_TOKEN);
    expect(report.refusal).toBeNull();
    expect(renewal.runs).toBe(1);
    // The renewal was asked the question the runtime's own ladder asks — same Connection, same
    // attachment episode, same `AuthKind`.
    expect(renewal.seen[0]?.connectionId).toBe("connection-1");
    expect(renewal.seen[0]?.episode).toEqual(new Date("2026-08-01T00:00:00.000Z"));
    expect(renewal.seen[0]?.authKind.kind).toBe("oauth2-refresh");

    // ⚠ **And the transport moved with it.** The signing closure this read handed its transport is
    // stable for the read's whole life, so the only way the header below can change is the cell
    // underneath it — which is what makes *the retry carries the new token* true for a renewal that
    // happened in the middle of an attempt [`CredentialCell`].
    const signed = cell.authorize({ method: "GET", url: "https://provider.invalid/things" });
    expect(signed.headers?.authorization).toBe(`Bearer ${RENEWED_TOKEN}`);
  });

  it("⚠ hands a 401 on a token a renewal has since replaced the replacement, and exchanges nothing", async () => {
    // The vendor sends requests in parallel: one renews on
    // its `401`, and every other request that left with the old token meets a `401` of its own. That
    // is not a second renewal, and it used to be counted as one and end the Connection.
    const { authority, renewal } = custodyFor();

    await expect(authority.renew(ACCESS_TOKEN)).resolves.toBe(RENEWED_TOKEN);
    await expect(authority.renew(ACCESS_TOKEN)).resolves.toBe(RENEWED_TOKEN);
    expect(renewal.runs).toBe(1);
  });

  it("asks the renewal again on a 401 on a renewed token with an expiry — that decision is the renewal's", async () => {
    // Whether a refused token is renewed again is decided in
    // `CredentialRenewal`, for a vendored read as for a native one: by its `expires_at`.
    const { authority, renewal } = custodyFor();
    renewal.expiresAt = new Date(Date.now() + 3_600_000);

    await authority.renew(ACCESS_TOKEN);
    await authority.renew(RENEWED_TOKEN);
    await authority.renew();
    expect(renewal.runs).toBe(3);
  });

  it("⚠ tells the read when a renewal ended the Connection, and only then", async () => {
    // The worker can only say `credentialStale`; the read has to know
    // the grant was refused, or its ladder renews again from it.
    const broken: unknown[] = [];
    const refusing = (error: Error): CredentialVendoredAuthority =>
      new CredentialVendoredAuthority({
        cell: new CredentialCell(RENEWABLE, credentialWith(ACCESS_TOKEN)),
        probe: async () => undefined,
        renewal: {
          renew: async () => {
            throw error;
          },
        },
        scope: vaultScopeForTest(),
        connectionId: "connection-1",
        episode: new Date("2026-08-01T00:00:00.000Z"),
        onBroken: (why) => broken.push(why),
      });
    const refused = new CredentialProbeRefused("connection-1", "401");

    await expect(refusing(refused).renew()).rejects.toBe(refused);
    await expect(refusing(new CredentialRenewalUnavailable("connection-1", "503")).renew()).rejects.toThrow("503");
    expect(broken).toEqual([refused]);
  });

  it("⚠ ends the read on a 401 on a token this read renewed to with no expiry, and exchanges nothing", async () => {
    // Below the ladder, nothing else would bound it: one POST per `401` for a whole corpus walk.
    const { authority, renewal } = custodyFor();

    await expect(authority.renew(ACCESS_TOKEN)).resolves.toBe(RENEWED_TOKEN);
    await expect(authority.renew(RENEWED_TOKEN)).rejects.toBeInstanceOf(CredentialRenewalUnavailable);
    expect(renewal.runs).toBe(1);
  });

  it("⚠ refuses for an access-only credential, because that is the honest end of a Linear 401", async () => {
    // Linear issues no refresh token, so `isRenewable` answers `false` and there is nothing to
    // exchange. The worker is told so and stops; what the runtime does with `credentialStale` for a
    // non-renewable kind is move the Connection to `needs_reconnect`.
    const { authority, renewal } = custodyFor(ACCESS_ONLY);

    const report = await custodyReport(authority);

    expect(report.token).toBe(ACCESS_TOKEN);
    expect(report.refreshed).toBeNull();
    expect(report.refusal?.kind).toBe("credentialStale");
    expect(report.refusal?.reason).toMatch(/cannot be renewed without the user/);
    // Refused **before** the exchange, so no provider was called to be told what we already knew.
    expect(renewal.runs).toBe(0);
  });

  it("renews once for one Credential however many reads meet a 401 at the same moment", async () => {
    // ⚠ **The concrete reason** [`single-flight.ts`]: two reads exchanging the same Credential
    // concurrently can leave one holding a token that died between being issued and being used.
    //
    // Two *processes*, one Credential, and the inner renewal is held open until both have arrived —
    // so this is a real overlap rather than two calls that happened to be quick.
    const one = custodyFor();
    const other = custodyFor(RENEWABLE, one);

    one.renewal.hold();
    const both = Promise.all([custodyReport(one.authority), custodyReport(other.authority)]);
    // Let both workers start, ask, and land on the flight before it is allowed to settle.
    await new Promise((resolve) => setTimeout(resolve, 400));
    one.renewal.release();
    const [first, second] = await both;

    expect(one.renewal.runs).toBe(1);
    expect([first?.refreshed, second?.refreshed]).toEqual([RENEWED_TOKEN, RENEWED_TOKEN]);
  });
});

/**
 * **Who may reach an authority** — the runtime half of the property `source-session.ts` states and
 * `extractor-cannot-reach-a-secret.test.ts` walks.
 *
 * Same arrangement as `source-credential.test.ts`'s *"exactly one file may read a plaintext
 * secret"*, and for the same reason: *who can obtain this?* should be answerable by looking at an
 * import list rather than by reading the codebase.
 */
const SRC = fileURLToPath(new URL("../src", import.meta.url));

function filesUnderSrc(): { path: string; text: string }[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) found.push(full);
    }
  };
  walk(SRC);
  return found.sort().map((file) => ({
    path: relative(SRC, file).replaceAll("\\", "/"),
    // Prose talks about the very things being forbidden, so comments are removed before the grep.
    text: readFileSync(file, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, ""),
  }));
}

describe("the door onto a vendored authority", () => {
  it("keeps the map behind exactly two callers in src/", () => {
    const files = filesUnderSrc();
    const callers = files
      .filter((file) => /\battachVendoredAuthority\b|\bvendoredAuthorityOf\b/.test(file.text))
      .map((file) => file.path);

    // The runtime attaches one when it builds a session; the vendored read takes it when it starts a
    // worker. A third name here is a third answer to "where does a token come from?".
    expect(callers).toEqual([
      "modules/ingestion/source-runtime.ts",
      "modules/ingestion/vendored/vendored-authority.ts",
      "modules/ingestion/vendored/vendored-read.ts",
    ]);
  });

  it("is not reachable from anything an Extractor is handed", () => {
    const files = filesUnderSrc();
    const channel = files.find((file) => file.path === "modules/ingestion/vendored/worker-channel.ts");

    // ⚠ The channel names the *type* and never the map. A `import type` reaches no value at
    // runtime, which is why it is allowed to sit outside the two callers above.
    expect(channel?.text).toContain('import type { VendoredAuthority }');
    expect(channel?.text).not.toMatch(/\bvendoredAuthorityOf\b/);

    // And the session itself gains nothing: this is the sentence `source-session.ts`'s header makes
    // and the reason the authority is attached beside a session rather than onto it.
    const session = files.find((file) => file.path === "modules/ingestion/source-session.ts");
    expect(session?.text).not.toMatch(/token|authority/i);
  });
});

// ── the suites that need a checkout of the fork ───────────────────────────────────────────────

const BACKEND = airweaveBackendDir() ?? "";

/** A header only our side can add, so an arrival that lacks it did not come through us. */
const RUNTIME_HEADER = "x-moat8-performed-by-the-runtime";

/**
 * The Runtime's transport, signing with **this read's cell** rather than with a fixed closure.
 *
 * ⚠ This is the arrangement a real read has [`SourceRuntime.#session`], and asserting through it is
 * what makes the bearer the provider sees mean something: the transport's `Authorizer` spreads the
 * Source's own headers first and then writes `authorization` itself, so the runtime's value wins —
 * and it is the *same* value the worker was handed, because both read one cell.
 */
function runtimeTransport(
  cell: CredentialCell,
  provider: { readonly origin: string; readonly host: string },
  vendorHost: string | undefined,
  nonce: string,
): HttpTransport {
  const inner = new FetchHttpTransport({
    allowedHosts: [provider.host],
    authorize: (request: HttpRequest): HttpRequest => {
      const signed = cell.authorize(request);
      return { ...signed, headers: { ...signed.headers, [RUNTIME_HEADER]: nonce } };
    },
  });
  return {
    async send(request) {
      const url = new URL(request.url);
      if (vendorHost !== undefined && url.host === vendorHost) {
        url.protocol = "http:";
        url.host = provider.host;
      }
      return inner.send({ ...request, url: url.toString() });
    },
  };
}

/** Answers the token probe: a 401 for any bearer but the renewed one. */
const refusesUntilRenewed: ProviderHandler = (request) => {
  const presented = request.headers.authorization;
  return presented === `Bearer ${RENEWED_TOKEN}`
    ? { body: JSON.stringify({ said: "welcome back" }) }
    : { status: 401, body: JSON.stringify({ error: "the token you presented is dead" }) };
};

interface TokenProbe {
  readonly isTokenProvider: boolean;
  readonly isSourceAuthProvider: boolean;
  readonly issubclassRaised: string | null;
  readonly isTheirStaticProvider: boolean;
  readonly providerKind: string;
  readonly supportsRefresh: boolean;
  readonly presented: string[];
  readonly firstStatus: number;
  readonly secondStatus: number | null;
  readonly refusal: { readonly kind: string; readonly reason: string } | null;
}

describeWithFork("the vendor's token protocol, satisfied by ours", () => {
  it("is theirs by isinstance and ours by implementation, with no connector edited", async () => {
    const provider = await startFakeProvider(refusesUntilRenewed);
    const { authority, cell } = custodyFor();
    try {
      const read = beginForkRead(
        BACKEND,
        { source: "vendored.token-probe", config: { baseUrl: provider.origin }, cursor: null },
        { http: runtimeTransport(cell, provider, undefined, "n"), authority },
      );

      const [probe] = (await collectEntities(read)) as unknown as TokenProbe[];

      // Their own `runtime_checkable` Protocol accepts an object we wrote.
      expect(probe?.isTokenProvider).toBe(true);
      expect(probe?.isSourceAuthProvider).toBe(true);
      // ⚠ And the trap, kept visible: `issubclass` raises because the protocol carries non-method
      // members. Anything checking the adapter must use `isinstance`.
      expect(probe?.issubclassRaised).toBe("TypeError");
      // Not `StaticTokenProvider` and not descended from it: what a Source is written against is the
      // protocol, and that is what makes "no connector is edited" a property rather than a hope.
      expect(probe?.isTheirStaticProvider).toBe(false);
      expect(probe?.providerKind).toBe("oauth");
      expect(probe?.supportsRefresh).toBe(true);
    } finally {
      await provider.close();
    }
  });

  it("⚠ turns a 401 into our renewal, and the retry goes out with the new token", async () => {
    const provider = await startFakeProvider(refusesUntilRenewed);
    const { authority, cell, renewal } = custodyFor();
    const nonce = `runtime-${Math.random().toString(36).slice(2)}`;
    try {
      const read = beginForkRead(
        BACKEND,
        { source: "vendored.token-probe", config: { baseUrl: provider.origin }, cursor: null },
        { http: runtimeTransport(cell, provider, undefined, nonce), authority },
      );

      const [probe] = (await collectEntities(read)) as unknown as TokenProbe[];

      // What the Source did, counted on its own side of the wire: presented the token it was given,
      // was refused, asked for a refresh, and presented what came back.
      expect(probe?.presented).toEqual([ACCESS_TOKEN, RENEWED_TOKEN]);
      expect(probe?.firstStatus).toBe(401);
      expect(probe?.secondStatus).toBe(200);
      expect(probe?.refusal).toBeNull();

      // **And the renewal was ours**, once, through the Runtime's single-flight wrapper.
      expect(renewal.runs).toBe(1);

      // ⚠ **What a socket somebody else is listening on actually received**, which is the record no
      // arrangement inside the worker can fake: two requests, two different bearers, the second the
      // one our renewal produced — and both stamped by an `Authorizer` that lives in *this* process.
      expect(provider.requests.map((request) => request.headers.authorization)).toEqual([
        `Bearer ${ACCESS_TOKEN}`,
        `Bearer ${RENEWED_TOKEN}`,
      ]);
      expect(provider.requests.every((request) => request.headers[RUNTIME_HEADER] === nonce)).toBe(true);
    } finally {
      await provider.close();
    }
  });

  it("renews once when two vendored reads of one Credential meet a 401 together", async () => {
    const provider = await startFakeProvider(refusesUntilRenewed);
    const one = custodyFor();
    const other = custodyFor(RENEWABLE, one);
    try {
      const both = [one, other].map((custody) =>
        beginForkRead(
          BACKEND,
          { source: "vendored.token-probe", config: { baseUrl: provider.origin }, cursor: null },
          { http: runtimeTransport(one.cell, provider, undefined, "n"), authority: custody.authority },
        ),
      );
      one.renewal.hold();
      const collected = Promise.all(both.map((read) => collectEntities(read)));
      await new Promise((resolve) => setTimeout(resolve, 600));
      one.renewal.release();
      const probes = (await collected).map((entities) => entities[0] as unknown as TokenProbe);

      // Two worker processes, two 401s, **one** exchange — and both retries carry what it produced.
      expect(one.renewal.runs).toBe(1);
      expect(probes.map((probe) => probe.presented)).toEqual([
        [ACCESS_TOKEN, RENEWED_TOKEN],
        [ACCESS_TOKEN, RENEWED_TOKEN],
      ]);
    } finally {
      await provider.close();
    }
  });
});

describeWithFork("a 401 inside the vendor's own connector", () => {
  it("⚠ reaches our renewal through their code, and their retry carries the new token", async () => {
    // ⚠⚠ **The branch that runs here is the vendor's**, in a file this effort does not touch:
    // `linear.py`'s `_post` reads `self.auth.supports_refresh`, calls `force_refresh()`, rewrites
    // its own `Authorization` header and re-posts. Nothing below arranges any of that; it arranges
    // a `401` and reads what the provider was then presented.
    //
    // ⚠ The credential is **renewable**, which `linear`'s own `AuthKind` is not — see this file's
    // header. What is under test is the vendored path, not Linear's grant.
    const provider = await startFakeLinear();
    const { authority, cell, renewal } = custodyFor();
    try {
      provider.addTeam({ id: "team-1", name: "Team One", key: "T1" });
      provider.failNext({ status: 401, body: LINEAR_AUTH_ERROR_BODY });

      const read = beginForkRead(
        BACKEND,
        { source: "linear", config: {}, cursor: null },
        { http: runtimeTransport(cell, provider, "api.linear.app", "n"), authority },
      );
      const entities = (await collectEntities(read)) as Array<Record<string, unknown>>;

      // The read survived the refusal and yielded the corpus behind it.
      expect(entities.map((entity) => entity.entity_id)).toContain("team-1");
      expect(renewal.runs).toBe(1);

      // ⚠ **The fake asserts the bearer it was presented, and it is the token we supplied.** The
      // first call carried the read's own token, the second — their retry, of the same query —
      // carried the one our renewal minted, and every call after it carries the same.
      const bearers = provider.requests.map((request) => request.authorization);
      expect(bearers[0]).toBe(`Bearer ${ACCESS_TOKEN}`);
      expect(bearers[1]).toBe(`Bearer ${RENEWED_TOKEN}`);
      expect(bearers.slice(1).every((bearer) => bearer === `Bearer ${RENEWED_TOKEN}`)).toBe(true);
      // The same query, twice: a retry rather than the walk moving on past a collection.
      expect(provider.requests[0]?.query).toBe(provider.requests[1]?.query);
    } finally {
      await provider.close();
    }
  });

  it("⚠ for linear's own access-only grant, fails the read instead of pretending to renew", async () => {
    // Linear issues no refresh token. So the `401` still reaches `force_refresh()` — the vendor's
    // branch is the same — and our side refuses it, because retrying a grant that cannot be renewed
    // is a loop that ends in a rate limit rather than in a repair.
    //
    // ⚠⚠ **And the read must FAIL rather than end short.** `linear.py` wraps each collection in a
    // broad `except Exception` and carries on with the next one, so a swallowed refusal would be a
    // read that ended `done` over a *prefix* of the corpus — which for an `alwaysFull` Source earns
    // the deletion permit and takes every file the walk never reached with it. That is why
    // `NamedFailure` is a `BaseException` [`outcomes.py`], and this is the test that says so.
    const provider = await startFakeLinear();
    const { authority, cell, renewal } = custodyFor(ACCESS_ONLY);
    try {
      provider.addTeam({ id: "team-1", name: "Team One", key: "T1" });
      provider.addProject({ id: "proj-1", name: "Vault" });
      provider.failNext({ status: 401, body: LINEAR_AUTH_ERROR_BODY });

      const read = beginForkRead(
        BACKEND,
        { source: "linear", config: {}, cursor: null },
        { http: runtimeTransport(cell, provider, "api.linear.app", "n"), authority },
      );

      const failure = await collectEntities(read).then(
        () => undefined,
        (error: unknown) => error as { outcome?: { kind: string; reason: string } },
      );

      // A named outcome, and the name is the runtime's own word for *this token is no good and I
      // could not get another*. What `SourceRuntime` does with it for a non-renewable kind is move
      // the Connection to `needs_reconnect`, which is the honest end [`#renewOrEnd`].
      expect(failure?.outcome?.kind).toBe("credentialStale");
      expect(failure?.outcome?.reason).toMatch(/cannot be renewed without the user/);
      // Nothing was exchanged, because there was nothing to exchange it with.
      expect(renewal.runs).toBe(0);
    } finally {
      await provider.close();
    }
  });
});

describe("a read with no authority", () => {
  it("is told so, rather than presenting an empty bearer to a provider", async () => {
    // The mirror of the channel's "no transport" arm [`worker-channel.ts`]: a question nobody
    // answers is a Source inside an `await` that never settles, so the refusal is written back.
    const read = beginRead({ source: "fixture.custody", config: {}, cursor: null });

    const [report] = (await collectEntities(read)) as unknown as CustodyReport[];

    expect(report?.token).toBeNull();
    expect(report?.refusal?.reason).toMatch(/no token authority/);
  });

  it("refuses a static authority's renewal rather than handing back the dead token twice", async () => {
    // A fixed string has nothing behind it, and answering `force_refresh()` with the same value is
    // how a Source retries its way into the same 401 for ever.
    await expect(staticVendoredAuthority("fixed").renew()).rejects.toThrow(/cannot be renewed without the user/);
    await expect(staticVendoredAuthority("fixed").token()).resolves.toBe("fixed");
  });
});
