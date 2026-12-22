import type { VaultFile } from "../../../export/vault-file.js";
import type { Entity } from "../../entity.js";
import { jiraIssuePath, jiraIssueSummary, jiraProjectPath } from "./paths.js";
import { JIRA_ISSUE_DATA_KIND, JIRA_PROJECT_KIND, type JiraHistory, type JiraHistoryItem, type JiraIssueRaw, type JiraPerson, type JiraProjectRaw, type JiraRaw } from "./raw.js";

/**
 * **The files**  — block A owns this file. Signatures are frozen: tests outside
 * block A reach bytes only through `renderJiraIssueMarkdown` / `renderJiraIssueJson` /
 * `renderJiraProject`, never a literal. One file per Entity, of `entity.kind`.
 */
export function normalizeJiraEntity(entity: Entity<JiraRaw>): readonly VaultFile[] {
  const { raw } = entity;
  const text = raw.kind === JIRA_PROJECT_KIND
    ? renderJiraProject(raw)
    : raw.kind === JIRA_ISSUE_DATA_KIND ? renderJiraIssueJson(raw) : renderJiraIssueMarkdown(raw);
  const segments = raw.kind === JIRA_PROJECT_KIND ? jiraProjectPath(raw) : jiraIssuePath(raw, raw.kind);
  return [{ segments, content: new TextEncoder().encode(text), kind: raw.kind }];
}

/** The agent-readable issue, with only useful change history. */
export function renderJiraIssueMarkdown(raw: JiraIssueRaw): string {
  const issue = raw.issue;
  const title = `${issue.key} ${jiraIssueSummary(raw)}`;
  const details = [
    `**Status:** ${issue.status.name} · **Type:** ${issue.type.name}${issue.priority ? ` · **Priority:** ${issue.priority.name}` : ""}`,
    peopleLine("Assignee", issue.assignee, "Reporter", issue.reporter),
    joinDetails([issue.parent ? `**Parent:** ${issue.parent.key}` : undefined, issue.sprints.length > 0 ? `**Sprint:** ${issue.sprints.map((sprint) => sprint.name).join(", ")}` : undefined, issue.due ? `**Due:** ${issue.due}` : undefined, issue.storyPoints !== null ? `**Story points:** ${issue.storyPoints}` : undefined]),
    joinDetails([issue.labels.length > 0 ? `**Labels:** ${issue.labels.join(", ")}` : undefined, issue.components.length > 0 ? `**Components:** ${issue.components.map((component) => component.name).join(", ")}` : undefined]),
    joinDetails([issue.links.length > 0 ? `**Links:** ${links(issue)}` : undefined, issue.subtasks.length > 0 ? `**Subtasks:** ${issue.subtasks.map((subtask) => subtask.key).join(", ")}` : undefined]),
    `**Jira:** ${issue.url}`,
  ].filter((line): line is string => line !== undefined).map((line) => `- ${line}`);
  const sections = [section("Description", issue.description), historySection(issue.history), worklogSection(issue.worklogs), commentsSection(issue.comments), attachmentsSection(issue.attachments)].filter((value): value is string => value !== undefined);
  return `---\n${issueFrontMatter(raw, title).join("\n")}\n---\n\n# ${title}\n\n${details.join("\n")}${sections.length > 0 ? `\n\n${sections.join("\n\n")}` : ""}\n`;
}

/** The stable structured twin. Explicit shaping prevents provider-only fields (notably email) leaking. */
export function renderJiraIssueJson(raw: JiraIssueRaw): string {
  const issue = raw.issue;
  return `${JSON.stringify({
    schema: "moat8.jira.issue/1",
    site: { cloudId: raw.site.cloudId, name: raw.site.name, url: raw.site.url },
    id: issue.id, key: issue.key, summary: issue.summary, url: issue.url,
    project: { id: issue.project.id, key: issue.project.key, name: issue.project.name },
    type: { id: issue.type.id, name: issue.type.name, subtask: issue.type.subtask },
    status: { id: issue.status.id, name: issue.status.name, category: issue.status.category },
    resolution: issue.resolution && namedRequired(issue.resolution), priority: issue.priority && namedRequired(issue.priority), assignee: person(issue.assignee), reporter: person(issue.reporter), creator: person(issue.creator),
    labels: [...issue.labels], components: issue.components.map(namedRequired), parent: issue.parent && refRequired(issue.parent), subtasks: issue.subtasks.map(refRequired),
    links: [...issue.links].sort(compareLinks).map((link) => ({ type: link.type, direction: link.direction, id: link.id, key: link.key })),
    sprints: issue.sprints.map((sprint) => ({ id: sprint.id, name: sprint.name })), storyPoints: issue.storyPoints, due: issue.due,
    created: issue.created, updated: issue.updated, resolved: issue.resolved, description: issue.description,
    comments: [...issue.comments].sort(byTime("created")).map((comment) => ({ id: comment.id, author: person(comment.author), created: comment.created, updated: comment.updated, body: comment.body })),
    worklogs: [...issue.worklogs].sort(byTime("started")).map((worklog) => ({ id: worklog.id, author: person(worklog.author), started: worklog.started, timeSpentSeconds: worklog.timeSpentSeconds, comment: worklog.comment })),
    history: [...issue.history].sort(byTime("at")).map((change) => ({ id: change.id, at: change.at, author: person(change.author), items: change.items.map(jsonHistoryItem) })),
    attachments: issue.attachments.map((attachment) => ({ id: attachment.id, filename: attachment.filename, size: attachment.size, mimeType: attachment.mimeType, author: person(attachment.author), created: attachment.created })),
  }, null, 2)}\n`;
}

