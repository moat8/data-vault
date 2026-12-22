import { stableIdToken } from "../../../export/path-rules.js";
import type { FirefliesMeetingProjection } from "./projection.js";
import { FIREFLIES_MEETING_KIND, type FirefliesMeetingRaw } from "./raw.js";

/**
 * **Where a Fireflies meeting lands in the Vault, and the id that addresses it**. Contract code shared by the read (block B: the id and the title) and the file
 * (block A: the path). Block A owns this file; B only calls it.
 */

/** The Vault's first segment for this Source — a name for a tree, not the catalog key. */
export const FIREFLIES_CORPUS_SEGMENT = "fireflies";

/** The Vault's one `<readable>__<id>` punctuation, in the account folder and in the leaf. */
const NAME_ID_SEPARATOR = "__";

const LEAF_EXTENSION = ".md";

/** A fixed English constant, never localised: a locale change would otherwise move every such file. */
export const FIREFLIES_UNTITLED_MEETING = "Untitled meeting";

/** A listed or fetched item this Source cannot place: no usable id, or no date. */
export class FirefliesMeetingUnaddressable extends Error {
  constructor(reason: string) {
    super(`a Fireflies meeting cannot be placed: ${reason}`);
    this.name = "FirefliesMeetingUnaddressable";
  }
}

/**
 * ⏳ Fireflies documents no id alphabet (`ASxwZxCstx` in its examples). Admitted: one to 128
 * characters with no whitespace, no control character and no path separator — anything else is
 * refused rather than guessed at, and the census leaves such an item out and voids itself.
 */
const MEETING_ID = /^[^\s/\\\u0000-\u001f\u007f]{1,128}$/;

/** **The object id is the bare `transcript.id`**. Throws for one nobody could fetch. */
export function firefliesSourceObjectId(id: unknown): string {
  if (typeof id !== "string" || !MEETING_ID.test(id)) {
    throw new FirefliesMeetingUnaddressable(`its id ${JSON.stringify(id)} is not a usable transcript id`);
  }
  return id;
}

/** The id, read back from a Manifest row — or `undefined` for one this Source could not have made. */
export function parseFirefliesSourceObjectId(id: string): string | undefined {
  return MEETING_ID.test(id) ? id : undefined;
}

/**
 * **The title, as the leaf, `moat8_title` and the `#` heading all show it**: `title`, or
 * `Untitled meeting` when it is blank after trimming. Returned untrimmed — sanitising is the Exporter's.
 */
export function firefliesMeetingTitle(listing: Pick<FirefliesMeetingProjection, "title">): string {
  const { title } = listing;
  return title !== null && title.trim().length > 0 ? title : FIREFLIES_UNTITLED_MEETING;
}

/** Where one meeting lands, unsanitised: sanitising and the byte caps are the Exporter's. */
export interface FirefliesVaultPath {
  readonly segments: readonly string[];
  readonly sourceObjectId: string;
  readonly kind: typeof FIREFLIES_MEETING_KIND;
}

/**
 * **The path**:
 *
 * ```
 * fireflies/<Connection name>__<user_id>/<yyyy>/<mm>/<yyyy-mm-dd> <title>__<id>.md
 * ```
 *
 * The account folder is byte for byte the one the experimental Fireflies wrote, so a promoted
 * Connection keeps it. Dated by `date` in UTC. A rename moves the file.
 */
export function firefliesVaultPath(
  meeting: Pick<FirefliesMeetingRaw, "id" | "account" | "connectionName" | "listing">,
): FirefliesVaultPath {
  const sourceObjectId = firefliesSourceObjectId(meeting.id);
  const { date } = meeting.listing;
  if (!Number.isFinite(date)) {
    throw new FirefliesMeetingUnaddressable(`meeting ${sourceObjectId} has no date to file it under`);
  }
  const day = new Date(date).toISOString().slice(0, 10);

  return {
    segments: [
      FIREFLIES_CORPUS_SEGMENT,
      `${meeting.connectionName}${NAME_ID_SEPARATOR}${meeting.account}`,
      day.slice(0, 4),
      day.slice(5, 7),
      `${day} ${firefliesMeetingTitle(meeting.listing)}${NAME_ID_SEPARATOR}${stableIdToken(sourceObjectId)}${LEAF_EXTENSION}`,
    ],
    sourceObjectId,
    kind: FIREFLIES_MEETING_KIND,
  };
}
