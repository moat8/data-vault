import { describe, expect, it } from "vitest";
import { JiraBadDate, JiraIncompleteIssue } from "../src/modules/ingestion/sources/jira/errors.js";
import type { WireIssue } from "../src/modules/ingestion/sources/jira/jira-api.js";
import { jiraCustomFields, overflowNeeded, projectJiraIssue, projectJiraProject } from "../src/modules/ingestion/sources/jira/projection.js";
import type { JiraSite } from "../src/modules/ingestion/sources/jira/raw.js";

/** **The projection**: the answer checked whole, dates once, lists whole. */

const SITE: JiraSite = { cloudId: "11111111-aaaa-4aaa-8aaa-111111111111", name: "acme", url: "https://acme.atlassian.net" };
const ADA = { accountId: "acc-ada", displayName: "Ada Invented", emailAddress: "ada@example.invalid", active: true };
const adf = (value: string) => ({ type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: value }] }] });

/** A complete answer; each test breaks the one thing it is about. */
function aWire(over: { fields?: Record<string, unknown>; changelog?: unknown; names?: unknown; schema?: unknown } = {}): WireIssue {
  return {
    id: "10234",
    key: "DEMO-128",
    names: { summary: "Summary", customfield_10020: "Sprint", customfield_10016: "Story point estimate" },
    schema: {
      customfield_10020: { type: "array", custom: "com.pyxis.greenhopper.jira:gh-sprint" },
      customfield_10016: { type: "number", custom: "float" },
    },
    changelog: { total: 0, histories: [] },
    ...over,
    fields: {
      summary: "Fix login",
      description: adf("Broken."),
      status: { id: "3", name: "In Progress", statusCategory: { key: "indeterminate" } },
      issuetype: { id: "10003", name: "Task", subtask: false },
      project: { id: "10001", key: "DEMO", name: "Moat8" },
      created: "2026-10-10T08:00:00.000+0000",
      updated: "2026-10-13T11:00:00.000+0000",
      resolution: null,
      resolutiondate: null,
      priority: { id: "2", name: "High" },
      assignee: ADA,
      reporter: null,
      creator: ADA,
      labels: ["auth"],
      components: [{ id: "10010", name: "api" }],
      parent: { id: "10200", key: "DEMO-100", fields: {} },
      subtasks: [{ id: "10235", key: "DEMO-129" }],
      issuelinks: [
        { id: "1", type: { name: "Blocks" }, outwardIssue: { id: "10301", key: "DEMO-130" } },
        { id: "2", type: { name: "Relates" }, inwardIssue: { id: "10302", key: "IP-12" } },
      ],
      customfield_10020: [{ id: 42, name: "Sprint 42", state: "active" }],
      customfield_10016: 3,
      duedate: "2026-10-25",
      attachment: [],
      comment: { comments: [], total: 0 },
      worklog: { worklogs: [], total: 0 },
      ...over.fields,
    },
  } as WireIssue;
}

const project = (wire: WireIssue, whole = {}) => projectJiraIssue(wire, whole, SITE);

