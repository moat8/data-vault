import type { VaultFile } from "../../../export/vault-file.js";
import type { Entity } from "../../entity.js";
import { tldvMeetingTitle, tldvSourceObjectId, tldvVaultPath } from "./paths.js";
import { type TldvMeetingProjection, type TldvProjectedPerson, tldvEndedAtMs } from "./projection.js";
import { TLDV_MEETING_KIND, type TldvMeetingNotes, type TldvMeetingRaw, type TldvPart, type TldvPartName } from "./raw.js";
import type { TldvStructuredNote, TldvTopic, TldvTranscriptSegment } from "./tldv-api.js";
import type { TldvAgeBand } from "./version.js";

/**
 * **What a tl;dv meeting is on disk** — one `.md` per meeting: front matter, a heading, when it
 * happened and who organized it, the invitees, tl;dv's notes, then the transcript, one line per turn.
 *
 * Path and content are fused  and both are functions of `Entity.raw` alone: the path comes
 * from `paths.ts`, the bytes from here. What keeps the census version honest is what this file is
 * *allowed* to read:
 *
 * - **The meeting only through the projection** (`projection.ts`), which is also the digest's only
 *   input — so nothing rendered here can move while the digest stands still.
 * - **Transcript and notes**, which the census cannot see. Bounded by the age term, by design.
 * - **The age band on the input**, sampled by the fetch's own clock. It words a not-ready part, and it
 *   is in the version, so the file re-renders when the wording would change. **No clock is read
 *   here**, and no session.
 *
 * Fathom's renderer with tl;dv's parts: **Organizer** where Fathom has Recorded by, no Calendar-event
 * line, no language, no action items, **Notes** where Fathom has Summary. **No account key in the
 * front matter**: tl;dv can name no account, and the key's fingerprint — opaque, and a folder
 * disambiguator only — is never shown as one.
 */

/**
 * **The Normalizer** — `Entity<TldvMeetingRaw>` → the one file it lands as. One file per Entity, of
 * the one kind, always: a part tl;dv has not produced or does not share still lands the file, marked.
 */
export function normalizeTldvEntity(entity: Entity<TldvMeetingRaw>): readonly VaultFile[] {
  const placement = tldvVaultPath(entity.raw);
  return [
    {
      segments: placement.segments,
      content: new TextEncoder().encode(renderTldvMeeting(entity.raw)),
      kind: placement.kind,
    },
  ];
}

/** The whole file, as a string. Pure: the same meeting renders the same bytes, whenever. */
export function renderTldvMeeting(meeting: TldvMeetingRaw): string {
  const title = tldvMeetingTitle(meeting.meeting);

  const blocks = [
    `# ${oneLine(title)}`,
    detailsBlock(meeting.meeting),
    inviteesBlock(meeting.meeting.invitees),
    `## Notes\n\n${notesBody(meeting.notes, meeting.band)}`,
    `## Transcript\n\n${transcriptBody(meeting.transcript, meeting.band)}`,
  ].filter((block): block is string => block !== undefined);

  return `${frontMatter(meeting, title)}\n${blocks.join("\n\n")}\n`;
}

// ── The front matter and the details ─────────────────────────────────────────────────────────────

/**
 * **House keys, values JSON-quoted, empty or null keys dropped**. JSON strings are valid
 * YAML double-quoted scalars, so one call covers every escape (`gmail/normalizer.ts` argues it).
 *
 * ⚠ **No counterpart of Fathom's `moat8_fathom_user_id`**: tl;dv names no account, and the key's
 * fingerprint is never shown as one. `moat8_ended_at` is computed rather than sent, and leaves with
 * the duration that produced it.
 */
