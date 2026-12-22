import { Logger } from "@nestjs/common";
import type { Entity } from "../../entity.js";
import { providerObjectId } from "../../provider-object-id.js";
import { type Step, resumable } from "../../resumable.js";
import { ObjectReadFailure, SourceReadAborted } from "../../source-outcome.js";
import type { AddressableExtractor, ExtractorContext, ObjectRef } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import {
  CalendarApi,
  type CalendarEndpoints,
  type CalendarEvent,
  type CalendarListEntry,
  type EventAttachment,
  type EventAttendee,
  type EventDateTime,
  type EventPerson,
  calendarEventShape,
  conferenceSecretsPresent,
  everyCalendarListEntry,
  nextEventsPageToken,
} from "./calendar-api.js";
import { GOOGLE_CALENDAR_SOURCE_TYPE, type CalendarConfig } from "./config.js";
import { calendarsToRead } from "./corpus.js";
import { CalendarEventUndated, CalendarSeriesGone } from "./errors.js";
import { calendarSeriesTitle } from "./paths.js";
import {
  type CalendarAttachmentRaw,
  type CalendarAttendeeRaw,
  type CalendarConferencingRaw,
  type CalendarEventRaw,
  type CalendarExceptionRaw,
  type CalendarPersonRaw,
  type CalendarSeriesRaw,
  type CalendarWhen,
  calendarSeriesIdentity,
  splitCalendarSeriesId,
} from "./raw.js";

/**
 * **The Extractor** — the walk and the addressed read, and nothing else: it never fetches through a
 * client of its own, never retries, never renews a credential and never decides a Connection is
 * broken. `gmail/extractor.ts` is the shape of the composition and
 * `google-drive/extractor.ts` is the shape of the per-session memo.
 *
 * ## ⚠⚠ Calendar is a **walking** Source, and this file has no `census`
 *
 *  The declaration is `enumeration: { kind: "alwaysFull" }` with
 * `prepare: "byObject"`, which is the port's second arm (`source-plugin.ts`) — `enumerate` plus
 * `fetchObject`, the arm `fixtureAlwaysFullSource` was keeping warm and which now has a registered
 * producer. There is no cursor, no version and no quiescence probe: **the whole corpus arrives on
 * every read**, which is affordable because a decade of one person's calendar is 18 requests
 * and because `events.list` has no
 * quiescence signal that could decline more cheaply than the listing it would save [24 item 6].
 *
 * `session.recordCursor` is therefore **never called** and `connections.cursor` stays `NULL`. The
 * `nextSyncToken` on the last page of every listing is read by nobody; `calendar-api.ts` says why,
 * and `errors.ts` records that `cursorInvalid` is dead vocabulary as a consequence.
 *
 * ## ⚠⚠ The composition, and why a half-composed series is not a value this file can construct
 *
 *  The object is a **series** — one master plus every exception of
 * that master — and a series can be composed only from a listing that contains all of it, because
 * nothing in this system persists a component (`entity.ts`: an `Entity` is never persisted). So, per
 * calendar, in `corpus.ts`'s order:
 *
 * 1. `#drain` pages `events.list` into a **private map** keyed by the series id, and **returns
 *    `void`**;
 * 2. only after the last page has landed, `#compose` walks that map and emits one `Entity` per
 *    series;
 * 3. the map is released before the next calendar.
 *
 * **There is no `yield` inside the paging loop, and that is the construction rather than a style.**
 * A page cannot reach an emitted object because there is no code path from one to the other:
 * `#drain` produces nothing to yield, `#compose` runs only after it has returned, and
 * {@link seriesOf} — `CalendarSeriesRaw`'s sole constructor — takes **both halves at once**, so
 * there is no partial-series type to hold and therefore none to pass. Gmail's `#walk` is this shape
 * already, for the same reason in its own nouns.
 *
 * **The failure direction is structural.** Nothing is emitted for a calendar until its last page has
 * landed, so any throw reaches the runtime with **no entry consumed** for that calendar:
 * `answeredSinceThrowing` is `false`, the pass ends `truncated`, `#coverage` answers `incremental`
 * and **nothing is deleted** (`source-runtime.ts`). Every failure in this file is therefore *refuses
 * to delete* and never *deletes wrongly*.
 *
 * ⚠⚠ **The generator yields a `{kind: "skip"}` for exactly one thing, and the boundary is the whole
 * rule**. 25 asked for a *"bare generator, never a custom iterator that
 * yields again after a throw"*; `source-plugin.ts` types `enumerate` as `Resumable<Entity<TRaw>>` and
 * `resumable.ts` is the brand's only constructor, so a bare `async function*` does not compile, and
 * the correct spelling is `resumable(gen)`.
 *
 * On the argument that *"adding a skip would
 * turn a lost page into a silently short corpus"*. That argument is about a **page**, and it still
 * holds absolutely: nothing in `#drain` may ever be skipped, because a page we did not read is a
 * corpus we cannot claim to have seen, and skipping one would let the walk end on its own terms over a
 * hole.  A
 * **composed series**, buffered whole, whose composition this plugin cannot complete, is not a page. Refusing it there meant one such resource threw, the generator died,
 * and every calendar after it went unread on every pulse for ever — which is the failure the no-skip
 * rule exists to prevent, produced by the rule itself.
 *
 * **So: a skip is yielded only from `#compose`, only about one series already in `#buffered`, and
 * never from `#drain`.** And it may never classify to `itemGone` — the sole `PERMISSIVE_SKIP` — or the
 * walk would complete over a hole and delete the object it could not read; `errors.ts` row 0c holds
 * that end.
 *
 * ## ⚠ Never wrap a **listing** in `ObjectReadFailure` on the walk
 *
 * A wrapped `500` on calendar 3 of 5 would be `perObject: true`, skip that calendar, and report
 * success over four fifths of a corpus. So `enumerate` wraps nothing it did not compose: the only
 * wrapper on this path is the one `#compose` puts around a single series' own failure, where the
 * subject is a `<calendarId>~<masterEventId>` an operator can look up.
 *
 * ⚠⚠ **The wrapper is not what makes a listing's failure one object's, and this file used to say it
 * was**. `source-runtime.ts`'s `objectFailure` isolates on `isSkipping(outcome)`
 * **or** the wrapper — so a *skipping* outcome needs no wrapper at all to become one skipped object,
 * and the header's old claim (*"everything a listing can answer is already read-wide"*) was false of
 * exactly one arm: `ResponseTooLarge` classified `unretrievable`, and an oversized `events.list` page
 * filed as one skip while the corpus went silently short on every pulse for ever. The repair is on
 * the classifier's side of the seam, where it can be made once: `calendar-api.ts` raises
 * `CalendarListingTooLarge` and `errors.ts` answers it `fatal`. **The rule this file relies on is
 * therefore about the classifier, not about the wrapper — nothing a listing can answer may classify
 * to a skipping outcome**, and `google-calendar-classifier.test.ts` sweeps every status, reason and
 * envelope over every listing URL to keep it that way.
 *
 * A listing's `404` inside the wrapper is still row 17's `fatal`, and `fatal`
 * is read-wide, so even the wrapper cannot isolate it. That residue is stated rather than hidden: *a `404` on that listing is still fatal and still fails the whole prepare batch.*
 * What the wrapper buys on that path is the `subject` in the skip log and the one arm that genuinely
 * is about one object, `CalendarSeriesGone`.
 */

/**
 * ⚠ **The drop log, and it is the only logger in any plugin** — see {@link CalendarRead.compose} for
 * the two rules it reports (an orphan fragment, and a resource Google stripped to a tombstone) and for
 * why neither is a `skipped` entry.
 */