describe("the record", () => {
  it("takes the status category from status.statusCategory.key", () => {
    expect(project(aWire()).status).toEqual({ id: "3", name: "In Progress", category: "indeterminate" });
    const done = aWire({ fields: { status: { id: "4", name: "Shipped", statusCategory: { key: "done" } } } });
    expect(project(done).status.category).toBe("done");
  });

  it("keeps people as accountId and displayName only", () => {
    const record = project(aWire());
    expect(record.assignee).toEqual({ accountId: "acc-ada", displayName: "Ada Invented" });
    expect(record.reporter).toBeNull();
    expect(JSON.stringify(record)).not.toContain("example.invalid");
  });

  it("carries links with type, direction and the other issue, and subtasks and parent", () => {
    const record = project(aWire());
    expect(record.links).toEqual([
      { type: "Blocks", direction: "outward", id: "10301", key: "DEMO-130" },
      { type: "Relates", direction: "inward", id: "10302", key: "IP-12" },
    ]);
    expect(record.parent).toEqual({ id: "10200", key: "DEMO-100" });
    expect(record.subtasks).toEqual([{ id: "10235", key: "DEMO-129" }]);
  });

  it("finds sprint and story points by schema and name, and has none where the site has none", () => {
    expect(project(aWire())).toMatchObject({ sprints: [{ id: 42, name: "Sprint 42" }], storyPoints: 3 });
    const bare = aWire({ names: {}, schema: {} });
    expect(project(bare)).toMatchObject({ sprints: [], storyPoints: null });
    expect(jiraCustomFields({ a: "Story Points", b: "Story point estimate" }, { a: { type: "number" }, b: { type: "number" } })).toEqual({ storyPoints: "b" });
    expect(jiraCustomFields({ a: "Story Points", b: "Notes" }, { a: { type: "string" }, b: { type: "number" } })).toEqual({});
  });

  it("turns the description, comments and worklog notes from ADF into markdown", () => {
    const wire = aWire({
      fields: {
        comment: { total: 1, comments: [{ id: "10500", author: ADA, body: adf("Seen."), created: "2026-10-13T10:02:00.000+0000", updated: "2026-10-13T11:00:00.000+0000" }] },
        worklog: { total: 1, worklogs: [{ id: "10600", author: ADA, started: "2026-10-13T09:00:00.000+0000", timeSpentSeconds: 9000, comment: adf("Reviewed.") }] },
      },
    });
    const record = project(wire);
    expect(record.description).toBe("Broken.");
    expect(record.comments[0]).toMatchObject({ id: "10500", body: "Seen.", created: "2026-10-13T10:02:00.000Z", updated: "2026-10-13T11:00:00.000Z" });
    expect(record.worklogs[0]).toMatchObject({ id: "10600", comment: "Reviewed.", timeSpentSeconds: 9000 });
  });

  it("rewrites every timestamp to ISO UTC and keeps the due date as a plain day", () => {
    expect(project(aWire())).toMatchObject({ created: "2026-10-10T08:00:00.000Z", updated: "2026-10-13T11:00:00.000Z", resolved: null, due: "2026-10-25" });
  });

  it("records description and environment edits without their text", () => {
    const wire = aWire({
      changelog: {
        total: 2,
        histories: [
          {
            id: "2",
            created: "2026-10-12T09:14:00.000+0000",
            author: ADA,
            items: [
              { field: "description", fieldId: "description", from: null, fromString: "old text", to: null, toString: "new text" },
              { field: "environment", fieldId: "environment", fromString: "old", toString: "new" },
              { field: "status", fieldId: "status", from: "10000", fromString: "To Do", to: "3", toString: "In Progress" },
            ],
          },
          { id: "1", created: "2026-10-11T09:14:00.000+0000", author: ADA, items: [{ field: "labels", fromString: "", toString: "auth" }] },
        ],
      },
    });
    const [latest, first] = project(wire).history;
    expect(latest?.items).toEqual([
      { field: "description", fieldId: "description", from: null, fromString: null, to: null, toString: null },
      { field: "environment", fieldId: "environment", from: null, fromString: null, to: null, toString: null },
      { field: "status", fieldId: "status", from: "10000", fromString: "To Do", to: "3", toString: "In Progress" },
    ]);
    // A wire item with no `from` key must not leak anything inherited; `toString` is a real key here.
    expect(first?.items[0]).toMatchObject({ from: null, to: null, toString: "auth" });
  });

  it("an item with no toString key does not carry Object.prototype.toString", () => {
    const wire = aWire({ changelog: { total: 1, histories: [{ id: "1", created: "2026-10-11T09:14:00.000+0000", items: [{ field: "labels", fromString: "auth" }] }] } });
    expect(project(wire).history[0]?.items[0]?.toString).toBeNull();
  });

  it("⚠ a history entry with no item list, or an item with no field, is JiraIncompleteIssue — not an empty or unnamed edit", () => {
    const entry = (items: unknown) => aWire({ changelog: { total: 1, histories: [{ id: "1", created: "2026-10-11T09:14:00.000+0000", items }] } });
    for (const items of [undefined, null, "nope", [null], [{ fromString: "a" }], [{ field: 5 }]]) {
      expect(() => project(entry(items)), JSON.stringify(items)).toThrow(new JiraIncompleteIssue("histories"));
    }
  });

  it.each([-1, 1.5, Number.NaN, "2", null])("⚠ a block total of %s is JiraIncompleteIssue, not a complete empty list", (total) => {
    for (const block of ["comment", "worklog"]) {
      const wire = aWire({ fields: { [block]: { comments: [], worklogs: [], total } } });
      expect(() => overflowNeeded(wire), block).toThrow(new JiraIncompleteIssue(block));
    }
    expect(() => overflowNeeded(aWire({ changelog: { histories: [], total } }))).toThrow(new JiraIncompleteIssue("changelog"));
  });

  it("projects a project's id, key, name, description and lead", () => {
    expect(projectJiraProject({ id: "10001", key: "DEMO", name: "Moat8", description: "The product.", lead: ADA })).toEqual({
      id: "10001",
      key: "DEMO",
      name: "Moat8",
      description: "The product.",
      lead: { accountId: "acc-ada", displayName: "Ada Invented" },
    });
    expect(() => projectJiraProject({ id: "10001", key: "DEMO" })).toThrow(JiraIncompleteIssue);
  });
});

