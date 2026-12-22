/**
 * **`Entity.raw` for a Calendar series — the rendered set, and nothing that is not a property of it**.
 *
 * Two types one layer apart, and the split is the idiom both shipped Sources use: `calendar-api.ts`'s
 * `CalendarEvent` is what `events.list` returns — every field Google sends, including the ones this
 * corpus does not render — and the types here are what the Normalizer reads. `DriveFile` versus
 * `DriveObjectRaw`, `GmailThread` versus `GmailThreadRaw`, with Calendar's nouns.
 *
 * ## The object is a **series**.
 *
 * A **series** is one master resource plus every exception of that master; a non-recurring event is a
 * *series of one*, the same type with an empty `recurrence`. A **fragment** — a modified or a
 * cancelled exception — is never an object, never a Manifest row and never an address. An
 * **occurrence** the RRULE merely names is not a resource at all, so it is *nothing*: not an object,
 * not a fragment, not a skip, not a row.
 *
 * ⚠⚠ **{@link CalendarSeriesRaw} has exactly one constructor and it takes both halves**. The Extractor's `seriesOf(master, fragments)` is it; there is no partial-series
 * type to hold and therefore none to pass, which is what makes a half-composed series *unrepresentable*
 * rather than merely avoided. Every list below is `readonly` and every field is populated once, so a
 * later author cannot append a fragment to a series that has already been emitted.
 *
 * ## What is deliberately **not** here, each with the reason it was refused
 *
 * - **`updated`, the event's own last-modified time.** It moves on a `colorId` change, a reminder
 *   edit or a `sequence` bump — none of which this file renders — so carrying it would convert
 *   invisible edits into a re-download on every Device. Gmail deleted `moat8_updated_at_source` for
 *   exactly this. `created` **is** carried: it is immutable, so it costs nothing.
 * - **`reminders`, `colorId`, `guestsCanModify`, `guestsCanInviteOthers`, `sequence`, `privateCopy`,
 *   `locked`.** Per-viewer notification settings, display state and provider bookkeeping — a file
 *   that *"would rewrite itself when somebody recoloured a calendar"* is `CensusEntry`'s first named
 *   failure (`source-plugin.ts`).
 * - **The conference PIN, access code, passcode and password**. Not
 *   carried and then dropped by the Normalizer — **never read off the wire into this pocket at all**,
 *   so the omission is structural. {@link CalendarConferencingRaw.secretsOmitted} is the one bit that
 *   survives, and it exists so the file's *"we did not copy this"* notice can fire **only** when
 *   something was actually omitted.
 * - **`conferenceData.signature` and the two `iconUri`s** — a server-generated integrity token and
 *   display assets.
 * - **The calendar's `timeZone`, `accessRole` as a fact, and its owner**. `accessRole` is
 *   carried once, on the series, as an **input to the disclosure banner** and to nothing else — see
 *   {@link CalendarSeriesRaw.calendarAccessRole}.
 * - **Attachment bytes, and any Drive call to fetch them.** `fileId` is a *Drive* file id: following
 *   it is a different API, host, quota and scope, and *"the Calendar API simply has nothing to follow
 *   it with"*.
 * - **Anything clock-derived** — next occurrence, occurrences remaining, past/upcoming. Under
 *   `alwaysFull` there is no `version` at all, so the compared column is a hash of bytes **we**
 *   produced and nothing downstream can catch a renderer that reads a clock.
 */

/**
 * **What a Calendar object *is*** — `EntityCore.kind`, `manifest_files.kind`, and the `kind` of every
 * `VaultFile` this Source produces.
 *
 * One constant in the raw pocket's own file, beside {@link CALENDAR_NO_TITLE}, because three files
 * need it and none of them may own it: the Extractor stamps it on the Entity, `paths.ts` reads it,
 * and the Exporter matches a file to its Manifest row on it. *"A second spelling in this file would
 * be a census naming rows the Manifest does not hold, and reconciliation deleting the Connection's
 * whole corpus"* (`gmail/paths.ts`).
 *
 * `event_series` and not `event`: `kind` is the Source's own vocabulary, the object is the series
 * rather than any one occurrence, and the word is the only place in the Manifest where ruling 3 is
 * visible.
 */
export const CALENDAR_EVENT_SERIES_KIND = "event_series";

