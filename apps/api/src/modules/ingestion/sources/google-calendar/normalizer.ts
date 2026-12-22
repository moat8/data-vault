import type { VaultFile } from "../../../export/vault-file.js";
import type { Entity } from "../../entity.js";
import { GOOGLE_CALENDAR_SOURCE_TYPE } from "./config.js";
import { calendarSeriesTitle, calendarVaultPath } from "./paths.js";
import {
  CALENDAR_EVENT_SERIES_KIND,
  type CalendarAttendeeRaw,
  type CalendarAttachmentRaw,
  type CalendarEntryPointRaw,
  type CalendarEventRaw,
  type CalendarExceptionRaw,
  type CalendarPersonRaw,
  type CalendarSeriesRaw,
  type CalendarWhen,
} from "./raw.js";

/**
 * **What a Calendar series is on disk** — one `.md` per series, its exceptions rendered inside it.
 *
 * Path and content are **fused**: the path comes from `paths.ts` and the bytes come from
 * here, and both are functions of `Entity.raw` alone.
 *
 * ## ⚠⚠ The purity law, and why this Source's copy of it has no safety net
 *
 * *nothing enters the file that is not a property of
 * the objects it renders, and nothing that can change without the rendered set changing.* Every field
 * of an `Event` resource passes that test by construction, so the law bites on exactly four classes of
 * non-resource input, each ruled once for the whole file:
 *
 * | Input | Verdict |
 * |---|---|
 * | the **wall clock** — "next occurrence", "N remaining", past/upcoming | **refused**; it is the prototype's midnight defect |
 * | the **locale** — a translated label, a formatted date, a collating order | **refused**; fixed English constants and provider strings verbatim |
 * | **arrival order** — `Map` iteration, page order | **refused**; every list is sorted by a key derived from the resources and tie-broken to a *total* order |
 * | the **container** — the calendar's own properties | one admitted (`moat8_calendar`), three refused  |
 *
 * Under `alwaysFull` there is **no `version`** [24 item 4]: change detection is `path ∨ content_hash`,
 * and the compared column is a hash of bytes *we* produced. So a renderer that reads a clock, a locale
 * or an iteration order re-pages every file on every Device every pulse, **for ever, with nothing else
 * in the system able to notice**. That is why `test/google-calendar-normalizer.test.ts` moves the
 * system clock and the server timezone between two renders and asserts byte identity, and why the
 * sorts below compare code units rather than calling `localeCompare`.
 *
 * ## ⚠ Every line is conditional, and there are exactly two fallback constants
 *
 * A line is emitted **only when the provider supplied the field**. There is no default value anywhere
 * — the prototype's `f"Event {event_id}"` for a missing title and its `_No description._` are both
 * repudiated, because *"we did not copy this"* and *"this was empty"* must never be
 * indistinguishable. The two constants that exist — `(no title)` (`paths.ts`) and
 * {@link CALENDAR_NO_DESCRIPTION} — are unambiguous only because there is no *unread* state to
 * confuse them with: for Calendar the listing **is** the read, so there is no per-object content call
 * to be refused, and this Normalizer therefore returns exactly one content file on every path with no
 * withheld arm at all — unlike both shipped Sources.
 *
 * The one case that could have contradicted that is a **details-hidden** event, and it is closed by
 * a *notice* rather than by a branch in the content: no section below renders differently because a
 * resource was withheld — they simply have less to render — and the single test for hiddenness lives
 * in {@link withheldVisibilityOf}. ⚠ It has **two** call sites and not one: Google
 * withholds per resource, so a withheld occurrence inside a visible series needs the same statement
 * the master gets, or it renders byte-identically to one that was merely moved.
 *
 * ## What is deliberately absent, stated as losses
 *
 * 1. **`updated`, the event's own last-modified time** — refused on Gmail's *built* precedent, where
 *    `moat8_updated_at_source` was deleted because *"it advanced on any modification, including a
 *    label flip"*. Calendar's `updated` moves on a `colorId` change, a reminder edit or a `sequence`
 *    bump, none of which this file renders, so keeping it would convert invisible edits into a
 *    re-download on every Device. The loss is real: an agent cannot ask *when was this last changed*
 *    and cannot sort by staleness. `created` **is** rendered — it is immutable, so it costs nothing.
 *    It is not carried by `raw.ts` at all, so the absence is structural rather than remembered.
 * 2. **Any human rendering or expansion of the `RRULE`** — the largest loss in the file; see
 *    {@link recurrenceSection}.
 * 3. **Anything clock-derived** — next occurrence, occurrences remaining, past/upcoming.
 * 4. **The conference PIN, access code, passcode and password** — ruled, and stated *in the file*;
 *    see {@link conferencingSection}.
 * 5. **`reminders`, `colorId`, `guestsCanModify`, `guestsCanInviteOthers`, `sequence`, `privateCopy`,
 *    `locked`, `conferenceData.signature`, the two `iconUri`s** — display state, per-viewer
 *    notification settings and provider bookkeeping. A file that *"would rewrite itself when somebody
 *    recoloured a calendar"* is `CensusEntry`'s first named failure.
 * 6. **The calendar's `timeZone`, `accessRole` as a fact, and its owner** — the calendar's *name*
 *    reaches the file and the rest does not.  **Attachment bytes** — named and linked, never enumerated and never fetched.
 *
 * (An eighth absence is not ours: **an unmodified occurrence has no resource at all**, so there is
 * nothing to render. {@link occurrencesSection}'s opening paragraph is where the file says so.)
 */

/** The one sentence an event with no `description` renders as. */
const CALENDAR_NO_DESCRIPTION = "_(no description)_";

