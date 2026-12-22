import { createHash } from "node:crypto";
import type { Entity } from "../../entity.js";
import { providerObjectId } from "../../provider-object-id.js";
import { ObjectReadFailure, SourceReadAborted } from "../../source-outcome.js";
import type { CensusEntry, CensusExtractor, ExtractorContext, ObjectRef } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { ZoomMeetingGone } from "./errors.js";
import { ZOOM_SOURCE_TYPE } from "./zoom.js";
import { ZoomApi, ZoomResponseInvalid, zoomSourceObjectId, type ZoomListedMeeting, type ZoomMeeting } from "./zoom-api.js";
import { ZOOM_MEETING_KIND, zoomMeetingTitle, type ZoomMeetingRaw, type ZoomTranscript } from "./normalizer.js";

type Config = Record<string, never>;
interface Placement { readonly account: string; readonly connectionName: string }

const DAY_MS = 24 * 60 * 60 * 1000;
/** 28 days inclusive: never wider than Zoom's one-month limit, whichever month it spans. */
const WINDOW_DAYS = 28;

/**
 * **The census version: 32 hex of sha-256 over what the file is made of** — topic, start, duration and
 * each file's type, id, status, size and span, sorted. A transcript that appears or finishes processing
 * changes it; `download_url`, minted per request, is never part of it.
 */
export function zoomVersion(meeting: ZoomMeeting): string {
  // Code-unit order: no locale or ICU version may reorder the files and move every version.
  const files = meeting.files.map((file) => JSON.stringify([file.fileType, file.id ?? "", file.status ?? "", file.fileSize ?? -1, file.recordingStart ?? "", file.recordingEnd ?? ""])).sort();
  const canonical = JSON.stringify([meeting.topic, meeting.startTime, meeting.duration ?? 0, files]);
  return createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 32);
}

/**
 * `census` walks the dated listing back to the user's creation; `fetchObject` re-lists the meeting's day.
 */
export function zoomExtractor(origin: string, now: () => number): CensusExtractor<Config, ZoomMeetingRaw> {
  return {
    census: (session, context) => census(session, new ZoomApi(session, origin), placementOf(context), now()),
    fetchObject: (session, context, ref) => fetchMeeting(session, new ZoomApi(session, origin), placementOf(context), ref),
  };
}

async function census(session: SourceSession, api: ZoomApi, placement: Placement, nowMs: number): Promise<AsyncIterable<CensusEntry>> {
  const user = await api.me();
  if (user.id !== placement.account) throw new Error("Zoom returned a different account");
  // The walk's stop: nothing is recorded before the user existed. ponytail: recordings transferred
  // from a deleted user may predate it and are missed; Zoom documents no other stop rule.
  if (user.createdAt === undefined) throw new ZoomResponseInvalid("user creation date");
  const earliest = dayOf(Date.parse(user.createdAt));
  const listed = new Map<string, ZoomMeeting>();
  // From tomorrow (UTC), which is also Zoom's own default `to`. The reference calls the
  // days UTC; should an account's listing file a meeting under its host's local date, a host ahead of
  // UTC records "tomorrow". The spare day costs nothing; windows stay 28 days and contiguous.
  for (let to = dayOf(nowMs) + DAY_MS; to >= earliest; to -= WINDOW_DAYS * DAY_MS) {
    stopIfCancelled(session);
    const from = Math.max(earliest, to - (WINDOW_DAYS - 1) * DAY_MS);
    const window = await api.window(isoDay(from), isoDay(to));
    if (window.truncated) session.markIncomplete("Zoom answered another recordings window than asked, so this walk cannot prove what is absent");
    if (window.unusable > 0) session.markIncomplete("Zoom listed a recording with no usable uuid or start time; it is left out");
    for (const { meeting } of window.meetings) {
      const id = zoomSourceObjectId(meeting);
      if (listed.has(id)) session.markIncomplete("Zoom listed one meeting twice in one walk");
      listed.set(id, meeting);
    }
  }
  if (listed.size === 0) session.markIncomplete("Zoom listed no cloud recording — an empty account and an empty answer look the same, and an empty answer must not delete anything");
  const entries: CensusEntry[] = [...listed]
    .sort(([, left], [, right]) => right.startTime.localeCompare(left.startTime))
    .map(([sourceObjectId, meeting]) => ({ sourceObjectId, kind: ZOOM_MEETING_KIND, version: zoomVersion(meeting) }));
  return (async function* () { yield* entries; })();
}

