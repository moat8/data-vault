import type { Entity } from "../../src/modules/ingestion/entity.js";
import { providerObjectId } from "../../src/modules/ingestion/provider-object-id.js";
import { tldvMeetingTitle, tldvSourceObjectId } from "../../src/modules/ingestion/sources/tldv/paths.js";
import { projectTldvMeeting } from "../../src/modules/ingestion/sources/tldv/projection.js";
import { TLDV_MEETING_KIND, type TldvMeetingRaw } from "../../src/modules/ingestion/sources/tldv/raw.js";
import type { TldvMeeting, TldvTranscriptSegment } from "../../src/modules/ingestion/sources/tldv/tldv-api.js";

/**
 * The golden
 * fixture's input, and the default every tl;dv test overrides one field of.
 *
 * The fixture uses synthetic values. `extraProperties`,
 * `template`, `phoneNumber` and `metadata` are what tl;dv sends and the file never shows, which is
 * what lets a test change one and expect nothing.
 */

export const GOLDEN_MEETING_ID = "65a1b2c3d4e5f6a7b8c9d0e1";
export const GOLDEN_MEETING_URL = `https://tldv.io/app/meetings/${GOLDEN_MEETING_ID}`;

/** 21 minutes and a fraction of a second, live shape: 898 of 1 033 durations are not whole. */
export const GOLDEN_DURATION_SECONDS = 1260.436;

/**
 * One `/meetings` item: `happenedAt` as `Date.toString()` in UTC, on 1 033 of 1 033 live, and no
 * `template`, `phoneNumber` or `metadata`.
 */
export function aTldvListedMeeting(overrides: Partial<TldvMeeting> = {}): TldvMeeting {
  return {
    id: GOLDEN_MEETING_ID,
    name: "Weekly sync",
    happenedAt: "Mon Jan 05 2026 10:30:00 GMT+0000 (Coordinated Universal Time)",
    duration: GOLDEN_DURATION_SECONDS,
    invitees: [
      { name: "Anna Petrova", email: "anna@acme.com" },
      { name: "", email: "bob@client.com" },
    ],
    organizer: { name: "Anna Petrova", email: "anna@acme.com" },
    url: GOLDEN_MEETING_URL,
    extraProperties: { conferenceId: "abc-defg-hij" },
    ...overrides,
  };
}

/**
 * The same meeting as `GET /meetings/{id}` answers it: ISO with milliseconds, plus the three fields
 * only `GET` carries. This is what the file and the path render from.
 */
export function aTldvFetchedMeeting(overrides: Partial<TldvMeeting> = {}): TldvMeeting {
  return aTldvListedMeeting({
    happenedAt: "2026-01-05T10:30:00.000Z",
    template: { id: "ai-topics", label: "Smart topics" },
    phoneNumber: null,
    metadata: null,
    ...overrides,
  });
}

/**
 * The Connection's `provider_account_id`: the sha-256 of the pasted key, hex. Opaque, never shown as
 * an account, and only its first 12 characters ever reach a path.
 */
export const GOLDEN_FINGERPRINT = "3f9a1c2d5e7b0c4a8e61d9f3b25748ac0e16d8b3f9a27c5e410d6b8f2a3c1e7d";

/** The Connection's `display_name`: what the paste form prefilled, or what the person typed. */
export const GOLDEN_CONNECTION_NAME = "tl;dv 1";

/** `markdownContent` in live shape: `##` headings, `-` bullets, no links. */
export const GOLDEN_NOTES_MARKDOWN = ["## Цель встречи", "", "- …"].join("\n");

export const GOLDEN_TRANSCRIPT: readonly TldvTranscriptSegment[] = [
  { speaker: "Anna Petrova", text: "Hi everyone, let's start.", startTime: 0, endTime: 6 },
  { speaker: "Bob", text: "Hi.", startTime: 7, endTime: 9 },
];

/** What the Extractor hands the Normalizer for one meeting: every part present, the golden values. */
export function aTldvMeeting(overrides: Partial<TldvMeetingRaw> = {}): TldvMeetingRaw {
  return {
    meetingId: GOLDEN_MEETING_ID,
    account: GOLDEN_FINGERPRINT,
    connectionName: GOLDEN_CONNECTION_NAME,
    meeting: projectTldvMeeting(aTldvFetchedMeeting()),
    transcript: { state: "present", content: GOLDEN_TRANSCRIPT },
    notes: { state: "present", content: { markdownContent: GOLDEN_NOTES_MARKDOWN, structuredNotes: [], topics: [] } },
    band: "b2",
    ...overrides,
  };
}

/** {@link aTldvMeeting}, with `GET`'s body differing from the golden one by `change` before projection. */
export function aTldvMeetingFetchedAs(
  change: Partial<TldvMeeting>,
  overrides: Partial<TldvMeetingRaw> = {},
): TldvMeetingRaw {
  return aTldvMeeting({ meeting: projectTldvMeeting(aTldvFetchedMeeting(change)), ...overrides });
}

/** The Entity an Extractor would build around {@link aTldvMeeting}'s raw pocket. */
export function tldvEntityOf(meeting: TldvMeetingRaw): Entity<TldvMeetingRaw> {
  return {
    stableId: providerObjectId(tldvSourceObjectId(meeting.meetingId)),
    sourceType: "tldv",
    title: tldvMeetingTitle(meeting.meeting),
    kind: TLDV_MEETING_KIND,
    contentAt: new Date(meeting.meeting.happenedAt),
    breadcrumbs: [],
    sourceUrl: meeting.meeting.url ?? undefined,
    body: undefined,
    raw: meeting,
  };
}