/**
 * **The fourteen front-matter keys, in the order they are written**.
 *
 * The map repeats the thirteen. The list is the
 * specification and the prose is the miscount. The honest count, and
 * the one `test/google-calendar-normalizer.test.ts` pins:
 *
 * - **fourteen keys in total**, in exactly this order;
 * - **eleven** appear in every file. `moat8_kind`, `moat8_source_type`, `moat8_source_object_id`,
 *   `moat8_account`, `moat8_calendar_id`, `moat8_title`, `moat8_recurring`, `moat8_all_day`,
 *   `moat8_starts_at`, plus `moat8_source_url` and `moat8_ical_uid`, which Google supplies on every
 *   resource **including a details-hidden one** and which are
 *   therefore still written conditionally, because §5.1 forbids a default even for a field nobody has
 *   observed missing;
 * - **three are conditional by rule**. every file on that calendar re-renders the pulse it leaves the
 *   list, and again when it returns), `moat8_ends_at` (omitted under `endTimeUnspecified`) and
 *   `moat8_time_zone` (a timed series carrying `start.timeZone`, and never an all-day one.
 *
 * The membership rule, which is what keeps the list at fourteen: **front matter is what an agent needs
 * to find and place the file without parsing prose; everything else is prose.** `moat8_status` and
 * `moat8_visibility` are content and stay in the detail list; `moat8_attendee_count` and
 * `moat8_occurrence_count` are derivable by reading the file they would sit at the top of.
 */
export const CALENDAR_FRONT_MATTER_KEYS = [
  "moat8_kind",
  "moat8_source_type",
  "moat8_source_object_id",
  "moat8_account",
  "moat8_calendar_id",
  "moat8_calendar",
  "moat8_title",
  "moat8_source_url",
  "moat8_ical_uid",
  "moat8_recurring",
  "moat8_all_day",
  "moat8_starts_at",
  "moat8_ends_at",
  "moat8_time_zone",
] as const;

/**
 * **The Normalizer** — `Entity<CalendarSeriesRaw>` → the one file it lands as.
 *
 * One file per Entity, **always**, and there is no `unretrievable` arm: that word means
 * *the provider will not hand over this object's content*, and Calendar has no per-object content
 * call to refuse — the listing is the read. A details-hidden event is not an instance of it either:
 * the object arrived, with fewer fields than usual, and the file says so in words.
 */
export function normalizeCalendarEntity(entity: Entity<CalendarSeriesRaw>): readonly VaultFile[] {
  const series = entity.raw;
  const placement = calendarVaultPath(series);

  return [
    {
      segments: placement.segments,
      // **UTF-8, like every other Source's `.md`.** `VaultFile.content` is bytes; a Google string is
      // already a JS string, so this is the only encode in the plugin.
      content: new TextEncoder().encode(renderSeries(series, placement.sourceObjectId)),
      kind: placement.kind,
    },
  ];
}

/**
 * The whole file,.0 fixes:
 *
 * ```
 * front matter                     identity, placement, and the when
 * # <title>                        the same string as the leaf and moat8_title
 * > disclosure banner              conditional
 * - detail list                    calendar, when, status, where, who
 * ## Description                   the meeting's own prose
 * ## Recurrence                    the raw RFC 5545 lines
 * ## Attendees                     who, and what they answered
 * ## Conferencing                  how to join, and what was not copied
 * ## Attachments                   named and linked, never held
 * ## Occurrences that differ       the exceptions, sorted
 * ```
 *
 * Front matter first because it is the only part an agent can read without a parser; then the file
 * answers *what is it / what does it say / when does it repeat / who / how to join / what is attached
 * / what deviates*, which is the order the questions are asked in.
 *
 * **The `#` heading repeats `moat8_title`** and both are the same call as the leaf — Gmail's shape and
 * its reason, *"a consumer that strips front matter still gets the subject"*.
 *
 * ⚠ **The `##` sections are a convenience, not a guarantee**, exactly as Gmail says of its `---`
 * separators: a description can contain any line we could pick. HTML is fenced because *its* failure
 * is a renderer swallowing the file, which is a different problem with a cheap fix.
 */
function renderSeries(series: CalendarSeriesRaw, sourceObjectId: string): string {
  const master = series.master;
  const blocks: readonly (string | undefined)[] = [
    frontMatter(series, sourceObjectId),
    `# ${calendarSeriesTitle(series)}`,
    disclosureBanner(series),
    detailList(series),
    descriptionSection(master, MASTER_HEADING, true),
    recurrenceSection(master),
    attendeesSection(master, MASTER_HEADING),
    conferencingSection(master, MASTER_HEADING),
    attachmentsSection(master, MASTER_HEADING),
    occurrencesSection(series),
  ];

  return `${blocks.filter(isPresent).join("\n\n")}\n`;
}

/** The master's sections are `##`; a modified exception's are the same sections one level down. */
const MASTER_HEADING = "##";
/** One deviating occurrence's own heading, between the two. */
const OCCURRENCE_HEADING = "###";
const EXCEPTION_HEADING = "####";