describe("⚠ an answer checked whole [spec §4]", () => {
  it("comments [] with total 0 is an issue without comments", () => {
    expect(project(aWire()).comments).toEqual([]);
    expect(overflowNeeded(aWire())).toEqual([]);
  });

  const without = (field: string) => (wire: WireIssue): WireIssue => ({ ...wire, fields: { ...wire.fields, [field]: undefined } });

  it.each([
    ["comment", without("comment")],
    ["worklog", without("worklog")],
    ["changelog", (wire: WireIssue) => ({ ...wire, changelog: undefined })],
    ["names", (wire: WireIssue) => ({ ...wire, names: undefined })],
    ["schema", (wire: WireIssue) => ({ ...wire, schema: undefined })],
    ["comment", (wire: WireIssue) => ({ ...wire, fields: { ...wire.fields, comment: { comments: [] } } })],
    ["summary", without("summary")],
    ["status", without("status")],
    ["project", without("project")],
    ["issuetype", without("issuetype")],
    ["created", without("created")],
    ["updated", without("updated")],
    ["status category", (wire: WireIssue) => ({ ...wire, fields: { ...wire.fields, status: { id: "3", name: "x" } } })],
  ])("a missing %s is JiraIncompleteIssue naming it — before any overflow request", (block, damage) => {
    const wire = damage(aWire());
    if (block !== "status category") expect(() => overflowNeeded(wire)).toThrow(new JiraIncompleteIssue(block));
    expect(() => project(wire)).toThrow(new JiraIncompleteIssue(block));
  });
});

describe("⚠ dates are checked here, once [spec §4]", () => {
  const bad = ["+010000-01-01T00:00:00.000Z", "31/02/2026", "2026-02-31T00:00:00.000Z", "yesterday", "", 12345];

  it.each([
    ["created", (value: unknown) => aWire({ fields: { created: value } })],
    ["updated", (value: unknown) => aWire({ fields: { updated: value } })],
    ["resolutiondate", (value: unknown) => aWire({ fields: { resolutiondate: value } })],
    ["duedate", (value: unknown) => aWire({ fields: { duedate: value } })],
    ["comment created", (value: unknown) => aWire({ fields: { comment: { total: 1, comments: [{ id: "1", body: null, created: value, updated: "2026-10-13T10:02:00.000+0000" }] } } })],
    ["worklog started", (value: unknown) => aWire({ fields: { worklog: { total: 1, worklogs: [{ id: "1", started: value }] } } })],
    ["history created", (value: unknown) => aWire({ changelog: { total: 1, histories: [{ id: "1", created: value, items: [] }] } })],
    ["attachment created", (value: unknown) => aWire({ fields: { attachment: [{ id: "1", filename: "a.png", size: 1, created: value }] } })],
  ])("a bad %s is JiraBadDate naming the field", (field, build) => {
    for (const value of bad) {
      // An empty or non-string value in a list item is an absent timestamp (incomplete), not a bad one.
      if (value === "" || typeof value === "number") continue;
      expect(() => project(build(value)), `${field}: ${String(value)}`).toThrow(JiraBadDate);
    }
    expect(() => project(build("+010000-01-01T00:00:00.000Z"))).toThrow(new JiraBadDate(field));
  });

  it("accepts the edge days 0001-01-01 and 9999-12-31", () => {
    const wire = aWire({ fields: { created: "0001-01-01T00:00:00.000Z", updated: "9999-12-31T23:59:59.999Z" } });
    expect(project(wire)).toMatchObject({ created: "0001-01-01T00:00:00.000Z", updated: "9999-12-31T23:59:59.999Z" });
  });
});