function frontMatter(meeting: TldvMeetingRaw, title: string): string {
  const { url, happenedAt } = meeting.meeting;
  const endedAt = tldvEndedAtMs(meeting.meeting);

  const lines = [
    "---",
    `moat8_kind: ${TLDV_MEETING_KIND}`,
    "moat8_source_type: tldv",
    // Re-derived rather than copied, so the front matter cannot carry an id `paths.ts` would refuse.
    `moat8_source_object_id: ${quoted(tldvSourceObjectId(meeting.meetingId))}`,
    `moat8_title: ${quoted(title)}`,
  ];
  if (isFilled(url)) lines.push(`moat8_source_url: ${quoted(url)}`);
  lines.push(`moat8_started_at: ${quoted(happenedAt)}`);
  if (endedAt !== undefined) lines.push(`moat8_ended_at: ${quoted(isoOf(endedAt))}`);
  lines.push("---");
  return lines.join("\n");
}

/**
 * The bullet block under the heading. **Always at least the Recorded line**, unlike Fathom's, whose
 * every line is optional: `happenedAt` is the one field the projection refuses to be without, so a
 * meeting that renders at all can always say when it was.
 */
function detailsBlock(meeting: TldvMeetingProjection): string {
  const lines = [`- **Recorded:** ${recordedLine(meeting)}`];

  const organizer = personLabel(meeting.organizer);
  if (organizer !== undefined) lines.push(`- **Organizer:** ${organizer}`);

  if (isFilled(meeting.url)) lines.push(`- **tl;dv:** ${meeting.url}`);
  return lines.join("\n");
}

const MINUTE_MS = 60_000;

/**
 * `2026-01-05 10:30–10:51 UTC, 21 min` — UTC, minutes rounded, `< 1 min` below thirty seconds; the
 * end carries its own date when it falls on another UTC day.
 *
 * **A duration tl;dv did not give is not invented**: missing, non-numeric or negative leaves the line
 * reading `2026-01-05 10:30 UTC`, the same reading that drops `moat8_ended_at`. Nothing is corrected.
 */
function recordedLine(meeting: TldvMeetingProjection): string {
  const startMs = Date.parse(meeting.happenedAt);
  const start = new Date(startMs);
  const endMs = tldvEndedAtMs(meeting);
  if (endMs === undefined) return `${dateOf(start)} ${clockOf(start)} UTC`;

  const end = new Date(endMs);
  const endLabel = dateOf(end) === dateOf(start) ? clockOf(end) : `${dateOf(end)} ${clockOf(end)}`;
  const minutes = Math.round((endMs - startMs) / MINUTE_MS);
  return `${dateOf(start)} ${clockOf(start)}–${endLabel} UTC, ${minutes === 0 ? "< 1" : minutes} min`;
}

/**
 * `Name <email>` or whichever half exists, in tl;dv's order; section omitted when nobody has either. **Not de-duplicated against the organizer** — they overlap on 21 live meetings, and a
 * list of who was invited is not improved by silently dropping one of them.
 */
function inviteesBlock(invitees: readonly TldvProjectedPerson[] | null): string | undefined {
  const lines = (invitees ?? []).flatMap((invitee) => {
    const person = personLabel(invitee);
    return person === undefined ? [] : [`- ${person}`];
  });
  return lines.length === 0 ? undefined : `## Invitees\n\n${lines.join("\n")}`;
}

/** A person as the file prints one: `Name <email>`, whichever half exists, or nothing. */
function personLabel(person: TldvProjectedPerson | null): string | undefined {
  const name = isFilled(person?.name) ? oneLine(person.name) : undefined;
  const email = isFilled(person?.email) ? oneLine(person.email) : undefined;
  if (name !== undefined && email !== undefined) return `${name} <${email}>`;
  return name ?? email;
}

// ── The notes ────────────────────────────────────────────────────────────────────────────────────

/**
 * tl;dv's markdown when it sent any, **rebuilt from the structure when it did not**.
 *
 * `markdownContent` was `null` on 1 of 9 live meetings that had notes — 103 `structuredNotes` under 8
 * `topics` — so the rebuild is the difference between a file with the meeting's notes in it and a
 * file that says tl;dv provided none.
 */