/**
 * **Front matter, `moat8_*` keys, quoted with `JSON.stringify`** — Gmail's rule, not a new precedent.
 *
 * The rule that already distinguishes the two shipped Sources, and which decides that Calendar carries
 * a header at all: **a file we *compose* carries front matter; a file we merely *carry* does not.**
 * Drive's bytes are the person's own document and prepending keys to it would be us editing their
 * document; Gmail's bytes are ours, because a thread has no file at Google. Calendar is Gmail's side
 * of that line.
 *
 * Three keys are worth their own sentence:
 *
 * - **`moat8_source_object_id` is the compound** `<calendarId>~<masterEventId>`, unlike Gmail's bare
 *   thread id, because one event id can name a different object on a different calendar.
 *   `moat8_calendar_id` is **not** a second name for it: it is the half a reader would otherwise have
 *   to parse out, and the split is *from the last `~`*.
 * - **`moat8_source_url` is Google's own `htmlLink`, verbatim, never constructed.** Gmail built its
 *   permalink because Gmail supplies none; Calendar supplies one, and the provider's own answer beats
 *   our arithmetic. ⚠ Accepted limit: it carries no account hint, so it can open in the wrong account
 *   for a person signed into two — the defect Gmail avoided by constructing the link. Constructing one
 *   here would mean guessing Google's undocumented `eid` encoding.
 * - **`moat8_ical_uid` earns its place**: it is the only field that says *this is the same meeting as
 *   that one on another calendar*, which is exactly the situation a calendar shared into two accounts'
 *   lists produces. Immutable, and not a second spelling of the id — `iCalUID` and `id` are different
 *   values with different scopes.
 *
 * ⚠ **Quoting is `JSON.stringify`, not a hand-rolled escaper** — a meeting title with a `"`, a `\` or
 * a newline is routine, and JSON strings are valid YAML 1.2 double-quoted scalars. The fixed constants
 * and the two booleans stay bare, matching Gmail exactly.
 */
function frontMatter(series: CalendarSeriesRaw, sourceObjectId: string): string {
  const master = series.master;
  const lines: string[] = [
    "---",
    `moat8_kind: ${CALENDAR_EVENT_SERIES_KIND}`,
    `moat8_source_type: ${GOOGLE_CALENDAR_SOURCE_TYPE}`,
    `moat8_source_object_id: ${quoted(sourceObjectId)}`,
    `moat8_account: ${quoted(series.account)}`,
    `moat8_calendar_id: ${quoted(series.calendarId)}`,
  ];

  // ⚠ Omitted rather than defaulted for a calendar the corpus read called but `calendarList` did not
  // list: the name must be **dropped rather than fetched**, and a placeholder here
  // would be us naming a calendar Google did not name to us in this read.
  if (series.calendar !== undefined) lines.push(`moat8_calendar: ${quoted(series.calendar)}`);

  lines.push(`moat8_title: ${quoted(calendarSeriesTitle(series))}`);
  if (master.htmlLink !== undefined) lines.push(`moat8_source_url: ${quoted(master.htmlLink)}`);
  if (master.iCalUid !== undefined) lines.push(`moat8_ical_uid: ${quoted(master.iCalUid)}`);

  // `moat8_recurring` states in a key what the prototype could not say at all: its `recurrence` was
  // `embeddable=False`, so *"a weekly stand-up's file was indistinguishable from a one-off meeting"*.
  lines.push(`moat8_recurring: ${master.recurrence.length > 0}`);
  // `moat8_all_day` states **which shape** the two timestamps are in, so a reader never infers it from
  // the string — one of the three defences against the prototype's worst rendering defect, where
  // `calendarEventDate` read `start_date` and never `start_datetime` and **a timed event's file did
  // not say when the event was**. The other two are that these are *named keys* (a missing value is
  // visible in every file rather than being one absent bullet) and that `CalendarWhen` is a union, so
  // a misspelt field is a compile error.
  lines.push(`moat8_all_day: ${master.start.kind === "all_day"}`);
  lines.push(`moat8_starts_at: ${quoted(whenValue(master.start))}`);

  const endsAt = renderableEnd(master);
  if (endsAt !== undefined) lines.push(`moat8_ends_at: ${quoted(whenValue(endsAt))}`);

  const timeZone = master.start.kind === "timed" ? master.start.timeZone : undefined;
  if (timeZone !== undefined) lines.push(`moat8_time_zone: ${quoted(timeZone)}`);

  lines.push("---");
  return lines.join("\n");
}

/**
 * ⚠ `true` on `endTimeUnspecified` means `end` is **present and meaningless**, so there is nothing to
 * render. The key is omitted and {@link eventDetailLines} says so in words: absence
 * plus a statement is distinguishable, and rendering the placeholder as a fact is not.
 */
function renderableEnd(event: CalendarEventRaw): CalendarWhen | undefined {
  return event.endTimeUnspecified ? undefined : event.end;
}

/** Google's own `date` or `dateTime` string, **verbatim, never a converted one**. */
function whenValue(when: CalendarWhen): string {
  return when.kind === "all_day" ? when.date : when.dateTime;
}