const logger = new Logger("GoogleCalendarExtractor");

/** How many dropped resources one line names before it stops, so a pathological calendar cannot own the log. */
const MAX_LOGGED_DROPS = 20;

/**
 * **The three facts a series carries that are not properties of any event resource**.
 *
 * They are passed to {@link seriesOf} rather than read inside it, because two of the three come from
 * the `calendarList` entry and one from the Connection — and `fetchObject` must supply the **same
 * three** as the walk or the addressed render composes from less than the full read did, which under
 * `alwaysFull` is a `content_hash` that flaps for ever.
 */
export interface CalendarSeriesPlacement {
  readonly calendarId: string;
  /** `summaryOverride ?? summary`, or `undefined` for a calendar absent from `calendarList` [26 A3]. */
  readonly calendar: string | undefined;
  /** An input to the disclosure banner and to nothing else. */
  readonly calendarAccessRole: string | undefined;
  /** `ExtractorContext.providerAccountId`, the stored answer and never a fresh one. */
  readonly account: string;
}

/**
 * ⚠⚠ **`CalendarSeriesRaw`'s sole constructor, and it takes both halves**.
 *
 * Every list it builds is `readonly` and every field is populated once, so a later author cannot
 * append a fragment to a series that has already been emitted — and because there is no other
 * constructor, *a half-composed series is not a value this plugin can construct* rather than one it
 * carefully avoids.
 *
 * **The exceptions are sorted by `originalStartAt` and tie-broken on `eventId`**, so the
 * order is a function of the set rather than of the care the Extractor took. That is the purity law
 * doing real work: under `alwaysFull` there is no version at all, so the compared column is a hash
 * of bytes **we** produced, and a renderer whose order depended on arrival order would re-page every
 * Device every pulse with nothing in the system able to notice [24 item 4].
 *
 * ⚠ A **cancelled** fragment renders from three fields and nothing else, because that is all Google
 * guarantees — however generously the live API currently answers. A minimum honoured generously today is still a minimum,
 * which is why the union in `raw.ts` has two arms and why the fake carries **both** shapes.
 */
export function seriesOf(
  placement: CalendarSeriesPlacement,
  master: CalendarEvent,
  fragments: readonly CalendarEvent[],
): CalendarSeriesRaw {
  const { seriesId } = calendarSeriesIdentity(placement.calendarId, master);
  const exceptions = fragments.map(exceptionRawOf).sort(byOriginalStartThenId);

  return {
    calendarId: placement.calendarId,
    calendar: placement.calendar,
    calendarAccessRole: placement.calendarAccessRole,
    account: placement.account,
    seriesId,
    // The master's own start, UTC — Google's own definition of a recurring event's instant (*"defined
    // by their start/end (the first occurrence)"*) and the only aggregate that survives an edit to a
    // later occurrence.
    startsAt: instantOf(requireWhen(master.start, master, "start")),
    master: eventRawOf(master),
    exceptions,
  };
}

/** One read of one Connection: the walk, the addressed read, and the two memos they share. */
class CalendarRead {
  readonly #session: SourceSession;
  readonly #api: CalendarApi;
  readonly #context: ExtractorContext<CalendarConfig>;

  /**
   * ⚠⚠ **One calendar's resources, and this is the only shape in the plugin that can be
   * half-composed.** It is deliberately not a `CalendarSeriesRaw` and it never leaves this class: the
   * emit loop reads it, {@link seriesOf} is handed both halves, and the map is replaced before the
   * next calendar so the peak is the largest single calendar rather than the Connection.
   */
  #buffered = new Map<string, SeriesComponents>();

  /** How many orphan fragments this read has dropped, across every calendar — see {@link CalendarRead.compose}. */
  #orphansDropped = 0;

  /** The same running total for tombstones — a resource Google stripped past this plugin's ability to place it. */
  #tombstonesDropped = 0;

  /**
   * ⚠ **`fetchObject`'s per-calendar listing memo, and the walk never writes to it**.
   *
   * `#fetchObjects` builds one session per batch and maps every ref over it at
   * `PROVIDER_CONCURRENCY`, so without the memo fifty missed files on one calendar would be **fifty
   * full calendar listings**. The walk stays out of it because it has already released each
   * calendar's events on purpose; a walk that filled this map would hold the whole Connection in
   * memory to save calls nobody is going to make.
   */
  readonly #listings = new Map<string, Promise<readonly CalendarEvent[]>>();

  /** The calendar list of *this* read, drained once and shared by the walk and the addressed read. */
  #entriesOnce: Promise<readonly CalendarListEntry[]> | undefined;

  /**
   * ⚠ **The one resolution of a calendar id to its entry, shared by the walk and the addressed
   * read.**
   *
   * The two used to resolve it separately — a `Map` built in `enumerate` (last wins) and a `.find` in
   * {@link one} (first wins) — which agree on every listing except one holding a **duplicate id**.
   * There they compose a different `moat8_calendar` and a different disclosure banner for the same
   * series, so the file flaps between a pulse and a prepare for ever with no version able to notice
   * it [24 item 4]. One memo, one rule; see {@link calendarsById} for which entry wins and why.
   */
  #entriesByIdOnce: Promise<ReadonlyMap<string, CalendarListEntry>> | undefined;

  constructor(session: SourceSession, endpoints: CalendarEndpoints, context: ExtractorContext<CalendarConfig>) {
    this.#session = session;
    this.#api = new CalendarApi(session, endpoints);
    this.#context = context;
  }

  /**
   * **The walk: `calendarList.list`, then one paged `events.list` per calendar `corpus.ts` names.**
   *
   * **1 + one page per selected calendar**. and the order
   * is `corpus.ts`'s, which is the person's own selection order.
   *
   * ⚠ **`context.mode` is not branched on anywhere.** An `alwaysFull` read is the same read whatever
   * the runtime calls the mode, and an Extractor that second-guessed the runtime would be the place
   * the two could disagree.
   *
   * ⚠⚠ **The calendars are `corpus.ts`'s ids and never the intersection of `selection` with
   * `calendarList`.** Read that module's header before touching this loop. an intersection turns an
   * absent entry into *no call, no error, and an empty corpus for that calendar*, which makes
   * `errors.ts` row 17. never fire while looking correct in
   * review. `calendarsToRead` answers with **ids**, and has no entries to hand back, precisely so
   * that the intersection is not the easy way to write this method.
   *
   * ## ⚠⚠ Zero calendars to read is not an empty corpus, and this is the guard that says so
   *
   * `calendarsToRead` can legitimately answer `[]`: every selected calendar downgraded to
   * `freeBusyReader` in one gesture by their owners, or a `200` from `calendarList.list` with no
   * items under an empty selection. The loop body then never runs, **this generator ends on its own
   * terms**, `#coverage` answers `full-connection` over an empty kept set, and
   * `deleteAbsentFromConnection` removes **every Manifest row of the Connection** — a person's whole
   * calendar folder off every Device after a read that issued one request, saw nothing, and recorded
   * no failure anywhere.
   *
   * `source-runtime.ts`'s census arm carries exactly this guard in its own nouns (*"a census that
   * declined or threw … would answer `full-connection` over **zero** objects and delete every row of
   * the Connection"*); `alwaysFull` had none, and Calendar is its first real producer. So a walk that
   * read **no container at all** says so, and the read downgrades to `incremental` and deletes
   * nothing.
   *
   * ⚠⚠ **The guard is on zero *containers read*, never on zero *objects seen*.** One calendar that
   * legitimately holds no events must still earn the permit and must still delete. A guard on the emitted count would suspend deletion for every account whose
   * last event was cancelled, for ever, which is `exportSizeLimitExceeded` again.
   */
  async *enumerate(): AsyncGenerator<Step<Entity<CalendarSeriesRaw>>, void> {
    // ⚠ **Before a single call, because a read may not invent a path**. Every file this Source writes is rooted at
    // `google_calendar/<provider account>/`, so a read without one would spend the whole corpus's
    // requests to produce addresses nothing can land.
    const account = this.#requireAccount();

    const entries = await this.#entries();
    const byId = await this.#entriesById();
    const calendars = calendarsToRead(entries, this.#context.config.selection);

    // See the header. `markIncomplete` rather than a throw, because nothing here failed: the account
    // has nothing this Connection may read *today*, which is a true and possibly temporary sentence,
    // and the honest cost of it is one read that may not delete rather than a Connection that reports
    // an error nobody can act on.
    if (calendars.length === 0) {
      this.#session.markIncomplete(
        `no calendar of this Connection was read: ${entries.length} calendar(s) are in this account's list and ` +
          `the selection names ${this.#context.config.selection.length} of them, and none survived the corpus law ` +
          "— so this read saw no container at all and may not be read as evidence that anything was deleted",
      );
      return;
    }

    for (const calendarId of calendars) {
      // Construction 1: the paging method returns `void`. Nothing below can yield from inside it.
      await this.#drain(calendarId);
      // ⚠ `#compose` yields the `Step`s directly rather than entities, because one of them is a skip
      // — see this file's header for the boundary that skip may never cross.
      yield* this.#compose(calendarId, byId.get(calendarId), account);
      // Construction: released *between* calendars, so the peak is the largest single calendar —
      // ~7.5 MB at 5 000 events — rather than the whole Connection.
      this.#buffered = new Map<string, SeriesComponents>();
    }
  }

