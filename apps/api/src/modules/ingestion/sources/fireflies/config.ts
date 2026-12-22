import { z } from "zod";

/**
 * **The catalog key and the connect form**. One file, because the
 * Extractor stamps the key on every Entity and `fireflies.ts` registers it, and neither may import the
 * other.
 */

/** `manifest_files.source_type`, and the key `SourceRegistry` is keyed on. */
export const FIREFLIES_SOURCE_TYPE = "fireflies";

/**
 * **Nothing to configure**. A Connection copies everything its key lists:
 * no `mine`, no filter, no horizon. The connect form draws the name field only and posts `config: {}`.
 */
export const firefliesConfigSchema = z.object({});

export type FirefliesConfig = z.infer<typeof firefliesConfigSchema>;