/**
 * ⚠⚠ **The details-hidden banner, and its test is a *conjunction***.
 *
 * Google is silent in its documentation about what a hidden event looks like; the live capture
 * answers it. **Google strips by omission, not by substitution**: a hidden resource is an ordinary
 * `Event` with eleven fields simply gone — no `"Busy"` placeholder, no empty string, no `null` —
 * keeping only `id`, `iCalUID`, `etag`, `kind`, `status`, `htmlLink`, `start`, `end`, `updated` and
 * `visibility`. So it *discloses that it exists and when it occupies, and nothing else*.
 *
 * ⚠ **`visibility` alone detects nothing, and a control capture proves it**: an event marked Private
 * on the person's **own** calendar comes back complete, carrying the same `"visibility":"private"`.
 * Owner-side privacy is metadata; reader-side privacy is redaction; the wire says the same word for
 * both. And absence of `summary` alone is not enough either — an untitled event has no `summary`.
 * The test is therefore all three of:
 *
 * 1. `visibility` is `private` **or** `confidential`. The capture observed `private`; `confidential` is included on 26's
 *    ruling and would otherwise render a withheld event as an empty one;
 * 2. The half the captures added, and the load-bearing one;
 * 3. the calendar is **not** ours to write. `undefined` (a calendar
 *    absent from `calendarList`) does not suppress the banner: we cannot claim write access we were
 *    never told about.
 *
 * A file that is merely sparse, about
 * which the banner would say something untrue. And it
 * is the difference between *Google may withhold details at that access level* and *Google withheld
 * this event's details*.
 *
 * **{@link withheldVisibilityOf} is the only test for hiddenness in the file, and that is
 * deliberate.** Every section is conditional already, so a stripped resource renders as a short file
 * whichever shape the stripping takes; what a notice adds is the one thing conditionality cannot say,
 * which is that the silence is **ours to report rather than the organiser's**. Without it,
 * `_(no description)_` would say *this was empty* about something withheld — the
 * `unretrievable`-versus-`gone` distinction this map has already paid for twice.
 *
 * ⚠⚠ **And the test is applied per *resource*, not once for the series**. A series is
 * a master plus every exception, and Google withholds per event: a single withheld occurrence inside
 * an otherwise visible series is routine — one occurrence made private on a calendar shared to us at
 * `reader`. Computed from the master alone, that occurrence rendered **byte-identically** to one that
 * had merely been moved, because a modified exception suppresses the `_(no description)_` fallback as
 * well. {@link exceptionBlock} carries the same three conjuncts and emits {@link withheldNoticeFor}
 * inside the block.
 */
function disclosureBanner(series: CalendarSeriesRaw): string | undefined {
  const visibility = withheldVisibilityOf(series.master, series.calendarAccessRole);
  if (visibility === undefined) return undefined;

  const heldAs =
    series.calendarAccessRole === undefined ? "" : ` on a calendar we hold as \`${series.calendarAccessRole}\``;
  return [
    `> _Google withheld this event's details from us. It is marked \`${visibility}\`${heldAs}, and the`,
    "> resource arrived with no title. A withheld event discloses that it exists and when it occupies;",
    "> Google strips the rest by omission rather than by substitution. What follows is what the API",
    "> returned, so the silences below this line are ours to report and not the organiser's._",
  ].join("\n");
}

/**
 * **The three-conjunct hidden test itself, for one resource** — see {@link disclosureBanner} for what
 * each conjunct is doing and which capture proves it. It answers the provider's own visibility word,
 * because both notices print it rather than collapsing `private` and `confidential`.
 *
 * The calendar's role is a property of the *series* and the other two of the *resource*, which is
 * exactly why this is a function of both rather than a method on either.
 */
function withheldVisibilityOf(event: CalendarEventRaw, calendarAccessRole: string | undefined): string | undefined {
  const visibility = event.visibility;
  if (visibility === undefined || !WITHHOLDING_VISIBILITIES.has(visibility)) return undefined;
  if (event.summary !== undefined) return undefined;
  if (calendarAccessRole !== undefined && CALENDAR_WRITE_ACCESS_ROLES.has(calendarAccessRole)) return undefined;
  return visibility;
}

/**
 * **The same statement as {@link disclosureBanner}, for one occupied line inside a series**.
 *
 * Shorter than the master's banner because the file has already made the long statement wherever the
 * master is withheld too, and because this one has to be legible **inside** an occurrence block. What
 * it may not do is be absent: *"we did not copy this"* and *"this was empty"* must never be
 * indistinguishable, and for a modified exception — which suppresses the `_(no description)_`
 * fallback by rule — the absence of this line is the only thing that would have said *"moved"*.
 */
function withheldNoticeFor(event: CalendarEventRaw, calendarAccessRole: string | undefined): string | undefined {
  const visibility = withheldVisibilityOf(event, calendarAccessRole);
  if (visibility === undefined) return undefined;
  const heldAs = calendarAccessRole === undefined ? "" : ` on a calendar we hold as \`${calendarAccessRole}\``;
  return (
    `> _Google withheld this occurrence's details from us. It is marked \`${visibility}\`${heldAs}, and\n` +
    "> the resource arrived with no title, so the silences below are ours to report and not the\n" +
    "> organiser's._"
  );
}

/** The two words Google documents identically, and the file prints whichever one it was sent. */
const WITHHOLDING_VISIBILITIES = new Set(["private", "confidential"]);

/** The two `accessRole` values that mean *nothing here was hidden from us*. */
const CALENDAR_WRITE_ACCESS_ROLES = new Set(["owner", "writer"]);

/**
 * The detail list: the calendar, the when, what it shows as, where it is and who called it.
 *
 * ⚠ **The calendar's display name is the one genuine tension in this file**. It can change
 * while the rendered set does not, which the widened purity law forbids. The price is stated: a rename re-renders every file on that calendar (~1 250 re-paged on
 * every Device), which is the same volume the name-in-path option pays, minus the delete-then-create.
 * ⚠⚠ It is admissible **only while Calendar is `alwaysFull`**: if 24's recorded upgrade to a census is
 * ever taken, this field must be folded into the version or it goes silently stale for ever.
 */
function detailList(series: CalendarSeriesRaw): string {
  const calendar =
    series.calendar === undefined
      ? `- **Calendar:** \`${series.calendarId}\``
      : `- **Calendar:** ${series.calendar} (\`${series.calendarId}\`)`;

  return [calendar, ...eventDetailLines(series.master, false)].join("\n");
}