  /**
   * **One series by the address something else produced**.
   *
   * It re-lists the **one** calendar named in `<calendarId>~<masterEventId>` **with the identical
   * call, the identical parameters and the identical composition the walk uses**, so byte-identity
   * between the addressed render and the full render is structural rather than a discipline. That is
   * the whole reason this method looks redundant: written the other way — `events.get` plus
   * `events.instances` — it would compose the object from a *different resource set*, and under
   * `alwaysFull` the compared column is `content_hash`, so the file would flap on every alternation
   * between a prepare and a pulse, for ever.
   *
   * ⚠ **`calendarList.list` is made here too, and it is not spare.** The composition takes three
   * facts that are not on any event resource — the calendar's name, its `accessRole` and the account
   * — and dropping the first two here would omit `moat8_calendar` and the disclosure banner from the
   * addressed render alone. Both calls are memoized per session, so a batch of fifty refs on one
   * calendar costs two requests rather than a hundred.
   *
   * ⚠ **The selection is deliberately not consulted**, exactly as Drive's and Gmail's are not. An
   * addressed read serves a file that is already in the Manifest, so it is already inside the
   * selection that put it there; a selection that has since narrowed removes the row through
   * reconciliation's one gated path — which for an `alwaysFull` Source is the very next pulse —
   * rather than by refusing to serve a file a Device is asking for right now.
   *
   * ⚠ **`corpus.ts`'s other rule — the `freeBusyReader` suppression — is not consulted here either,
   * and that is the same decision rather than an oversight.** It is a rule about which containers a
   * *corpus* is composed of, and this method composes no corpus: it answers for one file the Manifest
   * already holds. A downgraded share is therefore served once more and then removed by the very next
   * walk, which drops the calendar and lets reconciliation take its rows. *Rejected: refusing here on the role* — it would answer a person waiting on
   * a Buffer miss with a failure for a file we still hold the bytes' worth of, and it would make this
   * method's *identical call, identical composition* claim conditional on a field the walk that wrote
   * the row was not conditional on.
   *
   * ⚠ **Everything that leaves here as a throw is wrapped in `ObjectReadFailure`**  —
   * except the missing account, which is raised *outside* the wrapper on purpose. A Connection with
   * no identity is not a fact about one series, and wrapping it would turn a broken Connection into
   * one skipped file per Device request and a read that reports success.
   */
  async one(ref: ObjectRef): Promise<Entity<CalendarSeriesRaw>> {
    const account = this.#requireAccount();
    // Named as well as we can name it *at each point*: before the listing answers, the address is
    // all we have, and a skip that says only the address is still a skip somebody can look up.
    let subject = `the Calendar series ${ref.sourceObjectId}`;

    try {
      const address = splitCalendarSeriesId(ref.sourceObjectId);
      // A stored address from another Source, or a hand-written one. Answered with a refusal rather
      // than by guessing a calendar — a truncated calendar id answers `404`, which is row 17's
      // `fatal`, i.e. a Connection that fails on every addressed read for a reason nothing names.
      if (address === undefined) throw new CalendarAddressUnreadable(ref.sourceObjectId);

      // The walk's own memo, so a duplicated id composes the same calendar name and the same banner
      // on both paths [{@link CalendarRead.#entriesByIdOnce}].
      const entry = (await this.#entriesById()).get(address.calendarId);
      const events = await this.#listingOf(address.calendarId);

      let master: CalendarEvent | undefined;
      const fragments: CalendarEvent[] = [];
      for (const event of events) {
        // Through the one door, exactly as the walk groups: a fragment's own id is
        // `<masterId>_<basicTimeUTC>` and matching on it would never find the series.
        if (calendarSeriesIdentity(address.calendarId, event).seriesId !== address.seriesId) continue;
        // ⚠⚠ **The same startless rule as the walk's, or the two paths disagree about what exists**. A tombstone is not enumerated by the walk, so the addressed read must not
        // compose one either: with the master held out, `CalendarSeriesGone` below fires on its own
        // and the Device is told *gone for that file* — which is the truth, and which deletes nothing
        // because an addressed read carries `addressed-object` coverage. Composing it instead would
        // answer a Device with a file whose date this plugin had to invent.
        if (startlessTombstoneOf(event) !== undefined) continue;
        if (event.recurringEventId === undefined) master = event;
        else fragments.push(event);
      }

      // ⚠⚠ **A successful listing that does not hold the id is positive evidence of absence**, which
      // is what makes `CalendarSeriesGone` → `itemGone` safe here and forbidden on the walk
      // [`errors.ts`'s shared rule over both `itemGone` classes]. The addressed read carries
      // `addressed-object` coverage, which may never delete: the Device is told *gone for that file*,
      // no Manifest row is removed, and the next full read removes it through the one door that may.
      //
      // A series whose master is absent but whose fragments are present is the same answer: an
      // orphan fragment is a fragment of a series that is not in this corpus.
      if (master === undefined) throw new CalendarSeriesGone(ref.sourceObjectId);

      const raw = seriesOf(
        { calendarId: address.calendarId, ...calendarFactsOf(entry), account },
        master,
        fragments,
      );
      subject = `the Calendar series ${ref.sourceObjectId} (${calendarSeriesTitle(raw)})`;
      return entityOf(raw);
    } catch (error) {
      // ⚠ A **cancellation** leaves unwrapped for the same reason the missing account does: it is a
      // fact about the read rather than about this series, and the runtime recognises it by class
      // (`source-runtime.ts`). Wrapping it would file *the read was cancelled* as one object's
      // failure.
      if (error instanceof SourceReadAborted) throw error;
      throw new ObjectReadFailure(error, subject);
    }
  }

  /**
   * **Every page of one calendar's `events.list`, into the private map, returning `void`** — the
   * paging half of construction 1, and the reason a page cannot become a file.
   *
   * ⚠⚠ **An aborted walk *throws*; it never returns short.** A `return` here would end the
   * enumeration on its own terms over a **prefix** of the corpus — `#coverage` answers
   * `full-connection`, the deletion permit is earned, and reconciliation removes every event this
   * walk had not reached yet. Drive's crawl may return on an aborted signal because its truncation
   * is caught by `EnumerationEnding`; a walk that has already yielded entities for earlier calendars
   * has no such protection, so the only safe exit is a throw [Gmail's §3c rule 2, transposed].
   *
   * A throttle needs no clause of its own: the budgeted transport either paces the call or the
   * classifier answers `throttled`, and either way the throw leaves this method the same way.
   */
  async #drain(calendarId: string): Promise<void> {
    let pageToken: string | undefined;
    let pages = 0;
    do {
      this.#refuseIfAborted(`listing the events of the calendar ${calendarId}`);
      const page = await this.#api.listEvents({ calendarId, pageToken });
      pages += 1;
      for (const event of page.items ?? []) this.#hold(calendarId, event);
      // ⚠ `page.nextSyncToken` is deliberately not recorded. See this file's header and
      // `calendar-api.ts`: this Source stores no cursor, and a token recorded here would make
      // `connections.cursor` non-null, which is the one thing `alwaysFull` promises it never is.
      //
      // ⚠ **The page bound and the not-advancing check are `nextEventsPageToken`'s**, shared with
      // `#drainInto` so the two identical loops cannot be guarded differently — which is exactly what
      // they were. It is also what bounds `#buffered`.
      pageToken = nextEventsPageToken(calendarId, pageToken, page, pages);
    } while (pageToken !== undefined);
  }

