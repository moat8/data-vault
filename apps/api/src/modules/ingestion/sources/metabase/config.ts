import { z } from "zod";

export const METABASE_SOURCE_TYPE = "metabase";

/**
 * Nothing to configure: the instance address is sealed with the API key, never kept in config.
 */
export const metabaseConfigSchema = z.object({});

export type MetabaseConfig = z.infer<typeof metabaseConfigSchema>;
