import type { VaultFile } from "../../../export/vault-file.js";
import type { Entity } from "../../entity.js";
import type { FirefliesSentence, FirefliesSummary } from "./fireflies-api.js";
import { firefliesMeetingTitle, firefliesSourceObjectId, firefliesVaultPath } from "./paths.js";
import type { FirefliesMeetingProjection, FirefliesProjectedAttendee } from "./projection.js";
import {
  type FirefliesAgeBand,
  FIREFLIES_MEETING_KIND,
  type FirefliesMeetingRaw,
  type FirefliesPart,
  type FirefliesPartName,
} from "./raw.js";

/**
 * **What a Fireflies meeting is on disk** — one `.md` per meeting: front matter, a heading, when and
 * where it was recorded, the participants, the summary composed from Fireflies' fields, the action
 * items, then the transcript, one line per sentence.
 *
 * Fathom's file (`sources/fathom/normalizer.ts`) with Fireflies' fields. Path and bytes are functions
 * of `Entity.raw` alone: the listing only through the projection (the digest's only input), the two
 * parts, and the band the fetch sampled. **No clock, no session**, and nothing raw.
 */
export function normalizeFirefliesEntity(entity: Entity<FirefliesMeetingRaw>): readonly VaultFile[] {
  const placement = firefliesVaultPath(entity.raw);
  return [
    {
      segments: placement.segments,
      content: new TextEncoder().encode(renderFirefliesMeeting(entity.raw)),
      kind: placement.kind,
    },
  ];
}

/** The whole file, as a string. Pure: the same meeting renders the same bytes, whenever. */
export function renderFirefliesMeeting(meeting: FirefliesMeetingRaw): string {
  const { listing } = meeting;
  const title = firefliesMeetingTitle(listing);
  const end = endOf(listing);

  const blocks = [
    `# ${oneLine(title)}`,
    detailsBlock(listing, end),
    participantsBlock(listing),
    ...summaryBlocks(meeting.summary, meeting.band),
    `## Transcript\n\n${transcriptBody(meeting.transcript, meeting.band)}`,
  ].filter((block): block is string => block !== undefined);

  return `${frontMatter(meeting, title, end)}\n${blocks.join("\n\n")}\n`;
}

// ── When it was recorded ─────────────────────────────────────────────────────────────────────────

const MINUTE_MS = 60_000;

/**
 * `date + duration` minutes; `undefined` when Fireflies gave no usable duration — `0` included, which
 * a live or unprocessed meeting may carry: the file would claim an end that never happened.
 */
function endOf(listing: FirefliesMeetingProjection): number | undefined {
  const { duration } = listing;
  return duration !== null && Number.isFinite(duration) && duration > 0 ? listing.date + duration * MINUTE_MS : undefined;
}

/**
 * `2026-09-23 13:30–14:30 UTC, 60 min` — Fathom's `recordedLine`: UTC, minutes rounded and at least
 * one, the end with its own date on another UTC day. `2026-09-23 13:30 UTC` without a duration.
 */
function recordedLine(startMs: number, endMs: number | undefined): string {
  const start = new Date(startMs);
  if (endMs === undefined) return `${dateOf(start)} ${clockOf(start)} UTC`;

  const end = new Date(endMs);
  const endLabel = dateOf(end) === dateOf(start) ? clockOf(end) : `${dateOf(end)} ${clockOf(end)}`;
  const minutes = Math.max(1, Math.round((endMs - startMs) / MINUTE_MS));
  return `${dateOf(start)} ${clockOf(start)}–${endLabel} UTC, ${minutes} min`;
}

// ── The front matter, the details, the participants ──────────────────────────────────────────────

/** **House keys, values JSON-quoted, empty keys dropped**; no flag for a missing part. */
function frontMatter(meeting: FirefliesMeetingRaw, title: string, end: number | undefined): string {
  const { listing } = meeting;
  const lines = [
    "---",
    `moat8_kind: ${FIREFLIES_MEETING_KIND}`,
    "moat8_source_type: fireflies",
    `moat8_source_object_id: ${quoted(firefliesSourceObjectId(meeting.id))}`,
    `moat8_fireflies_user_id: ${quoted(meeting.account)}`,
    `moat8_title: ${quoted(title)}`,
  ];
  if (isFilled(listing.transcript_url)) lines.push(`moat8_source_url: ${quoted(listing.transcript_url)}`);
  lines.push(`moat8_started_at: ${quoted(isoOf(listing.date))}`);
  if (end !== undefined) lines.push(`moat8_ended_at: ${quoted(isoOf(end))}`);
  if (isFilled(listing.summary_status)) lines.push(`moat8_summary_status: ${quoted(listing.summary_status)}`);
  lines.push("---");
  return lines.join("\n");
}

