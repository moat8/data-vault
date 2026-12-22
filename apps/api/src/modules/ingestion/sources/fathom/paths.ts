import { stableIdToken } from "../../../export/path-rules.js";
import type { FathomMeetingProjection } from "./projection.js";
import { FATHOM_MEETING_KIND, type FathomMeetingRaw } from "./raw.js";

/**
 * **Where a Fathom meeting lands in the Vault, and the id that addresses it**.
 */

/**
 * A listing item this Source cannot give an id to: a `recording_id` that is not a positive integer,
 * or a `created_at` that is not an instant. Neither is a shape Fathom documents; the caller decides
 * what a census does with one.
 */
export class FathomMeetingUnaddressable extends Error {
  constructor(reason: string) {
    super(`a Fathom meeting cannot be given an object id: ${reason}`);
    this.name = "FathomMeetingUnaddressable";
  }
}

/** What an object id says: which recording, and the second Fathom listed it as created. */
export interface FathomObjectAddress {
  readonly recordingId: number;
  /** The listed `created_at`, whole seconds, UTC. */
  readonly createdAt: Date;
}

/**
 * ⚠⚠ **The object id: `<recording_id>-<created_at as yyyymmddThhmmssZ>`**  — e.g.
 * `123456789-20260823T143012Z`. **Irreversible**: a later change of format re-fetches every meeting
 * once, and a deployment holding rows makes that real.
 *
 * Identity is still the `recording_id`; the timestamp is an **address**. Fathom has no get-one-meeting
 * endpoint and `fetchObject` sees only this string, so the id has to carry what the window lookup
 * needs — the listed `created_at`, which is immutable and which Fathom lists truncated to the second
 * *(live)*.
 *
 * - UTC, whatever offset the listing used, and a fraction of a second is dropped: the id's instant is
 *   the listed second, and the window lookup (`[listed − 1 s, listed + 1 s)`) is built around it.
 * - ~26 bytes against the 64-byte id token, and nothing in it the path sanitiser rewrites, so the
 *   leaf carries it verbatim.
 * - It refuses rather than guesses: an id nobody can parse back would name an object `fetchObject`
 *   then calls gone on every pass.
 */
export function fathomSourceObjectId(recordingId: number, createdAt: string): string {
  if (!Number.isSafeInteger(recordingId) || recordingId <= 0) {
    throw new FathomMeetingUnaddressable(`its recording_id ${JSON.stringify(recordingId)} is not a positive integer`);
  }
  const ms = Date.parse(createdAt);
  if (Number.isNaN(ms)) {
    throw new FathomMeetingUnaddressable(`its created_at ${JSON.stringify(createdAt)} is not an instant`);
  }

  const at = new Date(ms);
  const id =
    `${recordingId}-${pad(at.getUTCFullYear(), 4)}${pad(at.getUTCMonth() + 1)}${pad(at.getUTCDate())}` +
    `T${pad(at.getUTCHours())}${pad(at.getUTCMinutes())}${pad(at.getUTCSeconds())}Z`;

  // A year outside four digits formats, and would then never parse back. Refusing here keeps the
  // promise that every id this function hands out is one `parseFathomSourceObjectId` accepts.
  if (parseFathomSourceObjectId(id) === undefined) {
    throw new FathomMeetingUnaddressable(`its created_at ${JSON.stringify(createdAt)} is outside the years 0100–9999`);
  }
  return id;
}

const OBJECT_ID = /^([1-9]\d*)-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/;

/**
 * **The id, read back** — or `undefined` for anything {@link fathomSourceObjectId} could not have
 * produced. The caller turns `undefined` into `itemGone`: an id that does not parse can
 * only come from a corrupt Manifest row or a forged addressed Prepare.
 *
 * Strict in both halves, so that `format(parse(id)) === id` for every id this accepts: no leading
 * zero, nothing past the safe integers, and a calendar date that exists — `20260231` is refused
 * rather than rolled over into March.
 */
export function parseFathomSourceObjectId(id: string): FathomObjectAddress | undefined {
  const match = OBJECT_ID.exec(id);
  if (match === null) return undefined;

  const [, recording, year, month, day, hours, minutes, seconds] = match.map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  if (!Number.isSafeInteger(recording)) return undefined;

  const createdAt = new Date(Date.UTC(year, month - 1, day, hours, minutes, seconds));
  const rolledOver =
    createdAt.getUTCFullYear() !== year ||
    createdAt.getUTCMonth() !== month - 1 ||
    createdAt.getUTCDate() !== day ||
    createdAt.getUTCHours() !== hours ||
    createdAt.getUTCMinutes() !== minutes ||
    createdAt.getUTCSeconds() !== seconds;
  if (rolledOver) return undefined;

  return { recordingId: recording, createdAt };
}