async function fetchMeeting(session: SourceSession, api: ZoomApi, placement: Placement, ref: ObjectRef): Promise<Entity<ZoomMeetingRaw>> {
  try {
    stopIfCancelled(session);
    const day = /^(\d{4}-\d{2}-\d{2})_/.exec(ref.sourceObjectId)?.[1];
    if (day === undefined) throw new ZoomMeetingGone(ref.sourceObjectId);
    // A day either side: Zoom's `from`/`to` days are not documented as UTC for every account.
    const midnight = Date.parse(`${day}T00:00:00Z`);
    const window = await api.window(isoDay(midnight - DAY_MS), isoDay(midnight + DAY_MS));
    const found = window.meetings.find(({ meeting }) => zoomSourceObjectId(meeting) === ref.sourceObjectId);
    // A narrowed answer proves no absence, and `itemGone` would feed a deletion once promoted.
    if (found === undefined) throw window.truncated ? new ZoomResponseInvalid("recordings window") : new ZoomMeetingGone(ref.sourceObjectId);
    const raw: ZoomMeetingRaw = { ...placement, meeting: found.meeting, transcript: await transcriptOf(api, found) };
    return {
      stableId: providerObjectId(ref.sourceObjectId),
      sourceType: ZOOM_SOURCE_TYPE,
      title: zoomMeetingTitle(found.meeting),
      kind: ZOOM_MEETING_KIND,
      contentAt: new Date(found.meeting.startTime),
      breadcrumbs: [],
      sourceUrl: undefined,
      body: undefined,
      raw,
    };
  } catch (error) {
    if (error instanceof SourceReadAborted) throw error;
    throw new ObjectReadFailure(error, `the Zoom meeting ${ref.sourceObjectId}`);
  }
}

/**
 * Every `TRANSCRIPT` file's text, in recording order. Any refusal is thrown, never written: the runtime
 * skips the meeting, its previous file stays, and its stored version — left as it was — makes the next
 * census fetch it again.
 */
async function transcriptOf(api: ZoomApi, listed: ZoomListedMeeting): Promise<ZoomTranscript> {
  if (listed.transcripts.length === 0) return { state: "none" };
  if (listed.transcripts.some(({ status }) => status !== undefined && status !== "completed")) return { state: "processing" };
  const vtts: string[] = [];
  for (const { url } of listed.transcripts) {
    if (url === undefined) throw new ZoomResponseInvalid("transcript address");
    const vtt = await api.download(url);
    if (!/^﻿?WEBVTT/.test(vtt)) throw new ZoomResponseInvalid("transcript");
    vtts.push(vtt);
  }
  return { state: "present", vtts };
}

function placementOf(context: ExtractorContext<Config>): Placement {
  // No fallback: these are the account folder, frozen at connect.
  if (!context.providerAccountId || !context.pathName) throw new Error("Zoom Connection has no bound account folder");
  return { account: context.providerAccountId, connectionName: context.pathName };
}

function stopIfCancelled(session: SourceSession): void {
  if (session.signal.aborted) throw new SourceReadAborted({ kind: "fatal", reason: "the Zoom read was cancelled" });
}

function dayOf(ms: number): number { return Math.floor(ms / DAY_MS) * DAY_MS; }
function isoDay(ms: number): string { return new Date(ms).toISOString().slice(0, 10); }
