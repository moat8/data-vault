import { stableIdToken } from "../../../export/path-rules.js";
import { JIRA_CORPUS_SEGMENT } from "./config.js";
import { JIRA_ISSUE_KIND, type JiraIssueKind, type JiraIssueRaw, type JiraProjectRaw } from "./raw.js";

/**
 * **Where a Jira file lands, and the id that addresses it**. Block A owns
 * this file; the scaffold's version already places files where the spec says, so block B can run reads
 * end to end.
 *
 * ```
 * jira/<Connection name>__<accountId>/<site name>/<PROJECT KEY>/<KEY> <project name>__<cloudId:projectId>.md
 * jira/<Connection name>__<accountId>/<site name>/<PROJECT KEY>/issues/<ISSUE-KEY> <summary>__<cloudId:issueId>.md
 * jira/<Connection name>__<accountId>/<site name>/<PROJECT KEY>/data/<ISSUE-KEY> <summary>__<cloudId:issueId>.json
 * ```
 *
 * The ids are the vendored Source's, so a promoted Connection's Manifest rows move rather than being
 * retired and recreated. Sanitising and byte caps are the Exporter's.
 */

const NAME_ID_SEPARATOR = "__";
const CLOUD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JIRA_ID = /^\d{1,20}$/;
/** A fixed English constant, never localised: a locale change would otherwise move every such file. */
export const JIRA_UNTITLED_ISSUE = "Untitled issue";

/** A project or issue this Source cannot address: no usable cloud id or numeric id. */
export class JiraObjectUnaddressable extends Error {
  constructor(reason: string) {
    super(`a Jira object cannot be placed: ${reason}`);
    this.name = "JiraObjectUnaddressable";
  }
}

/** `<cloudId>:<id>` — Jira mints project and issue ids per site, so the site is part of the id. */
export function jiraObjectId(cloudId: string, id: string): string {
  if (!CLOUD_ID.test(cloudId)) throw new JiraObjectUnaddressable(`its site id ${JSON.stringify(cloudId)} is not a cloud id`);
  if (!JIRA_ID.test(id)) throw new JiraObjectUnaddressable(`its id ${JSON.stringify(id)} is not a Jira id`);
  return `${cloudId}:${id}`;
}

/** The id, read back from a Manifest row — or `undefined` for one this Source could not have made. */
export function parseJiraObjectId(objectId: string): { readonly cloudId: string; readonly id: string } | undefined {
  const at = objectId.indexOf(":");
  if (at < 0) return undefined;
  const cloudId = objectId.slice(0, at);
  const id = objectId.slice(at + 1);
  return CLOUD_ID.test(cloudId) && JIRA_ID.test(id) ? { cloudId, id } : undefined;
}

function projectFolder(raw: JiraIssueRaw | JiraProjectRaw, projectKey: string): readonly string[] {
  return [JIRA_CORPUS_SEGMENT, `${raw.connectionName}${NAME_ID_SEPARATOR}${raw.account}`, raw.site.name, projectKey];
}

export function jiraProjectPath(raw: JiraProjectRaw): readonly string[] {
  const { project } = raw;
  const id = jiraObjectId(raw.site.cloudId, project.id);
  return [...projectFolder(raw, project.key), `${project.key} ${project.name}${NAME_ID_SEPARATOR}${stableIdToken(id)}.md`];
}

export function jiraIssuePath(raw: JiraIssueRaw, kind: JiraIssueKind): readonly string[] {
  const { issue } = raw;
  const id = jiraObjectId(raw.site.cloudId, issue.id);
  const summary = jiraIssueSummary(raw);
  const [folder, extension] = kind === JIRA_ISSUE_KIND ? ["issues", ".md"] : ["data", ".json"];
  return [...projectFolder(raw, issue.project.key), folder, `${issue.key} ${summary}${NAME_ID_SEPARATOR}${stableIdToken(id)}${extension}`];
}

/** The summary as the leaf, `moat8_title` and the heading show it: the issue's own, or `Untitled issue` when blank. */
export function jiraIssueSummary(raw: Pick<JiraIssueRaw, "issue">): string {
  return raw.issue.summary.trim() === "" ? JIRA_UNTITLED_ISSUE : raw.issue.summary;
}