  /**
   * **The emit half: one `Entity` per series, after the last page and never before.**
   *
   * ⚠⚠ **An orphan fragment — one whose master is absent from this walk — is dropped, counted and
   * logged**. In a walk that ended on its own terms it is a fragment of a series that is not
   * in this corpus, and the drop is *correct rather than tolerated*: the three sub-cases collapse to
   * one, because an exception lives on the same calendar as its master (so no selection can admit
   * one and refuse the other), and a page we failed to read cannot reach this loop at all
   * (construction 1). What remains is a master genuinely absent — deleted at Google.
   *
   * It is deliberately **none of the three things an author reaches for**:
   *
   * - **Not `skipped`.** A `SkippedItem` carries a `SourceOutcome` and there is none that is true
   *   here; fabricating `itemGone` or `forbidden` about a fragment would put a lie in the skip list
   *   — *"an operator reading 'no access to this item' about no item at all"* — and would cost the
   *   Connection its deletion permit for a routine event.
   * - **Not its own file.** That re-creates the per-occurrence file ruling 3 forbids, needs an
   *   occurrence identity the ruling refuses to mint, and the first later read that saw the master
   *   would have to **delete** the orphan file — a delete-then-create on every Device as the price
   *   of a repair.
   * - **Not `markIncomplete`.** An orphan of a deleted master can be a **permanent** condition, and
   *   a permanent incompleteness suspends deletion for the whole Connection for ever — which is
   *   `exportSizeLimitExceeded` exactly, the defect this map ranks second-worst.
   *
   * So it is logged, which is the one report that costs nothing and lies about nothing — with a
   * **count of this read's drops so far** beside the calendar's own, because the three sub-cases
   * collapsing to one is an argument and a rising total across a Connection is a fact; and with the
   * **consequence** in the line, because an orphan is not a curiosity: the master is gone from this
   * corpus, so *this walk does not name that series*, and a completed walk's silence is what
   * `deleteAbsentFromConnection` reads as a deletion. Whoever finds this line is looking at the
   * pulse that took the file, and the line must say so rather than leaving them to derive it.
   *
   * ## ⚠⚠ The second drop: a **tombstone**, and it is the same argument about a different resource
   *
   *  A cancelled resource Google has stripped past the
   * point where this plugin can date it — see {@link startlessTombstoneOf} for what those are and for
   * Google's own words — is **not enumerated at all**, which is Drive's answer for an object with no
   * textual form and is stronger here: *it is not an object we could not read, it is Google telling us
   * the object is gone* (*"Clients should remove their locally synced copies"*). Our deletion
   * mechanism **is** absence from a completed walk, so not enumerating a tombstone is not a
   * concession — it is the exact reaction Google's documentation asks for.
   *
   * ⚠⚠ **The alternative was refused on the orphan rule's own reasoning, one paragraph up.** A
   * per-object skip is `unretrievable`, `unretrievable` is not a `PERMISSIVE_SKIP`, and a tombstone is
   * **permanent** — Google keeps it until it garbage-collects it and says *"do not rely on them being
   * available indefinitely"*, which bounds nothing. So a skip would cost the Connection its deletion
   * permit on every pulse for as long as one tombstone sits on one calendar: *one object suspends
   * deletion for the whole Connection, for ever*, which is `exportSizeLimitExceeded` exactly, and it
   * would do it while refusing to perform the one deletion the tombstone was sent to ask for.
   *
   * ⚠ **A startless master takes its fragments with it**, and they are reported on the tombstone's
   * line rather than the orphan's: the orphan line says *a recurring event this read did not see*, and
   * we did see it — we saw its grave. Reporting them as orphans would send whoever reads it hunting
   * for a master on a page that never existed.
   *
   * ## ⚠⚠ And the third: a resource that is undated and is **not** a tombstone — the one skip
   *
   * The residue Google documents nothing about: not cancelled, and still no readable `start`. Wrapped, yielded as a
   * skip, classified `unretrievable` by `errors.ts` row 0c, costing this read its deletion permit and
   * **not** its remaining calendars. It may not be dropped like a tombstone: dropping a resource that
   * *is* an object would delete its file from every Device because we could not parse a date.
   */
  *#compose(
    calendarId: string,
    entry: CalendarListEntry | undefined,
    account: string,
  ): Generator<Step<Entity<CalendarSeriesRaw>>> {
    const placement: CalendarSeriesPlacement = { calendarId, ...calendarFactsOf(entry), account };
    const orphans: string[] = [];
    const tombstones: string[] = [];

    for (const components of this.#buffered.values()) {
      // A fragment Google stripped is dropped whether or not its master survived, so this runs first
      // and unconditionally.
      tombstones.push(...components.tombstonedFragments);

      if (components.tombstonedMaster !== undefined) {
        const orphaned = components.fragments.length;
        tombstones.push(
          components.tombstonedMaster + (orphaned === 0 ? "" : `, taking ${orphaned} exception(s) of it with it`),
        );
        continue;
      }
      if (components.master === undefined) {
        for (const fragment of components.fragments) orphans.push(fragment.id);
        continue;
      }

      let entity: Entity<CalendarSeriesRaw>;
      try {
        entity = entityOf(seriesOf(placement, components.master, components.fragments));
      } catch (error) {
        // ⚠⚠ **Exactly one class is caught here, and the narrowness is the safety.** Everything else
        // — a cancellation, an account that went missing, a bug — still ends the walk, which is this
        // file's whole failure direction. See the header for why this skip may never widen to a page.
        if (!(error instanceof CalendarEventUndated)) throw error;
        const { sourceObjectId } = calendarSeriesIdentity(calendarId, components.master);
        yield { kind: "skip", error: new ObjectReadFailure(error, `the Calendar series ${sourceObjectId}`) };
        continue;
      }
      yield { kind: "entity", entity };
    }

    if (orphans.length > 0) {
      this.#orphansDropped += orphans.length;
      logger.warn(
        `connection ${this.#context.connectionId}: ${orphans.length} exception(s) on the calendar ${calendarId} name ` +
          `a recurring event this read did not see, so they belong to no series in this corpus and are dropped ` +
          `(${this.#orphansDropped} so far in this read) — their series is not named by this walk, so if it has a ` +
          `Manifest row this pulse is the one that removes its file from every Device — ${named(orphans)}`,
      );
    }

    if (tombstones.length > 0) {
      this.#tombstonesDropped += tombstones.length;
      logger.warn(
        `connection ${this.#context.connectionId}: ${tombstones.length} cancelled resource(s) on the calendar ` +
          `${calendarId} carry no start this read can place them by, which is what Google guarantees a cancelled ` +
          `resource may be stripped to, so they are not enumerated at all (${this.#tombstonesDropped} so far in this ` +
          `read) — they are absences rather than objects, so if one has a Manifest row this pulse is the one that ` +
          `removes its file from every Device, and the read is otherwise complete and still deletes — ` +
          `${named(tombstones)}`,
      );
    }
  }

  /**
   * **Which series a resource belongs to, decided once, through the one door**.
   *
   * A master is a resource with no `recurringEventId`; everything else is a fragment of the series
   * that field names. A series of one has neither `recurrence` nor `recurringEventId` and is the
   * same type with an empty `recurrence` — not a second shape, because *a second shape is what let
   * the prototype render an event with no start line at all*.
   *
   * ⚠ **Nothing here filters on `status` alone, and that has not changed**. A cancelled
   * *instance* is a fragment and a hole. and it arrives whether or not we ask for it. a cancelled
   * event that still carries a start is composed exactly as any other. The `showDeleted=false` parameter is the filter.
   *
   * ⚠⚠ **What {@link startlessTombstoneOf} recognises is a different rule and not that one narrowed.**
   * Its subject is not *cancelled* but **cancelled and stripped**: a resource carrying none of the
   * `when` its own role needs, which is a shape Google documents and which this plugin has no way to
   * date, place or name. It is held aside rather than dropped silently, because `#compose` is the one
   * place allowed to report a drop and it reports both kinds together.
   */
  #hold(calendarId: string, event: CalendarEvent): void {
    const { seriesId } = calendarSeriesIdentity(calendarId, event);
    const held = this.#buffered.get(seriesId) ?? {
      master: undefined,
      fragments: [],
      tombstonedMaster: undefined,
      tombstonedFragments: [],
    };
    const tombstone = startlessTombstoneOf(event);

    if (tombstone !== undefined) {
      if (event.recurringEventId === undefined) held.tombstonedMaster = tombstone;
      else held.tombstonedFragments.push(tombstone);
    } else if (event.recurringEventId === undefined) held.master = event;
    else held.fragments.push(event);

    this.#buffered.set(seriesId, held);
  }

  /**
   * The calendar list of this read, drained once.
   *
   * ⚠ **The promise is stored, not the value, and it is stored synchronously before the first
   * `await`** — Drive's `WeakMap` precedent one level down. `#fetchObjects` maps refs over one
   * session concurrently, so a memo that stored the resolved array would let four concurrent refs
   * start four listings before the first one landed.
   */
  #entries(): Promise<readonly CalendarListEntry[]> {
    this.#entriesOnce ??= everyCalendarListEntry(this.#api);
    return this.#entriesOnce;
  }

  /** The same listing, indexed — see {@link CalendarRead.#entriesByIdOnce} for why there is one. */
  #entriesById(): Promise<ReadonlyMap<string, CalendarListEntry>> {
    this.#entriesByIdOnce ??= this.#entries().then(calendarsById);
    return this.#entriesByIdOnce;
  }

  /**
   * One calendar's events, drained once per session — {@link one}'s memo and nothing else's.
   *
   * ⚠ A **rejected** promise stays memoized, and that is right rather than an oversight: every ref in
   * a batch that names the same calendar is answered by the same failure, which is the truth, and a
   * retry arrives with a **new** session and therefore a new `CalendarRead` with an empty memo.
   */
  #listingOf(calendarId: string): Promise<readonly CalendarEvent[]> {
    const held = this.#listings.get(calendarId);
    if (held !== undefined) return held;
    const started = this.#drainInto(calendarId);
    // Synchronously, before the first await inside `#drainInto` has a chance to yield the loop.
    this.#listings.set(calendarId, started);
    return started;
  }

  /**
   * The same call, the same parameters and. the
   * same page guard the walk makes. A `prepare` batch is a Device waiting on a person's file, so an
   * unbounded loop here spends the account's minute-quota and answers nothing.
   */
  async #drainInto(calendarId: string): Promise<readonly CalendarEvent[]> {
    const found: CalendarEvent[] = [];
    let pageToken: string | undefined;
    let pages = 0;
    do {
      this.#refuseIfAborted(`listing the events of the calendar ${calendarId}`);
      const page = await this.#api.listEvents({ calendarId, pageToken });
      pages += 1;
      for (const event of page.items ?? []) found.push(event);
      pageToken = nextEventsPageToken(calendarId, pageToken, page, pages);
    } while (pageToken !== undefined);
    return found;
  }

  #refuseIfAborted(what: string): void {
    if (this.#session.signal.aborted) {
      throw new SourceReadAborted({ kind: "fatal", reason: `the read was cancelled while ${what}` });
    }
  }

  /**
   * **The Connection's Google account, or the read fails**.
   *
   * It is `connections.provider_account_id` as the `providerAccount` slot bound it, handed over on
   * the `ExtractorContext` — the stored answer and never a fresh one, so the Connection's identity
   * and the Extractor's cannot disagree, and an addressed read builds the same path the walk that
   * named the object would have.
   *
   * ⚠ **Absent is a failed read and never a default.** The column is nullable until the account is
   * bound, so `undefined` is honest rather than a hole — but a Source whose *path* needs the address
   * has exactly two moves and one of them is permanent: **a refused read costs a pulse; a made-up
   * path segment costs a person's folder layout for good.**
   */
  #requireAccount(): string {
    const account = this.#context.providerAccountId;
    if (account === undefined || account.trim().length === 0) {
      throw new CalendarAccountUnknown(this.#context.connectionId);
    }
    return account;
  }
}

