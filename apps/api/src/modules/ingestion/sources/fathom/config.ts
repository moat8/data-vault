import { z } from "zod";

/**
 * **The catalog key and the connect form**, in one file because both halves of the plugin need them
 * and neither may import the other: `extractor.ts` stamps the `sourceType` onto every Entity, and
 * `fathom.ts` puts the same string in the registry [`sources/gmail/config.ts`, the shape this
 * mirrors].
 */

/**
 * `manifest_files.source_type`, and the key `SourceRegistry` is keyed on.
 *
 * Deliberately not the Vault's first path segment, though the two strings coincide:
 * `FATHOM_CORPUS_SEGMENT` says that separately in `paths.ts`, because a catalog key and a name for a
 * tree are two facts that happen to spell the same.
 */
export const FATHOM_SOURCE_TYPE = "fathom";

/**
 * **An empty object: nothing to configure**.
 *
 * A Fathom Connection reads everything its token sees — the person's own recordings and the ones
 * shared with them. No horizon, no filters, and no `selection` key: there is nothing to choose, so
 * the connect form has no fields and posts `config: {}`, exactly as Drive's does. A field added here
 * later is a migration for every stored config, which is why the refusals are written down rather
 * than left as an absence.
 */
export const fathomConfigSchema = z.object({});

export type FathomConfig = z.infer<typeof fathomConfigSchema>;
