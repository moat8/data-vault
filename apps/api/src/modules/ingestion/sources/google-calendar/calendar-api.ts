import type { SourceSession } from "../../source-session.js";
import { ResponseTooLarge } from "../../transport.js";

/**
 * **Every call this Source's ingestion reader makes, in one file, and none holds a credential**.
 *
 * It is a thin wrapper over `session.http()` and nothing more: no retry (the runtime's), no budget
 * (the transport's), no error interpretation (`errors.ts`'s). What it *does* own is **the shape of a
 * Calendar request**. every query parameter written out rather than inherited. *the behaviour is a decision in the code
 * rather than a default that could change under us.*.
 *
 * ## Two ingestion calls, and the list is closed
 *
 * `calendarList.list` and `events.list`. That is the whole ingestion surface; direct Platform reads
 * live in `operations.ts`. The reader's absences
 * are decisions rather than gaps:
 *
 * - ⚠⚠ **`events.get` and `events.instances` are never called by ingestion**. `fetchObject`
 *   re-lists the **one** calendar named in `<calendarId>~<masterEventId>` with the identical call and
 *   the identical composition, so the addressed render and the full render are byte-identical *by
 *   construction* rather than by discipline. Written the other way they compose from a **different
 *   resource set** — expanded occurrences rather than master + exception resources — and under
 *   `alwaysFull` the compared column is `content_hash`, so the file would flap on every alternation
 *   between a prepare and a pulse, for ever, with no version to even record the disagreement. And
 *   `events.instances` on an endless series is **unbounded** without a time window, which is ruling
 *   3 leg 1 arriving through the addressed door. `errors.ts`'s scope table places both anyway, and
 *   says why a later reader must not delete them.
 * - ⚠ **`calendars.get` is never called**. A
 *   pre-check that a calendar still exists is *a call somebody can forget, reorder or cache*; the
 *   read simply calls `events.list` on every selected id and lets `errors.ts` row 17 place the
 *   `404`. It is also the one call the narrow scope pair would not have granted, so not making it
 *   keeps the read independent of §1.3's scope decision.
 * - ⚠ **`syncToken` is never sent by ingestion**. This Source declares `alwaysFull`,
 *   `connections.cursor` stays `NULL`, and there is no code path from which a token could be
 *   replayed. `nextSyncToken` is transcribed on both page types below **and read by nobody** — see
 *   {@link CalendarEventsPage.nextSyncToken}.
 *
 * ## One host, one bucket, and one base URL that is a parameter
 *
 * Every call is `https://www.googleapis.com/calendar/v3/…`, so `budget` is one entry. The host is
 * **shared with Drive** and the bucket key is `(quota, providerAccountId)`, so the two never meet. The base URL is a parameter rather than a constant for the reason
 * `drive-api.ts` states plainly: an Extractor that can only talk to `www.googleapis.com` cannot be
 * driven by a test, and a Source whose read path has never executed is the thing this build refuses
 * to ship. `google-calendar.ts` derives `apiHosts` and the budget key from this same value, so the
 * transport's allowlist and the quota bucket cannot be pointed at two places.
 */

export interface CalendarEndpoints {
  /** Calendar v3, up to but not including `/users` and `/calendars`. */
  readonly calendarApiBaseUrl: string;
}

/** The real one. `google-calendar.ts` derives `apiHosts` and the budget map from this same value. */
export const GOOGLE_CALENDAR_ENDPOINTS: CalendarEndpoints = {
  calendarApiBaseUrl: "https://www.googleapis.com/calendar/v3",
};

/**
 * ⚠⚠ **`events.list`'s page size, and it may never be raised to 2 500 to save requests**.
 *
 * Google's maximum here is 2 500 and its default is 250. The maximum is refused because
 * `events.list` returns **whole `Event` resources**: a 2 500-event page needs only ~13 KiB an event
 * to reach the transport's 32 MiB ceiling, which makes Calendar the first Source in this build whose
 * `ResponseTooLarge` trigger is a *listing* — the case `source-registry.ts`'s own hand-written
 * objection names, whose stated fix is *a bounded listing*. **This constant is that bounded
 * listing.**
 *
 * ⚠ The residual, stated so nobody classifies it away: at 250 a page can still exceed 32 MiB if
 * events average over ~130 KiB — one event with thousands of attendees. The read then fails
 * permanently, because the page is the same size on every pulse, and **the repair is a smaller
 * number here, not a classifier change**.
 *
 * The value is stated explicitly even though it equals Google's own default, because a default is
 * not a decision: see this file's header.
 */
