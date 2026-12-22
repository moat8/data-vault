import { TldvMeetingUnaddressable } from "./paths.js";
import type { TldvMeeting, TldvPerson } from "./tldv-api.js";

/**
 * ⚠⚠ **The projection: the meeting fields the file renders, and nothing else**.
 *
 * It is the census digest's **only** input and the Normalizer's **only** view of a meeting. The
 * Extractor hashes this output for the version and hands the same output to the Normalizer, never a
 * response body — so a field the file could render but the digest missed cannot be written, which is
 * the census law's one forbidden direction (*a version may over-report change, never under-report
 * it*) held by a signature instead of by care.
 *
 * **One function over both of tl;dv's stores.** The digest takes it over a `/meetings` listing item;
 * the Normalizer takes it over a `GET /meetings/{id}` body. The two disagree live — second-level on
 * 3 of 12 sampled meetings, an invitee name on 1 of 12 — and the file renders from `GET` while the
 * digest reads the listing, so neither disagreement flips a file.
 *
 * ⚠ **`happenedAt` is parsed here, and only here**. The listing sends
 * `Date.toString()`, `GET` sends ISO with milliseconds, and both become one ISO string at whole-second
 * precision: a change of format on tl;dv's side must not re-fetch the corpus, and the two stores
 * agreeing to the second must not read as a change either.
 *
 * Not projected, so neither rendered nor digested: `extraProperties.conferenceId`, `template`,
 * `phoneNumber`, `metadata` (`§6.2`). `id` is the object's identity rather than its content.
 *
 * ⚠ **Adding a field here is a renderer change**: it moves every meeting's version, and a deployment
 * holding tl;dv rows ships the platform's two SQL statements with it (`source-plugin.ts`).
 */
export interface TldvMeetingProjection {
  readonly name: string | null;
  /** The meeting's start, ISO at whole-second precision — `2026-01-05T10:30:00Z`. Always present. */
  readonly happenedAt: string;
  /** Seconds, as tl;dv sent them, fraction and all. Absent, negative or unusable renders no end. */
  readonly duration: number | null;
  readonly organizer: TldvProjectedPerson | null;
  readonly invitees: readonly TldvProjectedPerson[] | null;
  readonly url: string | null;
}

/** A person as the file prints one: a name, an email, or the half that exists. */
export interface TldvProjectedPerson {
  readonly name: string | null;
  readonly email: string | null;
}

/**
 * One meeting object — a listing item or a `GET /meetings/{id}` body → what its file renders.
 *
 * Total over anything the wire type admits, save one refusal: a `happenedAt` nobody can parse means
 * the meeting cannot be dated, and a meeting that cannot be dated cannot be placed. The
 * caller voids the census or skips the fetch; nothing is guessed, and the other store's time is
 * never a fallback — a file must not flip between the two.
 */
export function projectTldvMeeting(meeting: TldvMeeting): TldvMeetingProjection {
  return {
    name: meeting.name ?? null,
    happenedAt: happenedAtSecond(meeting.happenedAt),
    duration: meeting.duration ?? null,
    organizer: personOf(meeting.organizer),
    invitees: meeting.invitees?.map((invitee) => personOf(invitee) ?? NOBODY) ?? null,
    url: meeting.url ?? null,
  };
}

/** An invitee listed as `null` — not a shape tl;dv sends — keeps its place in the list. */
const NOBODY: TldvProjectedPerson = { name: null, email: null };

function personOf(person: TldvPerson | null | undefined): TldvProjectedPerson | null {
  if (person === null || person === undefined) return null;
  return { name: person.name ?? null, email: person.email ?? null };
}

/**
 * `Date.toString()` or ISO → the whole second it falls in, as `2026-01-05T10:30:00Z`.
 *
 * `Date.parse` reads both: ECMAScript requires an implementation to parse its own `toString` output,
 * and every listed `happenedAt` live is exactly that. The floor rather than a round, so that the
 * second an instant *falls in* is the one carried — the same second `from`/`to` filter on.
 */
function happenedAtSecond(happenedAt: string | null | undefined): string {
  const ms = happenedAt === null || happenedAt === undefined ? Number.NaN : Date.parse(happenedAt);
  if (Number.isNaN(ms)) {
    throw new TldvMeetingUnaddressable(`its happenedAt ${JSON.stringify(happenedAt)} is not an instant`);
  }
  return `${new Date(Math.floor(ms / 1000) * 1000).toISOString().slice(0, 19)}Z`;
}

/** What bounding a meeting needs: when it started, and how long tl;dv says it ran. */
export type TldvMeetingBounds = Pick<TldvMeetingProjection, "happenedAt" | "duration">;

/**
 * **The meeting's length in milliseconds, or `undefined` when tl;dv gave nothing usable**. Missing, non-numeric or negative counts as no duration in the file and as zero in the age
 * term — one reading, so the Recorded line and the band cannot disagree about when a meeting ended.
 */
function tldvDurationMs(duration: number | null): number | undefined {
  if (duration === null || !Number.isFinite(duration) || duration < 0) return undefined;
  return duration * 1000;
}

/**
 * ⚠ **When the meeting ended, to the second** — `happenedAt` + `duration`, rounded, in epoch ms;
 * `undefined` when tl;dv gave no usable duration.
 *
 * **The one arithmetic.** `moat8_ended_at`, the Recorded line's end and the age term's band all read
 * this, so the file cannot state an end the band measured from a different instant, and the front
 * matter cannot round one way while the body rounds the other. The age term's "a missing `duration`
 * counts as zero"  is `tldvEndedOrStartedAtMs`'s fallback, not a second reading of the
 * duration.
 */
export function tldvEndedAtMs(meeting: TldvMeetingBounds): number | undefined {
  const length = tldvDurationMs(meeting.duration);
  if (length === undefined) return undefined;
  return Math.round((Date.parse(meeting.happenedAt) + length) / 1000) * 1000;
}

/**
 * The instant the age term is measured from. the meeting's end, or its start when tl;dv gave no
 * usable duration.
 */
export function tldvEndedOrStartedAtMs(meeting: TldvMeetingBounds): number {
  return tldvEndedAtMs(meeting) ?? Date.parse(meeting.happenedAt);
}