/**
 * The title a series whose master carries no `summary` renders — in the front matter, in the `#`
 * heading and in the leaf, so all three agree.
 *
 * A name that opens with the Normalizer's own separator and reads
 * as a bug in the Vault rather than as an event nobody titled.
 *
 * ⚠ Two live shapes reach it and only one is an accident: an untitled event, and **an event whose
 * details Google withheld from us** — a hidden resource arrives with `summary` simply absent
 * . `paths.ts`'s `calendarSeriesTitle` is where the constant
 * is applied, and `normalizer.ts`'s banner is what keeps the second case from reading as the first.
 */
export const CALENDAR_NO_TITLE = "(no title)";

/**
 * **When something happens, in Google's own two shapes and never merged into one**.
 *
 * A union rather than two optional strings, for `GmailMessageRaw.body`'s reason one layer down. *an
 * all-day event specifies no time*, so a type that let `date` and `dateTime` both be absent. The string is the provider's own, verbatim, and no arm of this type holds a
 * converted value.
 *
 * The prototype's worst rendering defect lived exactly here: `calendarEventDate` read `start_date` and
 * never `start_datetime`, so **a timed event's file did not say when the event was**
 * [`calendar-prior-art.md` §2.3, §3.3]. A misspelt field is a compile error against this type.
 */
export type CalendarWhen =
  | { readonly kind: "all_day"; readonly date: string }
  | { readonly kind: "timed"; readonly dateTime: string; readonly timeZone: string | undefined };

/** A person as Calendar names one — an address, and a display name if Google supplied one. */
export interface CalendarPersonRaw {
  readonly email: string | undefined;
  readonly displayName: string | undefined;
}

/**
 * One attendee, verbatim, with what they answered.
 *
 * Ruling 5's amendment re-confirmed these against the privacy objection in as many words: *"Attendee
 * addresses stay — they are the fact the object exists for."* `responseStatus` is Google's own string
 * (`needsAction`, `declined`, `tentative`, `accepted`) and is never translated.
 */
export interface CalendarAttendeeRaw {
  readonly email: string | undefined;
  readonly displayName: string | undefined;
  readonly responseStatus: string | undefined;
  readonly organizer: boolean;
  readonly optional: boolean;
  readonly resource: boolean;
}

/** One way into a conference — the join link and its label, and nothing that unlocks it. */
export interface CalendarEntryPointRaw {
  readonly entryPointType: string | undefined;
  readonly uri: string | undefined;
  readonly label: string | undefined;
  /**
   * ⚠ **Kept, and the amendment's four-item list is not an oversight**. A Meet meeting code
   * is the `abc-defg-hij` **inside the join URI** — the same object a person forwards in every
   * invitation — while a PIN or a passcode is a credential rendered as a labelled field. Omitting
   * this while printing the URI that contains it would be theatre.
   */
  readonly meetingCode: string | undefined;
}

/** How to join, and the one bit that says something was left out. */
export interface CalendarConferencingRaw {
  readonly solutionName: string | undefined;
  readonly conferenceId: string | undefined;
  readonly notes: string | undefined;
  readonly entryPoints: readonly CalendarEntryPointRaw[];
  /**
   * ⚠⚠ **True only when a `pin`, `accessCode`, `passcode` or `password` was actually present on the
   * wire**.
   *
   * The values themselves never reach this pocket, so this boolean is all the Normalizer has to
   * decide the notice with — and that is the point: *a notice on every file would make "a secret was
   * withheld" and "there was no secret" indistinguishable*, which is this map's standing rule wearing
   * the opposite clothes. The live captures make the case concrete: an ordinary Meet conference
   * carries a `video` entry point and **no secret field at all**, so the common case has nothing to
   * omit.
   *
   * ⚠ **It is not a guarantee about the file.** `notes` and `description` are prose we copy whole,
   * and an organiser who typed *"PIN: 4417"* into either has put it in the Vault. We do not scan
   * prose for secrets: that is a heuristic with silent false negatives, and it would mean editing a
   * person's own words.
   */
  readonly secretsOmitted: boolean;
}

/** An attachment: **named and linked, never enumerated and never fetched**. */
export interface CalendarAttachmentRaw {
  readonly title: string | undefined;
  readonly fileUrl: string | undefined;
  readonly mimeType: string | undefined;
}

/**
 * **One resource this series renders** — the master, or a modified exception. Every field is a
 * property of that resource.
 *
 * ⚠ **Every field but the id is optional, and that is the live shape rather than defensiveness.** A
 * hidden event arrives with ten fields and no `summary`, `description`, `location`, `creator`,
 * `organizer`, `created`, `conferenceData` or `eventType` at all — *Google strips by omission, not by
 * substitution*, with no `"Busy"` placeholder, no empty string and no `null`
 * . So there is **no default value anywhere in the renderer**: an
 * absent field produces no line, and the prototype's `f"Event {event_id}"` is repudiated.
 */