const MAX_EVENTS_PAGE_SIZE = 250;

/**
 * `calendarList.list`'s **documented maximum**, whose default is 100 — a different number from
 * {@link MAX_EVENTS_PAGE_SIZE} arrived at for a different reason, which is why it is a second
 * constant.
 *
 * There is no size hazard here: a `CalendarListEntry` is a few hundred bytes and no account has
 * 250 000 calendars. It is the maximum for the ordinary reason — one page for every real account.
 */
const MAX_CALENDAR_LIST_PAGE_SIZE = 250;

/**
 * ⚠ **How many pages of `calendarList.list` the drain will take, and it is a loop guard rather than
 * a policy** — `drive-api.ts`'s `MAX_DRIVES_PAGES`, one provider over.
 *
 * Twenty pages at 250 is **5 000 calendars** for one account, far above any subscription list a
 * person has and far below a number worth paginating a UI for. The guard exists because this drain
 * is reached by **every read** and by the browse route: a `nextPageToken` that never stopped
 * arriving would spend a Vault's Calendar budget in a loop, against a project-wide daily ceiling
 * that cannot be raised.
 */
export const MAX_CALENDAR_LIST_PAGES = 20;

/**
 * ⚠⚠ **How many pages of one calendar's `events.list` either drain will take** — the guard
 * {@link MAX_CALENDAR_LIST_PAGES} has had since it was written, on the loop that actually spends the
 * budget.
 *
 * A thousand pages at 250 is **250 000 events on one calendar**: 56× the largest corpus ever measured
 * (4 424 events in 18 pages,) and a
 * thousandth of the project-wide daily ceiling that **cannot be raised**. The hazard is not a large
 * calendar; it is a `nextPageToken` that never stops arriving. Unguarded, this loop is the one place
 * in the plugin that can spend 600 requests a minute for ever against a ceiling nobody can lift,
 * while the Vault silently never updates — every request `200`, every classifier arm quiet, and no
 * read ever completing.
 *
 * ⚠ It also bounds `#buffered`.
 */
export const MAX_EVENTS_PAGES = 1000;

// Google Calendar wire shapes

/**
 * One entry of `calendarList.list` — *"the calendars a user has added to their list"*, which is a
 * **different set** from *"all existing calendars"*. That distinction is the whole of
 * `corpus.ts`'s no-intersection rule.
 *
 * ⚠ Every field but `id` is optional because a body that omits one is a body we must still answer
 * for. `accessRole` is documented as always present; `corpus.ts` says what an absent one means and
 * why the answer is *readable*.
 */
export interface CalendarListEntry {
  readonly id: string;
  readonly summary?: string;
  /** The person's own rename of a calendar somebody else owns; it wins over `summary`. */
  readonly summaryOverride?: string;
  /** The one entry whose `id` **is** the account address. */
  readonly primary?: boolean;
  /** `owner`, `writer`, `reader`, `freeBusyReader` — a documented closed enum [`corpus.ts`]. */
  readonly accessRole?: string;
  /** Returned only under `showDeleted=true`, which this Source never sends. */
  readonly deleted?: boolean;
  /** Display state, and **never** consulted: a selection names which data, not how it is shown. */
  readonly hidden?: boolean;
  /** Display state, likewise never consulted. */
  readonly selected?: boolean;
  readonly timeZone?: string;
}

export interface CalendarListPage {
  readonly items?: readonly CalendarListEntry[];
  readonly nextPageToken?: string;
  /** Present on the final page only, and **read by nobody** — see {@link CalendarEventsPage.nextSyncToken}. */
  readonly nextSyncToken?: string;
}

