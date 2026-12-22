import type { VaultFile } from "../../../export/vault-file.js";
import type { Entity } from "../../entity.js";
import type { FathomTranscriptSegment } from "./fathom-api.js";
import { fathomMeetingTitle, fathomSourceObjectId, fathomVaultPath } from "./paths.js";
import type { FathomMeetingProjection, FathomProjectedActionItem, FathomProjectedPerson } from "./projection.js";
import { FATHOM_MEETING_KIND, type FathomMeetingRaw, type FathomPart } from "./raw.js";
import type { FathomAgeBand } from "./version.js";

/**
 * **What a Fathom meeting is on disk** — one `.md` per meeting: front matter, a heading, who recorded
 * it and when, the invitees, Fathom's summary, the action items as a checklist, then the transcript,
 * one line per turn.
 *
 * Path and content are fused  and both are functions of `Entity.raw` alone: the path comes
 * from `paths.ts`, the bytes from here. What keeps the census version honest is what this file is
 * *allowed* to read:
 *
 * - **The listing only through the projection** (`projection.ts`), which is also the digest's only
 *   input — so nothing rendered here can move while the digest stands still.
 * - **Transcript and summary**, which the census cannot see. Bounded by the age term, by design.
 * - **The age band on the input**, sampled by the fetch's own clock. It words a not-ready part, and it
 *   is in the version, so the file re-renders when the wording would change. **No clock is read
 *   here**, and no session.
 *
 * Fathom's own renderer — the prototype's knowledge, not the shared transcript renderer — with three
 * changes: one line per transcript segment rather than a heading each; no email on a transcript line;
 * the summary's headings shifted under `## Summary`. The summary is inserted as given, share links
 * included (flagged for the owner, spec Further Notes 4).
 */

/**
 * **The Normalizer** — `Entity<FathomMeetingRaw>` → the one file it lands as. One file per Entity, of
 * the one kind, always: a part Fathom has not produced or does not share still lands the file, marked.
 */
export function normalizeFathomEntity(entity: Entity<FathomMeetingRaw>): readonly VaultFile[] {
  const placement = fathomVaultPath(entity.raw);
  return [
    {
      segments: placement.segments,
      content: new TextEncoder().encode(renderFathomMeeting(entity.raw)),
      kind: placement.kind,
    },
  ];
}

/** The whole file, as a string. Pure: the same meeting renders the same bytes, whenever. */
export function renderFathomMeeting(meeting: FathomMeetingRaw): string {
  const { listing } = meeting;
  const title = fathomMeetingTitle(listing);
  const recorded = recordingOf(listing);

  const blocks = [
    `# ${oneLine(title)}`,
    detailsBlock(listing, title, recorded),
    inviteesBlock(listing.calendar_invitees),
    `## Summary\n\n${summaryBody(meeting.summary, meeting.band)}`,
    actionItemsBlock(listing.action_items),
    `## Transcript\n\n${transcriptBody(meeting.transcript, meeting.band)}`,
  ].filter((block): block is string => block !== undefined);

  return `${frontMatter(meeting, title, recorded)}\n${blocks.join("\n\n")}\n`;
}

// ── When it was recorded ─────────────────────────────────────────────────────────────────────────

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/**
 * What the file may say about the recording's bounds, in epoch ms.
 *
 * ⚠ **An implausible start is not repeated**: missing, later than the end, or more than
 * 24 h before it — the last is a recurring series stamping its first occurrence, a 2026 call claiming
 * a five-year duration. The start and the duration then leave the body and `moat8_started_at` leaves
 * the front matter. Nothing is corrected. A meeting with no end says nothing about either bound: the
 * start cannot be judged without one, and an unjudged start is not repeated either.
 */
type Recorded =
  | { readonly start: number; readonly end: number }
  | { readonly start?: undefined; readonly end: number }
  | undefined;

function recordingOf(listing: FathomMeetingProjection): Recorded {
  const end = instantOf(listing.recording_end_time);
  if (end === undefined) return undefined;
  const start = instantOf(listing.recording_start_time);
  if (start === undefined || start > end || end - start > DAY_MS) return { end };
  return { start, end };
}

/**
 * `- **Recorded:** 2026-08-23 13:30–14:30 UTC, 60 min` — UTC, minutes rounded and at least one; the end
 * carries its own date when it falls on another UTC day. `ended 2026-08-23 14:30 UTC` without a start.
 */
function recordedLine(recorded: NonNullable<Recorded>): string {
  const end = new Date(recorded.end);
  if (recorded.start === undefined) return `ended ${dateOf(end)} ${clockOf(end)} UTC`;

  const start = new Date(recorded.start);
  const endLabel = dateOf(end) === dateOf(start) ? clockOf(end) : `${dateOf(end)} ${clockOf(end)}`;
  const minutes = Math.max(1, Math.round((recorded.end - recorded.start) / MINUTE_MS));
  return `${dateOf(start)} ${clockOf(start)}–${endLabel} UTC, ${minutes} min`;
}

// ── The front matter and the details ─────────────────────────────────────────────────────────────

