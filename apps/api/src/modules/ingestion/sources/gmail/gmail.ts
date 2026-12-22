import { gmailInstructions } from "./instructions.js";
import { gmailOperations } from "./operations.js";
import type { Converter } from "../../../../platform/converter/index.js";
import { type BrowsePage, type ProviderAccount, type SourcePlugin, defineSourcePlugin } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { GMAIL_SOURCE_TYPE, gmailConfigSchema } from "./config.js";
import { classifyGmailError } from "./errors.js";
import { gmailExtractor } from "./extractor.js";
import { GOOGLE_GMAIL_ENDPOINTS, GmailApi, type GmailEndpoints } from "./gmail-api.js";
import { normalizeGmailEntity } from "./normalizer.js";
import type { GmailRaw } from "./raw.js";
import { browseGmailLabels } from "./selection.js";

/**
 * **Gmail: thirteen slots, and not one of them is a new decision**.
 *
 * The one that read all seven *against each other* and found
 * ten contradictions plus 41 owed edits to code that was already built. What each slot **is** lives
 * in the module beside it; what is written here is the declaration and the reason it takes that
 * value.
 *
 * ## What a Gmail Connection copies, and what it will not
 *
 * **The whole mailbox minus spam, trash and unsent drafts**, one markdown file per
 * *conversation*, and a label picker as the only narrowing. The corpus
 * predicate is over `labelIds` and over nothing else — no `q`, no search index, no date cut-off —
 * because `q` is a search predicate with no documented freshness bound and its date operators are
 * PST-relative.
 *
 * ## What is *structurally* different from Drive, and it is one thing
 *
 * **Two Gmail Connections in one Vault are legitimate** — a person with a work account and a
 * personal one — which is why every Vault path is rooted at `gmail/<address>/` [`paths.ts`].
 * Everything else about this Source is the Drive shape: a census, `byObject`, one Google OAuth
 * client, and no revocation.
 *
 * ## Two debts against a live account, undischarged and named here on purpose
 *
 * Neither is dischargeable offline, and this is the file somebody opens when the bug report arrives:
 *
 * 1. **Whether `drafts.send` preserves the sent message's id.** The census subtracts `drafts.list`
 *    from the message listing so the digest is the *rendered* set, and that
 *    subtraction is correct whichever way the capture lands — but if the id **is** preserved, a
 *    digest built from `messages.list` alone would never have moved when a drafted reply was sent.
 * 2. **What Gmail answers for a conversation whose `format=full` exceeds the transport ceiling.**
 *    We assume a 200 that simply does not fit, which is what `ResponseTooLarge` catches and what the
 *    `format=metadata` re-request repairs. A `413`-shaped refusal instead
 *    would land in the classifier's unnamed arm.
 */

// Re-exported so everything about this Source is reachable from the file that names it, exactly as
// `google-drive.ts` does — a caller outside this directory never has to know which module a
// constant happens to live in.
export { GOOGLE_GMAIL_ENDPOINTS } from "./gmail-api.js";
export { GMAIL_SOURCE_TYPE, gmailConfigSchema } from "./config.js";

