import { googleCalendarInstructions } from "./instructions.js";
import { type BrowsePage, type ProviderAccount, type SourcePlugin, defineSourcePlugin } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import {
  CalendarApi,
  type CalendarEndpoints,
  GOOGLE_CALENDAR_ENDPOINTS,
  everyCalendarListEntry,
  primaryCalendarIdOf,
} from "./calendar-api.js";
import { GOOGLE_CALENDAR_SOURCE_TYPE, calendarConfigSchema } from "./config.js";
import { classifyCalendarError } from "./errors.js";
import { calendarExtractor } from "./extractor.js";
import { normalizeCalendarEntity } from "./normalizer.js";
import type { CalendarSeriesRaw } from "./raw.js";
import { browseCalendars } from "./selection.js";
import { calendarOperations } from "./operations.js";

/**
 * **Google Calendar's ingestion reader: thirteen slots**. Direct operations live in `operations.ts`.
 *
 * The one that read all seven *against each other* and found twelve
 * contradictions, two of them defects if built as written. What each slot **is** lives in the module
 * beside it; what is written here is the declaration and the reason it takes that value.
 *
 * ## What a Calendar Connection copies, and at what granularity
 *
 * **Every calendar in the person's `calendarList`** — theirs, the ones shared with them, the ones they
 * subscribed to — minus the ones a present entry says are `freeBusyReader` [`corpus.ts`], with a
 * calendar picker as the only narrowing. One markdown file per **series**: a weekly standup is one
 * file that carries its rule and its deviations, not one file per occurrence.
 * There is **no time bound**.
 *
 * ## What is structurally different from Drive and Gmail, and it is one thing
 *
 * **This is the first registered Source that declares `alwaysFull`.** It stores no cursor, sends no
 * `syncToken`, has no census and therefore no version — `manifest_files.source_version` is never
 * written for it and change detection is `path ∨ content_hash` alone. Two consequences
 * reach outside this directory and both are recorded rather than assumed: `connections-view.ts` answers
 * `sync_mode_reason: "not_supported"` for it, of which Calendar is the **first** registered producer;
 * and the renderer's purity law has no backstop, so a non-deterministic byte would re-page every Device
 * every pulse for ever with nothing able to notice [`normalizer.ts`, `paths.ts`].
 *
 * ## ⚠ One product ceiling, stated here so it never becomes a promise
 *
 * Calendar's project-wide **1 000 000 requests a day cannot be raised** — Google's own documentation
 * says so in as many words — and a continuously warm Connection spends ~9 600 of them. That is
 * ≈50–100 warm Calendar Connections for the whole product, and it is arithmetic rather than opinion.
 * Nothing in `display.blurb`, in the catalog row or on the dashboard may imply that a Calendar
 * Connection refreshes on a schedule.
 *
 * ## Two debts against a live account, undischarged and named here on purpose
 *
 * This is the file somebody opens when the bug report arrives:
 *
 * 1. **Whether `events.list` succeeds on a calendar that is accessible but de-listed.** `corpus.ts`
 *    calls it either way — *absence never suppresses a call* — because an intersection would turn the
 *    absent entry into an empty corpus that nothing reports. What Google actually answers is
 *    undocumented, and the answer decides whether row 17's `fatal` or a `200` is the ordinary case.
 * 2. **Whether a page of 250 whole `Event` resources can reach the transport's 32 MiB ceiling.** At
 *    ~130 KiB an event it can, and the read then fails *permanently* because the page is the same size
 *    on every pulse. The repair is a smaller `maxResults` in `calendar-api.ts`, never a classifier
 *    change.
 */

// Re-exported so everything about this Source is reachable from the file that names it, exactly as
// `google-drive.ts` and `gmail.ts` do — a caller outside this directory never has to know which
// module a constant happens to live in.
export { GOOGLE_CALENDAR_ENDPOINTS } from "./calendar-api.js";
export { GOOGLE_CALENDAR_SOURCE_TYPE, calendarConfigSchema } from "./config.js";

