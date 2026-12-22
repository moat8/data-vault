import { createHash } from "node:crypto";

/**
 * **The census versions**  — compared for inequality only, never parsed.
 *
 * An issue is `<updated>|<key>|<site name>`: the key and the site name are in the path, so a move or a
 * rename must re-render, and every edit to the body — field, comment, worklog, link — moves `updated`. `updated` is Jira's own string, unparsed, so a format change on its
 * side re-reads rather than hides. Both kinds of an issue carry the one version.
 */
export function jiraIssueVersion(updated: string, key: string, siteName: string): string {
  return `${updated}|${key}|${siteName}`;
}

/** A project has no `updated`: a digest of what its file shows. JSON, so a `|` in a name cannot blur two fields; `null` ≠ `""`. */
export function jiraProjectVersion(project: {
  readonly name: string;
  readonly key: string;
  readonly description: string | null;
  readonly leadAccountId: string | null;
  readonly siteName: string;
}): string {
  const fields = [project.name, project.key, project.description, project.leadAccountId, project.siteName];
  return createHash("sha256").update(JSON.stringify(fields), "utf8").digest("hex");
}