/**
 * **When something happens, in Google's own two shapes**.
 *
 * Exactly one of `date` and `dateTime` arrives. `raw.ts`'s `CalendarWhen` is the union that makes
 * that a type rather than a convention, and the prototype's worst rendering defect — reading
 * `start_date` and never `start_datetime`, so *a timed event's file did not say when the event was*
 * — lived in the gap between these two fields.
 */
export interface EventDateTime {
  /** All-day: a bare `yyyy-mm-dd`, and **exclusive** on the `end`. */
  readonly date?: string;
  /** Timed: RFC 3339 with an offset, e.g. `2026-08-12T22:00:00+03:00`. */
  readonly dateTime?: string;
  readonly timeZone?: string;
}

/** A person as Calendar names one. `self` is a fact about *us* and is not carried into the file. */
export interface EventPerson {
  readonly email?: string;
  readonly displayName?: string;
  readonly self?: boolean;
}

export interface EventAttendee extends EventPerson {
  /** Google's own string — `needsAction`, `declined`, `tentative`, `accepted` — never translated. */
  readonly responseStatus?: string;
  readonly organizer?: boolean;
  readonly optional?: boolean;
  readonly resource?: boolean;
}

/**
 * One way into a conference.
 *
 * ⚠⚠ **The four secret fields are typed `unknown` on purpose, and that is the structural half of
 * ruling 5's amendment**. They are declared because their **presence** is what
 * `CalendarConferencingRaw.secretsOmitted` reports — a notice on every file would make *"a secret was
 * withheld"* and *"there was no secret"* indistinguishable — and they are typed `unknown` so that no
 * expression anywhere in this plugin can assign one to a `string`. The omission is therefore not a
 * discipline the Normalizer keeps: it is a compile error. {@link conferenceSecretsPresent} is the
 * only reader, and it reads them as *present or not*.
 */
export interface ConferenceEntryPoint {
  readonly entryPointType?: string;
  readonly uri?: string;
  readonly label?: string;
  /** Kept: the `abc-defg-hij` **inside** the join URI, not a credential rendered as a field. */
  readonly meetingCode?: string;
  readonly pin?: unknown;
  readonly accessCode?: unknown;
  readonly passcode?: unknown;
  readonly password?: unknown;
}

export interface ConferenceData {
  readonly conferenceId?: string;
  readonly conferenceSolution?: {
    readonly name?: string;
    /** A display asset, omitted from the file and named so the omission is not silent. */
    readonly iconUri?: string;
    readonly key?: { readonly type?: string };
  };
  readonly entryPoints?: readonly ConferenceEntryPoint[];
  readonly notes?: string;
  /** A server-generated integrity token, not a fact about the meeting. Omitted. */
  readonly signature?: string;
}

/**
 * One attachment: **named and linked, never fetched**. `fileId` is a *Drive* file id —
 * following it is a different API, host, quota and scope, and *"the Calendar API simply has nothing
 * to follow it with"*.
 */
export interface EventAttachment {
  readonly fileId?: string;
  readonly fileUrl?: string;
  readonly title?: string;
  readonly mimeType?: string;
  readonly iconLink?: string;
}

/**
 * **The `Event` resource, as `events.list` returns it** — every field the captures showed, including
 * the ones this corpus does not render, because `raw.ts` is what decides which of them reach a file
 * and a type that hid the rest would make that decision unreviewable.
 *
 * ⚠ **Every field but `id` is optional, and that is the live shape rather than defensiveness.** A
 * details-hidden event arrives with **ten** fields and no `summary`, `description`, `location`,
 * `creator`, `organizer`, `created`, `conferenceData` or `eventType` at all — *Google strips by
 * omission, not by substitution*, with no `"Busy"` placeholder, no empty string and no `null`
 * . And a **cancelled exception** is documented to carry only `id`,
 * `recurringEventId` and `originalStartTime`, however generously the live API currently answers
 * [`calendar-api-facts.md` §4, and the captures' 18-field observation].
 */