export interface CalendarEventRaw {
  readonly eventId: string;
  /**
   * ⚠ Absent on an untitled event **and** on one whose details were withheld, which is why the
   * hidden-event test is the **conjunction** `visibility === "private"` **and** `summary` absent: an
   * event marked Private on the person's *own* calendar comes back complete carrying the same word
   * . Neither half detects it alone.
   */
  readonly summary: string | undefined;
  /** Fenced as `html` **always**, never sniffed — a `<`-test is the class of rule this map has repudiated twice. */
  readonly description: string | undefined;
  readonly location: string | undefined;
  /** Google's own word — `confirmed`, `tentative`, `cancelled`. Never translated. */
  readonly status: string | undefined;
  /**
   * Google's own word — `default`, `public`, `private`, `confidential`. **Present only when it is not
   * the default**: default visibility is expressed by the key not being there at all.
   */
  readonly visibility: string | undefined;
  /** `opaque` / `transparent` — the file's *"Shows as: busy"* line [26's worked file]. */
  readonly transparency: string | undefined;
  /** `default`, `birthday`, `focusTime`, `fromGmail`, `outOfOffice`, `workingLocation` — a documented closed enum, rendered and **never filtered on**. */
  readonly eventType: string | undefined;
  /** Immutable, which is the whole reason it survives where `updated` does not. */
  readonly created: Date | undefined;
  /** Google's own `htmlLink`, verbatim, **never constructed** — the provider's answer beats our arithmetic. */
  readonly htmlLink: string | undefined;
  /** The only field that says *this is the same meeting as that one on another calendar*. */
  readonly iCalUid: string | undefined;
  readonly creator: CalendarPersonRaw | undefined;
  readonly organizer: CalendarPersonRaw | undefined;
  readonly start: CalendarWhen;
  /** ⚠ **Exclusive** for an all-day series, and the file says so on the line itself. */
  readonly end: CalendarWhen | undefined;
  /** ⚠ `true` means `end` is present **and meaningless**, so `moat8_ends_at` is omitted and the detail list says so in words. */
  readonly endTimeUnspecified: boolean;
  /** Raw RFC 5545 lines — `RRULE`, `RDATE`, `EXDATE`, `EXRULE` — rendered verbatim inside a fence, with **no human sentence**. */
  readonly recurrence: readonly string[];
  readonly attendees: readonly CalendarAttendeeRaw[];
  /** ⚠ A truth-flag on the rendering itself: a file rendered from an event with this set *"is an incomplete rendering that looks complete"*. */
  readonly attendeesOmitted: boolean;
  /** Rendered only when `false`, because it explains an absence that would otherwise read as *nobody was invited*. */
  readonly guestsCanSeeOtherGuests: boolean | undefined;
  readonly conferencing: CalendarConferencingRaw | undefined;
  /** Rendered **only when {@link conferencing} is absent**, so the same link is never printed twice. */
  readonly hangoutLink: string | undefined;
  readonly attachments: readonly CalendarAttachmentRaw[];
}

/**
 * **A fragment: an occurrence that deviates from the rule**.
 *
 * A union rather than one optional-riddled shape, because the two arms carry genuinely different
 * guarantees and collapsing them is the prototype's exact failure:
 *
 * - ⚠⚠ **`cancelled` is guaranteed only `id`, `recurringEventId` and `originalStartTime`** and
 *   nothing else [`calendar-api-facts.md` §4] — and it is a **routine** object: every declined or
 *   deleted occurrence of a weekly standup is one. A renderer that reaches for `summary` or `updated`
 *   here crashes or lies, which is how the prototype materialised a deleted occurrence on somebody's
 *   disk as a file named after its own id [`calendar-prior-art.md` §1.6].
 * - ⚠ **Observed, it arrives complete** — 18 fields, `summary`, `start`, `end`, `creator` and
 *   `organizer` all present. That does **not**
 *   overturn the guarantee: Google documents a *minimum*, and a minimum honoured generously today is
 *   still a minimum. This arm carries the three fields, the fake carries **both** shapes, and a
 *   fixture built to the observed one alone would test a shape the documentation does not promise.
 */
export type CalendarExceptionRaw =
  | {
      readonly kind: "cancelled";
      readonly eventId: string;
      readonly originalStartAt: CalendarWhen;
    }
  | {
      readonly kind: "modified";
      readonly eventId: string;
      readonly originalStartAt: CalendarWhen;
      /** Its own resource in full, minus `recurrence` — **never a diff against the master**. */
      readonly event: CalendarEventRaw;
    };