/** The buffer's entry — the one shape in this plugin that may be half a series. See `#buffered`. */
interface SeriesComponents {
  master: CalendarEvent | undefined;
  readonly fragments: CalendarEvent[];
  /**
   * ⚠ **The diagnostic of a startless master, if one arrived** — a *string* and not the resource,
   * because nothing downstream may be tempted to compose from it: a tombstone is an absence, and the
   * only thing this plugin does with one is report it [{@link startlessTombstoneOf}].
   */
  tombstonedMaster: string | undefined;
  /** The same for stripped fragments, which are dropped whether or not their master survived. */
  readonly tombstonedFragments: string[];
}

/**
 * **A `calendarList` indexed by id, first entry wins** — the one resolution both read paths use.
 *
 * ⚠ **First and not last, because `corpus.ts` dedupes the same way**: `calendarsToRead` keeps the
 * first occurrence of a repeated id and skips the rest, so resolving to the *last* entry would read
 * a calendar under one entry's rules and then name it with another's. Google is not documented to
 * repeat an id and has never been observed doing so; the rule is written because the two paths used
 * to disagree about it silently, and *which* answer they share matters less than that they share one.
 */
function calendarsById(entries: readonly CalendarListEntry[]): ReadonlyMap<string, CalendarListEntry> {
  const byId = new Map<string, CalendarListEntry>();
  for (const entry of entries) if (!byId.has(entry.id)) byId.set(entry.id, entry);
  return byId;
}

