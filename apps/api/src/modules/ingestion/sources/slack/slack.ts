import { decodeSlackParent } from "./paths.js";
import { slackInstructions } from "./instructions.js";
import { slackOperations } from "./operations.js";
import type { Converter } from "../../../../platform/converter/index.js";
import type { RequestBudgetDeclarations } from "../../request-budget.js";
import { type BrowsePage, type ProviderAccount, type SourcePlugin, defineSourcePlugin } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { SLACK_SOURCE_TYPE, slackConfigSchema } from "./config.js";
import { SlackTokenIsABot, classifySlackError } from "./errors.js";
import { slackExtractor } from "./extractor.js";
import { SLACK_INSTALL, SlackInstallMissingScopes, missingSlackScopes, observedSlackScopes } from "./install.js";
import { normalizeSlackEntity } from "./normalizer.js";
import type { SlackRaw } from "./raw.js";
import { SLACK_ENDPOINTS, SlackApi, type SlackEndpoints, slackDownloadOrigin } from "./slack-api.js";
import { browseSlack } from "./selection.js";

/**
 * **Slack: thirteen slots, and the four that are unlike every Source before it**. What each slot **is** lives in the module beside
 * it; what is written here is the declaration and the reason it takes that value.
 *
 * ## What a Slack Connection copies
 *
 * **Every channel the token can see** — public, private the owner is in, Slack Connect, and archived
 * — as **one markdown file per channel per UTC day**, back as far as the configured horizon, plus
 * **one file per thread**. Both kinds come out of one history walk per channel: a
 * thread's version rides on the same page its parent does, so `conversations.replies` is called only
 * for a thread whose version moved. The ordinary channel listing also supplies the durable guide
 * catalog; legacy synthetic README objects are repaired only while replacement metadata is pending.
 *
 * ## The four things that are structurally new here
 *
 * 1. **A pasted credential.** Slack is the first `apiKey` Source with a provider behind it, so it is
 *    the first Connection created without a redirect — which is what makes `config` being closed to
 *    secrets at boot load-bearing rather than tidy [`config.ts`].
 * 2. **An identity that is not a person.** `provider_account_id` is the **team id**, so Slack is the
 *    first Source where the card's *"the opposite of an id"* rule is false, and the first whose
 *    credential is *narrower than the account it names* — hence `providerAccount` answering a pair.
 * 3. **Eight budget lanes on one hostname**, because Slack meters per method [`SLACK_BUDGET`].
 * 4. **A read that is worth refusing.** `minReadInterval` is the fourteenth slot's first real user;
 *    every Source before this one declares the zero pair.
 */

// Re-exported so everything about this Source is reachable from the file that names it, exactly as
// `gmail.ts` does — a caller outside this directory never has to know which module a constant lives in.
export { SLACK_ENDPOINTS } from "./slack-api.js";
export { SLACK_SOURCE_TYPE, slackConfigSchema } from "./config.js";
// ⚠ Defined in `errors.ts` so the classifier can name it without an import cycle, and re-exported
// here because this is the file a caller outside this directory reaches for [`errors.ts`].
export { SlackTokenIsABot } from "./errors.js";