/**
 * **`Entity.raw` for one series — a pure function of the sorted resources composing it, plus three
 * named inputs that are not resources**.
 *
 * The purity law, restated because under `alwaysFull` **nothing downstream can catch its violation**:
 * the rendered bytes must be a pure function of the sorted composing resources plus the path, with no
 * clock, no locale and no iteration order in them. There is no `version` here to protect — change is
 * `path ∨ content_hash` and both are computed from this read's own resources
 * (`manifest-files.repository.ts`) — so a non-deterministic renderer re-pages every Device every
 * pulse for ever and the compared column is a hash of bytes we produced.
 */
export interface CalendarSeriesRaw {
  /** The `CalendarListEntry.id` this series was read from — half of the object's own identity. */
  readonly calendarId: string;
  /**
   * The calendar's display name (`summaryOverride ?? summary`), from the `calendarList` entry the
   * corpus read already holds, so it costs no request.
   *
   * ⚠ **`undefined` for a calendar that is not in `calendarList`, and that case is reachable rather
   * than theoretical**. `corpus.ts`'s first rule reads an **explicitly selected** id whether or not
   * an entry for it is present, so a de-listed calendar is read with no name to give. 26 A3 requires
   * the name to be **dropped rather than fetched**, so `moat8_calendar` is then omitted. every file on that calendar re-renders the
   * pulse it leaves the list, and again when it returns.
   *
   * ⚠⚠ This whole field is admitted **only while Calendar is `alwaysFull`**. It can change
   * while the rendered set does not. which the widened purity law forbids. so without it
   * *nothing anywhere in the Vault says which calendar `c_9f8e…@group.calendar.google.com` is*. If
   * 24's recorded upgrade to a census is ever taken, this field must be folded into the version or it
   * goes silently stale for ever.
   */
  readonly calendar: string | undefined;
  /**
   * ⚠ **An input to the disclosure banner, and to nothing else**.
   *
   * The banner fires when the master's `visibility` is `private` or `confidential` **and** this is not
   * `owner` or `writer` — both values are in hand at zero cost and both are properties of the read.
   * Rendering it as a *fact* is refused: it moves when a colleague edits an ACL, i.e. a file that
   * rewrites itself because somebody else changed a sharing setting, and it answers a question about
   * **us** rather than about the meeting. `undefined` for a calendar absent from `calendarList`.
   */
  readonly calendarAccessRole: string | undefined;
  /** The Connection's Google account, from `ExtractorContext.providerAccountId`. */
  readonly account: string;
  /** The master's own id — `seriesIdOf`'s answer, produced by {@link calendarSeriesIdentity} and never read off a fragment. */
  readonly seriesId: string;
  /**
   * `EntityCore.contentAt` and the `<yyyy>/<mm>` bucket, taken from the **master's own start**, UTC.
   *
   * ⚠ **Non-optional, so there is no `undated/` arm and no wall clock can reach a path.** *A bucket
   * reachable only by a bug is a bucket nobody debugs* — and the prototype's `validDate` fell through
   * to `new Date()` and moved three files every midnight [`calendar-prior-art.md` §3.5]. A type with
   * no arm for absence is the only form of that prevention that survives a later author.
   */
  readonly startsAt: Date;
  readonly master: CalendarEventRaw;
  /**
   * Every exception of this master, and **only** of this master — sorted by `originalStartAt` and
   * tie-broken on `eventId`, so the order is a function of the set rather than of the care the
   * Extractor took.
   *
   * An **orphan** fragment — one whose master is absent from the walk — never reaches this list: it
   * is dropped, counted and logged, because in a walk that ended on its own terms it is a fragment of
   * a series that is not in this corpus. It is deliberately **not** a `skipped` entry (there
   * is no true `SourceOutcome` for it, and a false one costs the deletion permit) and deliberately
   * not `markIncomplete` (a deleted master is a **permanent** condition, and permanent incompleteness
   * suspends deletion for the whole Connection for ever — `exportSizeLimitExceeded` exactly).
   */
  readonly exceptions: readonly CalendarExceptionRaw[];
}

/**
 * The two fields of an `Event` that decide **which object it belongs to** — declared here rather than
 * imported from `calendar-api.ts`, so this module names no wire type and the identity rule is
 * verifiable by reading one file. Any richer event shape is structurally
 * assignable to it.
 */
export interface CalendarSeriesComponent {
  readonly id: string;
  /** Present on every exception, absent on a master and on a series of one. */
  readonly recurringEventId?: string | undefined;
}