/**
 * The two facts a `calendarList` entry contributes to every series read from it, taken in one place
 * so the walk and the addressed read cannot compute them differently.
 *
 * ⚠ **`undefined` for a calendar absent from `calendarList`, and that case is reachable rather than
 * theoretical**: `corpus.ts`'s first rule reads an **explicitly selected** id
 * whether or not an entry for it is present, so a de-listed calendar is read with no name to give.
 * 26 A3 requires the name to be **dropped rather than fetched** — the alternative is a `calendars.get`
 * per calendar per read for a display string. The price nobody else priced: every file on that
 * calendar re-renders the pulse it leaves the list, and again when it returns.
 */
function calendarFactsOf(
  entry: CalendarListEntry | undefined,
): Pick<CalendarSeriesPlacement, "calendar" | "calendarAccessRole"> {
  return {
    calendar: entry?.summaryOverride ?? entry?.summary,
    calendarAccessRole: entry?.accessRole,
  };
}

/**
 * **The Entity, field by field**.
 *
 * - `stableId` is `<calendarId>~<masterEventId>`, produced by `calendarSeriesIdentity` and by nothing
 *   else. The compound is **required rather than decorative**: Google reuses one event id across
 *   every calendar an invitation lands on, so a bare event id is not unique inside one Connection.
 * - `title` is `paths.ts`'s `calendarSeriesTitle`, so the `#` heading, `moat8_title` and the leaf
 *   show the same string because they are the same call.
 * - `contentAt` is the **master's own start**, which is what buckets the file — and it is
 *   non-optional on `CalendarSeriesRaw`, so there is no `undated/` arm and no wall clock can reach a
 *   path.
 * - ⚠ `breadcrumbs` is **`[]`, always.** Calendar's container is a single calendar id and it is a
 *   path segment computed from `raw.calendarId`, not a chain; `EntityCore.breadcrumbs` does not
 *   survive the export in any case. Gmail is the Source that established using this field by
 *   declining it.
 * - ⚠ `sourceUrl` is Google's own `htmlLink`, **verbatim and never constructed**: the
 *   provider's answer beats our arithmetic, and a details-hidden event carries one even when it
 *   carries almost nothing else.
 * - ⚠ `body` is **`undefined`.** `EntityCore.body` is *"for Sources whose object is prose"*, and a
 *   series is a composition — a rule, a description and its deviations.
 */
function entityOf(raw: CalendarSeriesRaw): Entity<CalendarSeriesRaw> {
  // Through the one door again, and from the *series* id: `seriesIdOf({id})` of a master is the
  // master's id, so this cannot disagree with the address `seriesOf` composed under.
  const identity = calendarSeriesIdentity(raw.calendarId, { id: raw.seriesId });

  return {
    stableId: providerObjectId(identity.sourceObjectId),
    sourceType: GOOGLE_CALENDAR_SOURCE_TYPE,
    title: calendarSeriesTitle(raw),
    kind: identity.kind,
    contentAt: raw.startsAt,
    breadcrumbs: [],
    sourceUrl: raw.master.htmlLink,
    body: undefined,
    raw,
  };
}

/**
 * **One wire `Event` → the properties this corpus renders**.
 *
 * ⚠ **There is no default value anywhere in here.** An absent field stays absent, because Google
 * *strips by omission, not by substitution*: a details-hidden event arrives with ten fields and no
 * `summary`, and the prototype's `f"Event {event_id}"` — a title invented for an event nobody
 * titled — is repudiated.
 */
function eventRawOf(event: CalendarEvent): CalendarEventRaw {
  return {
    eventId: event.id,
    summary: event.summary,
    description: event.description,
    location: event.location,
    status: event.status,
    visibility: event.visibility,
    transparency: event.transparency,
    eventType: event.eventType,
    // ⚠ Unlike `start`, an unparseable `created` is dropped rather than thrown on: it reaches no
    // path and no bucket, so the honest answer for a timestamp we cannot read is not to print one.
    created: dateOrUndefined(event.created),
    htmlLink: event.htmlLink,
    iCalUid: event.iCalUID,
    creator: personOf(event.creator),
    organizer: personOf(event.organizer),
    start: requireWhen(event.start, event, "start"),
    end: whenOf(event.end),
    endTimeUnspecified: event.endTimeUnspecified === true,
    // ⚠ An exception carries none of its own — Google documents `recurrence` as belonging to the
    // master — so this is `[]` for every fragment without a branch saying so.
    recurrence: event.recurrence ?? [],
    attendees: (event.attendees ?? []).map(attendeeRawOf),
    attendeesOmitted: event.attendeesOmitted === true,
    guestsCanSeeOtherGuests: event.guestsCanSeeOtherGuests,
    conferencing: conferencingOf(event),
    hangoutLink: event.hangoutLink,
    attachments: (event.attachments ?? []).map(attachmentRawOf),
  };
}

/**
 * **A fragment: an occurrence that deviates from the rule**.
 *
 * ⚠⚠ **The `cancelled` arm reads three fields and nothing else**, because that is Google's whole
 * guarantee — `id`, `recurringEventId`, `originalStartTime` — and this is a **routine** object:
 * every declined or deleted occurrence of a weekly standup is one. Reaching for `summary` or
 * `updated` here is how the prototype materialised a deleted occurrence on somebody's disk as a file
 * named after its own id.
 *
 * A **modified** exception carries its own resource in full, and never a diff against the master: a
 * diff needs an equality over arrays whose order is the provider's, which would make the file depend
 * on arrival order — the exact impurity the purity law forbids.
 */
function exceptionRawOf(fragment: CalendarEvent): CalendarExceptionRaw {
  const originalStartAt = requireWhen(fragment.originalStartTime, fragment, "originalStartTime");
  return fragment.status === "cancelled"
    ? { kind: "cancelled", eventId: fragment.id, originalStartAt }
    : { kind: "modified", eventId: fragment.id, originalStartAt, event: eventRawOf(fragment) };
}

/**
 * **Sorted by the occurrence they replace, tie-broken on the id**, so the order is a
 * function of the set rather than of the order the pages happened to arrive in.
 *
 * ⚠⚠ **This is the *only* sort of this list in the plugin**. And since the renderer's order is what reaches the
 * bytes. this rule was discarded work whose own comment described the shipped behaviour as a bug. The
 * order belongs to the value rather than to a reader of it — {@link seriesOf} is the sole constructor
 * of `CalendarSeriesRaw`, so *there is no unsorted exception list this plugin can construct*, and a
 * renderer that sorted again could only disagree.
 *
 * ⚠ **On the instant, not on the provider's string.** `2026-08-26T11:15:00+03:00` and
 * `2026-08-26T08:15:00Z` are the same moment written two ways and Google returns whichever the
 * organiser's client sent, so a lexical sort over the raw strings would order two occurrences by
 * their *spelling* — a property of this read rather than of the object.
 *
 * But
 * {@link requireWhen} has **already** computed `millisOf` for every `originalStartAt` above, and
 * would have thrown had it not parsed, so this comparison invents nothing the composition had not
 * already committed to. The interpretation reaches an *order*, never a rendered value: the file
 * still prints Google's own `date` or `dateTime` string verbatim.
 *
 * ⚠ **And `<`/`>` rather than `localeCompare` on the tie-break.** `localeCompare` with no locale
 * uses the runtime's default, so the same two ids could sort differently on two machines — and this
 * order is part of the rendered bytes. Under `alwaysFull` there is no version, so the compared
 * column is a hash of bytes we produced and *nothing downstream could notice* the disagreement
 * [24 item 4]. Code-unit order is the same everywhere, which is the only property this needs.
 */
