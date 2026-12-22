import type { FathomActionItem, FathomMeeting, FathomPerson } from "./fathom-api.js";

/**
 * ⚠⚠ **The projection: the listing fields the file renders, and nothing else**.
 *
 * It is the census digest's **only** input and the Normalizer's **only** view of the listing. The
 * Extractor hashes this output for the version and hands the same output to the Normalizer, never the
 * raw listing item — so a field the file could render but the digest missed cannot be written, which
 * is the census law's one forbidden direction (*a version may over-report change, never
 * under-report it*) held by a signature instead of by care.
 *
 * The keys are Fathom's own, so the projection reads as what it is — a pick — and the digest is over
 * names a reader can find in Fathom's API reference.
 *
 * - **Nested values are picked too.** A person keeps `name` and `email`; an action item keeps what its
 *   checklist line prints. `is_external`, `email_domain`, `team`, `user_generated` are listed and never
 *   rendered, so they move nothing.
 * - **Absent is `null`.** The file renders the two alike, so they must digest alike; Fathom switching
 *   from omitting a field to sending `null` is not a change to anybody's meeting.
 * - **Values are not trimmed or corrected.** What is printed, and how, is the renderer's; the digest
 *   covers what Fathom said.
 *
 * Not projected, so neither rendered nor digested: `share_url`, `shared_with`, `meeting_url`,
 * `scheduled_start_time`, `scheduled_end_time`, `meeting_type`, `calendar_invitees_domains_type`,
 * `transcript`, `default_summary`, `highlights`, `crm_matches`. `recording_id` is the object's
 * identity rather than its content, and `user_id` is the Connection's.
 *
 * ⚠ **Adding a field here is a renderer change**: it moves every meeting's version, and a deployment
 * holding Fathom rows ships the platform's two SQL statements with it (`source-plugin.ts`).
 */
export interface FathomMeetingProjection {
  readonly title: string | null;
  readonly meeting_title: string | null;
  readonly url: string | null;
  readonly recording_start_time: string | null;
  readonly recording_end_time: string | null;
  /** Always present: it is half of the object id, and the path is dated by it. */
  readonly created_at: string;
  readonly recorded_by: FathomProjectedPerson | null;
  readonly calendar_invitees: readonly FathomProjectedPerson[] | null;
  readonly transcript_language: string | null;
  /** `null` renders no section; `[]` renders `_None._`. */
  readonly action_items: readonly FathomProjectedActionItem[] | null;
}

export interface FathomProjectedPerson {
  readonly name: string | null;
  readonly email: string | null;
}

export interface FathomProjectedActionItem {
  readonly description: string | null;
  readonly completed: boolean | null;
  readonly recording_timestamp: string | null;
  readonly recording_playback_url: string | null;
  readonly assignee: FathomProjectedPerson | null;
}

/** One listing item → what its file renders. Pure, total over anything the wire type admits. */
export function projectFathomMeeting(item: FathomMeeting): FathomMeetingProjection {
  return {
    title: item.title ?? null,
    meeting_title: item.meeting_title ?? null,
    url: item.url ?? null,
    recording_start_time: item.recording_start_time ?? null,
    recording_end_time: item.recording_end_time ?? null,
    created_at: item.created_at,
    recorded_by: personOf(item.recorded_by),
    calendar_invitees: item.calendar_invitees?.map((invitee) => personOf(invitee) ?? NOBODY) ?? null,
    transcript_language: item.transcript_language ?? null,
    action_items: item.action_items?.map(actionItemOf) ?? null,
  };
}

/** An invitee listed as `null` — not a shape Fathom sends — keeps its place in the list. */
const NOBODY: FathomProjectedPerson = { name: null, email: null };

function personOf(person: FathomPerson | null | undefined): FathomProjectedPerson | null {
  if (person === null || person === undefined) return null;
  return { name: person.name ?? null, email: person.email ?? null };
}

/** Optional chaining throughout, for {@link NOBODY}'s reason: a `null` in the list keeps its line. */
function actionItemOf(item: FathomActionItem | null | undefined): FathomProjectedActionItem {
  return {
    description: item?.description ?? null,
    completed: item?.completed ?? null,
    recording_timestamp: item?.recording_timestamp ?? null,
    recording_playback_url: item?.recording_playback_url ?? null,
    assignee: personOf(item?.assignee),
  };
}