/**
 * ⚠⚠ **The one total function that decides which series a resource belongs to, and it has exactly
 * one caller**.
 *
 * `recurringEventId ?? id` — three tokens, and the hazard they close is the sharpest in the plugin.
 * Google *hands* us fragment ids: an exception's own `id` is `<masterId>_<basicTimeUTC>`, so a walk
 * that named those against a Manifest of series ids would name **nothing the Manifest holds**, and
 * reconciliation would delete every event of the Connection — Drive's own written warning with
 * Calendar's nouns (*"a census naming `sheet-budget` where the Manifest holds `sheet-budget~0` names
 * nothing the Manifest holds"*, `google-drive/extractor.ts`).
 *
 * **It is not exported**, and that is the guard rather than a style: {@link calendarSeriesIdentity}
 * is its only caller, so *"every address, every Manifest row and every path leaf is derived through
 * it"* stays a property somebody can check by reading this file instead of by auditing four. An
 * Extractor keying its per-calendar buffer wants {@link CalendarSeriesIdentity.seriesId}, which is
 * this answer arriving through the one door.
 */
function seriesIdOf(event: CalendarSeriesComponent): string {
  return event.recurringEventId ?? event.id;
}

/** What identifies one series in the Manifest: the compound address, the kind, and the master id behind both. */
export interface CalendarSeriesIdentity {
  /** `<calendarId>~<masterEventId>` — `manifest_files.source_object_id`, and the token the leaf carries. */
  readonly sourceObjectId: string;
  /** `VaultFile.kind`, `EntityCore.kind`, `manifest_files.kind`. */
  readonly kind: typeof CALENDAR_EVENT_SERIES_KIND;
  /** The master's event id, for the Extractor's per-calendar buffer and for the leaf's own reading. */
  readonly seriesId: string;
}

/**
 * **The sole producer of every Calendar address**.
 *
 * ```
 * sourceObjectId = <calendarId>~<masterEventId>
 * ```
 *
 * **The compound is required rather than decorative**: Google reuses one event id across every
 * calendar an invitation lands on, so a bare event id is not unique inside one Connection — two
 * calendars in one selection can hold the same `id` for the same meeting, and the collision would be
 * an *identity* collision rather than a path one. Drive's `<fileId>~<sheetId>` is the
 * precedent; the reason differs and the shape does not.
 *
 * `~` is deliberately absent from `path-rules.ts`'s `ILLEGAL` set and asserted to be, so the column
 * value and the path token are one string. A Google event id is base32hex plus `_`
 * and holds no `~`, so {@link splitCalendarSeriesId} splitting from the **last** `~` is unambiguous
 * even though a calendar id is an email address.
 *
 * ⚠ It lands in this file, before `extractor.ts`, `paths.ts` or `normalizer.ts` exist, because once
 * three modules write addresses *"the sole producer of every address"* stops being verifiable by
 * reading one file — and its failure mode is a fragment id reaching
 * `manifest_files.source_object_id`, which **empties the Connection with nothing saying so**.
 */
export function calendarSeriesIdentity(calendarId: string, event: CalendarSeriesComponent): CalendarSeriesIdentity {
  const seriesId = seriesIdOf(event);
  return { sourceObjectId: `${calendarId}~${seriesId}`, kind: CALENDAR_EVENT_SERIES_KIND, seriesId };
}

/**
 * The inverse, for the addressed read: `fetchObject` is handed a `sourceObjectId` and must know
 * **which calendar to re-list**.
 *
 * ⚠ **Split from the last `~`, never the first.** A calendar id is an email address and may hold
 * anything `FORBIDDEN_IN_A_PROVIDER_ID` permits; a Google event id may not hold a `~` at all, so the
 * tail is the event and the head is everything before it. Splitting from the first would hand
 * `events.list` a truncated calendar id, which answers `404` → `fatal` → a Connection that fails on
 * every addressed read, for a reason nothing in the failure names.
 *
 * `undefined` when there is no `~` at all — a stored address from another Source, or a hand-written
 * one. The caller answers that with a refusal rather than by guessing a calendar.
 */
export function splitCalendarSeriesId(
  sourceObjectId: string,
): { readonly calendarId: string; readonly seriesId: string } | undefined {
  const separator = sourceObjectId.lastIndexOf("~");
  if (separator <= 0 || separator === sourceObjectId.length - 1) return undefined;
  return {
    calendarId: sourceObjectId.slice(0, separator),
    seriesId: sourceObjectId.slice(separator + 1),
  };
}