function notesBody(notes: TldvPart<TldvMeetingNotes>, band: TldvAgeBand): string {
  if (notes.state === "refused") return partMark("notes", "refused", band);
  if (notes.state === "notReady") return partMark("notes", "notReady", band);

  const markdown = trimBlankLines(notes.content.markdownContent ?? "");
  if (markdown !== "") return shiftHeadings(markdown);

  const rebuilt = rebuiltNotes(notes.content);
  return rebuilt ?? partMark("notes", "notReady", band);
}

/** Where an orphaned note goes: a fixed English heading, as `Untitled meeting` is fixed English. */
const ORPHAN_TOPIC_HEADING = "Notes";

/**
 * `### <topic>` in `order`, each topic's notes by `timestamp` as `- [HH:MM:SS] <text>`, and every note
 * whose `topicId` matches no topic last under `### Notes`.
 *
 * Bare timestamps, no links: tl;dv documents no deep-link parameter into its player. A topic with no
 * notes is left out — its `summary` is `""` on every topic ever seen and is not rendered, so its
 * heading would stand over nothing — and a topic whose title is blank prints its notes without one
 * rather than under an English word tl;dv did not choose. `undefined` when there is nothing at all.
 */
function rebuiltNotes(notes: TldvMeetingNotes): string | undefined {
  const all = (notes.structuredNotes ?? []).filter((note): note is TldvStructuredNote => note !== null);
  if (all.length === 0) return undefined;

  // `Array#sort` is stable, so a topic tl;dv gave no `order` keeps the place tl;dv listed it in, and
  // so do two topics sharing one `order`. No tie-break is written here for that reason.
  const topics = (notes.topics ?? [])
    .filter((topic): topic is TldvTopic => topic !== null && isFilled(topic.id))
    .map((topic, index) => ({ topic, index }))
    .sort((left, right) => (left.topic.order ?? left.index) - (right.topic.order ?? right.index));

  const known = new Set(topics.map(({ topic }) => topic.id));
  const sections = topics.flatMap(({ topic }) => {
    const mine = all.filter((note) => note.topicId === topic.id);
    return mine.length === 0 ? [] : [sectionOf(isFilled(topic.title) ? oneLine(topic.title) : undefined, mine)];
  });

  // Every note is under a known topic or is an orphan, so `sections` is never empty here.
  const orphans = all.filter((note) => note.topicId === null || note.topicId === undefined || !known.has(note.topicId));
  if (orphans.length > 0) sections.push(sectionOf(ORPHAN_TOPIC_HEADING, orphans));

  return sections.join("\n\n");
}

function sectionOf(heading: string | undefined, notes: readonly TldvStructuredNote[]): string {
  const bullets = [...notes]
    .sort((left, right) => (left.timestamp ?? 0) - (right.timestamp ?? 0))
    .map((note) => `- ${stamped(note.timestamp)}${isFilled(note.text) ? oneLine(note.text) : "_No text_"}`)
    .join("\n");
  return heading === undefined ? bullets : `### ${heading}\n\n${bullets}`;
}