export interface CalendarEvent {
  readonly id: string;
  readonly etag?: string;
  /** `confirmed`, `tentative`, `cancelled` — the last is what makes a fragment a *hole*. */
  readonly status?: string;
  readonly htmlLink?: string;
  readonly created?: string;
  /**
   * ⚠ **Transcribed and deliberately not carried into `raw.ts`.** It moves on a `colorId` change, a
   * reminder edit or a `sequence` bump — none of which this corpus renders — so carrying it would
   * convert invisible edits into a re-download on every Device. Gmail deleted
   * `moat8_updated_at_source` for exactly this.
   */
  readonly updated?: string;
  readonly summary?: string;
  readonly description?: string;
  readonly location?: string;
  /** Present **only when it is not the default**. */
  readonly visibility?: string;
  readonly transparency?: string;
  readonly eventType?: string;
  readonly creator?: EventPerson;
  readonly organizer?: EventPerson;
  readonly start?: EventDateTime;
  readonly end?: EventDateTime;
  /** `true` means `end` is present **and meaningless**. */
  readonly endTimeUnspecified?: boolean;
  /** Raw RFC 5545 lines, Google's own spelling — it supplied `WKST=MO` unasked [captures, incidental]. */
  readonly recurrence?: readonly string[];
  /**
   * ⚠⚠ **The field that decides which object a resource belongs to.** Present on every exception,
   * absent on a master and on a series of one — `raw.ts`'s `seriesIdOf` is the only reader, through
   * `calendarSeriesIdentity`, because Google *hands* us fragment ids and a fragment id reaching
   * `manifest_files.source_object_id` **empties the Connection with nothing saying so**.
   */
  readonly recurringEventId?: string;
  /** The occurrence this exception replaces. Guaranteed on a cancelled exception [facts §4]. */
  readonly originalStartTime?: EventDateTime;
  readonly iCalUID?: string;
  /** Provider bookkeeping; transcribed, not rendered. */
  readonly sequence?: number;
  readonly attendees?: readonly EventAttendee[];
  /** A truth-flag on the rendering itself: the attendee list we were given is not the list. */
  readonly attendeesOmitted?: boolean;
  readonly guestsCanSeeOtherGuests?: boolean;
  readonly hangoutLink?: string;
  readonly conferenceData?: ConferenceData;
  readonly attachments?: readonly EventAttachment[];
}

export interface CalendarEventsPage {
  readonly items?: readonly CalendarEvent[];
  readonly nextPageToken?: string;
  /**
   * ⚠ **Present on the final page only, and read by nobody in this build**.
   *
   * Transcribed rather than omitted so that a later reader finds the refusal instead of concluding
   * the field does not exist. Recording it would make `connections.cursor` non-null, which is the
   * one thing `alwaysFull` promises it never is — and the capture that matters most before anybody
   * changes that is §3's: **a change to `singleEvents` must invalidate the cursor**, because Google
   * tolerates the change in total silence while the two arms return the same events under different
   * `id`s.
   */
  readonly nextSyncToken?: string;
}

export class CalendarApi {
  readonly #session: SourceSession;
  readonly #endpoints: CalendarEndpoints;

  constructor(session: SourceSession, endpoints: CalendarEndpoints) {
    this.#session = session;
    this.#endpoints = endpoints;
  }

