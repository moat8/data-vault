import type { FirefliesMeeting, FirefliesSentence, FirefliesSummary } from "../../src/modules/ingestion/sources/fireflies/fireflies-api.js";
import { projectFirefliesMeeting } from "../../src/modules/ingestion/sources/fireflies/projection.js";
import type { FirefliesMeetingRaw } from "../../src/modules/ingestion/sources/fireflies/raw.js";
import type { FakeFirefliesMeetingInput } from "./fake-fireflies.js";

/**
 * The default every Fireflies test overrides
 * one field of. Every value is invented.
 */

export const GOLDEN_MEETING_ID = "ASxwZxCstx";
export const GOLDEN_USER_ID = "u_0000000001";
export const GOLDEN_CONNECTION_NAME = "Owner Person";
/** 2026-09-23T13:30:00Z. */
export const GOLDEN_DATE = Date.parse("2026-09-23T13:30:00Z");

export const GOLDEN_SENTENCES: readonly FirefliesSentence[] = [
  { index: 0, speaker_name: "Organizer Person", text: "Let's start with the release plan.", raw_text: "lets start", start_time: 0, end_time: 3.1 },
  { index: 1, speaker_name: "Guest Person", text: "Scope is confirmed on our side.", raw_text: "scope confirmed", start_time: 12.4, end_time: 15 },
];

export const GOLDEN_SUMMARY: FirefliesSummary = {
  overview: "The team reviewed the release plan and agreed to ship on Friday.",
  short_summary: "Release on Friday.",
  gist: "Ship Friday.",
  keywords: ["release", "plan", "Friday"],
  action_items: "**Organizer Person** Ship the release on Friday (00:25:10)\n**Guest Person** Review the open dependency on Monday (00:31:02)",
  outline: "**Release plan** (00:01:10) — scope confirmed\n**Risks** (00:20:45) — one open dependency",
  topics_discussed: ["Release plan", "Risks"],
  extended_sections: [{ title: "Next steps", content: "Ship on Friday; review the dependency on Monday." }],
};

/** The meeting, processed, both parts present. */
export function aFirefliesMeeting(overrides: Partial<FakeFirefliesMeetingInput> = {}): FakeFirefliesMeetingInput {
  const id = overrides.id ?? GOLDEN_MEETING_ID;
  return {
    id,
    title: "Weekly sync",
    date: GOLDEN_DATE,
    dateString: "2026-09-23T13:30:00.000Z",
    duration: 60,
    organizer_email: "organizer@example.com",
    participants: ["organizer@example.com", "guest@example.com", "silent@example.com"],
    meeting_attendees: [
      { displayName: "Organizer Person", email: "organizer@example.com" },
      { displayName: "Guest Person", email: "guest@example.com" },
    ],
    transcript_url: `https://app.fireflies.ai/view/${id}`,
    meeting_link: "https://meet.example.com/abc-defg-hij",
    meeting_info: { summary_status: "processed" },
    is_live: false,
    sentences: GOLDEN_SENTENCES,
    summary: GOLDEN_SUMMARY,
    ...overrides,
  };
}

/** The same meeting still being processed: no sentences, an empty summary. */
export function aProcessingFirefliesMeeting(overrides: Partial<FakeFirefliesMeetingInput> = {}): FakeFirefliesMeetingInput {
  return aFirefliesMeeting({ meeting_info: { summary_status: "processing" }, sentences: [], summary: {}, ...overrides });
}

/** What `fetchObject` should hand the Normalizer for a seeded meeting, both parts as seeded unless given. */
export function firefliesRawOf(
  meeting: FirefliesMeeting & { readonly id: string },
  given: Partial<FirefliesMeetingRaw> & Pick<FirefliesMeetingRaw, "band">,
): FirefliesMeetingRaw {
  const sentences = (meeting.sentences ?? []).filter((sentence): sentence is FirefliesSentence => sentence !== null);
  return {
    id: meeting.id,
    account: GOLDEN_USER_ID,
    connectionName: GOLDEN_CONNECTION_NAME,
    listing: projectFirefliesMeeting(meeting),
    transcript: sentences.length > 0 ? { state: "present", content: sentences } : { state: "notReady" },
    summary: meeting.summary && Object.keys(meeting.summary).length > 0 ? { state: "present", content: meeting.summary } : { state: "notReady" },
    ...given,
  };
}
