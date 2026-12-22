import { stableIdToken } from "../../../export/path-rules.js";
import type { TldvMeetingProjection } from "./projection.js";
import { TLDV_MEETING_KIND, type TldvMeetingRaw } from "./raw.js";

/**
 * **Where a tl;dv meeting lands in the Vault, and the id that addresses it**.
 */

/**
 * A meeting this Source cannot give an id to or cannot place: an `id` that is not 24 lowercase hex,
 * or a `happenedAt` that is not an instant. Neither is a shape tl;dv has ever sent; the caller
 * decides what to do with one — `itemGone` for an addressed read, a census void for a listing item,
 * a per-object skip for a `GET` body.
 */
export class TldvMeetingUnaddressable extends Error {
  constructor(reason: string) {
    super(`a tl;dv meeting cannot be given an object id: ${reason}`);
    this.name = "TldvMeetingUnaddressable";
  }
}

/** A MongoDB ObjectId as tl;dv writes one, and as the leaf and the Manifest carry it. */
const MEETING_ID = /^[0-9a-f]{24}$/;

/**
 * ⚠⚠ **The object id: the meeting's 24-hex id, verbatim**  — e.g.
 * `65a1b2c3d4e5f6a7b8c9d0e1`. **Irreversible**: paths and Manifest rows are built on it, and a later
 * change of format re-fetches every meeting once.
 *
 * Fathom had to carry its `created_at` in the id because it has no get-one endpoint; tl;dv has
 * `GET /meetings/{id}`, so the id *is* the address and nothing else belongs in it. 24 bytes against
 * the 64-byte id token, and nothing in it the path sanitiser rewrites, so the leaf carries it
 * verbatim.
 *
 * **Lowercase only**, though tl;dv's OpenAPI validates `^[0-9a-fA-F]{24}$`: every id ever seen is
 * lowercase, the value is a path segment and a Manifest key, and two spellings of one meeting would
 * be two rows and two files. It refuses rather than folds case — a request nobody made is a request
 * nobody has to un-make.
 */
export function tldvSourceObjectId(id: string): string {
  if (!MEETING_ID.test(id)) {
    throw new TldvMeetingUnaddressable(`its id ${JSON.stringify(id)} is not 24 lowercase hex characters`);
  }
  return id;
}

/**
 * **The id, read back** — or `undefined` for anything {@link tldvSourceObjectId} could not have
 * produced. The caller turns `undefined` into `itemGone`: an id that does not parse can
 * only come from a corrupt Manifest row or a forged addressed Prepare, and tl;dv answers a malformed
 * id path with a `403`, which the Source must never provoke.
 */
export function parseTldvSourceObjectId(id: string): string | undefined {
  return MEETING_ID.test(id) ? id : undefined;
}

/**
 * **The corpus segment** — a statement about the tree, deliberately not the source type re-exported,
 * for `GMAIL_CORPUS_SEGMENT`'s reason: one constant serving both would rename a person's whole Vault
 * the day a catalog key changed.
 */
export const TLDV_CORPUS_SEGMENT = "tldv";

/**
 * How much of the key's fingerprint the account segment carries. 48 bits cannot collide inside one
 * Vault, and 64 hex characters in every path was refused as unreadable.
 */
const ACCOUNT_FINGERPRINT_CHARS = 12;

/**
 * The Vault's one `<readable>__<id>` punctuation, in both places a tl;dv path uses it: the account
 * segment and the leaf. One constant, as `slack/paths.ts` keeps it — two would be free to drift, and
 * the idiom is what makes a folder and a file name read alike across every Source.
 */
const NAME_ID_SEPARATOR = "__";

/** Every meeting file is markdown. */
const LEAF_EXTENSION = ".md";

/** Where one meeting lands, and the two values that identify it in the Manifest beside its path. */
export interface TldvVaultPath {
  /** Directory levels then the leaf, **unsanitised**: sanitising and the 120-byte cap are the Exporter's. */
  readonly segments: readonly string[];
  /** The same string the leaf ends with and the Extractor's `Entity.stableId`. */
  readonly sourceObjectId: string;
  readonly kind: typeof TLDV_MEETING_KIND;
}

