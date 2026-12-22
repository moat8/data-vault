import { createHash } from "node:crypto";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { type DirectConnDocument, pastedAccess } from "../ingestion/credential-authorizer.js";
import type { HostKeyTrust } from "../ingestion/tunnel-opener.js";
import { type ProviderAccount, type SourcePlugin, type TokenResponseFields, pushDeliveryOf } from "../ingestion/source-plugin.js";
import type { SourceRuntime } from "../ingestion/source-runtime.js";

/**
 * **Which account at the provider a bearer credential belongs to, asked before anything is written**.
 *
 * The plugin is handed a `SourceSession` built by `SourceRuntime` — the same authorized,
 * host-restricted, budgeted transport an Extractor gets and no more — and never the token. A second account's contents pouring into the first account's paths is not something a
 * later check can undo.
 *
 * ## A free function, because there are now two callers and one of them has no Connection
 *
 * This was `OauthFlowService`'s private helper, where the only bearer string in the system came out
 * of a token exchange. The pasted-token routes make the same call over a
 * string the person typed, for a Connection that **does not exist yet**, and a second construction
 * site would be a second set of rules about how a session outside a read is built. So the helper
 * takes the two facts it actually needs — an id and a Vault's scope — rather than a `ConnectionRow`.
 *
 * ⚠ **On the create path the id is minted by the application before the insert**, so
 * this call meters against a connection-scoped bucket and the row that is written afterwards carries
 * the same id. That is what makes *"a bad token writes nothing at all"* true: nothing has been
 * written when this runs.
 *
 * ⚠ **No third door onto a plaintext credential opens.** `pastedAccess` reads no stored secret —
 * it turns a string into a request-signing closure (through `tokenAuthorizer`) — so
 * `test/source-credential.test.ts`'s *exactly one file may read a plaintext* is untouched
 * [`ingestion/credential-authorizer.ts`].
 *
 * ⚠ **It signs the probe exactly as a read signs**. It used to sign every probe as a bearer, which was narrower than `authorizerFor`: an `apiKey`
 * Source declaring another header, or a `telegramPairing` one whose token belongs in the path, would
 * have been *probed* one way and *read* another. `tokenAuthorizer` holds every branch for a token
 * string and `authorizerFor` hands it the stored one, so the two cannot disagree — and a Bot API token
 * outside its safety grammar is refused when the signer is built, before any network call.
 *
 * ## ⚠ A push Source's probe asks one more read-only question
 *
 * Where the provider delivers **now** — `delivery.registeredEndpoint`, inside the same session. The connect path classifies the answer (free, ours, another
 * service's) before anything is written. `null` for every Source that is not push: there is no
 * delivery to ask about.
 *
 * ⚠ **Accepted cost, stated rather than discovered**: for the Google Sources the answer is the
 * account's primary email, so a Workspace email rename reads as a different account and refuses the
 * reconnect. The repair is disconnect-and-connect, which re-exports the corpus. Recorded so nobody
 * debugs it as a fault.
 */