/**
 * **The Gmail API's numbers, one at a time**.
 *
 * - **`quota: "google-gmail"`** — the bucket half of the key is the **API**, not the vendor
 *   (`request-budget.ts`), because Google meters per API: a Gmail throttle must not pause a Drive
 *   crawl on the same Google account, and the two ceilings are not even in the same currency.
 * - **`refillPerMinute: 5_000`, under a documented ceiling of 6 000** [`gmail-api-facts.md` §7; the
 *   Cloud Console on 2026-09-03 shows the 6 000 as current and a 15 000 as superseded]. ⚠ **It was
 *   6 000, and 6 000 is the number that took production down**. The invariant a
 *   declaration has to hold is not *refill ≤ ceiling* but ***the units the bucket can release in any
 *   60 000 ms window ≤ ceiling*** — and both buckets seed a bucket at `capacity` and refill it to
 *   `capacity` during every pause, so the first minute of a body pass, and the first minute after
 *   every 60 s throttle pause, releases `capacity + refillPerMinute`. At the ceiling that was 6 400
 *   units — 160 `threads.get` against Google's 150 — answered with `403 rateLimitExceeded … 'Units
 *   per minute per user'` on every read, while Redis showed each account's bucket drained to zero
 *   and re-paused: we were spending at exactly the declared rate when Google refused. No second
 *   consumer of the quota is needed to explain it; the arithmetic does.
 *
 *   At 5 000 the worst window is **5 400, 90 % of the ceiling**. The tenth left over is for the
 *   mismatch between our sliding refill and whatever window Google actually meters, which is
 *   published nowhere; running *at* the ceiling left nothing for it. The margin lives here and not
 *   in `capacity`, because `capacity` has no room to give: with refill at the ceiling, *any* positive
 *   burst puts the first minute over it, and the burst is floored from below twice (next bullet).
 *   `gmail-plugin.test.ts` measures the worst window through the bucket's own refill arithmetic
 *   rather than recomputing `capacity + refill` here, so a later edit to either bucket's math is
 *   held against the same number. The project's 1 200 000/min and 80 000 000/day are **not**
 *   expressible here and are deliberately not approximated: this bucket's key is one account.
 * - **`costPerCall: 40`** — `threads.get`, the dearest call this Source makes, paid for every call it
 *   makes. Drive's precedent of one pessimistic number (`google-drive.ts`): `messages.list` (5),
 *   `drafts.list` (5), `labels.list` (1) and `getProfile` (1) over-declare and therefore under-spend,
 *   which errs toward *slower* and never toward *refused*.
 *
 * ~80 seconds of pacing instead of ~10. That is what makes the quiescence token
 *    load-bearing rather than an optimisation: at a 45-second pulse, censusing every read
 *   would want ~10 700 declared units a minute against a 6 000 refill, and a Connection that can
 *   never catch up is one that is *always* reading. Per-method costing is the named lever, and it is
 *   a change to `RequestBudget`'s interface rather than to this declaration.
 * - **`capacity: 400`** — ten `threads.get`, under five seconds of refill, under the one rule every
 *   declaration in this build is written to: *capacity is roughly four seconds of refill, floored at
 *   ten calls*. Floored from below by `#assertBudgetIsSpendable`'s refusal of
 *   `costPerCall > capacity`, floored again by the four-in-flight body pass (4 × 40 = 160), and
 *   capped from above by the same method's fourth tooth — `capacity * 4 > refillPerMinute` is a boot
 *   failure, and 400 · 4 ≤ 5 000 passes it. The cap exists because `#refill` seeds a missing bucket
 *   at exactly `capacity` on every process start, so a whole minute's allowance declared here would
 *   reproduce the prototype's burst-then-wall **by construction**
 *  . ⚠ **The cap is not the invariant above**: it bounds the
 *   burst alone and is silent about the burst plus the minute of refill behind it, which is the
 *   window the provider meters. Its refusal message says *leave `refillPerMinute` at the documented
 *   ceiling*; this declaration deliberately does not, for the reason the previous bullet gives.
 */
const GMAIL_BUDGET = { quota: "google-gmail", capacity: 400, refillPerMinute: 5_000, costPerCall: 40 } as const;

/**
 * **The plugin, built against a set of endpoints.**
 *
 * *a branch that has never executed is not built*. An Extractor nailed to `gmail.googleapis.com`
 * cannot be driven by anything short of a live mailbox, so its census walk, its buffer-then-emit
 * digest, its draft subtraction and its oversized-thread repair would all ship unexercised — and the
 * prototype's dead Gmail retry, which passed a bare callable as tenacity's `retry=` condition and
 * therefore never retried anything, is the standing proof of what that looks like from the outside.
 *
 * `apiHosts` and the `budget` key are **derived from the same value**, so the transport's allowlist,
 * the quota bucket and the URLs `GmailApi` builds cannot be pointed at two places; `SourceRegistry`
 * then holds the two lists against each other in both directions at boot.
 */