/**
 * **The Calendar API's shared numbers, conservatively priced for direct PATCH**.
 *
 * - **`quota: "google-calendar"`** — the bucket half of the key is the **API**, not the vendor
 *   (`request-budget.ts`), because Google meters per API. ⚠ The host is `www.googleapis.com`, **shared
 *   with Drive**, and the two still never meet: the bucket key is `(quota, providerAccountId)`
 *   [`budgeted-transport.ts`, `source-runtime.ts`], so a Calendar throttle cannot pause a Drive crawl
 *   on the same Google account. One line worth knowing before somebody counts sockets: the
 *   **concurrency semaphore uses that same key *scheme*, not that same key** — `(quota,
 *   providerAccountId)` again, and `quota` is the API, so Drive, Gmail and Calendar on one account are
 *   **three** keys, not one. Drive and Calendar therefore run 4 + 4 calls at `www.googleapis.com` at
 *   once. That is correct — Google meters the two APIs separately — and it will look wrong to whoever
 *   is counting connections to a host.
 * - **`refillPerMinute: 600`** — the documented per-user-per-minute ceiling, counted in **whole
 *   requests**. The project's 10 000/min and its un-raisable 1 000 000/day are **not** expressible here
 *   and are deliberately not approximated: this bucket's key is one account, and the ceiling that is
 *   not is E2's, above.
 * - **`costPerCall: 3`** — direct events.patch (including RSVP) costs three quota units.
 *   The existing budget selects by URL, not method, so all Calendar calls share this conservative
 *   price rather than undercharge PATCH. Account identity, bucket/semaphore and lane ordering stay
 *   the same; reads now spend this ceiling too. No method-aware runtime stack is introduced.
 * - **`capacity: 40`** — four seconds of refill, under the one rule every declaration in this build is
 *   written to: *capacity is roughly four seconds of refill, floored at ten calls*. It
 *   is exactly `ceil(600/15)`, which is the number `SourceRegistry`'s own refusal message prints.
 *
 * All five teeth re-run rather than trusted, because a budget that boots is not the same as a budget
 * that is right: `quota` non-empty ✅; `costPerCall (3) ≤ capacity (40)` ✅; `capacity ≥
 * PROVIDER_CONCURRENCY × costPerCall = 12` ✅; **`capacity × 4 = 160 ≤ refillPerMinute = 600` ✅**; and
 * budget ↔ `apiHosts` agreement in both directions, one host ✅.
 *
 * A whole minute's allowance, spendable instantly. gives `2 400 > 600`
 * and **fails the boot**. That refusal exists because `#refill` seeds a
 * missing bucket at exactly `capacity` on every process start, so a minute's allowance declared here
 * would reproduce the prototype's burst-then-wall **by construction**.
 */
const CALENDAR_BUDGET = { quota: "google-calendar", capacity: 40, refillPerMinute: 600, costPerCall: 3 } as const;

/**
 * **The plugin, built against a set of endpoints.**
 *
 * *a branch that
 * has never executed is not built*. An Extractor nailed to `www.googleapis.com` cannot be driven by
 * anything short of a live account, so the walk, the buffer-then-emit grouping, the per-session
 * listing memo and the addressed read would all ship unexercised.
 *
 * `apiHosts` and the `budget` key are **derived from the same value**, so the transport's allowlist,
 * the quota bucket and the URLs `CalendarApi` builds cannot be pointed at two places; `SourceRegistry`
 * then holds the two lists against each other in both directions at boot.
 */