  /**
   * **One page of `calendarList.list`** — the call that expands an empty selection, applies
   * `corpus.ts`'s `freeBusyReader` rule, supplies `moat8_calendar`, and answers the
   * `providerAccount` slot. Four jobs, one endpoint, one price.
   *
   * ⚠ **`showHidden=true` is written out, and inheriting the default would narrow the corpus by a
   * display preference**. Google's default is `false`, so a person who tidied a
   * calendar out of their sidebar would silently have its files deleted from every Device at the
   * next pulse — a UI click turned into a deletion on somebody's disk, in the direction ruling 2
   * forbids.
   *
   * ⚠ **`showDeleted=false` is written out too**, and it is the parameter that keeps tombstones out
   * of the listing that decides membership. The
   * `freeBusyReader` exclusion is `corpus.ts`'s to apply on a **present entry**, and expressing it
   * as a query parameter would make an absent entry and an excluded one indistinguishable. `showOwnOrganizationOnly` is omitted for
   * the same reason 16's law gives: the query must not decide membership.
   */
  listCalendars(pageToken: string | undefined): Promise<CalendarListPage> {
    return this.#getJson(
      `${this.#endpoints.calendarApiBaseUrl}/users/me/calendarList`,
      {
        showHidden: "true",
        showDeleted: "false",
        maxResults: String(MAX_CALENDAR_LIST_PAGE_SIZE),
        ...(pageToken === undefined ? {} : { pageToken }),
      },
      "this account's calendar list",
    );
  }

  /**
   * **One page of `events.list` for one calendar** — the whole of Calendar's read.
   *
   * ⚠⚠ **`singleEvents=false` is the sharpest parameter in the plugin, and it is Google's own
   * default**. Flipping it silently converts the corpus from series to
   * occurrences: `seriesIdOf` starts naming occurrence ids (`<masterId>_<basicTimeUTC>`), **every
   * identity changes**, and the Connection re-creates itself under new addresses while the old files
   * are never removed. The sync token does not encode the parameters it was issued for.
   *
   * ⚠ **`showDeleted=false`, also written out**. Cancelled *instances* arrive **anyway** —
   * Google's own words, and the whole of the hole model — so `true` would add top-level tombstones
   * that the corpus law would then have to filter, writing the same law twice.
   *
   * ⚠ **`calendarId` is `encodeURIComponent`-ed, and this is the one place that is relied on for it**
   * [23 item 1, 26 A9]. Google's own holiday calendars are
   * `en.uk#holiday@group.v.calendar.google.com`: unencoded, `#` starts a URL *fragment* and the path
   * truncates to `/calendars/en.uk`, which is a request for a calendar that does not exist.
   * `errors.ts`'s scope function answers `connection` for such a URL — the safe direction — but it
   * says in as many words that it is not the guard.
   *
   * **Omitted, each one a decision**: `timeMin`, `timeMax`, `updatedMin`, `q`, `orderBy`, `iCalUID`
   * and both extended-property parameters (ruling 4's no time bound, and 16's law that the query may
   * not decide membership); `eventTypes` (a narrowing nobody chose [23 item 2]); `maxAttendees`
   * (sending it would make `attendeesOmitted` **our** doing rather than the provider's );
   * `timeZone` (we never convert, and it would invent one ); a `fields` mask (ruling 5);
   * and `syncToken`, for ever [24].
   */
  listEvents(input: { readonly calendarId: string; readonly pageToken: string | undefined }): Promise<CalendarEventsPage> {
    const path = `${this.#endpoints.calendarApiBaseUrl}/calendars/${encodeURIComponent(input.calendarId)}/events`;
    return this.#getJson(
      path,
      {
        singleEvents: "false",
        showDeleted: "false",
        maxResults: String(MAX_EVENTS_PAGE_SIZE),
        ...(input.pageToken === undefined ? {} : { pageToken: input.pageToken }),
      },
      `the events of the calendar ${input.calendarId}`,
    );
  }

  /**
   * ⚠⚠ **Every call this file makes is a listing, so a `ResponseTooLarge` raised here always
   * describes a *listing* — and it leaves as {@link CalendarListingTooLarge}, which is read-wide**.
   *
   * The bare transport error classifies `unretrievable`, which is a **skipping** outcome: the runtime
   * needs no wrapper to make a skipping outcome one object's (`source-runtime.ts`'s `objectFailure`),
   * so an oversized `events.list` page filed as *one skipped object* — the read reported `completed`,
   * `last_read_at` was stamped, the dashboard was healthy, **every calendar after the oversized one
   * was never listed** because the bare generator was finished, and it repeated identically on every
   * pulse for ever. Row 1's own comment said *"the read then fails permanently"*; it did not.
   *
   * A listing's refusal is not a fact about any object — the rule this plugin already applies to the
   * `404` (row 17) and to the `403` (row 19) — so the class exists to carry that one bit past a
   * classifier that has only the error to look at. `ResponseTooLarge` carries no URL, so
   * `calendarRequestScope` cannot place it; this is the same *placed by call site* rule spelled the
   * only way the transport's error allows.
   *
   * ⚠ The bare arm in `errors.ts` stays and must: `SourceRegistry`'s boot probe hands the classifier
   * a synthetic `ResponseTooLarge` and refuses any answer but `unretrievable`, and that tooth is
   * about the day this Source grows a per-object content call — the case the arm is genuinely for.
   */
  async #getJson<T>(base: string, params: Readonly<Record<string, string>>, listing: string): Promise<T> {
    const url = new URL(base);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    try {
      const response = await this.#session.http().send({ method: "GET", url: url.toString() });
      return await response.json<T>();
    } catch (error) {
      // ⚠ Only this one error is re-thrown as something else. Everything else — every
      // `HttpResponseError` above all — leaves **exactly as it arrived**, because the runtime reads
      // the class: `#pauseThrottled` finds the refusing host on `error.request.url`, and `errors.ts`
      // places a `404` and a `403` by that same URL. A wrapper over the general case would take both
      // away to buy a sentence.
      if (error instanceof ResponseTooLarge) throw new CalendarListingTooLarge(listing, error);
      throw error;
    }
  }
}

