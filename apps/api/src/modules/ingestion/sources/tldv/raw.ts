import type { TldvMeetingProjection } from "./projection.js";
import type { TldvNotes, TldvTranscriptSegment } from "./tldv-api.js";
import type { TldvAgeBand } from "./version.js";

/**
 * **What a tl;dv meeting *is*** — `EntityCore.kind`, `manifest_files.kind`, the `kind` of every census
 * entry and of the one `VaultFile` each meeting produces, and the file's `moat8_kind`.
 *
 * One constant in the raw pocket's file, the Gmail and Slack idiom: the Extractor stamps it on the
 * census entry and the Entity, `paths.ts` returns it, and the Exporter matches a file to its Manifest
 * row on it. **A second spelling anywhere is a census naming rows the Manifest does not hold**, and
 * reconciliation deleting the Connection's whole corpus. tl;dv has one kind of object.
 */
export const TLDV_MEETING_KIND = "meeting";

/**
 * **One heavy part — the transcript or the notes — as `fetchObject` found it**.
 *
 * - `present` — a 200 with content. `content` need not be usable. tl;dv has not produced it yet, or never will. The file says which by the age band.
 * - `refused` — the key reads the listing and this meeting refuses it: a `403` (its organizer is on a
 *   Free plan), or a `401` the re-check proved per-object. The file lands anyway, with the part marked.
 */
export type TldvPart<TContent> =
  | { readonly state: "present"; readonly content: TContent }
  | { readonly state: "notReady" }
  | { readonly state: "refused" };

/**
 * **Which of the two heavy parts a mark or a log line is about.** One spelling for both sides: the
 * Extractor names a part in the re-check's log line, the Normalizer names the same one in the file's
 * mark.
 */
export type TldvPartName = "transcript" | "notes";

/** `/notes`' three keys, as the renderer reads them. Nothing else of the body is kept. */
export type TldvMeetingNotes = Pick<TldvNotes, "markdownContent" | "structuredNotes" | "topics">;

/**
 * **`Entity.raw` for one meeting: everything the Normalizer reads, and nothing it could not render
 * the same way twice**.
 *
 * The Normalizer reads no clock and no session; every input is here. Nothing here is a response body:
 * the meeting arrives as the projection, the two parts as `{state, content}`.
 */
export interface TldvMeetingRaw {
  /** The identity, and the whole `sourceObjectId` (`paths.ts`). */
  readonly meetingId: string;
  /**
   * The key's sha-256, as `connections.provider_account_id` holds it. **Only its first 12 characters
   * ever reach a path**, and it is written into no file: the fingerprint is opaque and is never shown
   * as an account. From the read context; a read without one fails rather than invent
   * a segment.
   */
  readonly account: string;
  /**
   * The Connection's own frozen-at-connect name, the readable half of the account segment. The card's own title lives elsewhere (read only by the dashboard); this is the
   * folder. It reaches the Extractor off its read context, and it is why a tl;dv Connection is never
   * renamed: the name is in every one of its paths.
   */
  readonly connectionName: string;
  /** `GET /meetings/{id}`'s body, projected — the Normalizer's only view of the meeting. */
  readonly meeting: TldvMeetingProjection;
  /** `/transcript`'s `data`, in tl;dv's order. */
  readonly transcript: TldvPart<readonly (TldvTranscriptSegment | null)[]>;
  /** `/notes`' markdown, its topics and its structured notes. */
  readonly notes: TldvPart<TldvMeetingNotes>;
  /**
   * ⚠ **The age band sampled by this fetch's own clock**  — `tldvAgeBand(<the
   * projection>, <the fetch's clock>)`. It picks a not-ready part's wording, and it is the same band
   * the version's age term names, so a band change is a version change and the file re-renders when
   * the mark does.
   */
  readonly band: TldvAgeBand;
}