/** Project metadata is sufficient to join it; its description remains the file body. */
export function renderJiraProject(raw: JiraProjectRaw): string {
  const { project } = raw;
  const fields = [
    ["moat8_kind", "project"], ["moat8_source_type", "jira"], ["moat8_source_object_id", `${raw.site.cloudId}:${project.id}`],
    ["moat8_title", `${project.key} ${project.name}`], ["moat8_source_url", `${raw.site.url}/projects/${project.key}`],
    ["moat8_jira_project_id", project.id], ["moat8_jira_project_key", project.key], ["moat8_jira_project_name", project.name],
    ["moat8_jira_project_lead_account_id", project.lead?.accountId], ["moat8_jira_project_lead", project.lead?.displayName],
  ] as const;
  const front = presentFields(fields);
  const body = project.description?.trim();
  return `---\n${front.join("\n")}\n---\n\n# ${project.key} ${project.name}${body ? `\n\n${body}` : ""}\n`;
}

function issueFrontMatter(raw: JiraIssueRaw, title: string): readonly string[] {
  const issue = raw.issue;
  const fields = [
    ["moat8_kind", "issue"], ["moat8_source_type", "jira"], ["moat8_source_object_id", `${raw.site.cloudId}:${issue.id}`], ["moat8_title", title], ["moat8_source_url", issue.url],
    ["moat8_jira_key", issue.key], ["moat8_jira_project", issue.project.key], ["moat8_jira_type", issue.type.name], ["moat8_jira_status", issue.status.name], ["moat8_jira_status_category", issue.status.category],
    ["moat8_jira_resolution", issue.resolution?.name], ["moat8_jira_priority", issue.priority?.name], ["moat8_jira_assignee", issue.assignee?.displayName], ["moat8_jira_reporter", issue.reporter?.displayName],
    ["moat8_jira_parent", issue.parent?.key], ["moat8_jira_sprint", issue.sprints.map((sprint) => sprint.name).join(" · ") || undefined], ["moat8_jira_due", issue.due], ["moat8_jira_story_points", issue.storyPoints?.toString()],
    ["moat8_created_at", issue.created], ["moat8_updated_at", issue.updated], ["moat8_resolved_at", issue.resolved],
  ] as const;
  return presentFields(fields);
}

function presentFields(fields: readonly (readonly [string, string | undefined | null])[]): readonly string[] {
  const output: string[] = [];
  for (const [key, value] of fields) if (value !== undefined && value !== null && value !== "") output.push(`${key}: ${quoted(value)}`);
  return output;
}

function peopleLine(leftLabel: string, left: JiraPerson | null, rightLabel: string, right: JiraPerson | null): string | undefined {
  return joinDetails([left ? `**${leftLabel}:** ${left.displayName}` : undefined, right ? `**${rightLabel}:** ${right.displayName}` : undefined]);
}

function joinDetails(parts: readonly (string | undefined)[]): string | undefined {
  const defined = parts.filter((part): part is string => part !== undefined);
  return defined.length === 0 ? undefined : defined.join(" · ");
}

function links(issue: JiraIssueRaw["issue"]): string {
  return [...issue.links].sort(compareLinks).map((link) => link.direction === "outward" ? `${link.type.toLowerCase()} ${link.key}` : `${link.key}: ${link.type.toLowerCase()} (inward)`).join("; ");
}