function byOriginalStartThenId(left: CalendarExceptionRaw, right: CalendarExceptionRaw): number {
  const byStart = millisOf(left.originalStartAt) - millisOf(right.originalStartAt);
  if (byStart !== 0) return byStart;
  return left.eventId < right.eventId ? -1 : left.eventId > right.eventId ? 1 : 0;
}

function personOf(person: EventPerson | undefined): CalendarPersonRaw | undefined {
  return person === undefined ? undefined : { email: person.email, displayName: person.displayName };
}

function attendeeRawOf(attendee: EventAttendee): CalendarAttendeeRaw {
  return {
    email: attendee.email,
    displayName: attendee.displayName,
    responseStatus: attendee.responseStatus,
    organizer: attendee.organizer === true,
    optional: attendee.optional === true,
    resource: attendee.resource === true,
  };
}

function attachmentRawOf(attachment: EventAttachment): CalendarAttachmentRaw {
  return { title: attachment.title, fileUrl: attachment.fileUrl, mimeType: attachment.mimeType };
}

/**
 * ⚠ **The four conference secrets are never read into this pocket at all**. `conferenceSecretsPresent` answers a boolean and the fields it consults are typed
 * `unknown` in `calendar-api.ts`, so the omission is a **compile error** to undo rather than a
 * discipline to keep. `signature` and the two `iconUri`s are dropped here for the same reason and
 * named so the omission is not silent: a server-generated integrity token and two display assets.
 */
function conferencingOf(event: CalendarEvent): CalendarConferencingRaw | undefined {
  const data = event.conferenceData;
  if (data === undefined) return undefined;
  return {
    solutionName: data.conferenceSolution?.name,
    conferenceId: data.conferenceId,
    notes: data.notes,
    entryPoints: (data.entryPoints ?? []).map((entryPoint) => ({
      entryPointType: entryPoint.entryPointType,
      uri: entryPoint.uri,
      label: entryPoint.label,
      meetingCode: entryPoint.meetingCode,
    })),
    secretsOmitted: conferenceSecretsPresent(data),
  };
}

/**
 * **Google's two `when` shapes, kept apart**.
 *
 * Exactly one of `date` and `dateTime` arrives, and the union is what stops a Normalizer inventing a
 * timezone for a bare date. The string is the provider's own,
 * verbatim; no arm of this type holds a converted value.
 */
function whenOf(when: EventDateTime | undefined): CalendarWhen | undefined {
  if (when === undefined) return undefined;
  if (when.date !== undefined) return { kind: "all_day", date: when.date };
  if (when.dateTime !== undefined) return { kind: "timed", dateTime: when.dateTime, timeZone: when.timeZone };
  return undefined;
}

/**
 * ⚠ **A resource with no usable `when` throws, and it does not default**.
 *
 * `CalendarSeriesRaw.startsAt` is non-optional so that there is no `undated/` arm for a Normalizer to
 * fall into and no wall clock that can reach a path — *the prototype's `validDate` fell through to
 * `new Date()` and moved three files every midnight*.
 *
 * ## ⚠⚠ This comment used to say the throw was unreachable, and a live account falsified it in a day
 *
 * The claim was *"every `Event` resource carries a `start` and every exception carries an
 * `originalStartTime`, including the ten-field details-hidden shape, so this is unreachable by
 * construction"*. It is **false**, and the correction is the whole: Google guarantees a
 * cancelled exception only three fields and a deleted event only **one** — its `id` — so a resource
 * with no `start` at all is not a hypothesis, it is documented, and the owner's own calendar produced
 * one on the first day of real use. It ended every read of that Connection, on every pulse, for as
 * long as the resource sat there, because this throw had no row in `errors.ts` and fell through to
 * `fatal`.
 *
 * **The repair is upstream of here, and that is the point.** {@link startlessTombstoneOf} recognises
 * the documented shapes where they enter the corpus, so they never reach this function. What is left
 * for this function to throw on is the residue nothing documents — a resource that is *not* cancelled
 * and still carries no readable `start`, or a `when` whose string will not parse — and `errors.ts` row
 * 0c answers that `unretrievable`, one object at a time.
 *
 * ⚠ So this is **no longer the safe direction by luck**. A throw here used to be safe only because it
 * emitted nothing and deleted nothing; it was never safe *enough*, because it also read nothing else.
 * It is now one skip inside a walk that carries on.
 *
 * ⚠ **It takes the resource and not its id**, because the id is the fact an owner already has and
 * cannot act on. See {@link CalendarEventUndated} and {@link calendarEventShape}.
 */
function requireWhen(when: EventDateTime | undefined, event: CalendarEvent, field: string): CalendarWhen {
  const answered = whenOf(when);
  // Unreadable and absent are the same answer, and it is the same throw: a string we cannot parse is
  // exactly as unable to place a file as no string at all, and `new Date(NaN)` would put every such
  // series in one silent bucket. ⚠ `startlessTombstoneOf` asks this same question through
  // {@link datable}, so the filter and the invariant cannot drift into disagreeing about *usable*.
  if (answered === undefined || !Number.isFinite(millisOf(answered))) {
    throw new CalendarEventUndated(event, field);
  }
  return answered;
}

/**
 * ⚠⚠ **A resource Google has stripped to a tombstone.
 *
 * Answers the diagnostic to report the drop with, or `undefined` for a resource that is an object.
 *
 * ## What a startless resource actually is
 *
 * The listing is made with `singleEvents=false` and `showDeleted=false`, and Google's `Event`
 * reference is explicit that a **cancelled** resource may arrive carrying almost nothing
 * [`developers.google.com/workspace/calendar/api/v3/reference/events`, the `status` field; identical
 * text in the v3 discovery document, verbatim]:
 *
 * > *"Cancelled exceptions are only guaranteed to have values for the `id`, `recurringEventId` and
 * > `originalStartTime` fields populated. The other fields might be empty."*
 *
 * > *"All other cancelled events represent deleted events. Clients should remove their locally synced
 * > copies. … **Deleted events are only guaranteed to have the `id` field populated.**"*
 *
 * > *"If an event changes its organizer (for example via the move operation) and the original
 * > organizer is not on the attendee list, it will **leave behind a cancelled event where only the
 * > `id` field is guaranteed to be populated**."*
 *
 * And they arrive **under our own parameters**: `showDeleted`'s reference text is *"Cancelled
 * instances of recurring events (but not the underlying recurring event) will still be included if
 * `showDeleted` and `singleEvents` are both False"*, while the discovery document's wording for the
 * same parameter is broader still — *"Deleted events will only be included if they affect the
 * synchronization of the repeating event or its instances"*. Two authoritative wordings, and they
 * agree on the only thing this function needs: **`showDeleted=false` is not a promise that no
 * cancelled resource arrives.**
 *
 * ⚠ So there are three shapes, not one: a **cancelled exception** stripped to its three fields (dated
 * by `originalStartTime`, and the ordinary case this plugin composes as a hole); a cancelled exception
 * stripped **below** that minimum; and a **top-level cancelled resource** — a deleted event, a move
 * tombstone, or a cancelled master — carrying `id` and `status` and nothing at all to date it by. The
 * first is an object. The other two are not.
 *
 * ## Why *cancelled* is the gate, and why it is not a status filter
 *
 * Google documents a stripped resource **only** for `status: "cancelled"`. A resource that is not
 * cancelled and still has no readable start is a shape nothing describes, and the difference in what
 * we owe it is total: a tombstone is an **absence** and not enumerating it *performs* the deletion
 * Google is asking for, while a confirmed event we merely cannot date is an **object**, and dropping
 * it would take a person's file off every Device because a string would not parse. So the not-cancelled
 * residue is thrown on and skipped [{@link requireWhen}, `errors.ts` row 0c], and only the documented
 * shapes are dropped.
 *
 *  That one would have dropped a cancelled resource
 * for *being* cancelled, duplicating the request parameter in code; this one drops a resource for
 * carrying no instant, which is a fact about what can be composed from it and which the parameter says
 * nothing about.
 *
 * ⚠ **`originalStartTime` is checked before `start` for a fragment, and only a *modified* fragment
 * needs a `start` at all** — {@link exceptionRawOf}'s cancelled arm reads three fields and never
 * touches `start`, so demanding one here would drop every ordinary cancelled occurrence of every
 * weekly standup in the account.
 */