/** An ATX heading: up to three spaces, one to six `#`, then a space, a tab or the end of the line. */
const ATX_HEADING = /^( {0,3})(#{1,6})(?=[ \t]|$)/;
/** A code fence's opening or closing line. */
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const NOTES_TOP_LEVEL = 3;
const DEEPEST_HEADING = 6;

/**
 * ⚠ **tl;dv's headings, moved so the shallowest sits at `###`, and none deeper than `######`**. Live `markdownContent` holds `##` only, one per topic, so they become `###` under
 * `## Notes`. A line inside a code fence is not a heading and is left alone; so is a `#` without a
 * space after it.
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
  const shift = NOTES_TOP_LEVEL - Math.min(...headingLevels.values());

  return lines
    .map((line, index) => {
      const level = headingLevels.get(index);
      if (level === undefined) return line;
      const shifted = "#".repeat(Math.min(DEEPEST_HEADING, level + shift));
      return line.replace(ATX_HEADING, (_whole, indent: string) => `${indent}${shifted}`);
    })
    .join("\n");
}

// ── The transcript ───────────────────────────────────────────────────────────────────────────────

/**
 * One line per segment, a blank line between, never merged: `[HH:MM:SS] **Speaker:** text`. `startTime` is integer seconds live; `endTime` is dropped, an empty `speaker` is `Speaker`,
 * an empty `text` is `_No text_`, and a segment tl;dv gave no usable time for prints without one.
 */
function transcriptBody(
  transcript: TldvPart<readonly (TldvTranscriptSegment | null)[]>,
  band: TldvAgeBand,
): string {
  if (transcript.state === "refused") return partMark("transcript", "refused", band);
  if (transcript.state === "notReady" || transcript.content.length === 0) {
    return partMark("transcript", "notReady", band);
  }
  return transcript.content.map(transcriptLine).join("\n\n");
}

function transcriptLine(segment: TldvTranscriptSegment | null): string {
  const speaker = segment?.speaker ?? null;
  const text = segment?.text ?? null;
  return (
    `${stamped(segment?.startTime)}**${isFilled(speaker) ? oneLine(speaker) : "Speaker"}:** ` +
    (isFilled(text) ? oneLine(text) : "_No text_")
  );
}

// ── A missing part ───────────────────────────────────────────────────────────────────────────────

/** The one line each state and band puts in a missing part's section. */
const MARKS = {
  transcript: {
    refused: "_tl;dv does not share the transcript with you._",
    overdue: "_tl;dv did not provide a transcript._",
    pending: "_tl;dv has not finished the transcript yet._",
  },
  notes: {
    refused: "_tl;dv does not share the notes with you._",
    overdue: "_tl;dv did not provide notes._",
    pending: "_tl;dv has not finished the notes yet._",
  },
} as const;

/**
 * **The one line a missing part's section holds**  — greppable, and the only trace: no
 * front-matter flag. Not ready reads by the band the fetch sampled: before the week, tl;dv *has not
 * finished*; from the monthly band on, it *did not provide*. The 7-day flip is a version change too
 * (`b2` → `m…`), so the file re-renders when the mark changes.
 *
 * **Refused is worded from the status alone.** Nothing of tl;dv's `403` body reaches the file: its
 * reason — the meeting's organizer is on a Free plan — is tl;dv's to explain, and the mark says where,
 * not why. Fathom's exact wording, so a person with both Sources reads one sentence.
 *
 * A part the Extractor marked present but that holds nothing. an empty segment list, notes with no
 * markdown and no structure.
 */
function partMark(
  part: TldvPartName,
  state: Exclude<TldvPart<unknown>["state"], "present">,
  band: TldvAgeBand,
): string {
  if (state === "refused") return MARKS[part].refused;
  return band === "m" ? MARKS[part].overdue : MARKS[part].pending;
}

// ── Small things ─────────────────────────────────────────────────────────────────────────────────

function isFilled(value: string | null | undefined): value is string {
  return value !== null && value !== undefined && value.trim().length > 0;
}

/**
 * A line break inside a one-line field — a heading, a name, a note, a transcript line — would end it
 * early and start stray markdown. Each break, with the spaces around it, becomes one space.
 */
function oneLine(value: string): string {
  return value.replace(/[ \t]*\r?\n\s*/g, " ");
}

/** Leading blank lines and trailing whitespace go; everything between is as given. */
function trimBlankLines(value: string): string {
  return value.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();
}

const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 60 * SECONDS_PER_MINUTE;

/**
 * `[HH:MM:SS] ` for a time into the meeting, or nothing at all when tl;dv gave none. The
 * hours are not capped at 24: a ten-hour meeting is in the corpus (live: 10 802 s).
 */
function stamped(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return "";
  const whole = Math.floor(seconds);
  return `[${pad(Math.floor(whole / SECONDS_PER_HOUR))}:${pad(Math.floor(whole / SECONDS_PER_MINUTE) % SECONDS_PER_MINUTE)}:${pad(whole % SECONDS_PER_MINUTE)}] `;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** `2026-01-05T10:51:00Z` — second precision; the projection carries nothing finer. */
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