/**
 * **House keys, values JSON-quoted, empty or null keys dropped**. JSON strings are valid
 * YAML double-quoted scalars, so one call covers every escape (`gmail/normalizer.ts` argues it).
 * `moat8_fathom_user_id` is the account, as Slack's `moat8_team_id` is.
 */
function frontMatter(meeting: FathomMeetingRaw, title: string, recorded: Recorded): string {
  const { listing } = meeting;
  const language = writtenLanguage(listing.transcript_language);

  const lines = [
    "---",
    `moat8_kind: ${FATHOM_MEETING_KIND}`,
    "moat8_source_type: fathom",
    `moat8_source_object_id: ${quoted(fathomSourceObjectId(meeting.recordingId, listing.created_at))}`,
    `moat8_fathom_user_id: ${quoted(meeting.account)}`,
    `moat8_title: ${quoted(title)}`,
  ];
  if (isFilled(listing.url)) lines.push(`moat8_source_url: ${quoted(listing.url)}`);
  if (recorded?.start !== undefined) lines.push(`moat8_started_at: ${quoted(isoOf(recorded.start))}`);
  if (recorded !== undefined) lines.push(`moat8_ended_at: ${quoted(isoOf(recorded.end))}`);
  if (language !== undefined) lines.push(`moat8_transcript_language: ${quoted(language)}`);
  lines.push("---");
  return lines.join("\n");
}

/**
 * ⚠ **`unknown` and empty are written nowhere; every real language is written, `en` included**.
 *
 *  *"appears only when `transcript_language` is not `en`"*, tested as *"`unknown` and `en` suppress
 * the language note"*. With the note gone, suppressing `en` would
 * only make an English meeting read the same as one whose language Fathom does not know.
 */
function writtenLanguage(language: string | null): string | undefined {
  const trimmed = language?.trim() ?? "";
  if (trimmed === "" || trimmed.toLowerCase() === "unknown") return undefined;
  return trimmed;
}

/** The bullet block under the heading; `undefined` when not one of its four lines has anything to say. */
function detailsBlock(listing: FathomMeetingProjection, title: string, recorded: Recorded): string | undefined {
  const lines: string[] = [];
  if (recorded !== undefined) lines.push(`- **Recorded:** ${recordedLine(recorded)}`);

  const recorder = personLabel(listing.recorded_by);
  if (recorder !== undefined) lines.push(`- **Recorded by:** ${recorder}`);

  // The calendar event's own title, only when it says something the heading does not.
  const event = listing.meeting_title;
  if (isFilled(event) && event.trim() !== title.trim()) lines.push(`- **Calendar event:** ${oneLine(event)}`);

  if (isFilled(listing.url)) lines.push(`- **Fathom:** ${listing.url}`);
  return lines.length === 0 ? undefined : lines.join("\n");
}

/** `Name <email>` or whichever half exists; section omitted when nobody has either. */
function inviteesBlock(invitees: readonly FathomProjectedPerson[] | null): string | undefined {
  const lines = (invitees ?? []).flatMap((invitee) => {
    const person = personLabel(invitee);
    return person === undefined ? [] : [`- ${person}`];
  });
  return lines.length === 0 ? undefined : `## Invitees\n\n${lines.join("\n")}`;
}

/** A person as the file prints one: `Name <email>`, whichever half exists, or nothing. */
function personLabel(person: FathomProjectedPerson | null): string | undefined {
  const name = isFilled(person?.name) ? oneLine(person.name) : undefined;
  const email = isFilled(person?.email) ? oneLine(person.email) : undefined;
  if (name !== undefined && email !== undefined) return `${name} <${email}>`;
  return name ?? email;
}

// ── The summary ──────────────────────────────────────────────────────────────────────────────────

function summaryBody(summary: FathomPart<string>, band: FathomAgeBand): string {
  if (summary.state === "refused") return partMark("summary", "refused", band);
  const markdown = summary.state === "present" ? trimBlankLines(summary.content) : "";
  if (markdown === "") return partMark("summary", "notReady", band);
  return shiftHeadings(markdown);
}

