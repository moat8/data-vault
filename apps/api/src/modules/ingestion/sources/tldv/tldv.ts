import { tldvInstructions } from "./instructions.js";
import type { RequestBudgetDeclarations } from "../../request-budget.js";
import { type ProviderAccount, type SourcePlugin, defineSourcePlugin } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { TLDV_SOURCE_TYPE, tldvConfigSchema } from "./config.js";
import { classifyTldvError } from "./errors.js";
import { tldvExtractor } from "./extractor.js";
import { TLDV_INSTALL } from "./install.js";
import { normalizeTldvEntity } from "./normalizer.js";
import type { TldvMeetingRaw } from "./raw.js";
import { TLDV_ENDPOINTS, TLDV_PROBE_LIMIT, TldvApi, type TldvEndpoints, tldvHostOf } from "./tldv-api.js";

/**
 * **tl;dv: thirteen slots**. What
 * each slot **is** lives in the module beside it; what is written here is the declaration and the
 * reason it takes that value.
 *
 * ## What a tl;dv Connection copies
 *
 * **Every meeting tl;dv lists for the person** — their own recorded calls, the ones shared with them
 * and their team's — as **one markdown file per meeting**: the details, tl;dv's notes and the
 * transcript. Nothing to configure and nothing chosen: a meeting deleted in tl;dv leaves the Vault,
 * and a renamed one moves its file. A file a Device lost is rebuilt from tl;dv on demand, which is
 * the prototype's central failure closed by construction.
 *
 * ## What is unlike every Source before it
 *
 * 1. ⚠⚠ **An account that is not an account.** tl;dv exposes **no identity for a key** — no `/me`,
 *    nothing in any header or body, and `/health` answers `200` to any key or none *(live)*. So
 *    `provider_account_id` is the **sha-256 of the key itself**, the first stored account that is a
 *    credential fingerprint rather than the provider's own identity. The guards keep their meaning —
 *    they compare a fingerprint — and everything downstream follows from it: the card shows no
 *    account, the connect form asks for a name, and the Connection cannot be repaired.
 * 2. ⚠ **It cannot be repaired**. With a fingerprint as the account,
 *    a repair could only succeed with the very key that died; a fresh key would be refused
 *    `different_account` by the generic guard — a trap for the person who has just made one. The
 *    repair is removed rather than left to fail, and `repairNote` says what to do instead.
 * 3. ⚠ **Its Vault path carries the Connection's name**, so **a tl;dv Connection is never renamed**. Two Owners' keys in one Vault list the same meetings (stage: 655
 *    shared), so an account segment is forced; a hash is not a name, so the readable half is the
 *    name the person typed. `paths.ts` carries the long form.
 * 4. **No server configuration at all.** An `apiKey` Source needs no OAuth client, no environment
 *    variable and no pair rule, so tl;dv is `available: true` in every environment from the first
 *    deploy — the one Source for which `not_configured` is unreachable.
 */

// Re-exported so everything about this Source is reachable from the file that names it.
export { TLDV_ENDPOINTS } from "./tldv-api.js";
export { TLDV_SOURCE_TYPE, tldvConfigSchema } from "./config.js";

/**
 * ⚠⚠ **One lane on the bare host, and the number in it is a guess under an unpublished limit**.
 *
 * | key | quota | capacity | refill/min | cost | maxInFlight | max per 60 s |
 * |---|---|---|---|---|---|---|
 * | `pasta.tldv.io` (bare host, catch-all) | `tldv` | 10 | 120 | 1 | — (4) | 130 |
 *
 * - **Bucket key `tldv:<sha-256 of the key>`** — metering is per key, the one thing tl;dv can meter.
 *   One key in two Vaults shares a bucket (it under-spends, which is harmless); two keys never do.
 * - **Boot**: `10 ≥ 4 × 1` and `4 × 10 = 40 ≤ 120`. Capacity is the house floor of ten calls.
 * - ⚠ **Why 120 and not the ~1 000 a minute stage proved.** Two keys ran at ~17 calls/s for seven
 *   weeks with no `429`, and the live probe saw **no rate-limit header of any kind** across 146
 *   requests — so the real limit is unpublished and unprovoked. The two costs are asymmetric: too
 *   low costs first-fill time, too high costs a `429` of unknown shape, a portion boundary and ~15
 *   minutes per hit — and, since the key is a *person's* and shared with whatever else they run on
 *   it (tl;dv's own MCP client, Zapier), possibly their other tools. 120/min is 8× under the proven
 *   rate and still fills 1 000 meetings (~3 000 calls) in ~45 minutes of wall clock across three
 *   reads. **Overrulable by the owner** up to what stage proved; nothing else changes with it.
 * - **One lane, not Fathom's two or Slack's eight.** tl;dv documents no tiers and no heavy endpoint,
 *   and the walk is ≤ 101 light calls that run *before* bodies, so a body-pass `429` cannot starve
 *   the census. The bare host is therefore the only lane, which also makes it trivially the slowest
 *   one on its host. the first `429`
 *   in a log line, and then the ticket is *"what does a tl;dv 429 look like"*.
 */
