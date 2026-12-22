import { z } from "zod";

/** `manifest_files.source_type` and the registry's key. */
export const CONFLUENCE_SOURCE_TYPE = "confluence";

/**
 * **The person's pick of sites and spaces**: `<cloudId>` is a whole site, `<cloudId>/<spaceId>` one
 * space; empty is everything, new sites and spaces included. Jira's shape, one level down.
 */
export const confluenceConfigSchema = z.object({ selection: z.array(z.string()).default([]) });

export type ConfluenceConfig = z.infer<typeof confluenceConfigSchema>;