/**
 * ⚠⚠ **Eight declarations on one host: seven method lanes plus the mandatory bare-host key**.
 *
 * | key | quota | capacity | refill/min | cost |
 * |---|---|---|---|---|
 * | *(bare host)* | `slack-web` | 5 | 20 | 1 |
 * | `/conversations.history` | `slack-conversations-history` | 10 | 50 | 1 |
 * | `/conversations.replies` | `slack-conversations-replies` | 10 | 50 | 1 |
 * | `/conversations.list` | `slack-conversations-list` | 5 | 20 | 1 |
 * | `/conversations.info` | `slack-conversations-info` | 5 | 20 | 1 |
 * | `/users.list` | `slack-users-list` | 5 | 20 | 1 |
 * | `/usergroups.list` | `slack-usergroups-list` | 5 | 20 | 1 |
 * | `/auth.test` | `slack-auth-test` | 5 | 20 | 1 |
 *
 * **The load-bearing argument is blast radius, not throughput.** Roughly 100 000 replies calls against
 * roughly 1 000 history calls means the `429` this Source earns is overwhelmingly a *replies* `429` —
 * and under one bucket the throttle reaction stops the census from **listing**, while *a census that
 * cannot list earns no deletion permit*. Splitting buys about 1 % of throughput and all of the
 * isolation. It also removes a real serialisation: four methods arrived after the first three-lane
 * declaration was written, and under one 20/min catch-all the head of every pass would spend about
 * two minutes before the walk started.
 *
 * - **Cost is 1 everywhere.** Slack meters whole *requests*, not units, so within a lane every call
 *   costs the same thing and the per-call pessimism Gmail and Drive pay has nothing to buy here.
 * - **50/min is the documented Tier 3 floor, deliberately the floor and not the observed rate**
 *   *(measured: a rested bucket serves ~184/min, 232 calls in 75.7 s with zero refusals)*. It is also
 *   the number this design's whole arithmetic is written in — ~1 000 history calls is ~20 minutes —
 *   so every duration on the map is pessimistic by roughly 1.5–3.5×, never wrong.
 * - ⚠ **The four unmeasured lanes are sized at Tier 2 rates until measured.** The live run exercised
 *   only history, replies and list, so `conversations.info`, `users.list`, `usergroups.list` and
 *   `auth.test` are a conservative *model* rather than a measurement.
 * - **The capacity derivations, written out so nobody re-derives them wrongly.** The house rule is
 *   *capacity ≈ four seconds of refill, floored at ten calls*. At 50/min four seconds is 3.3, below
 *   the floor, so the floor decides: **10**, and both boot teeth pass (10 ≥ 4 × 1; 10 × 4 = 40 ≤ 50).
 *   At 20/min the ten-call floor is refused by the burst ceiling (40 > 20) and four seconds of refill
 *   (1.3) is below the concurrency floor of 4, leaving the range [4, 5]; **the answer is 5**, because
 *   at 4 the bucket would be *exactly* the semaphore and the registry's own reason for that floor is
 *   that a bucket must not become the simultaneity limit. Where the house rule and the enforced
 *   ceiling contradict each other, **the ceiling wins**.
 * - ⚠⚠ **The catch-all must stay the pessimistic lane, because it is where every typo lands.** A
 *   mis-spelled prefix cannot fail a boot — nothing at registration can know which paths a Source will
 *   call — so it simply never matches and the call is priced at the bare host instead. That is only
 *   safe while the bare host is the *slowest* declaration on its host, which is why it is sized at the
 *   unmeasured Tier 2 rate rather than at the rate of the method it most often stands in for.
 * - ⚠ **Splitting raises the in-flight bound.** The provider semaphore is keyed on quota and account,
 *   so eight quotas on one host permit eight times the concurrency limit against `slack.com` where one
 *   quota permitted one times. Unreachable in practice — the body pass batches at four and the head of
 *   the pass is sequential — and the correct repair (bucket keyed on quota and account, semaphore
 *   keyed on host and account) is out of scope.
 *
 * Every lane now has a caller: `conversations.replies` was the last one declared ahead of its method,
 * and threads gave it one. That order was deliberate — a lane declared ahead of its
 * method prices the call correctly the day it lands, while a *method* written ahead of its caller is
 * a branch that has never executed.
 */