function section(title: string, body: string | null): string | undefined { return body?.trim() ? `## ${title}\n\n${body.trim()}` : undefined; }
const HISTORY_FIELDS = new Set(["status", "assignee", "resolution", "priority", "sprint", "duedate", "parent", "issueparentassociation", "summary", "labels", "components"]);
function historySection(history: readonly JiraHistory[]): string | undefined {
  const lines = [...history].sort(byTime("at")).flatMap((change) => change.items.filter(keepHistory).map((item) => `- ${utc(change.at)} · ${personName(change.author)} · ${historyItem(item)}`));
  return lines.length === 0 ? undefined : `## History\n\n${lines.join("\n")}`;
}
function keepHistory(item: JiraHistoryItem): boolean { return [item.fieldId, item.field].some((field) => field !== null && HISTORY_FIELDS.has(field.replace(/[ _-]/g, "").toLowerCase())); }
function historyItem(item: JiraHistoryItem): string { return `${item.field}: ${item.fromString ?? item.from ?? "—"} → ${item.toString ?? item.to ?? "—"}`; }
function worklogSection(worklogs: JiraIssueRaw["issue"]["worklogs"]): string | undefined {
  if (worklogs.length === 0) return undefined;
  return `## Worklog\n\n${[...worklogs].sort(byTime("started")).map((worklog) => `- ${worklog.started.slice(0, 10)} · ${personName(worklog.author)} · ${duration(worklog.timeSpentSeconds)}${worklog.comment?.trim() ? ` — ${oneLine(worklog.comment)}` : ""}`).join("\n")}`;
}
function commentsSection(comments: JiraIssueRaw["issue"]["comments"]): string | undefined {
  if (comments.length === 0) return undefined;
  return `## Comments\n\n${[...comments].sort(byTime("created")).map((comment) => `### ${personName(comment.author)} · ${utc(comment.created)}${comment.updated === comment.created ? "" : ` (edited ${utc(comment.updated)})`}\n\n${comment.body}`).join("\n\n")}`;
}
function attachmentsSection(attachments: JiraIssueRaw["issue"]["attachments"]): string | undefined {
  if (attachments.length === 0) return undefined;
  return `## Attachments\n\n${attachments.map((attachment) => `- ${attachment.filename} · ${bytes(attachment.size)}${attachment.author ? ` · ${attachment.author.displayName}` : ""} · ${attachment.created.slice(0, 10)}`).join("\n")}`;
}
function duration(seconds: number): string { const hours = Math.floor(seconds / 3600); const minutes = Math.floor((seconds % 3600) / 60); const rest = seconds % 60; return [hours > 0 ? `${hours}h` : undefined, minutes > 0 ? `${minutes}m` : undefined, rest > 0 || hours + minutes === 0 ? `${rest}s` : undefined].filter(Boolean).join(" "); }
function bytes(size: number): string { return size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${Math.round(size / 1024)} KB` : `${(size / (1024 * 1024)).toFixed(1).replace(".0", "")} MB`; }
function oneLine(value: string): string { return value.replace(/\s+/g, " ").trim(); }
function utc(value: string): string { return `${value.slice(0, 10)} ${value.slice(11, 16)} UTC`; }
function personName(value: JiraPerson | null): string { return value?.displayName ?? "Unknown"; }
function person(value: JiraPerson | null): { accountId: string; displayName: string } | null { return value ? { accountId: value.accountId, displayName: value.displayName } : null; }
function namedRequired(value: { readonly id: string; readonly name: string }): { id: string; name: string } { return { id: value.id, name: value.name }; }
function refRequired(value: { readonly id: string; readonly key: string }): { id: string; key: string } { return { id: value.id, key: value.key }; }
function jsonHistoryItem(item: JiraHistoryItem): JiraHistoryItem { return { field: item.field, fieldId: item.fieldId, from: item.from, fromString: item.fromString, to: item.to, toString: item.toString }; }
function quoted(value: string): string { return JSON.stringify(value); }
function compare(left: string, right: string): number { return left < right ? -1 : left > right ? 1 : 0; }
function compareLinks(left: JiraIssueRaw["issue"]["links"][number], right: JiraIssueRaw["issue"]["links"][number]): number { return compare(left.key, right.key) || compare(left.type, right.type) || compare(left.direction, right.direction) || compare(left.id, right.id); }
function byTime<TKey extends "created" | "started" | "at">(key: TKey): (left: Record<TKey, string> & { id: string }, right: Record<TKey, string> & { id: string }) => number { return (left, right) => compare(left[key], right[key]) || compare(left.id, right.id); }