/**
 * **One resource's own facts, in one order for the master and for a modified exception**.
 *
 * A modified exception *"renders its own resource in full, with the same field list as the master
 * minus `recurrence`"* — and it is deliberately **not** a diff against the master, because a diff
 * needs an equality over arrays whose order is the provider's, which would make the file depend on
 * arrival order. So it is the same function, plus a `Title:` line where the master has a `#` heading.
 *
 * ⚠ **`- **Starts:**` prints the provider's string and the timezone beside it, never merged**.
 */
function eventDetailLines(event: CalendarEventRaw, withTitle: boolean): readonly string[] {
  const lines: string[] = [];
  const timeZone = event.start.kind === "timed" ? event.start.timeZone : undefined;

  lines.push(`- **Starts:** ${whenValue(event.start)}${timeZone === undefined ? "" : ` (${timeZone})`}`);

  const end = renderableEnd(event);
  if (event.endTimeUnspecified) {
    // ⚠ Not omitted in silence: Google returned an `end` and marked it meaningless, and a file that
    // simply had no `Ends:` line would be indistinguishable from one whose provider sent no end at
    // all. Absence plus a statement is distinguishable; the placeholder rendered as a fact is not.
    lines.push("- **Ends:** not stated — Google marks this event's end time as unspecified, so none is rendered");
  } else if (end !== undefined) {
    lines.push(`- **Ends:** ${endValue(end)}`);
  }

  if (withTitle && event.summary !== undefined) lines.push(`- **Title:** ${event.summary}`);
  if (event.transparency !== undefined) lines.push(`- **Shows as:** ${showsAs(event.transparency)}`);
  if (event.eventType !== undefined) lines.push(`- **Event type:** ${event.eventType}`);
  if (event.status !== undefined) lines.push(`- **Status:** ${event.status}`);
  if (event.visibility !== undefined) lines.push(`- **Visibility:** ${event.visibility}`);
  if (event.location !== undefined) lines.push(`- **Location:** ${event.location}`);

  const organiser = event.organizer === undefined ? undefined : personLine(event.organizer);
  if (organiser !== undefined) lines.push(`- **Organiser:** ${organiser}`);
  const creator = event.creator === undefined ? undefined : personLine(event.creator);
  if (creator !== undefined) lines.push(`- **Creator:** ${creator}`);

  // `created` is rendered where `updated` is refused, and the difference is that this one is
  // **immutable**: it answers a question `updated` cannot and it costs no churn.
  // ISO 8601 UTC through `Date.prototype.toISOString`, which is Gmail's built idiom and — unlike every
  // `toLocale*` — has no locale and no host-timezone input.
  if (event.created !== undefined) lines.push(`- **Created:** ${event.created.toISOString()}`);

  return lines;
}

/**
 * ⚠ **An all-day `end` is exclusive, and the line says so**:
 * *an all-day event on the 3rd has `end.date = 2026-08-04`*. Off-by-one is the documented default
 * failure mode, and a file agents read must not leave the convention to be guessed.
 *
 * The last day is arithmetic on the provider's own string with no timezone and no clock in it — the
 * same UTC device `contentAt` uses. A `date` that does not parse gets the bare value and no
 * parenthetical: inventing a day we could not compute would be worse than saying less.
 */
function endValue(end: CalendarWhen): string {
  if (end.kind !== "all_day") return end.dateTime;
  const lastDay = dayBefore(end.date);
  return lastDay === undefined ? end.date : `${end.date} (exclusive — the last day is ${lastDay})`;
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function dayBefore(date: string): string | undefined {
  const match = ISO_DATE.exec(date);
  if (match === null) return undefined;
  const [, year, month, day] = match;
  const previous = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day) - 1));
  return previous.toISOString().slice(0, 10);
}

/**
 * A third value would be one Google added, and guessing
 * what it means is exactly the class of inference this map refuses.
 */
function showsAs(transparency: string): string {
  if (transparency === "opaque") return "busy";
  if (transparency === "transparent") return "free";
  return transparency;
}

/** `Display Name <address>`, or whichever half Google supplied, or nothing at all. */
function personLine(person: CalendarPersonRaw): string | undefined {
  if (person.displayName !== undefined && person.email !== undefined) {
    return `${person.displayName} <${person.email}>`;
  }
  if (person.displayName !== undefined) return person.displayName;
  return person.email === undefined ? undefined : `<${person.email}>`;
}

/**
 * **The description, fenced as `html`, *always***.
 *
 * Calendar supplies **no content type** for `description`, and the prior art observed it carrying
 * `<br>` and `<a href>` in practice with nothing sanitising it. Gmail's built rule transfers whole —
 * the fence is one backtick longer than the longest backtick run inside the body — and so does its
 * reason, with one substitution: an unclosed tag or an unterminated `<!--` would otherwise swallow
 * **every section below it**, and on this file that is the attendees, the join link and the
 * exceptions.
 *
 * ⚠ **Fenced always, not when it looks like HTML.** A `<`-sniffing heuristic is the class of rule this
 * map has repudiated twice and its failure mode is silent. The cost is stated: a plain-text
 * description renders inside a code fence, which is ugly for a person and lossless for the agent these
 * files are written for.
 *
 * `withFallback` is `true` for the master and `false` for a modified exception: the file's own silence
 * about *its* meeting deserves a sentence, while an exception that changed only its time has no
 * description to be silent about, and printing the constant under every one of them would say
 * something about the provider that is not true.
 */
function descriptionSection(event: CalendarEventRaw, heading: string, withFallback: boolean): string | undefined {
  if (event.description === undefined) {
    return withFallback ? `${heading} Description\n\n${CALENDAR_NO_DESCRIPTION}` : undefined;
  }
  return `${heading} Description\n\n${fenced(event.description, "html")}`;
}