function slackBudget(endpoints: SlackEndpoints): RequestBudgetDeclarations {
  const base = new URL(endpoints.slackApiBaseUrl);
  // The path half of a lane key is compared case-sensitively and on whole segments, so a trailing
  // slash on the configured base would produce `…/api//auth.test` and match nothing at all — which
  // fails no boot and simply prices every call at the catch-all [`request-budget.ts`].
  const prefix = `${base.host}${base.pathname.replace(/\/+$/, "")}`;
  const tier3 = { capacity: 10, refillPerMinute: 50, costPerCall: 1 } as const;
  const tier2 = { capacity: 5, refillPerMinute: 20, costPerCall: 1 } as const;

  return {
    [new URL(slackDownloadOrigin(endpoints)).host]: { quota: "slack-file-download", capacity: 1, refillPerMinute: 20, costPerCall: 1, maxInFlight: 1 },
    [base.host]: { quota: "slack-web", ...tier2 },
    [`${prefix}/conversations.history`]: { quota: "slack-conversations-history", ...tier3 },
    [`${prefix}/conversations.replies`]: { quota: "slack-conversations-replies", ...tier3 },
    [`${prefix}/conversations.list`]: { quota: "slack-conversations-list", ...tier2 },
    [`${prefix}/conversations.info`]: { quota: "slack-conversations-info", ...tier2 },
    [`${prefix}/users.list`]: { quota: "slack-users-list", ...tier2 },
    [`${prefix}/usergroups.list`]: { quota: "slack-usergroups-list", ...tier2 },
    [`${prefix}/auth.test`]: { quota: "slack-auth-test", ...tier2 },
  };
}

/**
 * **The plugin, built against a set of endpoints and a clock.**
 *
 * *a branch that has never executed is
 * not built*. An Extractor nailed to `slack.com` cannot be driven by anything short of a live
 * workspace, and a horizon nailed to `Date.now` cannot be driven at all: the floor and the UTC day
 * boundary are both functions of one sampled instant, so a fixed clock is what makes the horizon a
 * branch a test can reach rather than a paragraph.
 *
 * `apiHosts` and every budget key are **derived from the same value**, so the transport's allowlist,
 * the eight quota buckets and the URLs `SlackApi` builds cannot be pointed at two places;
 * `SourceRegistry` then holds the two lists against each other in both directions at boot.
 */