/**
 * **A listing whose response could not be read at all, because it exceeded the transport's ceiling**
 * — `fatal` in `errors.ts`, and see {@link CalendarApi.getJson} for why it is not `unretrievable`.
 *
 * The repair is a smaller {@link MAX_EVENTS_PAGE_SIZE} and never a classifier change: the page is the
 * same size on every pulse, so this condition is permanent until somebody changes that number.
 */
export class CalendarListingTooLarge extends Error {
  constructor(listing: string, cause: ResponseTooLarge) {
    super(
      `${listing} answered more than this client will read in one response (${cause.message}) — the page is the ` +
        "same size on every pulse, so this read cannot make progress until the page size is lowered",
    );
    this.name = "CalendarListingTooLarge";
  }
}

/**
 * **The one page-advance rule both `events.list` drains obey**.
 *
 * Written once and called from both loops rather than inlined twice, because a guard that exists on
 * one of two identical loops is the shape this finding actually had: `calendarList.list` was guarded
 * from the day it was written and the two `events.list` loops — the walk's and `fetchObject`'s — were
 * not.
 *
 * Two refusals, and they catch different pathologies:
 *
 * - **a token identical to the one just used**, which is a loop that never advances and which no
 *   page count could distinguish from progress until the count ran out;
 * - **{@link MAX_EVENTS_PAGES} pages**, which is a token that *does* advance and never ends.
 *
 * Both throw, and a throw is the safe direction by construction: nothing is emitted for a calendar
 * until its last page lands, so the walk ends `truncated`, coverage is `incremental` and nothing is
 * deleted [`extractor.ts`'s `#drain`].
 */
export function nextEventsPageToken(
  calendarId: string,
  used: string | undefined,
  page: CalendarEventsPage,
  pagesTaken: number,
): string | undefined {
  const next = page.nextPageToken;
  if (next === undefined) return undefined;
  if (next === used) {
    throw new CalendarEventsUnbounded(calendarId, `page ${pagesTaken} offered the page token it was fetched with`);
  }
  if (pagesTaken >= MAX_EVENTS_PAGES) {
    throw new CalendarEventsUnbounded(calendarId, `it still offered a next page after ${MAX_EVENTS_PAGES} of them`);
  }
  return next;
}

/** Thrown when one calendar's `events.list` will not stop paging. See {@link nextEventsPageToken}. */
export class CalendarEventsUnbounded extends Error {
  constructor(calendarId: string, detail: string) {
    super(
      `events.list on the calendar ${calendarId} did not finish paging: ${detail} — either this calendar holds more ` +
        "events than this client will page through, or the page tokens are not advancing",
    );
    this.name = "CalendarEventsUnbounded";
  }
}