/** What placing a meeting needs: its id, whose Connection read it, and the meeting's own projection. */
type TldvPlaceable = Pick<TldvMeetingRaw, "meetingId" | "account" | "connectionName" | "meeting">;

/**
 * **The path**.
 *
 * ```
 * tldv/<connection name>__<fingerprint, first 12 hex>/<yyyy>/<mm>/<yyyy-mm-dd> <title>__<24-hex id>.md
 * tldv/tl;dv 1__3f9a1c2d5e7b/2026/01/2026-01-05 Weekly sync__65a1b2c3d4e5f6a7b8c9d0e1.md
 * ```
 *
 * - **The account segment is forced, and it is Slack's shape** `<name>__<id>`. Two keys of two Owners
 *   in one Vault list the same meetings (stage: 655 shared), and without a segment both claim one path
 *   and the read fails on the Manifest's unique path index. The id half is the fingerprint's first 12
 *   characters — the value `already_connected` is taken on, so it cannot change under a Connection.
 *   The name half is the Connection's own frozen-at-connect folder name — not its card's title, which
 *   lives elsewhere and is free to change; tl;dv can name no account, and a hash is not one.
 * - ⚠ **Consequence: a tl;dv Connection is never renamed**. No rename route exists; the
 *   promise is for whoever builds one — skip Sources whose path carries the name, or move their files
 *   knowingly.
 * - **Dated by `GET /meetings/{id}`'s `happenedAt`, in UTC** — the meeting's start, and the only time
 *   the projection carries. The listing's `Date.toString()` value never reaches the path or the file:
 *   the two stores disagree by seconds, and a file must not flip between them.
 * - **The leaf leads with the date**, so a month folder sorts by day, and **ends with the whole object
 *   id**, which the Exporter demands. **No time of day** (owner): Fathom parity, and a day's meetings
 *   sort by title. **No `meetings/` segment**; tl;dv has one kind of object.
 * - **A rename moves the file.** The title is in the leaf; the Manifest upserts by identity, and a
 *   Device downloads the new path and unlinks the old.
 */
export function tldvVaultPath(meeting: TldvPlaceable): TldvVaultPath {
  const sourceObjectId = tldvSourceObjectId(meeting.meetingId);
  // The projection's `happenedAt` is an instant at whole seconds, in UTC, by construction.
  const day = meeting.meeting.happenedAt.slice(0, 10);

  return {
    segments: [
      TLDV_CORPUS_SEGMENT,
      `${meeting.connectionName}${NAME_ID_SEPARATOR}${meeting.account.slice(0, ACCOUNT_FINGERPRINT_CHARS)}`,
      day.slice(0, 4),
      day.slice(5, 7),
      `${day} ${tldvMeetingTitle(meeting.meeting)}${NAME_ID_SEPARATOR}${stableIdToken(sourceObjectId)}${LEAF_EXTENSION}`,
    ],
    sourceObjectId,
    kind: TLDV_MEETING_KIND,
  };
}

/** A fixed English constant, never localised: a locale change would otherwise move every such file. */
export const TLDV_UNTITLED_MEETING = "Untitled meeting";

/**
 * **The title, as the leaf, `moat8_title` and the `#` heading all show it**:
 * `name`, or `Untitled meeting` when it is blank. One call, so the three agree by construction.
 *
 * "Blank" is empty after trimming, for `gmailThreadTitle`'s reason: a whitespace title would give a
 * leaf reading `2026-01-05   __<id>.md`, which looks like a bug rather than a meeting. The title that
 * wins is returned untrimmed — sanitising is the Exporter's.
 */
export function tldvMeetingTitle(meeting: Pick<TldvMeetingProjection, "name">): string {
  const { name } = meeting;
  return name !== null && name.trim().length > 0 ? name : TLDV_UNTITLED_MEETING;
}