/**
 * **The raw RFC 5545 lines, verbatim, one per line, inside a fence — and no human sentence**.
 *
 * `recurrence[]` is *"an array of strings representing one or several RRULE, RDATE or EXDATE
 * properties"*, and the resource definition adds `EXRULE`. What Google hands back is Google's
 * spelling, not the person's — the live capture shows a `WKST=MO` nobody typed — so it is copied and
 * never re-emitted.
 *
 * Expanding RFC 5545 correctly means
 * `BYSETPOS`, `UNTIL`-versus-`COUNT`, `RDATE`, `EXDATE` and a deprecated-but-emitted `EXRULE`, so the
 * sentence would be **derived and sometimes wrong**; *a wrong sentence sitting beside a correct rule
 * is the `_No body_` class of defect*, because the reader cannot tell which of the two to believe; and
 * the map has **already priced the absence**. ruling 3's stated accepted cost is *"an agent asking
 * 'what do I have on Tuesday' must read an `RRULE` itself"*. Rendering a summary sentence would
 * quietly un-accept a cost the owner accepted.
 *
 * *Rejected: a hand-rolled RRULE-to-English renderer — derived, fallible, and it contradicts an accepted cost of ruling 3.*
 * *Rejected: an `rrule`-style dependency — same objection plus a dependency whose output would have to be pinned for path and byte stability.*
 */
function recurrenceSection(master: CalendarEventRaw): string | undefined {
  if (master.recurrence.length === 0) return undefined;
  return `${MASTER_HEADING} Recurrence\n\n${fenced(master.recurrence.join("\n"), "")}`;
}

/**
 * **Attendees, verbatim, with their responses — and the two truth-flags**.
 *
 * Ruling 5 is explicit that these stay, and its amendment re-confirmed it against the privacy
 * objection in as many words: *"Attendee addresses stay — they are the fact the object exists for."*
 * `responseStatus` is Google's own string and is never translated.
 *
 * ⚠ **`attendeesOmitted` is rendered as a sentence**, because it is a truth-flag on the rendering
 * itself: *a file rendered from an event with `attendeesOmitted: true` is an incomplete rendering that
 * looks complete*. `maxAttendees` is never sent, so the caller-side cause of the flag is unreachable
 * by construction and the flag can only ever be the provider's own doing.
 *
 * ⚠ **`guestsCanSeeOtherGuests: false` is rendered only when false**, because it explains an absence
 * that would otherwise read as *nobody was invited*.
 */
function attendeesSection(event: CalendarEventRaw, heading: string): string | undefined {
  const listed = attendeesSortedByAddress(event.attendees).map(attendeeLine);
  const notes: string[] = [];

  if (event.attendeesOmitted) {
    notes.push(
      "_Google did not return this event's full attendee list (`attendeesOmitted`), so what is listed here is\n" +
        "less than who was invited._",
    );
  }
  if (event.guestsCanSeeOtherGuests === false) {
    notes.push(
      "_The organiser hid the guest list from other guests, so a short or empty list here is a sharing setting\n" +
        "rather than a meeting nobody was invited to._",
    );
  }

  if (listed.length === 0 && notes.length === 0) return undefined;
  const body = [listed.join("\n"), ...notes].filter((block) => block.length > 0).join("\n\n");
  return `${heading} Attendees\n\n${body}`;
}

/**
 * ⚠ **Sorted by address, tie-broken on the whole rendered line, and compared by code unit.**
 *
 * The order has to be a function of the *set* rather than of the care the Extractor took
 * (`gmail/normalizer.ts`'s rule), and it has to be **total**: two attendees sharing an address — or
 * carrying none at all — would otherwise keep whatever order the response had, which is a property of
 * this read rather than of the meeting.
 *
 * ⚠⚠ **`localeCompare` is deliberately not used here.** Gmail's tie-break calls it on message ids,
 * which are ASCII hex and therefore locale-proof; these keys are human strings, and `localeCompare`'s
 * collation depends on the host's ICU data and default locale. Under `alwaysFull` there is no version
 * to catch it: a Vault whose bytes depended on the server's locale would re-page every Device the day
 * the locale moved, with nothing able to notice. Code-unit order is ugly to a human and identical on
 * every machine, which is the trade this file makes everywhere.
 */
function attendeesSortedByAddress(attendees: readonly CalendarAttendeeRaw[]): readonly CalendarAttendeeRaw[] {
  return [...attendees].sort(
    (left, right) =>
      compareCodeUnits(left.email ?? "", right.email ?? "") ||
      compareCodeUnits(attendeeLine(left), attendeeLine(right)),
  );
}

/**
 * `- Bob Chen <bob@example.com> — accepted (organiser)`, with every part omitted when Google did not
 * send it. An attendee carrying neither an address nor a name renders as the pieces that remain rather
 * than as an invented placeholder — the fixed-constant budget for this file is two, and neither of
 * them is *"somebody"*.
 */
function attendeeLine(attendee: CalendarAttendeeRaw): string {
  const parts: string[] = [];
  const who = personLine({ email: attendee.email, displayName: attendee.displayName });
  if (who !== undefined) parts.push(who);
  if (attendee.responseStatus !== undefined) parts.push(`— ${attendee.responseStatus}`);
  if (attendee.organizer) parts.push("(organiser)");
  if (attendee.optional) parts.push("(optional)");
  if (attendee.resource) parts.push("(resource)");
  return `- ${parts.join(" ")}`;
}