/**
 * **The whole `calendarList`, drained** — the one shape every caller of this listing wants, so the
 * page bound and what happens when it is hit are decided in one place [`drive-api.ts`'s
 * `everySharedDrive`, and its argument verbatim].
 *
 * Three callers ask for exactly this: the Extractor's walk (which needs it to expand an empty
 * selection, to apply `corpus.ts`'s rules and to supply the calendar's name), `fetchObject` (which
 * needs the same two facts or the addressed render composes from less than the full read did), and
 * the `providerAccount` slot. One drain, one guard, one reason.
 *
 * A throw here is a **failed read** rather than a short one, and that is the answer this listing
 * needs: it is what decomposes the corpus, so an account whose calendars we cannot enumerate has a
 * corpus we cannot list. Failing before anything is emitted means no deletion permit is earned and
 * nothing is removed.
 */
export async function everyCalendarListEntry(api: CalendarApi): Promise<readonly CalendarListEntry[]> {
  const found: CalendarListEntry[] = [];
  let pageToken: string | undefined;
  for (let page = 0; ; page += 1) {
    if (page >= MAX_CALENDAR_LIST_PAGES) throw new CalendarListUnbounded(MAX_CALENDAR_LIST_PAGES, found.length);
    const answered = await api.listCalendars(pageToken);
    for (const entry of answered.items ?? []) found.push(entry);
    pageToken = answered.nextPageToken;
    if (pageToken === undefined) return found;
  }
}

/** Thrown when `calendarList.list` keeps offering a next page past {@link MAX_CALENDAR_LIST_PAGES}. */
export class CalendarListUnbounded extends Error {
  constructor(pages: number, seen: number) {
    super(
      `calendarList.list still offered a next page after ${pages} of them (${seen} calendars so far) — either this ` +
        "account holds more calendars than this client will page through, or the page tokens are not advancing",
    );
    this.name = "CalendarListUnbounded";
  }
}

/**
 * **The Connection's Google account, out of the listing the read already makes**.
 *
 * Google's primary calendar id **is** the account address, so `providerAccount` and the read share
 * an endpoint and a price — Gmail's own reason for using `users.getProfile` for both. Chosen over
 * `calendars.get("primary")` for that. so the Connection's identity does not depend on the scope decision.
 *
 * **Trimmed and lowercased**, because the value is two things at once.
 * A case difference in either would be a second Connection to the same account or a second folder
 * for one mailbox.
 *
 * `undefined` when no entry says `primary`, or when its id is blank; the caller answers that with
 * `CalendarAccountUnidentifiable` rather than with an empty identity, which would match every other
 * broken Calendar Connection **and** put two accounts' files at one prefix
 * [`gmail/gmail.ts`'s `GmailAccountUnidentifiable`, verbatim].
 */
export function primaryCalendarIdOf(entries: readonly CalendarListEntry[]): string | undefined {
  const primary = entries.find((entry) => entry.primary === true)?.id.trim().toLowerCase();
  return primary === undefined || primary.length === 0 ? undefined : primary;
}

/**
 * ⚠ **Whether a conference carried anything the file did not copy** — the sole reader of the four
 * `unknown`-typed fields on {@link ConferenceEntryPoint}, and the whole input to
 * `CalendarConferencingRaw.secretsOmitted`.
 *
 * It lives beside the wire types rather than in the Extractor because it is a fact about the
 * response shape, exactly as `gmail-api.ts`'s `gmailHeader` is. And it answers a **boolean**, so
 * there is no expression anywhere in this plugin that holds a PIN, an access code, a passcode or a
 * password in a variable.
 *
 * ⚠ It is not a guarantee about the file: `notes` and `description` are prose we copy whole, and an
 * organiser who typed *"PIN: 4417"* into either has put it in the Vault. We do not scan prose for
 * secrets — that is a heuristic with silent false negatives, and it would mean editing a person's
 * own words.
 *
 * The live case is worth knowing: an ordinary Meet conference carries a single `video` entry point
 * with **no secret field at all**, so
 * the common answer is `false` and the file's notice is rare in practice. Those fields accompany
 * *phone* entry points.
 */
