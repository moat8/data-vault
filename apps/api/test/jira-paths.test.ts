import { describe, expect, it } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import type { Entity } from "../src/modules/ingestion/entity.js";
import { providerObjectId } from "../src/modules/ingestion/provider-object-id.js";
import { normalizeJiraEntity } from "../src/modules/ingestion/sources/jira/normalizer.js";
import { jiraIssuePath, jiraObjectId, parseJiraObjectId } from "../src/modules/ingestion/sources/jira/paths.js";
import type { JiraIssueRaw } from "../src/modules/ingestion/sources/jira/raw.js";

const cloudId = "11111111-aaaa-4aaa-8aaa-111111111111";
const raw = (summary = "Fix login"): JiraIssueRaw => ({
  kind: "issue", account: "5b10ac8d", connectionName: "Jira 1", site: { cloudId, name: "acme", url: "https://acme.atlassian.net" },
  issue: { id: "10234", key: "DEMO-128", summary, url: "https://acme.atlassian.net/browse/DEMO-128", project: { id: "10001", key: "DEMO", name: "Moat8" }, type: { id: "3", name: "Task", subtask: false }, status: { id: "1", name: "To Do", category: "new" }, resolution: null, priority: null, assignee: null, reporter: null, creator: null, labels: [], components: [], parent: null, subtasks: [], links: [], sprints: [], storyPoints: null, due: null, created: "2026-10-10T08:00:00.000Z", updated: "2026-10-10T08:00:00.000Z", resolved: null, description: null, comments: [], worklogs: [], history: [], attachments: [] },
});
const entity = (value: JiraIssueRaw): Entity<JiraIssueRaw> => ({ stableId: providerObjectId(jiraObjectId(cloudId, value.issue.id)), sourceType: "jira", title: value.issue.summary, kind: value.kind, contentAt: undefined, breadcrumbs: [], sourceUrl: value.issue.url, body: undefined, raw: value });

describe("Jira paths [jira-connector plan Task 1]", () => {
  it("lands an issue and its twin under issues/data through the real Exporter", () => {
    const exporter = new Exporter();
    expect(exporter.export(entity(raw()), normalizeJiraEntity).map((file) => file.object.path)).toEqual(["jira/Jira 1__5b10ac8d/acme/DEMO/issues/DEMO-128 Fix login__11111111-aaaa-4aaa-8aaa-111111111111_10234.md"]);
    expect(jiraIssuePath({ ...raw(), kind: "issue_data" }, "issue_data").at(-1)).toBe("DEMO-128 Fix login__11111111-aaaa-4aaa-8aaa-111111111111_10234.json");
  });

  it.each(["a/b", "..", "🦄", "x".repeat(300), "   "])("keeps the id token through a hostile summary", (summary) => {
    expect(new Exporter().export(entity(raw(summary)), normalizeJiraEntity)[0]!.object.path).toContain("11111111-aaaa-4aaa-8aaa-111111111111_10234");
  });

  it("refuses IDs outside <uuid>:<digits> and parses its own IDs", () => {
    expect(() => jiraObjectId("not-a-uuid", "1")).toThrow();
    expect(() => jiraObjectId(cloudId, "one")).toThrow();
    expect(parseJiraObjectId(jiraObjectId(cloudId, "10234"))).toEqual({ cloudId, id: "10234" });
  });
});
