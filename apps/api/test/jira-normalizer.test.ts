import { describe, expect, it } from "vitest";
import type { Entity } from "../src/modules/ingestion/entity.js";
import { providerObjectId } from "../src/modules/ingestion/provider-object-id.js";
import { renderJiraIssueJson, renderJiraIssueMarkdown } from "../src/modules/ingestion/sources/jira/normalizer.js";
import { jiraObjectId } from "../src/modules/ingestion/sources/jira/paths.js";
import type { JiraIssueRaw, JiraProjectRaw, JiraRaw } from "../src/modules/ingestion/sources/jira/raw.js";
import { jiraSource } from "../src/modules/ingestion/sources/jira/jira.js";
import { expectGoldenFile } from "./support/golden.js";

const cloudId = "11111111-aaaa-4aaa-8aaa-111111111111";
const person = { accountId: "a-1", displayName: "Ivan Petrov" };
const issue = (kind: JiraIssueRaw["kind"] = "issue"): JiraIssueRaw => ({
  kind, account: "account", connectionName: "Jira", site: { cloudId, name: "demo-workspace", url: "https://demo-workspace.atlassian.net" },
  issue: { id: "10234", key: "DEMO-128", summary: "Fix login", url: "https://demo-workspace.atlassian.net/browse/DEMO-128", project: { id: "10001", key: "DEMO", name: "Moat8" }, type: { id: "10003", name: "Task", subtask: false }, status: { id: "3", name: "In Progress", category: "indeterminate" }, resolution: null, priority: { id: "2", name: "High" }, assignee: person, reporter: { accountId: "a-2", displayName: "Anna Smirnova" }, creator: { accountId: "a-2", displayName: "Anna Smirnova" }, labels: ["auth"], components: [{ id: "10", name: "api" }], parent: { id: "10200", key: "DEMO-100" }, subtasks: [{ id: "10235", key: "DEMO-129" }], links: [{ type: "Blocks", direction: "outward", id: "10301", key: "DEMO-130" }], sprints: [{ id: 42, name: "Sprint 42" }], storyPoints: 3, due: "2026-10-25", created: "2026-10-10T08:00:00.000Z", updated: "2026-10-13T11:00:00.000Z", resolved: null, description: "The login form must handle refreshes.", comments: [{ id: "10500", author: person, created: "2026-10-13T10:02:00.000Z", updated: "2026-10-13T11:00:00.000Z", body: "Reviewed the flow." }], worklogs: [{ id: "10600", author: person, started: "2026-10-13T09:00:00.000Z", timeSpentSeconds: 9000, comment: "reviewed the flow" }], history: [{ id: "10700", at: "2026-10-12T09:14:00.000Z", author: person, items: [{ field: "Status", fieldId: "status", from: "10000", fromString: "To Do", to: "3", toString: "In Progress" }, { field: "Description", fieldId: "description", from: null, fromString: null, to: null, toString: null }] }], attachments: [{ id: "10800", filename: "screenshot.png", size: 219136, mimeType: "image/png", author: { accountId: "a-2", displayName: "Anna Smirnova" }, created: "2026-10-12T08:00:00.000Z" }] },
});
const project: JiraProjectRaw = { kind: "project", account: "account", connectionName: "Jira", site: { cloudId, name: "demo-workspace", url: "https://demo-workspace.atlassian.net" }, project: { id: "10001", key: "DEMO", name: "Moat8", description: "The project description.", lead: person } };
const entity = (raw: JiraRaw): Entity<JiraRaw> => ({ stableId: providerObjectId(jiraObjectId(cloudId, raw.kind === "project" ? raw.project.id : raw.issue.id)), sourceType: "jira", title: raw.kind === "project" ? raw.project.name : raw.issue.summary, kind: raw.kind, contentAt: undefined, breadcrumbs: [], sourceUrl: undefined, body: undefined, raw });

