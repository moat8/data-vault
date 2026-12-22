import type { SourceSession } from "../../source-session.js";
import { HttpResponseError } from "../../transport.js";
import { ZOOM_API_HOST } from "./zoom.js";

export interface ZoomUser { readonly id: string; readonly email?: string; readonly createdAt?: string }
/** A recording file as the census compares it — never its `download_url`, which Zoom mints per request. */
export interface ZoomRecordingFile {
  readonly fileType: string;
  readonly id?: string;
  readonly status?: string;
  readonly fileSize?: number;
  readonly recordingStart?: string;
  readonly recordingEnd?: string;
}
export interface ZoomMeeting {
  readonly uuid: string;
  readonly topic: string;
  /** ISO-8601 UTC, as Zoom gave it after validation. */
  readonly startTime: string;
  /** Minutes; `undefined` when Zoom gave none or zero. */
  readonly duration?: number;
  readonly files: readonly ZoomRecordingFile[];
}

/**
 * **The object id: `<yyyy-mm-dd>_<uuid>`** — the UTC day the instance started, then Zoom's instance
 * uuid. The day is there because the granted scopes reach a meeting only through the dated listing
 * (`/meetings/{uuid}/recordings` needs a scope the BYOC grant lacks), and a past instance's start
 * never moves.
 */
export function zoomSourceObjectId(meeting: Pick<ZoomMeeting, "uuid" | "startTime">): string {
  return `${meeting.startTime.slice(0, 10)}_${meeting.uuid}`;
}

export interface ZoomListedMeeting {
  readonly meeting: ZoomMeeting;
  /** The `TRANSCRIPT` files in recording order (start, then id): one per segment when the host stopped and resumed. */
  readonly transcripts: readonly { readonly status?: string; readonly url?: string }[];
}
export interface ZoomWindow {
  readonly meetings: readonly ZoomListedMeeting[];
  /** Items with no usable uuid or start time — counted, never guessed at. */
  readonly unusable: number;
  /** Zoom echoed another `from` or `to` than asked (it narrows a too-wide window silently, measured live). */
  readonly truncated: boolean;
}

/** No provider body or message is carried by these errors. */
export class ZoomResponseInvalid extends Error {
  constructor(part: string) { super(`Zoom returned an invalid ${part} response`); this.name = "ZoomResponseInvalid"; }
}

export const ZOOM_API_ORIGIN = `https://${ZOOM_API_HOST}`;
const PAGE_SIZE = 300;
const MAX_REDIRECTS = 3;
const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
/** Zoom documents no uuid alphabet beyond base64 in its examples; refuse whitespace, controls and over-long values. */
const UUID = /^[^\s\u0000-\u001f\u007f]{1,128}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Provider knowledge only: no token, socket, renewal, budget or retry policy. */
export class ZoomApi {
  constructor(readonly session: SourceSession, readonly origin = ZOOM_API_ORIGIN) {}

  async me(): Promise<ZoomUser> {
    const item = objectOf(await this.json("/v2/users/me"), "user");
    if (typeof item.id !== "string" || item.id.trim() === "") throw new ZoomResponseInvalid("user");
    return { id: item.id.trim(), email: optional(typeof item.email === "string" ? item.email.trim() : undefined), createdAt: dateOf(item.created_at) };
  }

  /** At most a month wide. */
  async window(from: string, to: string): Promise<ZoomWindow> {
    if (!DAY.test(from) || !DAY.test(to)) throw new Error("a Zoom listing window is two yyyy-mm-dd days");
    const meetings: ZoomListedMeeting[] = [];
    const seen = new Set<string>();
    let unusable = 0;
    let truncated = false;
    let token: string | undefined;
    for (;;) {
      const url = new URL("/v2/users/me/recordings", this.origin);
      url.searchParams.set("from", from);
      url.searchParams.set("to", to);
      url.searchParams.set("page_size", String(PAGE_SIZE));
      if (token !== undefined) url.searchParams.set("next_page_token", token);
      const body = objectOf(await this.json(url.href), "recordings");
      if ((typeof body.from === "string" && body.from !== from) || (typeof body.to === "string" && body.to !== to)) truncated = true;
      for (const value of arrayOf(body.meetings ?? [], "recordings")) {
        const listed = listedOf(value);
        if (listed === undefined) unusable += 1;
        // No recording file: not a meeting with a cloud recording, so not one of this Source's objects.
        else if (listed.meeting.files.length > 0) meetings.push(listed);
      }
      const next = body.next_page_token;
      if (next === undefined || next === null || next === "") return { meetings, unusable, truncated };
      if (typeof next !== "string" || next.length > 4096 || seen.has(next)) throw new ZoomResponseInvalid("pagination");
      seen.add(next);
      token = next;
    }
  }

