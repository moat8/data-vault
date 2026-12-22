import { z } from "zod";

/**
 * **What a Jira Connection is configured with, and where it reads**.
 */

/** `manifest_files.source_type` and the registry's key. Unchanged by the promotion out of the fork. */
export const JIRA_SOURCE_TYPE = "jira";

/** The first path segment. Separate from the catalog key, as every Source's is. */
export const JIRA_CORPUS_SEGMENT = "jira";

/**
 * The one host a Jira read reaches: Atlassian's API gateway. Every site's REST API is under
 * `/ex/jira/<cloudId>/`, and `accessible-resources` and `/me` are on it too.
 */
export const JIRA_API_HOST = "api.atlassian.com";

/** Who the grant belongs to — asked at connect. */
export const JIRA_ME_URL = `https://${JIRA_API_HOST}/me`;

/**
 * **The person's pick of sites and projects**: `<cloudId>` is a whole site, `<cloudId>/<projectId>` one
 * project; empty is everything, new sites and projects included. `selection.ts` is the picker that fills
 * it. The shape is the vendored Source's, so a promoted Connection keeps its picks.
 */
export const jiraConfigSchema = z.object({ selection: z.array(z.string()).default([]) });

export type JiraConfig = z.infer<typeof jiraConfigSchema>;
