import { z } from "zod";

/**
 * **The catalog key and the connect form**, in one file because both halves of the plugin need them
 * and neither may import the other: `extractor.ts` stamps the `sourceType` onto every Entity, and
 * `google-drive.ts` puts the same string in the registry.
 */

/** `manifest_files.source_type`, and the key `SourceRegistry` is keyed on. */
export const GOOGLE_DRIVE_SOURCE_TYPE = "google_drive";

/**
 * **One field, and the refusals are the interesting part**.
 *
 * This is also the connect form  and the body of `PUT /api/dashboard/connections/:id/config`, generated from this object and never hand-written — so the form and the validation
 * cannot disagree.
 *
 * Three things were considered for it and each was refused because the decision already lives
 * somewhere it cannot drift from:
 *
 * - **`includeSharedWithMe` / `includeSharedDrives` toggles** — the selection already expresses
 *   both, and the browse tree offers them as pickable roots [`selection.ts`]. A boolean that
 *   duplicates a set is a second way to say one thing and a first way for the two to disagree.
 * - **A file-type filter**.
 *   Making it configurable would let a user create a Connection that syncs nothing.
 * - **A full-read interval** — it was `fullEveryMs`, a plugin declaration about Drive's economics
 *   rather than a user preference, and it is now nothing at all. Neither form of it
 *   belongs here: how often a Source re-reads its corpus is not a knob a person is asked to turn.
 *
 * **One consequence stated rather than hidden**: an empty selection means *all of Drive*, and for a member of a 50-person Workspace that includes every shared drive they
 * belong to. That is what "all of Drive" honestly means. the browse tree is the narrowing.
 */
export const driveConfigSchema = z.object({
  /** Drive object ids. A folder id means its subtree. Empty means all of Drive. */
  selection: z.array(z.string()).default([]),
});

export type DriveConfig = z.infer<typeof driveConfigSchema>;