export function defineGoogleCalendarSource(
  endpoints: CalendarEndpoints = GOOGLE_CALENDAR_ENDPOINTS,
): SourcePlugin<typeof calendarConfigSchema, CalendarSeriesRaw> {
  const calendarHost = new URL(endpoints.calendarApiBaseUrl).host;

  return defineSourcePlugin({
    /**
     * `manifest_files.source_type`, and the key `SourceRegistry` is keyed on. It is **never** the
     * path's first segment — `paths.ts` declares `GOOGLE_CALENDAR_CORPUS_SEGMENT` separately and says
     * why, though the two strings coincide today exactly as Gmail's do.
     */
    sourceType: GOOGLE_CALENDAR_SOURCE_TYPE,

    /**
     * **The words a person reads before they connect this**.
     *
     * `name` is the provider's own name for itself: Google *does* call this Google Calendar, which is
     * why the name carries the vendor here and does not for Gmail.
     *
     * The blurb says **what lands and at what granularity**, which is Gmail's rule. Calendar's
     * granularity is a *series* — not a word a person uses — so the blurb says it in plain language
     * instead: **a repeating event is one file**. That sentence is also the only place in the product
     * where ruling 3's knowingly accepted cost is visible before somebody connects.
     *
     * Checked against `test/catalog-blurbs.test.ts`: no banned word, no digit, no `!`, no internal
     * state string. Overturnable by reading.
     *
     * *Rejected: "Your Google Calendar, saved as text files"* — names the provider rather than what
     * lands, and hides the granularity ruling 3 paid for.
     * *Rejected: "Your meetings…"* — a `focusTime`, an `outOfOffice` and a birthday are not meetings,
     * and ruling 2 puts the calendars that hold them in the corpus by default.
     */
    display: {
      name: "Google Calendar",
      blurb: "Your Google Calendar events, saved as text files — a repeating event is one file.",
      // The account is the Google account's email address, readable by the person whose it is.
      accountReadable: true,
    },

    /**
     * `calendar.events.readonly` **cannot list calendars**, so the two reachable minima are
     * `calendar.readonly` alone or `calendar.events.readonly` **+** `calendar.calendarlist.readonly`.
     * The narrow pair is refused, and the reason is the failure mode of the rejected option rather
     * than a preference:
     *
     * **The pair is precisely the granular-consent trigger** — Google renders it as two tick-boxes. A
     * person who unticks `calendar.calendarlist.readonly` does not get a half-blind Connection:
     * `oauth-flow.service.ts` compares `requestedScopes` against `grantedScopes` **before** the
     * credential is attached and refuses the callback with `insufficient_scopes`. So the failure mode
     * is *a connect that fails for a reason the person cannot see* — they believe they granted calendar
     * access, because they did — and it fails again every time they retry the same way, and **there is
     * no repair we can offer, because the refusal happens before we hold anything to explain it with**.
     * A single scope has no half-grant: unticking it is an outright denial, which is self-explanatory
     * and is a decision the person meant.
     *
     * Three secondary facts, each checked rather than assumed:
     *
     * - **Verification is identical.** Google's own worked example of a *sensitive* scope is *"reading
     *   events stored in Google Calendar"*, and no Calendar scope is on the restricted list — so both
     *   options are one sensitive scope-family on the same Cloud project and the narrow pair buys
     *   **no** assessment relief. This is the argument that decided `gmail.readonly` over
     *   `gmail.metadata`, landing the same way.
     * - **`isReadOnlyGrant` is true either way** — `calendar.readonly` tokenises to `calendar.readonly`,
     *   which ends `.readonly` [`auth-kind.ts`]. The consent screen's read-only claim is served from
     *   this declaration and is honest.
     * - **Nothing in this build depends on the extra authority.** `calendarList.list` is granted by
     *   both options and `calendars.get` is called nowhere, so the corpus and `providerAccount` are
     *   independent of the choice. That is the honest form of the least-privilege objection: **we ask
     *   for more than we use, and we ask for it once instead of twice.**
     *
     * *Rejected: `calendar.events.readonly` alone* — ruling 2's corpus is unreachable, and it is the
     * default that ships when nobody owns this decision.
     * *Rejected: adding `openid`/`email`* — `providerAccount` reads the primary calendar's own id, so
     * the identity costs no extra surface.
     *
     * `oauthClient` key `"google"` — one Source client serves all three Google Sources, because
     * verification **and** revocation are scoped to the Cloud *project*. Adding this Source
     * re-opens that project's verification posture rather than standing beside it, which is a console
     * cost and not a code one.
     *
     * ⚠⚠ **No `revocationEndpoint`, and the absence is the declaration**. Google's revocation removes *every* scope previously granted to the project for
     * that account, so revoking on a Calendar disconnect would destroy the same Account's Drive and
     * Gmail Connections in the same call. `permissionsUrl` is the other half of that honesty: *we* do
     * not revoke, so the disconnect confirmation must say where **they** can, and the two fields answer
     * one question between them. `test/auth-kind-declarations.test.ts` is registry-driven and fails for
     * any Google Source that declares neither.
     */
    authKind: {
      kind: "oauth2-refresh",
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      scopes: ["https://www.googleapis.com/auth/calendar.readonly"],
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
      apiHosts: [calendarHost],
    },

    /**
     * One field, named `selection` so `#assertSelectionHasSomewhereToLive` passes, `string[]` so
     * `selectionIdsOf` reads it, and `.default([])` so a `PUT` of `{}` is a well-formed *everything*
     * [`config.ts` argues each clause]. The two refusals worth repeating here: a time bound is
     * invisible to the widening detector, and an `eventTypes` narrowing would make **the query decide
     * membership**.
     */
    configSchema: calendarConfigSchema,
    extractor: calendarExtractor(endpoints),
    instructions: googleCalendarInstructions,
    normalizer: normalizeCalendarEntity,
    operations: calendarOperations(endpoints),

    /**
     * ⚠⚠ **`alwaysFull`, and it is the first *registered* producer of this arm**. `fixtureAlwaysFullSource` has held the path open, deliberately unregistered,
     * since wave 4 of the Gmail stage; it is no longer the only cover.
     *
     * ## Why not a census, and why not a cursor
     *
     * The census law's test is *can this Source list its corpus far more cheaply than it can render
     * it* — and for Calendar the listing **is** the content: `events.list` returns whole `Event`
     * resources, so a census would pay the entire corpus to build the version column and then pay
     * nothing extra to render it. A census here is a full read with bookkeeping attached.
     *
     * The cursor is refused on the sharper ground: `syncToken` is never sent, so
     * `connections.cursor` stays `NULL` for the life of every Calendar Connection. **A change to `singleEvents` must invalidate
     * the cursor**, and Google tolerates that flip in total silence while returning the same events
     * under different `id`s. A token that does not remember the parameters it was minted under is a
     * token whose replay re-identifies the corpus.
     *
     * ## What a read spends, in the units a person feels
     *
     * **`1 + one page per selected calendar`**. A person with
     * eight calendars and a few thousand events pays ~9 requests of the 600 a minute they are allowed,
     * every pulse, and pays them again on the next one. A 100 000-event account is ~400 requests and
     * ~40 seconds of paced walking — affordable, and the honest consequence of having no resumption
     * below a cursor that does not exist.
     *
     * ## The two consequences the declaration carries, neither of them chosen here
     *
     * **The deletion permit is earned on every read**, so deletion
     * latency is the pulse interval and the same sentence covers a cancelled event, a narrowed
     * selection, a calendar the person removed from their list and a share that was withdrawn.
     *
     * ⚠ And the mirror: **a walk that throws deletes nothing**. The runtime's `answeredSinceThrowing`
     * is `false`, the ending is `truncated`, coverage answers `incremental` and reconciliation is
     * refused the permit. That is the structural reason `extractor.ts` throws rather than returning
     * short on an abort — a `return` over a *prefix* of the corpus would earn the permit and remove
     * every event the walk had not reached.
     */
    enumeration: { kind: "alwaysFull" },

    /**
     * **`byObject`**, so a Device's Buffer miss escalates to one series rather than to a whole
     * Connection.
     *
     * ⚠ **The addressed read re-lists the one calendar with the identical call and the identical
     * composition**, which looks redundant and is the whole point: written the obvious way —
     * `events.get` plus `events.instances` — it would compose the object from a *different resource
     * set*, and under `alwaysFull` the compared column is `content_hash`, so the file would flap on
     * every alternation between a prepare and a pulse, for ever, with no version to even record the
     * disagreement [`extractor.ts`'s `one`].
     */
    prepare: "byObject",

    /**
     * Twenty-two rows and an ordered branch list, plus a twenty-third that no ticket named:
     * `CalendarSeriesGone` → `itemGone`, raised only by `fetchObject` after a **successful** listing. Three things in that table are measured rather than inferred, off the wire:
     * the cursor-failure ladder has **four** rungs and two of them are `400`s; the quota `403` carries
     * `errors[0].reason` and a differently-spelled second reason in `details[]` that is deliberately
     * ignored; and there is **no `429` and no `Retry-After` at all** on this path across 580 throttles.
     */
    errorClassifier: classifyCalendarError,
    budget: { [calendarHost]: CALENDAR_BUDGET },

    /**
     * **The primary calendar's own id, trimmed and lowercased** — which at Google *is* the account
     * address.
     *
     * Chosen over `calendars.get("primary")` for two reasons: it is the same `calendarList.list` the
     * read already makes, so this slot and the read share an endpoint and a price (Gmail's own reason);
     * and it is granted by **both** scope options weighed above, so the Connection's identity does not
     * depend on the scope decision.
     *
     * Reached through the `SourceSession` the connect flow builds exactly as `SourceRuntime` does, so
     * the tenth slot gets the same authorized, host-restricted, budgeted transport an Extractor gets
     * and no more.
     *
     * **Accepted cost, recorded so nobody debugs it as a fault**: a Workspace email rename reads as a
     * different account and refuses the reconnect. The repair is disconnect-and-connect, which for
     * Calendar also re-roots every path — the honest answer, because the old root named an address that
     * no longer exists.
     */
    providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
      const primary = primaryCalendarIdOf(await everyCalendarListEntry(new CalendarApi(session, endpoints)));
      if (primary === undefined) throw new CalendarAccountUnidentifiable();
      // `credentialOwner: null` — a Google credential **is** the account, so there is no principal
      // below it for a reconnect guard to compare.
      return { account: primary, credentialOwner: null, accountName: null };
    },

    /**
     * **A flat calendar picker — one level, one `calendarList.list`, every node a root**. `selection.ts` holds what is and is not offered, and the sharp half of it:
     *
     * ⚠ **A `freeBusyReader` calendar is not offered.** Offering a choice the read then refuses is the
     * *screen inviting a choice we do not honour* failure `gmail/selection.ts` names, and it would put
     * an id into `selection` that `corpus.ts` then drops silently for ever.
     *
     * `browse` is handed a session and not the Connection's config, so it cannot say whether a node is
     * selected; `selected` and `selected_via_ancestor` are the route's overlay, and the second is
     * always `false` because a calendar has no parent to inherit from.
     */
    selection: {
      browse: (session: SourceSession, nodeId: string | null, pageToken: string | undefined): Promise<BrowsePage> =>
        browseCalendars(new CalendarApi(session, endpoints), nodeId, pageToken),
    },

    /**
     * **A flat fifteen minutes, with a ×2 multiple**  — the number the Google effort left owed. `passMultiple` is
     * `2` and not `0` because `alwaysFull` (above) makes **every** pass expensive: the whole ~5 000-
     * object corpus is re-read on every completed pass and the cost never decays, which is exactly
     * the shape a multiple exists for. With `floorMs = 900_000` the multiple only binds once a pass
     * exceeds 7.5 minutes — large calendars only, and invisible otherwise.
     */
    minReadInterval: { floorMs: 900_000, passMultiple: 2 },
    longReads: false,
    experimental: false,
  });
}