/**
 * **Conferencing: the join link is kept, four fields never existed here, and the file says so when
 * something was left out**.
 *
 * - **Kept**: every entry point's `entryPointType`, `uri`, `label` and `meetingCode`; the conference
 *   solution's `name`; `conferenceId`; `notes`; and the top-level `hangoutLink` **only when
 *   `conferenceData` is absent**, so the same link is never printed twice.
 * - **Omitted**: `pin`, `accessCode`, `passcode`, `password`.
 * - ⚠ **`meetingCode` is kept and the amendment's four-item list is not an oversight**: a Meet meeting
 *   code is the `abc-defg-hij` **inside the join URI** — the same object the person forwards in every
 *   invitation — while a PIN or a passcode is a credential rendered as a labelled field. Omitting the
 *   code while printing the URI that contains it would be theatre.
 * - **Also omitted**: `conferenceData.signature` (a server-generated integrity token) and the two
 *   `iconUri`s (display assets).
 *
 * ⚠⚠ **The omission is structural rather than a redaction, and it happens one layer up.** The four
 * fields are never read off the wire into `CalendarConferencingRaw` at all, so this function *cannot*
 * print them however it is edited; all that reaches here is
 * {@link CalendarConferencingRaw.secretsOmitted}, one bit that is true only when one of the four was
 * actually present. ⚠ **The notice therefore fires only when something was actually omitted** — a
 * notice on every file would make *"a secret was withheld"* and *"there was no secret"*
 * indistinguishable, which is this map's standing rule wearing the opposite clothes. The live capture
 * shows the common case has nothing to omit: an ordinary Meet conference carries one `video` entry
 * point and no secret field at all.
 *
 * ⚠ **And it is not a guarantee about the file.** `notes` and `description` are prose we copy whole,
 * and an organiser who typed *"PIN: 4417"* into either has put it in the Vault. We do not scan prose
 * for secrets: that is a heuristic with silent false negatives and lossy false positives, and it would
 * mean editing a person's own words.
 */
function conferencingSection(event: CalendarEventRaw, heading: string): string | undefined {
  const conferencing = event.conferencing;
  const lines: string[] = [];

  if (conferencing === undefined) {
    // The top-level link, and only in the arm where there is no `conferenceData` to have printed it.
    if (event.hangoutLink !== undefined) lines.push(`- ${event.hangoutLink}`);
  } else {
    for (const entryPoint of conferencing.entryPoints) {
      lines.push(entryPointLine(entryPoint, conferencing.solutionName));
    }
    if (conferencing.conferenceId !== undefined) lines.push(`- **Conference id:** ${conferencing.conferenceId}`);
    if (conferencing.notes !== undefined) lines.push(`- **Notes:** ${conferencing.notes}`);
  }

  const secretsOmitted = conferencing?.secretsOmitted ?? false;
  if (lines.length === 0 && !secretsOmitted) return undefined;

  const notice = secretsOmitted
    ? "_Not copied into the Vault: this event's conference PIN / access code / passcode / password.\n" +
      "The join link above is kept._"
    : undefined;

  const body = [lines.join("\n"), notice].filter(isPresent).filter((block) => block.length > 0);
  return `${heading} Conferencing\n\n${body.join("\n\n")}`;
}

/** `- **video** — https://meet.google.com/abc-defg-hij (Google Meet)`, with every part conditional. */
function entryPointLine(entryPoint: CalendarEntryPointRaw, solutionName: string | undefined): string {
  const parts: string[] = [entryPoint.entryPointType === undefined ? "-" : `- **${entryPoint.entryPointType}**`];
  if (entryPoint.uri !== undefined) parts.push(`— ${entryPoint.uri}`);
  // The entry point's own label first, because a `phone` entry's label is the country it dials and the
  // solution name is the same string on every row; the solution name is the fallback so a link is
  // never printed with nothing saying what it is.
  const label = entryPoint.label ?? solutionName;
  if (label !== undefined) parts.push(`(${label})`);
  if (entryPoint.meetingCode !== undefined) parts.push(`— meeting code ${entryPoint.meetingCode}`);
  return parts.join(" ");
}

/**
 * **Attachments: named and linked, *not enumerated***.
 *
 * The consequence is the point: **no Manifest row, no id, no `content_hash`, no CHECK constraint
 * touched** — one line of text inside a file we were writing anyway. Calendar's case is easier than
 * Gmail's, because `fileId` is a **Drive** file id and following it would be a different API, host,
 * quota and scope: *"the Calendar API simply has nothing to follow it with."*
 */
function attachmentsSection(event: CalendarEventRaw, heading: string): string | undefined {
  if (event.attachments.length === 0) return undefined;
  const lines = event.attachments.map(attachmentLine);
  return [
    `${heading} Attachments`,
    "",
    ...lines,
    "",
    "_The attachment bytes are not held in this Vault; the links above are the provider's own._",
  ].join("\n");
}

function attachmentLine(attachment: CalendarAttachmentRaw): string {
  const parts: string[] = [];
  if (attachment.title !== undefined) parts.push(attachment.title);
  if (attachment.fileUrl !== undefined) parts.push(`— ${attachment.fileUrl}`);
  if (attachment.mimeType !== undefined) parts.push(`(${attachment.mimeType})`);
  return `- ${parts.join(" ")}`;
}