/** Recorded, Organizer, Meeting, Fireflies — in that order, each only when present. */
function detailsBlock(listing: FirefliesMeetingProjection, end: number | undefined): string {
  const lines = [`- **Recorded:** ${recordedLine(listing.date, end)}`];
  if (isFilled(listing.organizer_email)) lines.push(`- **Organizer:** ${oneLine(listing.organizer_email)}`);
  if (isFilled(listing.meeting_link)) lines.push(`- **Meeting:** ${oneLine(listing.meeting_link)}`);
  if (isFilled(listing.transcript_url)) lines.push(`- **Fireflies:** ${oneLine(listing.transcript_url)}`);
  return lines.join("\n");
}

/**
 * `meeting_attendees` as `Name <email>` (or whichever half exists), then each `participants[]` email
 * no attendee already named — by email, or by a `displayName` that is an email, as Fireflies gives one
 * for an unknown name. Compared case-insensitively. No section when nobody is left.
 */
function participantsBlock(listing: FirefliesMeetingProjection): string | undefined {
  const attendees = (listing.meeting_attendees ?? []).flatMap((attendee) => {
    const label = personLabel(attendee);
    return label === undefined ? [] : [{ label, keys: [attendee.email, attendee.displayName] }];
  });
  const named = new Set(
    attendees.flatMap((attendee) => attendee.keys.filter(isFilled).map((key) => key.trim().toLowerCase())),
  );
  const bare = (listing.participants ?? []).filter(isFilled).flatMap((email) => {
    const key = email.trim().toLowerCase();
    if (named.has(key)) return [];
    named.add(key);
    return [oneLine(email.trim())];
  });

  const lines = [...attendees.map((attendee) => attendee.label), ...bare].map((label) => `- ${label}`);
  return lines.length === 0 ? undefined : `## Participants\n\n${lines.join("\n")}`;
}

/** `Name <email>`, whichever half exists, or the email alone when the name is only the email again. */
function personLabel(person: FirefliesProjectedAttendee): string | undefined {
  const name = isFilled(person.displayName) ? oneLine(person.displayName) : undefined;
  const email = isFilled(person.email) ? oneLine(person.email) : undefined;
  if (name !== undefined && email !== undefined) {
    return name.trim().toLowerCase() === email.trim().toLowerCase() ? email : `${name} <${email}>`;
  }
  return name ?? email;
}

// ── The summary and the action items ─────────────────────────────────────────────────────────────

/**
 * `## Summary`, then `## Action items` — both from the summary part. A missing part
 * is one mark under Summary and no Action items; a present part with nothing to render reads as not
 * ready, as Fathom's does; action items alone land without a Summary section.
 */
function summaryBlocks(summary: FirefliesPart<FirefliesSummary>, band: FirefliesAgeBand): readonly (string | undefined)[] {
  if (summary.state !== "present") return [`## Summary\n\n${partMark("summary", summary.state, band)}`];

  const body = summaryBody(summary.content);
  const items = actionItemLines(summary.content.action_items);
  if (body === "" && items.length === 0) return [`## Summary\n\n${partMark("summary", "notReady", band)}`];
  return [
    body === "" ? undefined : `## Summary\n\n${body}`,
    `## Action items\n\n${items.length === 0 ? "_None._" : items.join("\n")}`,
  ];
}

/**
 * `overview`, else `short_summary`, else `gist`; then Keywords, Outline, Topics and each
 * `extended_sections` entry as a `###` section, each only when it has something.
 */
function summaryBody(summary: FirefliesSummary): string {
  const lead = [summary.overview, summary.short_summary, summary.gist].find(isFilled);
  const sections = [
    lead === undefined ? undefined : shiftHeadings(trimBlankLines(lead), LEAD_TOP_LEVEL),
    section("Keywords", keywordsOf(summary.keywords)),
    section("Outline", isFilled(summary.outline) ? shiftHeadings(trimBlankLines(summary.outline), FIELD_TOP_LEVEL) : ""),
    section("Topics", (summary.topics_discussed ?? []).filter(isFilled).map((topic) => `- ${oneLine(topic)}`).join("\n")),
    ...(summary.extended_sections ?? []).map((extended) =>
      isFilled(extended?.content)
        ? section(
            isFilled(extended.title) ? oneLine(extended.title) : UNTITLED_SECTION,
            shiftHeadings(trimBlankLines(extended.content), FIELD_TOP_LEVEL),
          )
        : undefined,
    ),
  ];
  return sections.filter((block): block is string => block !== undefined).join("\n\n");
}