describe("Jira files [jira-connector spec §5]", () => {
  it("renders rich issue, JSON twin and project byte for byte", () => {
    expectGoldenFile("rich-issue", jiraSource, entity(issue()));
    expectGoldenFile("rich-issue-data", jiraSource, entity(issue("issue_data")));
    expectGoldenFile("project", jiraSource, entity(project));
  });

  it("omits empty sections and absent front matter", () => {
    const bare = issue();
    const raw = { ...bare, issue: { ...bare.issue, assignee: null, reporter: null, creator: null, priority: null, comments: [], history: [], worklogs: [], attachments: [], description: null, labels: [], components: [], links: [], subtasks: [], sprints: [], parent: null, due: null, storyPoints: null } };
    expectGoldenFile("bare-issue", jiraSource, entity(raw));
    expectGoldenFile("bare-issue-data", jiraSource, entity({ ...raw, kind: "issue_data" }));
  });

  it("keeps every history item in JSON while markdown filters noise, sorts lists and excludes email", () => {
    const raw = issue("issue_data");
    const privatePerson = { ...person, emailAddress: "secret@example.com" } as typeof person;
    const changed = { ...raw, issue: { ...raw.issue, assignee: privatePerson, reporter: privatePerson, creator: privatePerson, comments: [...raw.issue.comments, { id: "1", author: privatePerson, created: "2026-10-01T00:00:00.000Z", updated: "2026-10-01T00:00:00.000Z", body: "old" }], worklogs: [...raw.issue.worklogs, { id: "1", author: privatePerson, started: "2026-10-01T00:00:00.000Z", timeSpentSeconds: 30, comment: "first\nsecond" }], history: [...raw.issue.history, { id: "1", at: "2026-10-01T00:00:00.000Z", author: privatePerson, items: [] }], attachments: [{ ...raw.issue.attachments[0]!, author: privatePerson }], links: [...raw.issue.links, { type: "Relates", direction: "inward" as const, id: "2", key: "AAA-1" }] } };
    const json = JSON.parse(renderJiraIssueJson(changed));
    expect(json.history.find((entry: { id: string }) => entry.id === "10700").items).toHaveLength(2);
    expect(renderJiraIssueMarkdown(changed)).not.toContain("Description:");
    expect(json.comments[0].id).toBe("1");
    expect(json.worklogs[0].id).toBe("1");
    expect(json.history[0].id).toBe("1");
    expect(json.links[0].key).toBe("AAA-1");
    expect(renderJiraIssueMarkdown(changed)).toContain("30s — first second");
    expect(JSON.stringify(json)).not.toContain("secret@example.com");
  });

  it("keeps exactly the specified history fields, including a custom Sprint, and drops Rank and description", () => {
    const raw = issue();
    const kept = [["Status", "status"], ["Assignee", "assignee"], ["Resolution", "resolution"], ["Priority", "priority"], ["Sprint", "customfield_10020"], ["Due Date", "duedate"], ["Parent", "parent"], ["Summary", "summary"], ["Labels", "labels"], ["Components", "components"]] as const;
    const changed = { ...raw, issue: { ...raw.issue, history: [{ id: "all", at: "2026-10-12T09:14:00.000Z", author: person, items: [...kept.map(([field, fieldId]) => ({ field, fieldId, from: null, fromString: "before", to: null, toString: "after" })), { field: "Rank", fieldId: "customfield_10019", from: null, fromString: "before", to: null, toString: "after" }, { field: "Description", fieldId: "description", from: null, fromString: null, to: null, toString: null }] }] } };
    const markdown = renderJiraIssueMarkdown(changed);
    for (const [field] of kept) expect(markdown).toContain(`${field}: before → after`);
    expect(markdown).not.toContain("Rank:");
    expect(markdown).not.toContain("Description:");
  });

  it("keeps a team-managed project's parent change, which Jira writes as IssueParentAssociation", () => {
    const raw = issue();
    const changed = { ...raw, issue: { ...raw.issue, history: [{ id: "tm", at: "2026-10-12T09:14:00.000Z", author: person, items: [{ field: "IssueParentAssociation", fieldId: null, from: null, fromString: null, to: "10200", toString: "DEMO-100" }] }] } };

    expect(renderJiraIssueMarkdown(changed)).toContain("IssueParentAssociation: — → DEMO-100");
  });

  it("differentiates inward links", () => {
    const raw = issue();
    expect(renderJiraIssueMarkdown({ ...raw, issue: { ...raw.issue, links: [{ type: "Blocks", direction: "inward", id: "1", key: "DEMO-130" }] } })).toContain("DEMO-130: blocks (inward)");
  });

  it("accepts projection-validated edge dates", () => {
    const raw = issue();
    expect(() => renderJiraIssueMarkdown({ ...raw, issue: { ...raw.issue, created: "0001-01-01T00:00:00.000Z", updated: "9999-12-31T23:59:59.999Z" } })).not.toThrow();
  });
});
