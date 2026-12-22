import type { Entity } from "../../src/modules/ingestion/entity.js";
import { providerObjectId } from "../../src/modules/ingestion/provider-object-id.js";
import type { FathomMeeting, FathomTranscriptSegment } from "../../src/modules/ingestion/sources/fathom/fathom-api.js";
import { fathomMeetingTitle, fathomSourceObjectId } from "../../src/modules/ingestion/sources/fathom/paths.js";
import { projectFathomMeeting } from "../../src/modules/ingestion/sources/fathom/projection.js";
import { FATHOM_MEETING_KIND, type FathomMeetingRaw } from "../../src/modules/ingestion/sources/fathom/raw.js";

/**
 * The golden
 * fixture's input, and the default every Fathom test overrides one field of.
 *
 * The fixture uses synthetic values. Everything below `action_items`
 * is listed by Fathom and rendered nowhere, which is what lets a test change it and expect nothing.
 */

export const GOLDEN_RECORDING_ID = 123456789;
export const GOLDEN_ACCOUNT = "987654";
export const GOLDEN_OBJECT_ID = "123456789-20260823T143012Z";

export function aFathomListedMeeting(overrides: Partial<FathomMeeting> = {}): FathomMeeting {
  return {
    title: "Weekly sync",
    meeting_title: "Acme × Client weekly",
    recording_id: GOLDEN_RECORDING_ID,
    url: "https://fathom.video/calls/123456789",
    share_url: "https://fathom.video/share/abc123",
    created_at: "2026-08-23T14:30:12Z",
    scheduled_start_time: "2026-08-23T13:30:00Z",
    scheduled_end_time: "2026-08-23T14:30:00Z",
    recording_start_time: "2026-08-23T13:30:00Z",
    recording_end_time: "2026-08-23T14:30:00Z",
    calendar_invitees_domains_type: "one_or_more_external",
    shared_with: "no_teams",
    meeting_url: "https://meet.google.com/abc-defg-hij",
    meeting_type: null,
    transcript_language: "ru",
    recorded_by: { name: "Anna Petrova", email: "anna@acme.com", email_domain: "acme.com", team: null },
    calendar_invitees: [
      {
        name: "Anna Petrova",
        email: "anna@acme.com",
        email_domain: "acme.com",
        is_external: false,
        matched_speaker_display_name: null,
      },
      { name: null, email: "bob@client.com", email_domain: "client.com", is_external: true, matched_speaker_display_name: null },
    ],
    action_items: [
      {
        description: "Send the deck",
        user_generated: false,
        completed: false,
        recording_timestamp: "00:12:34",
        recording_playback_url: "https://fathom.video/calls/…?timestamp=754.0",
        assignee: { name: "Anna Petrova", email: "anna@acme.com", team: null },
      },
      {
        description: "Book the room",
        user_generated: true,
        completed: true,
        recording_timestamp: "00:20:01",
        recording_playback_url: "https://fathom.video/calls/…?timestamp=1201.0",
        assignee: { name: null, email: null, team: null },
      },
    ],
    ...overrides,
  };
}

/** `markdown_formatted` in live shape: `##` and `###` headings, every bullet a share link. */
export const GOLDEN_SUMMARY = [
  "## Цель встречи",
  "",
  "- [Обсудить план запуска](https://fathom.video/share/…?tab=summary&timestamp=12.0)",
  "",
  "## Темы",
  "",
  "### Сроки",
  "",
  "- …",
].join("\n");

export const GOLDEN_TRANSCRIPT: readonly FathomTranscriptSegment[] = [
  {
    speaker: { display_name: "Anna Petrova", matched_calendar_invitee_email: "anna@acme.com" },
    text: "Hi everyone, let's start.",
    timestamp: "00:00:05",
  },
  { speaker: { display_name: "Bob", matched_calendar_invitee_email: null }, text: "Hi.", timestamp: "00:00:12" },
];

/** What the Extractor hands the Normalizer for one meeting: every part present, the golden values. */
export function aFathomMeeting(overrides: Partial<FathomMeetingRaw> = {}): FathomMeetingRaw {
  return {
    recordingId: GOLDEN_RECORDING_ID,
    account: GOLDEN_ACCOUNT,
    listing: projectFathomMeeting(aFathomListedMeeting()),
    transcript: { state: "present", content: GOLDEN_TRANSCRIPT },
    summary: { state: "present", content: GOLDEN_SUMMARY },
    band: "b4",
    ...overrides,
  };
}

/** {@link aFathomMeeting}, with its listing differing from the golden one by `change` before projection. */
export function aFathomMeetingListedAs(
  change: Partial<FathomMeeting>,
  overrides: Partial<FathomMeetingRaw> = {},
): FathomMeetingRaw {
  return aFathomMeeting({ listing: projectFathomMeeting(aFathomListedMeeting(change)), ...overrides });
}

/** The Entity an Extractor would build around {@link aFathomMeeting}'s raw pocket. */
export function fathomEntityOf(meeting: FathomMeetingRaw): Entity<FathomMeetingRaw> {
  return {
    stableId: providerObjectId(fathomSourceObjectId(meeting.recordingId, meeting.listing.created_at)),
    sourceType: "fathom",
    title: fathomMeetingTitle(meeting.listing),
    kind: FATHOM_MEETING_KIND,
    contentAt: new Date(meeting.listing.created_at),
    breadcrumbs: [],
    sourceUrl: meeting.listing.url ?? undefined,
    body: undefined,
    raw: meeting,
  };
}