function startlessTombstoneOf(event: CalendarEvent): string | undefined {
  if (event.status !== "cancelled") return undefined;
  const field = undatedFieldOf(event);
  return field === undefined ? undefined : `${event.id} (no usable ${field}; ${calendarEventShape(event)})`;
}

/**
 * **Which `when` this resource's role requires, when that `when` is not usable** — the one statement
 * of what {@link seriesOf} is about to demand, so the filter and the composition cannot disagree.
 *
 * A master (no `recurringEventId`) is dated by its own `start`; every fragment by the occurrence it
 * replaces; and a *modified* fragment additionally carries a whole resource, which needs a `start` of
 * its own [{@link eventRawOf}].
 */
function undatedFieldOf(event: CalendarEvent): "start" | "originalStartTime" | undefined {
  if (event.recurringEventId === undefined) return datable(event.start) ? undefined : "start";
  if (!datable(event.originalStartTime)) return "originalStartTime";
  if (event.status !== "cancelled" && !datable(event.start)) return "start";
  return undefined;
}

/** *Usable*, asked once — the same question {@link requireWhen} throws on. */
function datable(when: EventDateTime | undefined): boolean {
  const answered = whenOf(when);
  return answered !== undefined && Number.isFinite(millisOf(answered));
}

/** A drop list as one bounded clause — `MAX_LOGGED_DROPS` names, then a count of the rest. */
function named(dropped: readonly string[]): string {
  const rest = dropped.length > MAX_LOGGED_DROPS ? ` (and ${dropped.length - MAX_LOGGED_DROPS} more)` : "";
  return `${dropped.slice(0, MAX_LOGGED_DROPS).join(", ")}${rest}`;
}

/**
 * The instant a `CalendarWhen` names, in UTC milliseconds.
 *
 * ⚠ **An all-day date is anchored at `T00:00:00Z` explicitly** rather than handed to `Date.parse` on
 * its own. A bare `yyyy-mm-dd` is UTC by specification, and writing the anchor removes the question
 * outright — an implementation that ever read it as local time would move an all-day event's
 * `<yyyy>/<mm>` bucket by a day near a month boundary, which is the class of defect that put the
 * prototype's files in the wrong month.
 *
 * It may answer `NaN`, and only {@link requireWhen} ever sees that: every `CalendarWhen` inside a
 * composed `CalendarSeriesRaw` has already been through that guard.
 */
function millisOf(when: CalendarWhen): number {
  return Date.parse(when.kind === "all_day" ? `${when.date}T00:00:00Z` : when.dateTime);
}

/** The same instant as a `Date`, for the one field that is one. */
function instantOf(when: CalendarWhen): Date {
  return new Date(millisOf(when));
}

function dateOrUndefined(value: string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? new Date(millis) : undefined;
}

/**
 * Thrown when a read needs the Connection's Google account and the column is null.
 *
 * **Read-wide on purpose**: it is raised *outside* `ObjectReadFailure`, so `classifyCalendarError`
 * answers `fatal` and the read stops instead of filing one skip per series.
 *
 * ⚠ **Distinct from `CalendarAccountUnidentifiable`**, which is the `providerAccount` slot's — *the
 * provider would not tell us who this is*. This one is *the Connection has not been told yet*. Two
 * failures, two names, both required.
 */
export class CalendarAccountUnknown extends Error {
  constructor(connectionId: string) {
    super(
      `connection ${connectionId} has no provider account id, so this read cannot say whose calendars it is ` +
        "reading — a Calendar path is rooted at google_calendar/<account>/ and a read may not invent one",
    );
    this.name = "CalendarAccountUnknown";
  }
}

/**
 * Thrown when an addressed read is handed something that is not a Calendar address — no `~` at all,
 * or nothing on one side of it.
 *
 * It classifies `fatal`, which is louder than `itemGone` and is the right direction: an address this
 * plugin cannot read is not evidence that anything is gone, and the alternative — guessing a
 * calendar out of the string — hands `events.list` a truncated id whose `404` is row 17's `fatal`
 * anyway, for a reason nothing in the failure names.
 */
export class CalendarAddressUnreadable extends Error {
  constructor(sourceObjectId: string) {
    super(
      `"${sourceObjectId}" is not a Calendar address — the form is <calendarId>~<masterEventId>, split from the ` +
        "last `~`, and this read will not guess which calendar was meant",
    );
    this.name = "CalendarAddressUnreadable";
  }
}

// ⚠ `CalendarEventUndated` used to be declared here and now lives in `errors.ts`, beside the row that
// answers it. The move is the point: while it had no row it fell through to `fatal`, which
// is read-wide, and one event ended every read of a Connection permanently. Its two neighbours here —
// `CalendarAccountUnknown` and `CalendarAddressUnreadable` — stay, because they have no row on purpose.

/**
 * **The slot: two methods, `enumerate` and `fetchObject`** — the port's second arm, because the
 * declaration is `enumeration: { kind: "alwaysFull" }` with `prepare: "byObject"`
 * [`source-plugin.ts`, `AddressableExtractor`].
 *
 * ⚠ **The `WeakMap` is keyed on the `SourceSession`, which is exactly one read's scope** — Drive's
 * precedent, and what makes `fetchObject`'s memo *"the state of the read I am inside"* with no
 * lifetime of its own to leak: the entry dies with the session, a retry gets a fresh one (which it
 * must, because a retried walk re-lists from the top), and two Connections never meet because they
 * never share a session. A miss is not a bug — the addressed `prepare` path arrives with a session
 * this map has never seen — it is simply a cold read.
 *
 * The `endpoints` parameter is what makes this Source drivable without a live account, and
 * `google-calendar.ts` derives `apiHosts` and the budget key from the same value, so the transport's
 * allowlist and the quota bucket cannot be pointed at two places.
 */
export function calendarExtractor(endpoints: CalendarEndpoints): AddressableExtractor<CalendarConfig, CalendarSeriesRaw> {
  const reads = new WeakMap<SourceSession, CalendarRead>();

  const readFor = (session: SourceSession, context: ExtractorContext<CalendarConfig>): CalendarRead => {
    const existing = reads.get(session);
    if (existing !== undefined) return existing;
    const created = new CalendarRead(session, endpoints, context);
    reads.set(session, created);
    return created;
  };

  return {
    // ⚠ `resumable` over a generator that never yields a skip — see this file's header, and
    // `resumable.ts` for why the brand exists and why adding a skip here would be the one change
    // that turns a lost page into a silently short corpus.
    enumerate: (session: SourceSession, context: ExtractorContext<CalendarConfig>) =>
      resumable(readFor(session, context).enumerate()),

    fetchObject: (session: SourceSession, context: ExtractorContext<CalendarConfig>, ref: ObjectRef) =>
      readFor(session, context).one(ref),
  };
}