export function conferenceSecretsPresent(data: ConferenceData): boolean {
  return (data.entryPoints ?? []).some(
    (entryPoint) =>
      entryPoint.pin !== undefined ||
      entryPoint.accessCode !== undefined ||
      entryPoint.passcode !== undefined ||
      entryPoint.password !== undefined,
  );
}

/** How much of one `when` a diagnostic prints before it stops, so an attacker-shaped body cannot own a log line. */
const MAX_DIAGNOSTIC_CHARS = 64;

/**
 * ⚠⚠ **What a resource *is*, in the six fields that identify its class — the diagnostic the undated
 * defect could not answer**.
 *
 * A live account ended every read of a Connection for ten minutes with *"the Calendar event
 * 42nkelu3kmjje7fprmpk5ahqjq carries no usable start"*, and that sentence names the id and the field
 * and **nothing that says what the resource was**. There is a whole taxonomy behind it — a cancelled
 * exception, a deleted event, a move tombstone, a cancelled master, an `eventType` whose shape we have
 * never seen — and an owner staring at that line could not tell which without a debug build against
 * their own calendar. These six fields separate every one of them:
 *
 * | Field | What it decides |
 * |---|---|
 * | `status` | whether Google documents this resource as strippable at all — only `cancelled` is |
 * | `recurringEventId` | exception (a fragment) against master or single event |
 * | `recurrence` | a cancelled **master** against a deleted **single** event, which nothing else separates |
 * | `originalStartTime` | whether a cancelled exception was stripped **below** its documented minimum |
 * | `start` | the field the composition wanted, as received rather than as parsed |
 * | `eventType` | whether a type whose resource shape we have never met is behind it |
 *
 * ⚠ **It prints presence for the three that are only ever a discriminator, and the value for the two
 * `when`s** — because *absent* and *unparseable* are different defects with the same symptom, and
 * `requireWhen` deliberately treats them identically, so only the raw value tells them apart.
 *
 * ⚠⚠ **Nothing here is a person's words**.
 * No `summary`, no `description`, no `location`, no attendee, no organiser, no `htmlLink` — the six
 * fields above are provider bookkeeping, and the only two carrying a value are timestamps this
 * process was about to put in a path anyway. Every printed string is capped at
 * {@link MAX_DIAGNOSTIC_CHARS}, because the body is attacker-shaped JSON and a diagnostic that
 * transcribed it unbounded would be a second way to own a log.
 */
export function calendarEventShape(event: CalendarEvent): string {
  return [
    `status ${quoted(event.status)}`,
    `eventType ${quoted(event.eventType)}`,
    event.recurringEventId === undefined ? "no recurringEventId" : "a recurringEventId",
    event.recurrence === undefined ? "no recurrence" : "a recurrence",
    `start ${whenShape(event.start)}`,
    `originalStartTime ${whenShape(event.originalStartTime)}`,
  ].join(", ");
}

/**
 * The `when` **as received** — the two fields that carry an instant, and neither of them parsed.
 *
 * ⚠ It takes `unknown` for the reason `errors.ts` takes it: *the body is attacker-shaped JSON and
 * nothing in it may be assumed to have the type the interface declares.* A `start` that arrived as a
 * **string** is a different fact from no `start` at all, and it is exactly the kind of thing this line
 * is read to discover — a diagnostic that threw on it would take the read with it.
 */
function whenShape(when: unknown): string {
  if (when === undefined) return "(absent)";
  if (when === null || typeof when !== "object") return `(not an object: ${quoted(when)})`;
  const shaped = when as EventDateTime;
  if (shaped.date !== undefined) return `date=${quoted(shaped.date)}`;
  if (shaped.dateTime !== undefined) return `dateTime=${quoted(shaped.dateTime)}`;
  return "(an object carrying neither date nor dateTime)";
}

/** A field as it arrived, capped — or `(absent)`, which is a different answer from an empty string. */
function quoted(value: unknown): string {
  if (value === undefined) return "(absent)";
  const text = typeof value === "string" ? value : String(value);
  return text.length > MAX_DIAGNOSTIC_CHARS ? `"${text.slice(0, MAX_DIAGNOSTIC_CHARS)}…"` : `"${text}"`;
}