describe("⚠ lists read whole [spec §4]", () => {
  const comment = (id: number) => ({ id: String(id), body: null, created: "2026-10-13T10:02:00.000+0000", updated: "2026-10-13T10:02:00.000+0000" });
  const history = (id: number) => ({ id: String(id), created: `2026-10-${String(10 + (id % 18)).padStart(2, "0")}T09:00:00.000+0000`, items: [] });

  it("lists exactly the blocks whose embedded part is shorter than total", () => {
    const wire = aWire({
      fields: { comment: { total: 3, comments: [comment(1)] }, worklog: { total: 1, worklogs: [{ id: "1", started: "2026-10-13T09:00:00.000+0000" }] } },
      changelog: { total: 250, histories: Array.from({ length: 100 }, (_, i) => history(250 - i)) },
    });
    expect(overflowNeeded(wire)).toEqual(["comments", "histories"]);
  });

  it("replaces the embedded history (newest first, 100) with the whole one (oldest first, 250) — the exact ids, once each", () => {
    const wire = aWire({ changelog: { total: 250, histories: Array.from({ length: 100 }, (_, i) => history(250 - i)) } });
    const whole = { histories: { items: Array.from({ length: 250 }, (_, i) => history(i + 1)) } };
    const ids = project(wire, whole).history.map((one) => one.id);
    expect(ids).toHaveLength(250);
    expect(new Set(ids)).toEqual(new Set(Array.from({ length: 250 }, (_, i) => String(i + 1))));
  });

  it("does the same for comments and worklogs", () => {
    const wire = aWire({
      fields: {
        comment: { total: 3, comments: [comment(3)] },
        worklog: { total: 2, worklogs: [{ id: "2", started: "2026-10-13T09:00:00.000+0000" }] },
      },
    });
    const whole = {
      comments: { items: [comment(1), comment(2), comment(3)] },
      worklogs: { items: [1, 2].map((id) => ({ id: String(id), started: "2026-10-13T09:00:00.000+0000" })) },
    };
    const record = project(wire, whole);
    expect(record.comments.map((one) => one.id).sort()).toEqual(["1", "2", "3"]);
    expect(record.worklogs.map((one) => one.id).sort()).toEqual(["1", "2"]);
  });

  it("a whole list shorter than the embedded total is JiraIncompleteIssue", () => {
    const wire = aWire({ fields: { comment: { total: 3, comments: [comment(3)] } } });
    expect(() => project(wire, { comments: { items: [comment(1), comment(2)] } })).toThrow(new JiraIncompleteIssue("comments"));
  });

  it("an embedded list shorter than its total, with no whole list given, is JiraIncompleteIssue", () => {
    const wire = aWire({ fields: { comment: { total: 3, comments: [comment(3)] } } });
    expect(() => project(wire)).toThrow(new JiraIncompleteIssue("comments"));
  });

  it("duplicates across whole pages collapse by id", () => {
    const wire = aWire({ fields: { comment: { total: 2, comments: [comment(2)] } } });
    const whole = { comments: { items: [comment(1), comment(2), comment(2), comment(1)] } };
    expect(project(wire, whole).comments).toHaveLength(2);
  });

  it("a list that grew while it was read is fine", () => {
    const wire = aWire({ fields: { comment: { total: 2, comments: [comment(2)] } } });
    expect(project(wire, { comments: { items: [comment(1), comment(2), comment(3)] } }).comments).toHaveLength(3);
  });
});