function tldvBudget(endpoints: TldvEndpoints): RequestBudgetDeclarations {
  return {
    [tldvHostOf(endpoints)]: { quota: "tldv", capacity: 10, refillPerMinute: 120, costPerCall: 1 },
  };
}

/**
 * **The plugin, built against a set of endpoints and a clock** — both parameters for `slack.ts`'s
 * reason: a Source nailed to `pasta.tldv.io` cannot be driven by a test, and the age bands are
 * unreachable without a clock one can move. `apiHosts` and the budget key are derived from the same
 * value, so the transport's allowlist, the bucket and the URLs `TldvApi` builds cannot be pointed at
 * two places.
 */
export function defineTldvSource(
  endpoints: TldvEndpoints = TLDV_ENDPOINTS,
  now: () => number = Date.now,
): SourcePlugin<typeof tldvConfigSchema, TldvMeetingRaw> {
  const host = tldvHostOf(endpoints);

  return defineSourcePlugin({
    sourceType: TLDV_SOURCE_TYPE,

    /**
     * **The words a person reads before they connect this.** Written to the copy test's rules —
     * thirteen banned words, no digit, no `!` — and it says what lands in the Vault and at what
     * granularity, which is the thing a person cannot guess.
     *
     * ⚠ **`accountNameless: true`**: the account is a 64-character hash of the key itself and tl;dv
     * has no call that names the caller, so the only label a card can carry is the one the person
     * typed — the connect screen asks for it. `accountReadable` stays absent, so no screen shows the
     * hash.
     *
     * ⚠⚠ **`repairable: false`**, and it is the first shipped Source to say so. The card
     * draws no *Reconnect*, the detail page no repair panel, and the token reconnect route refuses
     * `not_repairable` before any probe — so the API cannot bypass the screen. `repairNote` is what
     * the person is told instead, and it is deliberately an instruction rather than an apology: a
     * dead key costs a new Connection and a full re-read, and the sooner it is made the better.
     */
    display: {
      name: "tl;dv",
      blurb: "Your tl;dv meetings, saved as text files — one file each, with the notes and transcript.",
      accountNameless: true,
      // Its meetings are filed under `tldv/<the name the person typed>__<key fingerprint>/…`.
      accountNameInPaths: true,
      repairable: false,
      repairNote: "The key stopped working. Remove this source and add tl;dv again with a new key.",
      install: TLDV_INSTALL,
    },

    /**
     * **A pasted key, one header, one host**. Slack's kind; nothing new is built.
     *
     * `apiKey` is what makes `connectVia` answer `pasted_token` [`auth-kind.ts`] — the person brings
     * a key they already hold, so there is no consent screen to leave for. ⚠ **No `scheme`**: tl;dv
     * reads the key raw out of `x-api-key`, not as a `Bearer` in `authorization`.
     *
     * **No `permissionsUrl` and no `revocationEndpoint`**, and neither is an omission: both fields
     * exist only on the two OAuth members, and an `apiKey` Source has no grant at a provider to
     * revoke and no consent page to send anyone to. A person deletes the key in tl;dv's own settings.
     */
    authKind: {
      kind: "apiKey",
      header: "x-api-key",
      apiHosts: [host],
    },

    /** Nothing to configure at all — see `config.ts`. The connect form has no fields and posts `{}`. */
    configSchema: tldvConfigSchema,
    extractor: tldvExtractor(endpoints, now),
    instructions: tldvInstructions,
    normalizer: normalizeTldvEntity,

    /**
     * ⚠⚠ **A census, and it never declines**. tl;dv lists a thousand meetings in eleven
     * light calls and needs three to render each, which is the census law's test; and presence in a
     * completed census is the deletion permit, so a meeting deleted in tl;dv leaves the Vault one
     * read later. Page one's `ETag` is stable and could serve as a quiescence token, but an 11-call
     * walk is not worth one, and a partial walk could see neither a deletion nor a late part — so
     * every pass walks in full, and a meeting is re-fetched only when its version moves.
     */
    enumeration: { kind: "census" },

    /**
     * **Required by the census declaration, not chosen** — and for tl;dv it is also the slot that
     * closes the prototype's worst failure: `GET /meetings/{id}` means a file a Device lost can
     * always be rebuilt, years later, which the prototype never wired [spec, Problem Statement].
     */
    prepare: "byObject",

    /** Including the mandatory oversized-response arm. `errors.ts` argues each row. */
    errorClassifier: classifyTldvError,
    budget: tldvBudget(endpoints),

    /**
     * ⚠⚠ **The key's own sha-256, after one probe call**.
     *
     * Two statements, in this order:
     *
     * 1. **The fingerprint** — `session.accountFingerprint`, the digest the probe's session is
     *    built with. It is checked before anything is asked of tl;dv, because a call made for an
     *    account we could not name afterwards is a call spent for nothing. ⚠ **Fail closed**: no
     *    64-hex digest → {@link TldvKeyUnfingerprintable}, which the connect route reports as
     *    `request_failed` with nothing stored. An empty `provider_account_id` would make the
     *    same-account guard match every other unidentified Connection, merge two people's budget
     *    buckets, and put two people's meetings under one path segment.
     * 2. **One `GET /meetings?limit=1`** — the whole of what the probe proves. ⚠ **`/health` is never
     *    called**: it answers `200 {"status":"ok"}` with no key, with a fake key and with the real
     *    one *(live)*, which is exactly the mistake the prototype made. A JSON `401` here is
     *    `credentialStale` → the route's `token_rejected`, with nothing stored; anything else is the
     *    route's `503 request_failed`.
     *
     * `credentialOwner: null` — a tl;dv key is the person's, with no principal below it.
     * `accountName: null` — the account is **opaque and is never shown as an account**, so the token
     * route names the Connection from the person's own typed `display_name` instead.
     *
     * ⚠ **Owner inference from the listing was rejected** (owner). Live, the key owner's email is on
     * every `onlyParticipated=true` meeting and on none of the rest — but that is a heuristic on an
     * undocumented filter that fails on a fresh account and ties for two people who always meet
     * together.
     */
    providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
      const account = session.accountFingerprint;
      if (account === undefined || !/^[0-9a-f]{64}$/.test(account)) throw new TldvKeyUnfingerprintable();
      await new TldvApi(session, endpoints).listMeetings({ page: 1, limit: TLDV_PROBE_LIMIT });
      return { account, credentialOwner: null, accountName: null };
    },

    /**
     * **`null` — nothing is chosen.** Every meeting the key lists is read: the Vault is meant to hold
     * what the person sees in tl;dv. The prototype's hand-picked-meetings mode is out of scope —
     * stage recorded zero selection events over every Connection's life.
     */
    selection: null,

    /**
     * **A flat fifteen minutes**. Fathom's, and for Fathom's reason:
     * every pass walks the whole listing, so a Device left running would otherwise re-list a person's
     * meetings back to back and spend a key that is theirs and shared with their other tools.
     */
    minReadInterval: { floorMs: 900_000, passMultiple: 0 },
    longReads: false,
    experimental: false,
  });
}

/**
 * Thrown when the probe's session carries no usable credential fingerprint — which no code path
 * produces today, and which must not become an empty `provider_account_id`.
 *
 * It is the tl;dv counterpart of `FathomAccountUnidentifiable`, and it exists for the same reason: an
 * empty identity would match every other unidentified Connection in the same-account guard, merge two
 * people's budget buckets, and root two people's meetings at one Vault path segment.
 */
export class TldvKeyUnfingerprintable extends Error {
  constructor() {
    super(
      "the session probing a tl;dv key carried no sha-256 of it — the Connection cannot be identified, and a tl;dv " +
        "Vault path, its budget bucket and its already-connected guard are all keyed on that fingerprint",
    );
    this.name = "TldvKeyUnfingerprintable";
  }
}

/** The registered plugin. `SourceCatalog` holds the only `register` call for it. */
export const tldvSource = defineTldvSource();