export function defineSlackSource(
  endpoints: SlackEndpoints = SLACK_ENDPOINTS,
  now: (() => number) | undefined = undefined,
  converter?: Converter,
): SourcePlugin<typeof slackConfigSchema, SlackRaw> {
  const slackHost = new URL(endpoints.slackApiBaseUrl).host;

  return defineSourcePlugin({
    /** `manifest_files.source_type`, and the key `SourceRegistry` is keyed on [`config.ts`]. */
    sourceType: SLACK_SOURCE_TYPE,

    /**
     * **The words a person reads before they connect this** [the thirteenth slot].
     *
     * ⚠ **The blurb is written to the copy test's banned list, and *workspace* is on it.** That is why
     * it says *channels and threads* rather than naming the thing a person would call it: thirteen
     * words are banned, and so are digits and `!`. `test/catalog-blurbs.test.ts` is that list,
     * executable, on this side of the wire — because a person cannot tell which side a sentence came
     * from.
     *
     * It says **what lands in the Vault**, and *a thread is one file* is the load-bearing half: the
     * granularity is the thing a person cannot guess and the thing that decides whether the archive is
     * useful to read.
     */
    display: {
      name: "Slack",
      blurb: "Your Slack channels and threads, saved as text files — a thread is one file.",
      /**
       * ⚠ **The install, declared rather than typed into the SPA**.
       *
       * The manifest, the prefilled-app link, the seven steps with their trap box, the permission
       * table and the field hints all live in [`install.ts`](./install.ts) — one list feeding the
       * link, the table and the connect-time pre-check below. The connect screen renders it and
       * learns no Slack word. `apps/web` gains no edit for this Source.
       */
      install: SLACK_INSTALL,
    },

    /**
     * **A pasted token, one header, and two deliberate absences**.
     *
     * `apiKey` is what makes `connectVia` answer `pasted_token` [`auth-kind.ts`], which is the whole
     * of how a connect screen learns there is no redirect here — the person brings a credential they
     * already hold, so there is no consent screen to leave for.
     *
     * ⚠ **No `permissionsUrl` and no `revocationEndpoint`, and neither is an omission.** Both fields
     * exist only on the two OAuth members: an `apiKey` Source has no *grant at a provider* to revoke
     * and no consent page to send somebody to, and `permissionsUrlOf` returns `undefined` for it by
     * construction. The registry-driven AuthKind test asks its question of OAuth Sources alone, for
     * exactly this reason.
     *
     * The Web API keeps its eight lanes on one origin; original file downloads use a separate
     * trusted origin and quota. The same bearer signer handles both admitted hosts.
     */
    authKind: {
      kind: "apiKey",
      header: "authorization",
      scheme: "Bearer",
      apiHosts: [slackHost, new URL(slackDownloadOrigin(endpoints)).host],
    },

    /** Two fields and *"nothing else, ever"* — `config.ts` argues each clause, and the boot refuses a secret. */
    configSchema: slackConfigSchema,
    operations: slackOperations(endpoints),
    extractor: slackExtractor(endpoints, now, converter),
    instructions: slackInstructions,
    normalizer: normalizeSlackEntity,

    /**
     * ⚠⚠ **A census, and for Slack it is the only design that deletes on time.**
     *
     * Slack can **list** a workspace's channels for one call and can **render** a day for one more,
     * which is the law's test — but the decisive property is the deletion clock: *presence in a
     * completed census is the deletion permit*, and this Source produces one on every pass. A message
     * deleted at Slack leaves a person's disk one pulse later.
     *
     * ⚠ **And this census never declines.** Slack has no quiescence probe — nothing answers *has this
     * workspace changed* — so unlike Gmail there is no cheap `undefined` path and every pass is a full
     * census. `minReadInterval` below is the gate that would otherwise not exist, and that is why this
     * Source is the fourteenth slot's first real user.
     *
     * Three consequences the declaration carries and none of them is chosen here: `census` required,
     * `fetchObject` required, `prepare: "byObject"` required, and **`enumerate` absent** — the compiler
     * enforces all four at this literal.
     */
    enumeration: { kind: "census", bounded: { decodeParent: decodeSlackParent } },

    /** **Required by the census declaration, not chosen** — a census produces addresses, and this is
     *  what turns an address into bytes. A day is individually addressable at one history call. */
    prepare: "byObject",

    /**
     * §10's table, including the three rows a reader will want to "fix": `fatal_error` as `retry`
     * (Slack's *fatal* is not our `fatal`), `channel_not_found` as `itemGone` (access lost),
     * and the mandatory oversized-response arm the boot probe demands. `errors.ts` argues each.
     */
    errorClassifier: (error) => classifySlackError(error, slackDownloadOrigin(endpoints)),
    budget: slackBudget(endpoints),

    /**
     * **One `auth.test`, and it answers the pair**.
     *
     * `account` is the **team id, verbatim** — the budget account and the Vault's path segment, and
     * never on a screen: the card's `account_label` is the workspace's name. An org-wide install reporting an `E…` meters per
     * enterprise and roots one path segment, which is pessimistic and therefore safe.
     *
     * ⚠⚠ **`credentialOwner` is the user id, and what it prevents is a *deletion*, not a mix-up.**
     * Slack is the first Source whose credential is **narrower than the account it names**. same Connection, swapped credential,
     * no file moved. after which the next census enumerates a different set of private channels,
     * every channel the new token cannot see is indistinguishable from one that was deleted, and
     * reconciliation retires that person's archive. With the second input the reconnect is refused
     * with nothing written and no read run.
     *
     * ⚠ **A bot marker refuses the token, and this is where a bot token dies** — on Slack's own
     * answer, one call later, rather than on a string prefix. A `xoxb-` check in the client is a
     * *hint*; this is the refusal, and they are deliberately not the same rule twice. It matters
     * because a bot token reads a completely different corpus (the channels the *app* was invited to),
     * so accepting one would produce a Vault that silently is not the person's Slack.
     */
    providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
      const { identity, grantedScopes } = await new SlackApi(session, endpoints).authTestWithGrant();
      if (identity.bot_id !== undefined) throw new SlackTokenIsABot(identity.bot_id);

      // ⚠⚠ **The install's permissions are checked here, on the one call that can see them, and
      // before anything is written**. `X-OAuth-Scopes` rides this same
      // response, so the pre-check costs no request at all — and it is a **superset** comparison,
      // because `identify` is granted unasked and a person may have added a scope of their own.
      // Refusing an install one permission short here is what turns *this Connection quietly reads
      // nothing for months* into *four clicks, right now*: a missing `usergroups:read` throws in the
      // directory sweep before the first census entry, so the Connection reads nothing, for ever.
      const missing = missingSlackScopes(grantedScopes);
      if (missing.length > 0) throw new SlackInstallMissingScopes(missing);

      const account = identity.team_id?.trim();
      const credentialOwner = identity.user_id?.trim();
      if (!account || !credentialOwner) throw new SlackAccountUnidentifiable();
      // The workspace's name, so the person is not asked to type it. It names the Connection once,
      // at create; the Vault path reads `auth.test` afresh on every pass, so a rename reaches it.
      return { account, credentialOwner, accountName: identity.team?.trim() || null, grantedScopes: observedSlackScopes(grantedScopes) };
    },

    /**
     * ⚠⚠ **The flat channel picker, and every node is a leaf**.
     *
     * There are **no grouping nodes**, and that is a refusal rather than a simplification: a group
     * node is a selectable id whose children are included by belonging to it, which is the ruled-out
     * *channels I am in* membership mode wearing a hat. Membership moves without anybody choosing,
     * and a corpus that moves without a choice retires archives without one.
     *
     * Like every browse arm it is handed a `SourceSession` and **not** the Connection's config, so it
     * cannot say whether a node is selected; `selected` and `selected_via_ancestor` are the route's
     * overlay, and the second is always `false` here because nothing inherits from anything.
     */
    selection: {
      browse: (session: SourceSession, nodeId: string | null, pageToken: string | undefined): Promise<BrowsePage> =>
        browseSlack(new SlackApi(session, endpoints), nodeId, pageToken),
    },

    /**
     * ⚠⚠ **`{floorMs: 900_000, passMultiple: 20}` — the fourteenth slot's first real user**.
     *
     * Every Source before this one declares the zero pair, because each already holds a cheaper gate
     * than a clock: Gmail's quiescence token answers *nothing has changed* for one unit, Drive's and
     * Calendar's reads are cheap. **Slack holds none of them.** There is no probe, so every pass is a
     * full census, and a warm Vault would re-census a hundred-thousand-message workspace back to back
     * for ever.
     *
     * The runtime computes **`max(floorMs, passMultiple × the last completed pass's duration)`** and
     * declines a read demanded inside it: small workspaces sit at ~15 minutes, medium at ~80, large at
     * ~6.7 hours. **A floor refuses work; it never causes any** — which is the whole distinction from
     * the deleted `fullEveryMs`.
     *
     * ⚠ It is a **pair** and not the single number first declared, because the interval anybody
     * actually needs is per-Connection and runtime-dependent: a 500-message workspace and a
     * 100 000-message one never shared a pass duration, and a static number cannot express that. The
     * two obvious escapes — a function-valued slot, or a table of source types inside `RefreshService`
     * — are refused by the same commitments that bought the slot.
     */
    minReadInterval: { floorMs: 900_000, passMultiple: 20 },
    longReads: true,
    experimental: false,
  });
}

/**
 * Thrown when `auth.test` answers without a team id or without a user id — which no documented Slack
 * response does, and which must not be allowed to become an empty `provider_account_id`.
 *
 * **and** the team id
 * is a Vault path segment, so an empty one would put two workspaces' files at one prefix and let a
 * shared channel id trip `manifest_files_vault_id_path_key`. An empty *owner* is the sharper half: it
 * disables the reconnect guard whose whole job is to stop a colleague's narrower token retiring the
 * previous owner's private-channel archives.
 */
export class SlackAccountUnidentifiable extends Error {
  constructor() {
    super(
      "Slack's auth.test returned no team id or no user id — a Connection cannot be identified, an empty identity " +
        "would make the same-account check match every other unidentified Connection, and a Slack Vault path is " +
        "rooted at the team id",
    );
    this.name = "SlackAccountUnidentifiable";
  }
}

/** The registered plugin. `SourceCatalog` holds the only `register` call for it. */
export const slackSource = defineSlackSource();
