import { z } from "zod";

/**
 * **The catalog key and the connect form**, in one file because both halves of the plugin need them
 * and neither may import the other: `extractor.ts` stamps the `sourceType` onto every Entity, and
 * `tldv.ts` puts the same string in the registry [`sources/fathom/config.ts`, the shape this
 * mirrors].
 */

/**
 * `manifest_files.source_type`, and the key `SourceRegistry` is keyed on.
 *
 * Deliberately not the Vault's first path segment, though the two strings coincide:
 * `TLDV_CORPUS_SEGMENT` says that separately in `paths.ts`, because a catalog key and a name for a
 * tree are two facts that happen to spell the same.
 */
export const TLDV_SOURCE_TYPE = "tldv";

/**
 * **An empty object: nothing to configure at all**.
 *
 * A tl;dv Connection reads **everything the key lists** — the person's own meetings, the ones shared
 * with them, and their team's. No horizon, no `onlyParticipated`, no `meetingType`, no invitee
 * filter and no `selection` key: the Vault is meant to hold what the person sees in tl;dv, so there
 * is nothing to choose, the connect form renders no field and posts `config: {}`.
 *
 * A field added here later is a migration for every stored config, which is why the refusals are
 * written down rather than left as an absence — and adding one is *safe* in the one direction that
 * matters: an absent key reads as "everything", so a coverage filter can only ever narrow a Vault
 * that was already whole.
 */
export const tldvConfigSchema = z.object({});

export type TldvConfig = z.infer<typeof tldvConfigSchema>;
