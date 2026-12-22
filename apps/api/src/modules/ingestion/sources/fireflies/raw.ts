import type { FirefliesSentence, FirefliesSummary } from "./fireflies-api.js";
import type { FirefliesMeetingProjection } from "./projection.js";

/**
 * **What a Fireflies meeting *is*** — `EntityCore.kind`, `manifest_files.kind`, every census entry's and
 * the one `VaultFile`'s kind, and the file's `moat8_kind`. One spelling:
 * a second one anywhere is a census naming rows the Manifest does not hold.
 */
export const FIREFLIES_MEETING_KIND = "meeting";

/**
 * **The age band, sampled by the fetch's own clock**: `b0` < 24 h ≤ `b1` < 7 d ≤ `m`, from
 * the meeting's end. The version's age term names the same band, so a band change re-renders the file.
 */
export type FirefliesAgeBand = "b0" | "b1" | "m";

/**
 * **One part — the transcript or the summary — as `fetchObject` found it**.
 *
 * - `present` — content worth rendering.
 * - `notReady` — Fireflies has not produced it yet; the band words the mark (*has not finished* before
 *   `m`, *did not provide* from it).
 * - `notProvided` — Fireflies says it never will (`summary_status` `failed` or `skipped`).
 * - `refused` — this one meeting refuses the key; the file lands with the part marked.
 */
export type FirefliesPart<TContent> =
  | { readonly state: "present"; readonly content: TContent }
  | { readonly state: "notReady" }
  | { readonly state: "notProvided" }
  | { readonly state: "refused" };

/** Which part a mark or a log line is about — one spelling for the read and the file. */
export type FirefliesPartName = "transcript" | "summary";

/**
 * ⚠⚠ **`Entity.raw` for one meeting: everything the Normalizer reads**. The
 * contract between the read (block B produces it) and the file (block A renders it). No clock, no
 * session, no response body: the meeting arrives projected, the parts as `{state, content}`.
 */
export interface FirefliesMeetingRaw {
  /** `transcript.id`, and the whole `sourceObjectId` (`paths.ts`). */
  readonly id: string;
  /** Fireflies' `user_id`, as `connections.provider_account_id` holds it — the id half of the folder. */
  readonly account: string;
  /** The Connection's frozen-at-connect folder name, off the read context — the readable half. */
  readonly connectionName: string;
  /** The fetched item, projected. */
  readonly listing: FirefliesMeetingProjection;
  /** `sentences`, in `index` order, nulls dropped. */
  readonly transcript: FirefliesPart<readonly FirefliesSentence[]>;
  /** `summary`, as Fireflies gave it. */
  readonly summary: FirefliesPart<FirefliesSummary>;
  /** Sampled by this fetch's clock; picks a not-ready part's wording. */
  readonly band: FirefliesAgeBand;
}