export function defineGmailSource(
  endpoints: GmailEndpoints = GOOGLE_GMAIL_ENDPOINTS,
  converter?: Converter,
): SourcePlugin<typeof gmailConfigSchema, GmailRaw> {
  const gmailHost = new URL(endpoints.gmailApiBaseUrl).host;

  return defineSourcePlugin({
    /**
     * But through `GMAIL_CORPUS_SEGMENT` and never
     * through this constant, because a catalog key and a name for a *tree* are two facts that happen
     * to spell the same today [`paths.ts`].
     */
    sourceType: GMAIL_SOURCE_TYPE,
    instructions: gmailInstructions,
    operations: gmailOperations(endpoints),

    /**
     * **The words a person reads before they connect this**.
     *
     * `name` is the provider's own name for itself, as a person would say it: Google does not call
     * this *Google Gmail*, and the connect card says what the provider says.
     *
     * The blurb says **what lands in the Vault**, and *conversations* is the load-bearing word. The promise is the mailbox minus spam, trash
     * and unsent drafts — *"with no omission to hide"* — and a thread is the unit that lands, so
     * naming conversations is both the honest scope and the honest granularity, exactly as Drive's
     * names documents and spreadsheets rather than *your Drive*. On this side of the wire. because a person cannot tell which side a sentence came from.
     */
    display: {
      name: "Gmail",
      blurb: "Your Gmail conversations, saved as text files.",
      // The account is the mailbox address, which is how a person tells two of them apart.
      accountReadable: true,
    },

    /**
     * **One scope, one client, and one deliberate absence**.
     *
     * `gmail.readonly` is the floor for **bodies**, and a body is the whole product. `gmail.metadata`
     * is cheaper in review and cannot return one; both are restricted regardless, so the cheaper
     * scope buys no assessment relief it would be worth shipping half a mail for.
     *
     * `oauthClient` key `"google"` — not `gmail`. One Source client serves all three Google Sources,
     * because verification **and** revocation are scoped to the Cloud *project*. Adding this Source therefore re-opens that project's verification posture
     * rather than standing beside it, which is a console cost and not a code one.
     *
     * ⚠⚠ **No `revocationEndpoint`, and the absence is the declaration**. Google's revocation removes *every* scope previously granted to the project for
     * that account, so revoking on a Gmail disconnect would destroy the same Account's Drive and
     * Calendar Connections in the same call. `permissionsUrl` is the other half of that
     * honesty: *we* do not revoke, so the disconnect confirmation must say where **they** can, and
     * the two fields answer one question between them. `test/auth-kind-declarations.test.ts` is
     * registry-driven and fails for any Google Source that declares neither.
     *
     * **One host and quota, with a separately priced send path below.** Every read call is
     * `https://gmail.googleapis.com/gmail/v1/users/{userId}/…`  — Gmail is the first
     * Google Source that does not straddle two APIs, so there is no second currency to reconcile the
     * way Drive's 325 000 quota units and Sheets' 60 whole requests had to be.
     */
    authKind: {
      kind: "oauth2-refresh",
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
      oauthClient: { from: "config", key: "google" },
      // Google's own page, identical for all three Google Sources. Not configuration: a deployment
      // cannot have a different one, and a variable for it would be a variable that can be wrong.
      permissionsUrl: "https://myaccount.google.com/permissions",
      // ⚠ **`prompt=consent` is not decoration**.
      // Without it Google returns **no refresh token** on a re-authorization of an account that has
      // already granted, and an `oauth2-refresh` credential with none dies at its first expiry;
      // `access_type=offline` alone is not enough for a repeat grant. Declared here rather than
      // hard-coded in the flow, because it is Google's quirk and not every provider's.
      // ⚠ **`select_account` is the other half**. Google's own `prompt` accepts a
      // space-separated list, one parameter: without it, a browser already signed into several
      // Google accounts may silently authorize the account Google considers current, and the person
      // never sees a choice. No `login_hint` on reconnect — the chooser is enough, and a wrong pick
      // is caught by the existing `different_account` refusal.
      extraAuthorizeParameters: { access_type: "offline", prompt: "consent select_account" },
      apiHosts: [gmailHost],
    },

    /**
     * One field, named `selection` so `#assertSelectionHasSomewhereToLive` passes, `string[]` so
     * `selectionIdsOf` reads it, and `.default([])` so a `PUT` of `{}` is a well-formed *everything*. The refusal worth repeating here is
     * `afterDate`: a date beside `selection` is invisible to the widening detector, so lowering a
     * cut-off would widen the corpus with the cursor intact and the newly visible years would never
     * be enumerated.
     */
    configSchema: gmailConfigSchema,
    extractor: gmailExtractor(endpoints, converter),
    normalizer: normalizeGmailEntity,

    /**
     * ⚠⚠ **A census, and for Gmail it is not a cost saving — it is the only affordable design**.
     *
     * Gmail can **list** its corpus for 5 units a page of 500 and can **render** one conversation for
     * 40, which is the law's whole test: a listing pass names every thread the Connection holds with
     * a digest of its message ids, and only the threads whose digest moved are fetched. What that
     * buys is the number the whole map is about — **a trashed or deleted email leaves a laptop one
     * pulse after it leaves Gmail**, because presence in a completed census is the deletion permit
     * and every read produces one.
     *
     * So a
     * census Source has no clock at all and `RefreshService.#mustReadInFull` has nothing to read for
     * it beyond `force_full_next_read`.
     *
     * ## Three consequences the declaration carries, none of them chosen here
     *
     * `census` required, `fetchObject` required, `prepare: "byObject"` required, and **`enumerate`
     * absent** — the compiler enforces all four at this literal [`source-plugin.ts`,
     * `CensusExtractor`]. The absence is the sharp one: an `enumerate` that
     * yielded nothing and returned cleanly would be a `full`-mode pass that ended on its own terms
     * over zero objects, so `#coverage` would answer `full-connection`, the deletion permit would be
     * earned, and `deleteAbsentFromConnection` would remove **every row of the Connection** on this
     * Source's first read.
     *
     * ## What a read actually spends, in the units a person feels
     *
     * A **quiet pulse** is one `users.getProfile`: the mailbox's `historyId` still equals the stored
     * quiescence token, the Extractor returns `undefined` — *"nothing changed and I did not
     * enumerate"* — and the read writes nothing at all. A pulse after a week away is
     * that call plus the listing walk plus a body per changed conversation — plus, when a selection
     * exists, **one `labels.list` at 1 unit before the walk**, which is what stops a label the person
     * deleted turning an empty membership listing into a complete census over an empty corpus and
     * emptying the Connection [`extractor.ts`, `#requireEverySelectedLabel`]. A **first** read of a
     * 100 000-message mailbox is ~5.5 hours of paced `threads.get`, cut by `BODY_FETCH_BUDGET_MS`
     * into ~34 reads that each stand alone — the census earns the permit every time, so an
     * interrupted backfill deletes nothing and resumes from the version diff.
     *
     * ⚠ **And the backfill pays the census 34 times**: ~273 000 declared units of pure listing across
     * the first sync, on top of the bodies. It is 1.4 % of what it accompanies, and it is the price of
     * a design with no resumable enumeration below the cursor.
     */
    enumeration: { kind: "census" },

    /**
     * **Required by the census declaration, not chosen**. A census produces
     * addresses and `fetchObject` is what turns an address into bytes, so the addressed read is the
     * ordinary content path here rather than the repair path it is for a walking Source. A thread is
     * individually addressable at 40 flat units however many messages it holds, and
     * `wholeConnection`'s inherited job-per-object gap is never reached.
     */
    prepare: "byObject",

    /**
     * Eighteen rows and an ordered branch list, including the row the ticket exists for:
     * a `403` with **no `errors[]`** whose message carries *"Quota exceeded for quota metric"* is
     * `throttled`, checked before position. That body is the prototype's incident in one envelope —
     * 226 refusals read as ordinary provider errors because the matcher was keyed on a field the
     * response does not have.
     */
    errorClassifier: classifyGmailError,
    budget: {
      [gmailHost]: GMAIL_BUDGET,
      // Send costs100 units; share the reader bucket/semaphore without changing read pacing.
      [`${gmailHost}${new URL(endpoints.gmailApiBaseUrl).pathname}/users/me/messages/send`]: {...GMAIL_BUDGET, costPerCall: 100},
    },

    /**
     * **The mailbox's own address, lowercased**  — the one identity all three Google
     * Sources can produce under their own minimal scope, and for Gmail it is also the segment every
     * Vault path is rooted at.
     *
     * At 1 unit it is the same call the read makes for its quiescence test, so this
     * slot and the read share an endpoint and a price. Reached through the `SourceSession` the
     * connect flow builds exactly as `SourceRuntime` does, so the tenth slot gets the same
     * authorized, host-restricted, budgeted transport an Extractor gets and no more.
     *
     * **Accepted cost, recorded so nobody debugs it as a fault**: a Workspace email rename reads as a
     * different account and refuses the reconnect. The repair is disconnect-and-connect, which for
     * Gmail also re-roots every path — which is the honest answer, because the old root named a
     * mailbox address that no longer exists.
     */
    providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
      const email = (await new GmailApi(session, endpoints).profile()).emailAddress;
      if (email === undefined || email.trim().length === 0) throw new GmailAccountUnidentifiable();
      // `credentialOwner: null` — a Google credential **is** the mailbox, so there is no principal
      // below the account for a reconnect guard to compare.
      return { account: email.trim().toLowerCase(), credentialOwner: null, accountName: null };
    },

    /**
     * **A flat label picker — one level, one `labels.list`, every node a root**.
     *
     * Not symmetry with Drive. Gmail's quota is the binding constraint on this whole Source, so
     * narrowing is the only lever a user has that makes it affordable — the case for a picker is
     * *stronger* here than it was for Drive, even though mail is not a tree.
     *
     * `browse` is handed a session and not the Connection's config, so it cannot say whether a node
     * is selected; `selected` and `selected_via_ancestor` are the route's overlay, and the second is
     * always `false` because a label has no parent to inherit from. `selection.ts` holds what is and
     * is not offered, and the sharp half of that: `UNREAD`, `STARRED` and `IMPORTANT` are refused
     * because **a selection names which mail, not its state** — a Vault scoped to `STARRED` would
     * gain and lose files as a by-product of reading mail, and every loss is a deletion at the next
     * complete read.
     */
    selection: {
      browse: (session: SourceSession, nodeId: string | null, pageToken: string | undefined): Promise<BrowsePage> =>
        browseGmailLabels(new GmailApi(session, endpoints), nodeId, pageToken),
    },

    /**
     * **A five-minute floor, no multiple**. Gmail's
     * gate is its quiescence token, which is cheaper than a clock — one `users.getProfile` answers
     * *nothing has changed* precisely and one pulse sooner than any floor could — so this number is
     * not buying request volume. After the fourteenth slot moved to the fan-out a floorless Connection
     * is a job every pulse, and the floor is what buys back that **queue slot**. Five is the smallest
     * number that stops it while keeping mail the fastest Source on the board, and it is Telegram's
     * figure (`telegram.ts`), so it is not a new precedent.
     */
    minReadInterval: { floorMs: 300_000, passMultiple: 0 },
    longReads: false,
    experimental: false,
  });
}

/**
 * Thrown when `users.getProfile` answers without an `emailAddress` — which no documented Gmail
 * response does, and which must not be allowed to become an empty `provider_account_id`.
 *
 * It costs more here than it does for Drive. An empty identity would make
 * `(vault_id. provider_account_id)` match *every* other broken Gmail Connection. so an empty one would put two mailboxes' files at one prefix and let a shared thread
 * id trip `manifest_files_vault_id_path_key`.
 */
export class GmailAccountUnidentifiable extends Error {
  constructor() {
    super(
      "Gmail's users.getProfile returned no email address — a Connection cannot be identified, an empty identity " +
        "would make the same-account check match every other unidentified Connection, and a Gmail Vault path is " +
        "rooted at the mailbox address",
    );
    this.name = "GmailAccountUnidentifiable";
  }
}

/** The registered plugin. `SourceCatalog` holds the only `register` call for it. */
export const gmailSource = defineGmailSource();