/** An `extended_sections` entry with content but no title. */
const UNTITLED_SECTION = "Section";

function section(heading: string, body: string): string | undefined {
  return body === "" ? undefined : `### ${heading}\n\n${body}`;
}

/** ⏳ A string as given, or a list joined by commas [`fireflies-api.ts`: both shapes are admitted]. */
function keywordsOf(keywords: FirefliesSummary["keywords"]): string {
  if (typeof keywords === "string") return trimBlankLines(keywords);
  return (keywords ?? []).filter(isFilled).map(oneLine).join(", ");
}

/**
 * `- [ ] <line>` per non-empty line of the string, or per element of the list — always open:
 * Fireflies has no completion state.
 */
function actionItemLines(items: FirefliesSummary["action_items"]): readonly string[] {
  const lines = typeof items === "string" ? items.split("\n") : (items ?? []);
  return lines.filter(isFilled).map((line) => `- [ ] ${oneLine(line.trim())}`);
}

/** An ATX heading: up to three spaces, one to six `#`, then a space, a tab or the end of the line. */
const ATX_HEADING = /^( {0,3})(#{1,6})(?=[ \t]|$)/;
/** A code fence's opening or closing line. */
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
/** The lead sits right under `## Summary`; a field under its own `### <title>` goes one deeper. */
const LEAD_TOP_LEVEL = 3;
const FIELD_TOP_LEVEL = 4;
const DEEPEST_HEADING = 6;

/**
 * Fathom's `shiftHeadings`: a field's shallowest heading moved to `top`, none deeper than `######`,
 * a line inside a code fence and a `#` without a space left alone.
 */
function shiftHeadings(markdown: string, top: number): string {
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
  const shift = top - Math.min(...headingLevels.values());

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
 * One line per sentence in the order given (the read sorts by `index`), a blank line between:
 * `[<start_time as given>] **<speaker_name>:** <text>`, `text` over `raw_text`, `Speaker` and
 * `_No text_` for the empties. The timestamp is never parsed.
 */
function transcriptBody(transcript: FirefliesPart<readonly FirefliesSentence[]>, band: FirefliesAgeBand): string {
  if (transcript.state !== "present") return partMark("transcript", transcript.state, band);
  if (transcript.content.length === 0) return partMark("transcript", "notReady", band);
  return transcript.content.map(transcriptLine).join("\n\n");
}

function transcriptLine(sentence: FirefliesSentence): string {
  const speaker = sentence.speaker_name;
  const text = [sentence.text, sentence.raw_text].find(isFilled);
  return (
    `[${sentence.start_time ?? ""}] **${isFilled(speaker) ? oneLine(speaker) : "Speaker"}:** ` +
    (text === undefined ? "_No text_" : oneLine(text))
  );
}

// ── A missing part ───────────────────────────────────────────────────────────────────────────────

/**
 * **The one line a missing part's section holds**. Not ready reads by the band the fetch
 * sampled: before `m`, *has not finished*; from `m`, *did not provide* — as does `failed`/`skipped`.
 */
function partMark(
  part: FirefliesPartName,
  state: Exclude<FirefliesPart<unknown>["state"], "present">,
  band: FirefliesAgeBand,
): string {
  if (state === "refused") return `_Fireflies does not share the ${part} with you._`;
  if (state === "notReady" && band !== "m") return `_Fireflies has not finished the ${part} yet._`;
  return `_Fireflies did not provide a ${part}._`;
}

// ── Small things ─────────────────────────────────────────────────────────────────────────────────

function isFilled(value: string | null | undefined): value is string {
  return value !== null && value !== undefined && value.trim().length > 0;
}

/** A line break inside a one-line field would end it early: each break, with its spaces, is one space. */
function oneLine(value: string): string {
  return value.replace(/[ \t]*\r?\n\s*/g, " ");
}

/** Leading blank lines and trailing whitespace go; everything between is as given. */
function trimBlankLines(value: string): string {
  return value.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();
}

/** `2026-09-23T13:30:00Z` — second precision unless Fireflies gave a fraction. */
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
