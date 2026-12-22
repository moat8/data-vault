import type { FathomTranscriptSegment } from "./fathom-api.js";
import type { FathomMeetingProjection } from "./projection.js";
import type { FathomAgeBand } from "./version.js";

/**
 * **What a Fathom meeting *is*** — `EntityCore.kind`, `manifest_files.kind`, the `kind` of every census
 * entry and of the one `VaultFile` each meeting produces, and the file's `moat8_kind`.
 *
 * One constant in the raw pocket's file, the Gmail and Slack idiom: the Extractor stamps it on the
 * census entry and the Entity, `paths.ts` returns it, and the Exporter matches a file to its Manifest
 * row on it. **A second spelling anywhere is a census naming rows the Manifest does not hold**, and
 * reconciliation deleting the Connection's whole corpus. Fathom has one kind of object.
 */
export const FATHOM_MEETING_KIND = "meeting";

/**
 * **One heavy part — the transcript or the summary — as `fetchObject` found it**.
 *
 * - `present` — a 200 with content. `content` is never empty: an empty transcript list, a `null`
 *   summary or a 404 is `notReady`, and the Extractor decides that, not the renderer.
 * - `notReady` — Fathom has not produced it yet, or never will. The file says which by the age band.
 * - `refused` — the token reads the listing and this recording refuses it (a 401 with a live token, or
 *   a 403). The file lands anyway, with the part marked.
 */
export type FathomPart<TContent> =
  | { readonly state: "present"; readonly content: TContent }
  | { readonly state: "notReady" }
  | { readonly state: "refused" };

/**
 * **`Entity.raw` for one meeting: everything the Normalizer reads, and nothing it could not render
 * the same way twice**.
 *
 * The Normalizer reads no clock and no session; every input is here.
 */
export interface FathomMeetingRaw {
  /** The identity; with `listing.created_at`, the object id (`paths.ts`). */
  readonly recordingId: number;
  /**
   * Fathom's `user_id`, as the decimal string `connections.provider_account_id` holds — the path's
   * account segment and `moat8_fathom_user_id`. From the read context; a read without one fails
   * rather than invent a segment.
   */
  readonly account: string;
  /** The window lookup's item, projected — the Normalizer's only view of the listing. */
  readonly listing: FathomMeetingProjection;
  /** `/recordings/{id}/transcript`'s segments, in Fathom's order. */
  readonly transcript: FathomPart<readonly FathomTranscriptSegment[]>;
  /** `/recordings/{id}/summary`'s `markdown_formatted`, as given. */
  readonly summary: FathomPart<string>;
  /**
   * ⚠ **The age band sampled by this fetch's own clock**  — `fathomAgeBand(created_at,
   * <the fetch's clock>)`. It picks a not-ready part's wording, and it is the same band the version's
   * age term names, so a band change is a version change and the file re-renders when the mark does.
   */
  readonly band: FathomAgeBand;
}