export async function probeProviderAccount(input: {
  readonly runtime: SourceRuntime;
  readonly plugin: SourcePlugin;
  /** The Connection this credential is being judged for — minted, but not necessarily written yet. */
  readonly connectionId: string;
  /** The Vault it is judged in — a tunnelled database's dial reads the Vault's SSH key through it. */
  readonly scope: VaultScope;
  /**
   * The token — a fresh OAuth access token, or a credential the person pasted — or, for a `directConn`
   * Source, the database login the person filled in.
   */
  readonly accessToken: string | DirectConnDocument;
  /**
   * **The instance origin, for a Source whose person supplies it**  — validated by the caller, sealed beside the token. Absent for every other Source.
   */
  readonly origin?: string;
  /**
   * **The probe's own wall clock, or none**.
   * Past it the session's signal is aborted — the SQL opener drops its socket — and the probe fails
   * {@link ProbeDeadlineExceeded}, whatever the plugin was waiting on.
   */
  readonly deadlineMs?: number;
  /**
   * **A tunnelled database's host key**: where the probe hands the keys
   * the bastion showed, and the fingerprint the person confirmed. Every other probe passes none.
   */
  readonly hostKeyTrust?: HostKeyTrust;
  /**
   * The token response's other fields — **the OAuth callback's only**.
   * A pasted credential has no token response, so that caller passes none, and the plugin is
   * handed none.
   */
  readonly tokenFields?: TokenResponseFields;
  /**
   * **The Connection's own config, for a Source whose identity probe needs to know which host to
   * ask**. document360's is the first: `providerAccount` gets no
   * Connection and no `ExtractorContext`, so a Source whose region or endpoint is per-Connection
   * config has no other way to find it. Every caller here already holds it — the just-parsed body on
   * create, the stored row on reconnect and on every re-probe — so it costs nothing to pass. A plugin
   * that ignores the argument (every Source but document360, today) is unaffected; this is not a wire
   * slot and adds nothing to `packages/contract`.
   */
  readonly config?: Record<string, unknown>;
  /**
   * `false` refuses a spend the budget cannot cover now instead of waiting for it — the renewal's
   * probe, which runs under the Connection's renewal lock. Absent waits.
   */
  readonly waitForBudget?: boolean;
}): Promise<ProbedProviderAccount> {
  const controller = new AbortController();
  let onDeadline: ReturnType<typeof setTimeout> | undefined;
  // Raced as well as aborted, as browse's deadline is: abort reaches the socket, and the race is what
  // bounds the route even if a plugin is not listening to its signal. The loser is adopted below.
  const deadline =
    input.deadlineMs === undefined
      ? undefined
      : new Promise<never>((_, reject) => {
          onDeadline = setTimeout(() => {
            controller.abort();
            reject(new ProbeDeadlineExceeded());
          }, input.deadlineMs);
        });
  try {
    const session = input.runtime.openSession({
      connectionId: input.connectionId,
      scope: input.scope,
      // ⚠ **The one session that has no account is the one whose job is to discover it**. The request budget is keyed by the provider's
      // account, and this call runs *before* `provider_account_id` exists — it is the call that
      // produces it. So it spends from a connection-scoped bucket, deliberately unpaced against the
      // real account, which is the honest statement of what a discovery call is. Keying it by
      // anything else would mean claiming an identity we are in the middle of asking for.
      budgetIdentity: { kind: "discovery", connectionId: input.connectionId },
      plugin: input.plugin,
      // Inside the `try`, so a token the signer refuses at construction is the probe's failure and is
      // classified like any other — and no request has been made.
      access: pastedAccess(input.plugin.authKind, input.accessToken, input.hostKeyTrust, input.origin),
      // ⚠ **The one session that is told which credential it holds — as a one-way digest**. A provider may have no
      // identity at all to ask for: tl;dv has no `/me`, names nobody in any header or body, and
      // answers `/health` `200` to any key, so the only thing that tells two of its keys apart is
      // the keys themselves. The plugin still never sees the credential, and the value handed over
      // is the very one that ends up in `connections.provider_account_id` in the clear — so no third
      // door onto a plaintext opens, which is this file's standing claim. A token string only: a
      // database login is not a token, and its account is the login role the plugin reads.
      ...(typeof input.accessToken === "string"
        ? { accountFingerprint: createHash("sha256").update(input.accessToken, "utf8").digest("hex") }
        : {}),
      signal: controller.signal,
      ...(input.waitForBudget === undefined ? {} : { waitForBudget: input.waitForBudget }),
    });
    const asked = (async (): Promise<ProbedProviderAccount> => {
      const account = await input.plugin.providerAccount(session, input.tokenFields, input.config);
      const delivery = pushDeliveryOf(input.plugin.enumeration);
      const registeredEndpoint = delivery ? await delivery.registeredEndpoint(session) : null;
      return { ...account, registeredEndpoint, notices: session.raisedNotices };
    })();
    if (deadline === undefined) return await asked;
    asked.catch(() => undefined);
    return await Promise.race([asked, deadline]);
  } finally {
    clearTimeout(onDeadline);
    // The session holds a budgeted transport holding this signal; leaving it open leaks a listener.
    controller.abort();
  }
}

/** The probe ran past its own deadline — a reasonless failure: the login may well be fine. */
export class ProbeDeadlineExceeded extends Error {
  constructor() {
    super("the provider-account probe ran past its deadline");
    this.name = "ProbeDeadlineExceeded";
  }
}

/** The tenth slot's answer, plus where a push Source's provider delivers now (`null` if nowhere, or not push). */
export interface ProbedProviderAccount extends ProviderAccount {
  readonly registeredEndpoint: string | null;
  /**
   * The notices the probe raised — Telegram's `privacy_mode_on` when `getMe` says privacy mode is on. A notice, never a refusal: the token routes write it with the
   * Connection. `[]` for every Source that declares none.
   */
  readonly notices: readonly string[];
}
