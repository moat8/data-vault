import { stableIdToken } from "../../../export/path-rules.js";
import type { VaultFile } from "../../../export/vault-file.js";
import type { Entity } from "../../entity.js";
import { zoomSourceObjectId, type ZoomMeeting } from "./zoom-api.js";

/** `EntityCore.kind`, every census entry's kind and the file's `moat8_kind` — one spelling. */
export const ZOOM_MEETING_KIND = "meeting";
/** A fixed English constant, never localised: a locale change would otherwise move every such file. */
const UNTITLED = "Untitled meeting";

/**
 * The `TRANSCRIPT` files as `fetchObject` found them: `present` with each one's WebVTT text in
 * recording order (one per segment when the host stopped and resumed); `none` — the recording has no
 * transcript file; `processing` — Zoom has not finished one of them. A file Zoom refused is never a
 * state: the meeting is skipped and keeps its previous file (`extractor.ts`).
 */
export type ZoomTranscript =
  | { readonly state: "present"; readonly vtts: readonly string[] }
  | { readonly state: "none" | "processing" };

/** `Entity.raw` for one recorded meeting: everything the file is made of. No clock, no session. */
export interface ZoomMeetingRaw {
  /** Zoom's user id, as `connections.provider_account_id` holds it — the id half of the folder. */
  readonly account: string;
  /** The Connection's frozen-at-connect folder name — the readable half. */
  readonly connectionName: string;
  readonly meeting: ZoomMeeting;
  readonly transcript: ZoomTranscript;
}

export function zoomMeetingTitle(meeting: Pick<ZoomMeeting, "topic">): string {
  return meeting.topic.trim() === "" ? UNTITLED : meeting.topic;
}

/**
 * `zoom/<Connection name>__<user id>/<yyyy>/<mm>/<topic>__<yyyy-mm-dd>_<uuid>.md` — the account folder
 * is the experimental Source's own, so a live Connection keeps it; the id token carries the day.
 */
export function normalizeZoomEntity(entity: Entity<ZoomMeetingRaw>): readonly VaultFile[] {
  const { raw } = entity;
  const day = raw.meeting.startTime.slice(0, 10);
  return [{
    segments: ["zoom", `${raw.connectionName}__${raw.account}`, day.slice(0, 4), day.slice(5, 7), `${zoomMeetingTitle(raw.meeting)}__${stableIdToken(zoomSourceObjectId(raw.meeting))}.md`],
    kind: ZOOM_MEETING_KIND,
    content: new TextEncoder().encode(renderZoomMeeting(raw)),
  }];
}

/** The whole file. Pure: the same meeting renders the same bytes, whenever. */
function renderZoomMeeting(raw: ZoomMeetingRaw): string {
  const { meeting } = raw;
  const title = zoomMeetingTitle(meeting);
  const start = Date.parse(meeting.startTime);
  const end = meeting.duration === undefined ? undefined : start + meeting.duration * 60_000;
  const front = [
    "---",
    `moat8_kind: ${ZOOM_MEETING_KIND}`,
    "moat8_source_type: zoom",
    `moat8_source_object_id: ${JSON.stringify(zoomSourceObjectId(meeting))}`,
    `moat8_zoom_user_id: ${JSON.stringify(raw.account)}`,
    `moat8_title: ${JSON.stringify(title)}`,
    `moat8_started_at: ${JSON.stringify(isoOf(start))}`,
    ...(end === undefined ? [] : [`moat8_ended_at: ${JSON.stringify(isoOf(end))}`]),
    "---",
  ];
  const types = [...new Set(meeting.files.map((file) => file.fileType))].sort();
  const details = [`- **Recorded:** ${recordedLine(start, end)}`];
  if (types.length > 0) details.push(`- **Cloud recording:** ${types.map(oneLine).join(", ")}`);
  return `${front.join("\n")}\n# ${oneLine(title)}\n\n${details.join("\n")}\n\n## Transcript\n\n${transcriptBody(raw.transcript)}\n`;
}

function transcriptBody(transcript: ZoomTranscript): string {
  switch (transcript.state) {
    case "none": return "_Zoom made no audio transcript for this recording._";
    case "processing": return "_Zoom has not finished the transcript yet._";
    case "present": {
      // A subheading per part only when there are several, so a single-part file reads as before.
      const parts = transcript.vtts.map(linesOf);
      return parts.length === 1 ? parts[0]! : parts.map((body, index) => `### Part ${index + 1}\n\n${body}`).join("\n\n");
    }
  }
}

function linesOf(vtt: string): string {
  const lines = cuesOf(vtt).map(({ at, speaker, text }) => `[${at}] ${speaker === undefined ? "" : `**${speaker}:** `}${text}`);
  return lines.length === 0 ? "_The transcript has no text._" : lines.join("\n\n");
}

/**
 * Zoom's WebVTT: blocks split by a blank line, each a cue number, a `start --> end` line and the text,
 * which Zoom prefixes with `Name: ` when it knows the speaker. The start loses its milliseconds.
 */
export function cuesOf(vtt: string): readonly { readonly at: string; readonly speaker?: string; readonly text: string }[] {
  return vtt.replace(/\r\n?/g, "\n").split(/\n[ \t]*\n/).flatMap((block) => {
    const lines = block.split("\n");
    const timing = lines.findIndex((line) => line.includes("-->"));
    if (timing === -1) return [];
    const text = oneLine(lines.slice(timing + 1).join("\n")).trim();
    if (text === "") return [];
    const at = lines[timing]!.split("-->")[0]!.trim().replace(/\.\d+$/, "");
    const named = /^([^:]{1,100}):\s+(.+)$/.exec(text);
    return [named ? { at, speaker: named[1]!.trim(), text: named[2]! } : { at, text }];
  });
}

/** `2026-11-10 13:26–13:56 UTC, 30 min`, or the start alone without a duration (Fireflies' shape). */
function recordedLine(start: number, end: number | undefined): string {
  const from = new Date(start).toISOString();
  if (end === undefined) return `${from.slice(0, 10)} ${from.slice(11, 16)} UTC`;
  const to = new Date(end).toISOString();
  const toLabel = to.slice(0, 10) === from.slice(0, 10) ? to.slice(11, 16) : `${to.slice(0, 10)} ${to.slice(11, 16)}`;
  return `${from.slice(0, 10)} ${from.slice(11, 16)}–${toLabel} UTC, ${Math.max(1, Math.round((end - start) / 60_000))} min`;
}

function isoOf(ms: number): string { return new Date(ms).toISOString().replace(/\.000Z$/, "Z"); }
function oneLine(value: string): string { return value.replace(/[ \t]*\r?\n\s*/g, " "); }
