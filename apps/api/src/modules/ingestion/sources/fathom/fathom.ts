import { fathomInstructions } from "./instructions.js";
import type { RequestBudgetDeclarations } from "../../request-budget.js";
import {
  type ProviderAccount,
  type SourcePlugin,
  type TokenResponseFields,
  defineSourcePlugin,
} from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { FATHOM_SOURCE_TYPE, fathomConfigSchema } from "./config.js";
import { classifyFathomError } from "./errors.js";
import { fathomExtractor } from "./extractor.js";
import {
  FATHOM_AUTHORIZATION_ENDPOINT,
  FATHOM_ENDPOINTS,
  FATHOM_TOKEN_ENDPOINT,
  type FathomEndpoints,
  fathomBaseOf,
  fathomHeavyLaneKey,
} from "./fathom-api.js";
import { normalizeFathomEntity } from "./normalizer.js";
import type { FathomMeetingRaw } from "./raw.js";

/**
 * **Fathom: thirteen slots**. What
 * each slot **is** lives in the module beside it; what is written here is the declaration and the
 * reason it takes that value.
 *
 * ## What a Fathom Connection copies
 *
 * **Every meeting Fathom lists for the person** — their own recordings and the ones shared with
 * them — as **one markdown file per meeting**: details, invitees, Fathom's summary, the action items
 * and the transcript. Nothing to configure, and nothing chosen: a meeting deleted in Fathom, or no
 * longer shared, leaves the Vault; a renamed one moves its file.
 *
 * ## What is unlike the Sources before it
 *
 * 1. **No `/me`.** The account is Fathom's undocumented `user_id`, read from the token response and
 *    never from a call (`providerAccount` below). A bare number means nothing to a person, so the
 *    display slot says so and the connect screen asks for a name.
 * 2. **A lane slower than the catch-all.** Fathom's heavy endpoints allow ten calls a minute per
 *    token, and that lane goes one call at a time (`fathomBudget`).
 * 3. Nothing here is written for them.
 */

// Re-exported so everything about this Source is reachable from the file that names it.
export { FATHOM_ENDPOINTS } from "./fathom-api.js";
export { FATHOM_SOURCE_TYPE, fathomConfigSchema } from "./config.js";

/**
 * ⚠⚠ **Two quotas on one host**. Live: light 60 and heavy **10** per fixed 60-second
 * window, **per access token**, in separate buckets.
 *
 * | key | quota | capacity | refill/min | cost | maxInFlight | max per 60 s |
 * |---|---|---|---|---|---|---|
 * | `api.fathom.ai` (bare host, catch-all) | `fathom` | 10 | 48 | 1 | — (4) | 58 of 60 |
 * | `api.fathom.ai/external/v1/recordings` | `fathom-heavy` | 1 | 8 | 1 | 1 | 9 of 10 |
 *
 * - **A token bucket passes at most `capacity + refill` in any 60 s**, hence in any Fathom window.
 *   One call under each limit, for jitter at a window's edge. No 20 % headroom: Fathom meters per
 *   token, so nothing else spends from our bucket.
 * - ⚠ **The heavy lane breaks the house rule *"capacity ≥ ten calls' worth"* on purpose**: ten calls
 *   is Fathom's whole window. At capacity 10 a body pass would spend the window in its first seconds
 *   and meet a 429 on the eleventh call, which pauses the lane for a minute and costs a retry. At one
 *   the lane goes one call every 7.5 s and never meets a 429. `maxInFlight: 1` keeps the four body
 *   callers from landing bunched once a token is spent.
 * - ⚠ **The bare host is the catch-all and is *not* the slowest lane on its host**. A mis-spelled heavy prefix would fall through to
 *   the light lane and meet Fathom's heavy 429. Accepted, because the prefix is **one constant**
 *   (`FATHOM_HEAVY_PATH`) that the lane key and the client's URL builder both read, and the fake
 *   Fathom's two buckets catch a mismatch.
 * - The token endpoint is not modelled: it is called outside the budgeted transport, and its limit
 *   is per app (60/min).
 * - **Throughput**: a body pass is heavy-bound at four meetings a minute — about 160 an hour, 1 000
 *   meetings in about six hours, newest first.
 */
function fathomBudget(endpoints: FathomEndpoints): RequestBudgetDeclarations {
  const { host } = fathomBaseOf(endpoints);
  return {
    [host]: { quota: "fathom", capacity: 10, refillPerMinute: 48, costPerCall: 1 },
    [fathomHeavyLaneKey(endpoints)]: {
      quota: "fathom-heavy",
      capacity: 1,
      refillPerMinute: 8,
      costPerCall: 1,
      maxInFlight: 1,
    },
  };
}

/**
 * **The plugin, built against a set of endpoints and a clock** — both parameters for `slack.ts`'s
 * reason: a Source nailed to `api.fathom.ai` cannot be driven by a test, and the age bands are
 * unreachable without a clock one can move. `apiHosts` and both budget keys are derived from the same
 * value, so the transport's allowlist, the buckets and the URLs `FathomApi` builds cannot be pointed
 * at two places.
 */