/**
 * Thrown when `calendarList.list` answers with no entry marked `primary`, or with a blank id for it —
 * which no documented Calendar response does, and which must not be allowed to become an empty
 * `provider_account_id`.
 *
 * `GmailAccountUnidentifiable`'s argument verbatim, because it costs exactly the same here. An empty
 * identity would make `(vault_id. provider_account_id)` match *every* other broken
 * Calendar Connection. so an empty one would put two accounts' files at one prefix and let a
 * calendar shared into both trip `manifest_files_vault_id_path_key`.
 *
 * ⚠ **Distinct from `CalendarAccountUnknown`** (`extractor.ts`), which is the *other* failure: a read
 * whose `ExtractorContext.providerAccountId` is `undefined`. This one is *the provider would not tell
 * us who this is*; that one is *the Connection has not been told yet*. Two failures, two names, both
 * required.
 */
export class CalendarAccountUnidentifiable extends Error {
  constructor() {
    super(
      "Google Calendar's calendarList.list returned no primary calendar — a Connection cannot be identified, an " +
        "empty identity would make the same-account check match every other unidentified Connection, and a Calendar " +
        "Vault path is rooted at the account address",
    );
    this.name = "CalendarAccountUnidentifiable";
  }
}

/** The registered plugin. `SourceCatalog` holds the only `register` call for it. */
export const googleCalendarSource = defineGoogleCalendarSource();
