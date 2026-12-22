import type { FirefliesAttendee, FirefliesListedMeeting } from "./fireflies-api.js";
import { FirefliesMeetingUnaddressable } from "./paths.js";

/**
 * ⚠⚠ **The projection: the listing fields the file renders, and nothing else**. The census digest's only input and the Normalizer's only view of the listing, so a field
 * the file could render but the digest missed cannot be written. The TYPE is the contract between the
 * read (block B) and the file (block A); the function is block B's.
 *
 * Absent is `null`; nothing is trimmed or corrected. ⚠ Adding a field is a renderer change: it moves
 * every meeting's version and ships the platform's two SQL statements (`source-plugin.ts`).
 */
export interface FirefliesMeetingProjection {
  readonly title: string | null;
  /** Ms since the epoch, UTC. Always present: the path is dated by it and an item without one is left out. */
  readonly date: number;
  readonly dateString: string | null;
  /** Minutes. */
  readonly duration: number | null;
  readonly organizer_email: string | null;
  readonly participants: readonly string[] | null;
  readonly meeting_attendees: readonly FirefliesProjectedAttendee[] | null;
  readonly transcript_url: string | null;
  readonly meeting_link: string | null;
  /** `meeting_info.summary_status` — the readiness signal the version digests. */
  readonly summary_status: string | null;
  readonly is_live: boolean | null;
}

export interface FirefliesProjectedAttendee {
  readonly displayName: string | null;
  readonly email: string | null;
}

/**
 * One listed or fetched item → what its file renders and its version digests. Total save one refusal:
 * an item without a finite `date` cannot be placed, and the caller voids the census or skips the fetch.
 */
export function projectFirefliesMeeting(item: FirefliesListedMeeting): FirefliesMeetingProjection {
  const { date } = item;
  // Finite is not enough: an instant outside `Date`'s range cannot be dated, and `toISOString` throws.
  if (typeof date !== "number" || !Number.isFinite(new Date(date).getTime())) {
    throw new FirefliesMeetingUnaddressable(`its date ${JSON.stringify(date)} is not an instant`);
  }
  return {
    title: item.title ?? null,
    date,
    dateString: item.dateString ?? null,
    duration: item.duration ?? null,
    organizer_email: item.organizer_email ?? null,
    participants: item.participants?.filter((email): email is string => email !== null) ?? null,
    meeting_attendees: item.meeting_attendees?.map(attendeeOf) ?? null,
    transcript_url: item.transcript_url ?? null,
    meeting_link: item.meeting_link ?? null,
    summary_status: item.meeting_info?.summary_status ?? null,
    is_live: item.is_live ?? null,
  };
}

/** An attendee listed as `null` keeps its place, as tl;dv's invitees do. */
function attendeeOf(attendee: FirefliesAttendee | null): FirefliesProjectedAttendee {
  return { displayName: attendee?.displayName ?? null, email: attendee?.email ?? null };
}