export function defineFathomSource(
  endpoints: FathomEndpoints = FATHOM_ENDPOINTS,
  now: () => number = Date.now,
): SourcePlugin<typeof fathomConfigSchema, FathomMeetingRaw> {
  const { host } = fathomBaseOf(endpoints);

  return defineSourcePlugin({
    sourceType: FATHOM_SOURCE_TYPE,

    /**
     * **The words a person reads before they connect this.** Written to the copy test's rules —
     * thirteen banned words, no digits, no `!`. It says nothing about grants at Fathom and does not
     * promise meetings shared from outside the person's organisation, which Fathom's unfiltered
     * listing may omit.
     *
     * ⚠ **`accountNameless: true`**: the account is a bare numeric user id and Fathom has no call
     * that names it, so the only label a card can carry is the one the person typed — the connect
     * screen asks for it. `accountReadable` stays absent, so no screen shows the number.
     */
    display: {
      name: "Fathom",
      blurb: "Your Fathom meetings, saved as text files — one file each, with the summary, action items and transcript.",
      accountNameless: true,
    },

    /**
     * **Fathom's own OAuth: one scope, its own client, and three deliberate absences**.
     *
     * `public_api` is the only scope Fathom offers. It also grants `POST /webhooks`, so it is not a
     * read-only grant: the catalog says `read_only: false`, and a Vault with a Fathom Connection loses
     * *all sources read-only* — which is the truth.
     *
     * - **No authorize extras.** Google's `access_type`/`prompt` are Google's; Doorkeeper issues a
     *   refresh token on every consent.
     * - **No `revocationEndpoint`.** Fathom has an undocumented revoke endpoint that works; it is not
     *   declared, because revoking at disconnect would be a platform change for every Source. The
     *   grant is dead anyway once the one-time refresh token is deleted with the credential.
     * - **`permissionsUrl: null`** — Fathom documents no page listing the apps a person authorised,
     *   so the disconnect confirmation points nowhere rather than somewhere wrong.
     */
    authKind: {
      kind: "oauth2-refresh",
      authorizationEndpoint: FATHOM_AUTHORIZATION_ENDPOINT,
      tokenEndpoint: FATHOM_TOKEN_ENDPOINT,
      scopes: ["public_api"],
      oauthClient: { from: "config", key: "fathom" },
      permissionsUrl: null,
      apiHosts: [host],
    },

    /** Nothing to configure — see `config.ts`. The connect form has no fields and posts `{}`. */
    configSchema: fathomConfigSchema,
    extractor: fathomExtractor(endpoints, now),
    instructions: fathomInstructions,
    normalizer: normalizeFathomEntity,

    /**
     * ⚠⚠ **A census, and it never declines**. Fathom can list a thousand meetings in a
     * hundred light calls and needs two heavy calls to render each, which is the census law's test;
     * and presence in a completed census is the deletion permit, so a meeting deleted in Fathom leaves
     * the Vault one read later. Fathom has no quiescence probe, so every pass walks in full, and a
     * meeting is re-fetched only when its version moves — its listing fields, or its age band.
     */
    enumeration: { kind: "census" },

    /** **Required by the census declaration, not chosen.** A meeting is addressable by its object id. */
    prepare: "byObject",

    /** Including the mandatory oversized-response arm. `errors.ts` argues each row. */
    errorClassifier: classifyFathomError,
    budget: fathomBudget(endpoints),

    /**
     * **Fathom's `user_id`, from the token response, and no HTTP call**.
     *
     * Undocumented, present in the token response of both grant types, and the same across
     * independent grants of one person *(live)*. It is Doorkeeper's resource owner rather than an
     * email, so an email change is the same account. It keys the reconnect guards, both budget
     * buckets and the Vault path.
     *
     * ⚠ **Fail closed**: no positive integer `user_id` → `FathomAccountUnidentifiable`, which the
     * connect flow reports as `provider_error` with nothing stored. There is no Source-without-an-
     * account mode (owner).
     *
     * `credentialOwner: null` — a Fathom token is the person's, with no principal below the account.
     * `accountName: null` — Fathom names nothing a person would recognise; the person names the
     * Connection instead.
     */
    providerAccount: async (_session: SourceSession, tokenFields?: TokenResponseFields): Promise<ProviderAccount> => {
      const userId = tokenFields?.user_id;
      if (typeof userId !== "number" || !Number.isSafeInteger(userId) || userId <= 0) {
        throw new FathomAccountUnidentifiable();
      }
      return { account: String(userId), credentialOwner: null, accountName: null };
    },

    /** **`null` — nothing is chosen.** Every meeting the token sees is read. */
    selection: null,

    /**
     * **A flat fifteen minutes**. Every pass walks the whole listing,
     * so a Device left running would otherwise re-list a person's meetings back to back. Slack's
     * `× 20` multiple was refused (owner): the walk is light, and a long body pass is the heavy lane's
     * pacing rather than a reason to read less often.
     */
    minReadInterval: { floorMs: 900_000, passMultiple: 0 },
    longReads: false,
    experimental: false,
  });
}

/**
 * Thrown when the token response carries no positive integer `user_id` — which no live response
 * has done, and which must not become an empty `provider_account_id`. An empty identity would make
 * the same-account guard match every other unidentified Connection, merge two people's budget
 * buckets, and put two people's meetings under one path segment.
 */
export class FathomAccountUnidentifiable extends Error {
  constructor() {
    super(
      "Fathom's token response carried no positive integer user_id — the Connection cannot be identified, and a " +
        "Fathom Vault path, its budget and its reconnect guard are all keyed on it",
    );
    this.name = "FathomAccountUnidentifiable";
  }
}

/** The registered plugin. `SourceCatalog` holds the only `register` call for it. */
export const fathomSource = defineFathomSource();