/**
 * **The exceptions, sorted — and the list this file cannot contain**.
 *
 * Present whenever the series has any fragment **or** the master carries `recurrence[]`, so a series
 * of one has no section and `moat8_recurring: false` says why, and a master that stopped recurring but
 * still owns fragments keeps its section.
 *
 * ⚠ **The loss this section makes visible: the file never lists when the meeting actually happens.**
 * It carries a rule and the deviations from it; *an unmodified occurrence is nothing — not an object,
 * not a fragment, not a skip, not a row* — and has no resource to render. That is ruling 3's accepted
 * cost arriving in the rendering, and the opening paragraph states it here rather than leaving it to
 * be discovered by whoever greps for a date.
 */
function occurrencesSection(series: CalendarSeriesRaw): string | undefined {
  if (series.exceptions.length === 0 && series.master.recurrence.length === 0) return undefined;

  const blocks = [
    `${MASTER_HEADING} Occurrences that differ from the rule`,
    "Google returns a resource only for occurrences that were changed or cancelled. Every other occurrence\n" +
      "is named by the rule above and has no resource of its own.",
    // ⚠⚠ **Rendered in the order they arrive, because they arrive sorted and this file may not sort
    // them a second way**. `seriesOf` — `CalendarSeriesRaw`'s sole constructor —
    // orders every exception list by the **instant** of `originalStartAt`, tie-broken on the event
    // id; this file used to re-sort them by the provider's own *string*, and since the renderer's
    // order is what lands in the bytes, the constructor's rule was discarded work and the two
    // comments explaining the two rules contradicted each other. One sort, at the constructor, where
    // it is a property of the value rather than of one of its readers.
    ...series.exceptions.map((exception) => exceptionBlock(exception, series.calendarAccessRole)),
  ];
  return blocks.join("\n\n");
}

/**
 * One deviating occurrence.
 *
 * ⚠⚠ **A cancelled exception renders from three fields and nothing else**, because Google guarantees
 * only `id`, `recurringEventId` and `originalStartTime` on one — and it is a **routine** object: every
 * declined or deleted occurrence of a weekly standup is one. Any renderer that reaches for `summary`
 * or `updated` here crashes or lies, which is the prototype's exact failure, where a deleted
 * occurrence *"materialised on somebody's disk as a file named after its own id"*. The union in
 * `raw.ts` is what makes reaching for them a compile error rather than a code review. ⚠ Observed, a
 * cancelled exception arrives **complete** — 18 fields — but Google documents a *minimum*, and a
 * minimum honoured generously today is still a minimum.
 *
 * **A modified exception renders its own resource in full**, minus `recurrence` (an exception carries
 * no rule) and minus the `_(no description)_` constant, with its sections one heading level down. It
 * is **not** a diff against the master: a diff needs an equality over arrays whose order is the
 * provider's, and an order-sensitive comparison would make the file depend on arrival order — the
 * exact impurity this file forbids. An absurd 3 650-exception
 * series is ~7 MB against a 100 MiB delivery ceiling, so no cap is written.
 */
function exceptionBlock(exception: CalendarExceptionRaw, calendarAccessRole: string | undefined): string {
  const originally = whenValue(exception.originalStartAt);

  if (exception.kind === "cancelled") {
    return (
      `${OCCURRENCE_HEADING} Cancelled — originally ${originally}\n\n` +
      "_Google guarantees only the id, the series id and the original start on a cancelled occurrence, so\n" +
      "there is nothing further to render._"
    );
  }

  const event = exception.event;
  const blocks: readonly (string | undefined)[] = [
    // Still reads *Moved*, and the bullets beneath it tell the truth; the
    // alternative was inventing a word the specification does not use.
    `${OCCURRENCE_HEADING} Moved — originally ${originally}`,
    // ⚠⚠ **The one line that separates a withheld occurrence from a moved one**. Both
    // render a heading, a `Starts:` and nothing else; without this the file says *moved* about an
    // occurrence Google refused to describe. Placed above the bullets, exactly where the master's
    // banner sits relative to its detail list.
    withheldNoticeFor(event, calendarAccessRole),
    eventDetailLines(event, true).join("\n"),
    descriptionSection(event, EXCEPTION_HEADING, false),
    attendeesSection(event, EXCEPTION_HEADING),
    conferencingSection(event, EXCEPTION_HEADING),
    attachmentsSection(event, EXCEPTION_HEADING),
  ];
  return blocks.filter(isPresent).join("\n\n");
}

/**
 * ⚠ **A fence one backtick longer than the longest backtick run inside the body** — Gmail's built
 * rule, transferred whole with its reason [`gmail/normalizer.ts`].
 *
 * The run-counting is not decoration: a description carrying pasted markdown closes a three-backtick
 * fence early and puts the rest of the meeting — and every section after it — outside the block.
 *
 * It is a second copy of a four-line function rather than a lift into `export/`, and the choice is
 * stated rather than defaulted: `export/` owns *paths*, a shared markdown helper would couple two
 * Sources' rendering to one place where a change for one is a change for both, and the two copies are
 * pinned byte-for-byte by their own Sources' tests. It does, line for line.
 */
function fenced(body: string, info: string): string {
  const longestRun = Math.max(0, ...[...body.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = "`".repeat(Math.max(MIN_FENCE, longestRun + 1));
  return `${fence}${info}\n${body}\n${fence}`;
}

/** The shortest legal markdown fence, which is also the floor for the one above. */
const MIN_FENCE = 3;

/** A YAML double-quoted scalar, via the one escape set that is already correct — see {@link frontMatter}. */
function quoted(value: string): string {
  return JSON.stringify(value);
}

/** Code-unit order: identical on every machine, unlike `localeCompare` — see {@link attendeesSortedByAddress}. */
function compareCodeUnits(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function isPresent(block: string | undefined): block is string {
  return block !== undefined;
}