/** An ATX heading: up to three spaces, one to six `#`, then a space, a tab or the end of the line. */
const ATX_HEADING = /^( {0,3})(#{1,6})(?=[ \t]|$)/;
/** A code fence's opening or closing line. */
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const SUMMARY_TOP_LEVEL = 3;
const DEEPEST_HEADING = 6;

/**
 * ⚠ **Fathom's headings, moved so the shallowest sits at `###`, and none deeper than `######`**. Live headings are `##` and `###`, so they become `###` and `####` under `## Summary`.
 * A line inside a code fence is not a heading and is left alone; so is a `#` without a space after it.
 */
function shiftHeadings(markdown: string): string {
  const lines = markdown.split("\n");
  const headingLevels = new Map<number, number>();
  let fence: string | undefined;

  lines.forEach((line, index) => {
    const fenceMark = FENCE.exec(line)?.[1];
    if (fence !== undefined) {
      if (fenceMark !== undefined && fenceMark[0] === fence[0] && fenceMark.length >= fence.length) fence = undefined;
      return;
    }
    if (fenceMark !== undefined) {
      fence = fenceMark;
      return;
    }
    const hashes = ATX_HEADING.exec(line)?.[2];
    if (hashes !== undefined) headingLevels.set(index, hashes.length);
  });

  if (headingLevels.size === 0) return markdown;
  const shift = SUMMARY_TOP_LEVEL - Math.min(...headingLevels.values());

  return lines
    .map((line, index) => {
      const level = headingLevels.get(index);
      if (level === undefined) return line;
      const shifted = "#".repeat(Math.min(DEEPEST_HEADING, level + shift));
      return line.replace(ATX_HEADING, (_whole, indent: string) => `${indent}${shifted}`);
    })
    .join("\n");
}

// ── The action items ─────────────────────────────────────────────────────────────────────────────

/**
 * `- [x]`/`- [ ]` by `completed`, the description, the assignee, then `[HH:MM:SS](playback url)`. `[]` → `_None._`; absent → no section. Printed as given: Fathom wrote them in English on
 * Russian meetings.
 */
function actionItemsBlock(items: readonly FathomProjectedActionItem[] | null): string | undefined {
  if (items === null) return undefined;
  if (items.length === 0) return "## Action items\n\n_None._";
  return `## Action items\n\n${items.map(actionItemLine).join("\n")}`;
}

function actionItemLine(item: FathomProjectedActionItem): string {
  const parts = [isFilled(item.description) ? oneLine(item.description) : "_No description_"];

  // The assignee by name, else by email, else not at all.
  const assignee = [item.assignee?.name, item.assignee?.email].find(isFilled);
  if (assignee !== undefined) parts.push(oneLine(assignee));

  const timestamp = item.recording_timestamp;
  if (isFilled(timestamp)) {
    parts.push(isFilled(item.recording_playback_url) ? `[${timestamp}](${item.recording_playback_url})` : timestamp);
  }
  return `- [${item.completed === true ? "x" : " "}] ${parts.join(" — ")}`;
}

// ── The transcript ───────────────────────────────────────────────────────────────────────────────

/**
 * One line per segment, a blank line between, never merged: `[HH:MM:SS] **Speaker:** text`. The timestamp is printed as given and never parsed; an empty speaker is `Speaker`, an empty
 * text `_No text_`, and no email is printed — the invitee list has them.
 */
function transcriptBody(transcript: FathomPart<readonly FathomTranscriptSegment[]>, band: FathomAgeBand): string {
  if (transcript.state === "refused") return partMark("transcript", "refused", band);
  if (transcript.state === "notReady" || transcript.content.length === 0) {
    return partMark("transcript", "notReady", band);
  }
  return transcript.content.map(transcriptLine).join("\n\n");
}

function transcriptLine(segment: FathomTranscriptSegment): string {
  const speaker = segment.speaker?.display_name ?? null;
  const text = segment.text ?? null;
  return (
    `[${segment.timestamp ?? ""}] **${isFilled(speaker) ? oneLine(speaker) : "Speaker"}:** ` +
    (isFilled(text) ? oneLine(text) : "_No text_")
  );
}

// ── A missing part ───────────────────────────────────────────────────────────────────────────────

/**
 * **The one line a missing part's section holds**  — greppable, and the only trace: no
 * front-matter flag. Not ready reads by the band the fetch sampled: before the week, Fathom *has not
 * finished*; from the monthly band on, it *did not provide*. The 7-day flip is a version change too
 * (`b4` → `m…`), so the file re-renders when the mark changes.
 *
 * A part the Extractor marked present but that holds nothing. an empty transcript, a blank summary.
 */
function partMark(
  part: "transcript" | "summary",
  state: Exclude<FathomPart<unknown>["state"], "present">,
  band: FathomAgeBand,
): string {
  if (state === "refused") return `_Fathom does not share the ${part} with you._`;
  return band === "m" ? `_Fathom did not provide a ${part}._` : `_Fathom has not finished the ${part} yet._`;
}

// ── Small things ─────────────────────────────────────────────────────────────────────────────────

function isFilled(value: string | null | undefined): value is string {
  return value !== null && value !== undefined && value.trim().length > 0;
}

/**
 * A line break inside a one-line field — a heading, a list item, a transcript line — would end it
 * early and start stray markdown. Each break, with the spaces around it, becomes one space.
 */
function oneLine(value: string): string {
  return value.replace(/[ \t]*\r?\n\s*/g, " ");
}

/** Leading blank lines and trailing whitespace go; everything between is as given. */
function trimBlankLines(value: string): string {
  return value.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();
}

function instantOf(value: string | null): number | undefined {
  if (value === null) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
}

/** `2026-08-23T13:30:00Z` — second precision unless Fathom gave a fraction. */
function isoOf(ms: number): string {
  return new Date(ms).toISOString().replace(/\.000Z$/, "Z");
}

function dateOf(at: Date): string {
  return at.toISOString().slice(0, 10);
}

function clockOf(at: Date): string {
  return at.toISOString().slice(11, 16);
}

function quoted(value: string): string {
  return JSON.stringify(value);
}