  /**
   * A recording file's text. `download_url` answers a redirect to a signed URL; each hop goes through
   * the session's transport, so a host outside the plugin's list is refused there, never here.
   */
  async download(url: string): Promise<string> {
    let target = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      // The transport checks the host, not the scheme: a Bearer header never goes out over plain http
      // (a test's fake origin, which is the API origin, is the one exception).
      const parsed = downloadAddress(target);
      if (parsed.protocol !== "https:" && parsed.origin !== this.origin) throw new ZoomResponseInvalid("download address");
      try {
        return (await this.session.http().send({ method: "GET", url: target })).text();
      } catch (error) {
        const location = error instanceof HttpResponseError && REDIRECTS.has(error.response.status) ? error.response.headers.location : undefined;
        if (location === undefined) throw error;
        target = downloadAddress(location, target).href;
      }
    }
    throw new ZoomResponseInvalid("download redirect");
  }

  private async json(path: string): Promise<unknown> {
    const response = await this.session.http().send({ method: "GET", url: new URL(path, this.origin).href, headers: { accept: "application/json" } });
    try { return response.json(); } catch { throw new ZoomResponseInvalid("JSON"); }
  }
}

function listedOf(value: unknown): ZoomListedMeeting | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const item = value as Record<string, unknown>;
  const startTime = dateOf(item.start_time);
  if (typeof item.uuid !== "string" || !UUID.test(item.uuid) || startTime === undefined) return undefined;
  const raw = Array.isArray(item.recording_files) ? item.recording_files.filter((file): file is Record<string, unknown> => file !== null && typeof file === "object") : [];
  const parsed = raw.flatMap((file): { file: ZoomRecordingFile; url?: string }[] => typeof file.file_type !== "string" ? [] : [{
    file: {
      fileType: file.file_type,
      id: optional(file.id),
      status: optional(file.status),
      fileSize: typeof file.file_size === "number" && Number.isFinite(file.file_size) ? file.file_size : undefined,
      recordingStart: dateOf(file.recording_start),
      recordingEnd: dateOf(file.recording_end),
    },
    url: optional(file.download_url),
  }]);
  return {
    meeting: {
      uuid: item.uuid,
      topic: typeof item.topic === "string" ? item.topic : "",
      startTime,
      duration: typeof item.duration === "number" && item.duration > 0 ? item.duration : undefined,
      files: parsed.map(({ file }) => file),
    },
    transcripts: parsed.filter(({ file }) => file.fileType === "TRANSCRIPT")
      .sort((left, right) => byRecording(left.file, right.file))
      .map(({ file, url }) => ({ status: file.status, url })),
  };
}

/** Start, then id; plain code-unit order, so no locale moves a part. */
function byRecording(left: ZoomRecordingFile, right: ZoomRecordingFile): number {
  const one = `${left.recordingStart ?? ""} ${left.id ?? ""}`;
  const other = `${right.recordingStart ?? ""} ${right.id ?? ""}`;
  return one < other ? -1 : one > other ? 1 : 0;
}

/** A malformed `download_url` or `Location` is Zoom's answer about one file, not a failure of the read. */
function downloadAddress(value: string, base?: string): URL {
  try { return new URL(value, base); } catch { throw new ZoomResponseInvalid("download address"); }
}

function objectOf(value: unknown, part: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new ZoomResponseInvalid(part);
  return value as Record<string, unknown>;
}
function arrayOf(value: unknown, part: string): unknown[] {
  if (!Array.isArray(value)) throw new ZoomResponseInvalid(part);
  return value;
}
function optional(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}
function dateOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}