/**
 * **The corpus segment** — a statement about the tree, deliberately not the source type re-exported,
 * for `GMAIL_CORPUS_SEGMENT`'s reason: one constant serving both would rename a person's whole Vault
 * the day a catalog key changed.
 */
export const FATHOM_CORPUS_SEGMENT = "fathom";

/** The Normalizer's own punctuation between the readable half of a leaf and the id it must carry. */
const LEAF_ID_SEPARATOR = "__";

/** Every meeting file is markdown. */
const LEAF_EXTENSION = ".md";

/** Where one meeting lands, and the two values that identify it in the Manifest beside its path. */
export interface FathomVaultPath {
  /** Directory levels then the leaf, **unsanitised**: sanitising and the 120-byte cap are the Exporter's. */
  readonly segments: readonly string[];
  /** The same string the leaf ends with and the Extractor's `Entity.stableId`. */
  readonly sourceObjectId: string;
  readonly kind: typeof FATHOM_MEETING_KIND;
}

/**
 * **The path**.
 *
 * ```
 * fathom/<user_id>/<yyyy>/<mm>/<yyyy-mm-dd> <title>__<sourceObjectId>.md
 * fathom/987654/2026/08/2026-08-23 Weekly sync__123456789-20260823T143012Z.md
 * ```
 *
 * - **Dated by `created_at`, in UTC** (owner) — immutable and always present, and the same instant the
 *   object id carries, so the two cannot disagree. It is the recording's end plus ~12 s, so a call
 *   spanning UTC midnight files under the next day; accepted. `recording_start_time` was refused: a
 *   recurring series stamps its first occurrence, which filed a 2026 call under 2021 on stage.
 * - **The account segment is forced**: two Connections for different users in one Vault can list the
 *   same shared meeting, and without it both claim one path. It is the bare `user_id` — the
 *   Connection's name is a label only.
 * - **The leaf leads with the date**, so a month folder sorts by day, and **ends with the whole object
 *   id**, which the Exporter demands. No time of day: `created_at`'s is the recording's end, which
 *   would mislabel it.
 * - **No `meetings/` segment**; Fathom has one kind of object.
 * - **A rename moves the file.** The title is in the leaf; the Manifest upserts by identity, and a
 *   Device downloads the new path and unlinks the old.
 */
export function fathomVaultPath(meeting: Pick<FathomMeetingRaw, "recordingId" | "account" | "listing">): FathomVaultPath {
  const sourceObjectId = fathomSourceObjectId(meeting.recordingId, meeting.listing.created_at);
  // The date is read off the id rather than computed a second time, so the leaf's date and the id's
  // cannot disagree (`slack/paths.ts`, `monthBuckets`, for the same reason).
  const stamp = sourceObjectId.slice(sourceObjectId.indexOf("-") + 1);
  const year = stamp.slice(0, 4);
  const month = stamp.slice(4, 6);
  const day = `${year}-${month}-${stamp.slice(6, 8)}`;

  return {
    segments: [
      FATHOM_CORPUS_SEGMENT,
      meeting.account,
      year,
      month,
      `${day} ${fathomMeetingTitle(meeting.listing)}${LEAF_ID_SEPARATOR}${stableIdToken(sourceObjectId)}${LEAF_EXTENSION}`,
    ],
    sourceObjectId,
    kind: FATHOM_MEETING_KIND,
  };
}

/** A fixed English constant, never localised: a locale change would otherwise move every such file. */
export const FATHOM_UNTITLED_MEETING = "Untitled meeting";

/**
 * **The title, as the leaf, `moat8_title` and the `#` heading all show it**:
 * `title`; empty → `meeting_title`; empty → `Untitled meeting`. One call, so the three agree by
 * construction.
 *
 * "Empty" is blank after trimming, for `gmailThreadTitle`'s reason: a whitespace title would give a
 * leaf reading `2026-08-23   __<id>.md`, which looks like a bug rather than a meeting. The title that
 * wins is returned untrimmed — sanitising is the Exporter's.
 */
export function fathomMeetingTitle(listing: Pick<FathomMeetingProjection, "title" | "meeting_title">): string {
  if (isFilled(listing.title)) return listing.title;
  if (isFilled(listing.meeting_title)) return listing.meeting_title;
  return FATHOM_UNTITLED_MEETING;
}

function isFilled(value: string | null): value is string {
  return value !== null && value.trim().length > 0;
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}
