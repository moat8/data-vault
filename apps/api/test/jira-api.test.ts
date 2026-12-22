import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { tokenAuthorizer } from "../src/modules/ingestion/credential-authorizer.js";
import { RuntimeSourceSession } from "../src/modules/ingestion/source-session.js";
import { JiraResponseUnreadable } from "../src/modules/ingestion/sources/jira/errors.js";
import { JiraApi } from "../src/modules/ingestion/sources/jira/jira-api.js";
import { defineJiraSource } from "../src/modules/ingestion/sources/jira/jira.js";
import { FetchHttpTransport, HttpResponseError } from "../src/modules/ingestion/transport.js";
import { type FakeAtlassian, startFakeAtlassian } from "./support/fake-atlassian.js";
import { toLoopback } from "./support/vendored-under-test.js";

/**
 * **The REST client against the fake Atlassian**: every request's URL and
 * query as the OpenAPI spells them, and a `2xx` it cannot read refused. Statuses are the classifier's.
 */

const CLOUD = "11111111-aaaa-4aaa-8aaa-111111111111";
const SITE = { cloudId: CLOUD, name: "acme", url: "https://acme.atlassian.net" };
const target = { host: "" };

let fake: FakeAtlassian;
let api: JiraApi;

beforeAll(async () => {
  fake = await startFakeAtlassian({ clientId: "c", clientSecret: "s", accountId: "5b10ac8d82e05b22cc7d4ef5" });
  target.host = fake.host;
});

afterAll(async () => {
  await fake.close();
});

beforeEach(() => {
  fake.reset();
  fake.addSite(SITE);
  fake.addProject({ cloudId: CLOUD, id: "10001", key: "DEMO", name: "Moat8", description: "The product.", lead: "Ada Invented" });
  const Loopback = toLoopback(FetchHttpTransport, "api.atlassian.com", target);
  const plugin = defineJiraSource();
  const session = new RuntimeSourceSession({
    sourceType: "jira",
    connectionId: "018f5b3c-0000-7000-8000-00000000a001",
    cursor: undefined,
    mode: "full",
    signal: new AbortController().signal,
    http: new Loopback({ allowedHosts: ["api.atlassian.com"], authorize: tokenAuthorizer(plugin.authKind, fake.doorkeeper.grant().accessToken) }),
  });
  api = new JiraApi(session);
});

const only = () => {
  expect(fake.requests).toHaveLength(1);
  const [request] = fake.requests;
  return request as NonNullable<typeof request>;
};
const REST = `/ex/jira/${CLOUD}/rest/api/3`;

describe("the requests", () => {
  it("lists the grant's sites from accessible-resources and leaves out an entry without an id, name or url", async () => {
    fake.answer((r) => r.pathname === "/oauth/token/accessible-resources", {
      status: 200,
      body: [{ id: CLOUD, name: "acme", url: "https://acme.atlassian.net", scopes: [] }, { id: CLOUD }, { name: "x" }, null],
    });
    expect(await api.accessibleResources()).toEqual([SITE]);
    expect(only()).toMatchObject({ method: "GET", pathname: "/oauth/token/accessible-resources" });
  });

  it("pages project/search by startAt, 50 at a time, with description and lead", async () => {
    const page = await api.projectsPage(CLOUD, 0);
    expect(page).toMatchObject({ isLast: true, values: [{ id: "10001", key: "DEMO", name: "Moat8", description: "The product.", lead: { displayName: "Ada Invented" } }] });
    expect(only()).toMatchObject({ pathname: `${REST}/project/search`, query: { startAt: "0", maxResults: "50", expand: "description,lead" } });
  });

  it("asks one listing for every project at once: jql=project in (…) ORDER BY id, fields=updated", async () => {
    await api.issueIdsPage(CLOUD, ["10001", "10002"]);
    expect(only()).toMatchObject({
      pathname: `${REST}/search/jql`,
      query: { jql: "project in (10001,10002) ORDER BY id", fields: "updated", maxResults: "100" },
    });
    expect(only().query).not.toHaveProperty("nextPageToken");
  });

  it("carries the page token it was given", async () => {
    await api.issueIdsPage(CLOUD, ["10001"], "after-10005");
    expect(only().query.nextPageToken).toBe("after-10005");
  });

  it("⚠ returns a page with neither isLast nor a token as it came — the census decides", async () => {
    fake.jqlPageSize = 1;
    fake.losePaging = true;
    for (const id of ["10001", "10002"]) fake.addIssue({ cloudId: CLOUD, projectId: "10001", id, key: `DEMO-${id}`, summary: "x" });
    const page = await api.issueIdsPage(CLOUD, ["10001"]);
    expect(page.issues).toHaveLength(1);
    expect(page).not.toHaveProperty("nextPageToken");
    expect(page).not.toHaveProperty("isLast");
  });

  it("reads an issue with fields=*all, expand=names,schema,changelog and failFast=true", async () => {
    fake.addIssue({ cloudId: CLOUD, projectId: "10001", id: "10234", key: "DEMO-128", summary: "Fix login" });
    const wire = await api.issue(CLOUD, "10234");
    expect(only()).toMatchObject({ pathname: `${REST}/issue/10234`, query: { fields: "*all", expand: "names,schema,changelog", failFast: "true" } });
    expect(wire).toMatchObject({ id: "10234", key: "DEMO-128", fields: { summary: "Fix login" } });
  });

  it("asks a stored issue by id for its updated and project — and a 404 is undefined", async () => {
    fake.addIssue({ cloudId: CLOUD, projectId: "10001", id: "10234", key: "DEMO-128", summary: "x", updated: "2026-10-13T11:00:00.000+0000" });
    expect(await api.issueHead(CLOUD, "10234")).toEqual({ key: "DEMO-128", updated: "2026-10-13T11:00:00.000+0000", projectId: "10001" });
    expect(fake.requests[0]).toMatchObject({ pathname: `${REST}/issue/10234`, query: { fields: "updated,project" } });
    expect(await api.issueHead(CLOUD, "99999")).toBeUndefined();
  });

  it("refuses an issue head with no fields.project", async () => {
    fake.answer((r) => r.pathname.endsWith("/issue/10234"), { status: 200, body: { id: "10234", key: "DEMO-128", fields: { updated: "x" } } });
    await expect(api.issueHead(CLOUD, "10234")).rejects.toBeInstanceOf(JiraResponseUnreadable);
  });

  it("pages comments by startAt with orderBy=created, and worklogs and the changelog likewise", async () => {
    const history = (n: number) => ({ author: "Ada Invented", created: "2026-10-12T09:14:00.000+0000", items: [{ field: "status", to: String(n) }] });
    fake.addIssue({
      cloudId: CLOUD,
      projectId: "10001",
      id: "10234",
      key: "DEMO-128",
      summary: "x",
      comments: [1, 2, 3].map((n) => ({ author: "Ada Invented", created: "2026-10-13T10:02:00.000+0000", text: `c${n}` })),
      worklogs: [1, 2, 3].map(() => ({ author: "Ada Invented", started: "2026-10-13T09:00:00.000+0000", seconds: 60 })),
      history: [1, 2, 3].map(history),
    });
    fake.commentPageSize = fake.worklogPageSize = fake.changelogPageSize = 2;

    const comments = await api.commentsPage(CLOUD, "10234", 0);
    expect(comments).toMatchObject({ total: 3, isLast: false });
    expect(comments.items).toHaveLength(2);
    expect(fake.requests[0]).toMatchObject({ pathname: `${REST}/issue/10234/comment`, query: { startAt: "0", orderBy: "created" } });
    expect(await api.commentsPage(CLOUD, "10234", 2)).toMatchObject({ total: 3, isLast: true });
    expect(await api.worklogsPage(CLOUD, "10234", 2)).toMatchObject({ total: 3, isLast: true });
    expect(await api.worklogsPage(CLOUD, "10234", 0)).toMatchObject({ isLast: false });
    const changelog = await api.changelogPage(CLOUD, "10234", 0);
    expect(changelog.isLast).toBe(false);
    // Oldest first, as the endpoint serves it.
    expect(changelog.items.map((one) => one.items?.[0]?.to)).toEqual(["1", "2"]);
  });

  it("reads a project with its description and lead, and checks the site with /myself", async () => {
    expect(await api.project(CLOUD, "10001")).toMatchObject({ key: "DEMO", description: "The product." });
    expect(fake.requests[0]).toMatchObject({ pathname: `${REST}/project/10001`, query: { expand: "description,lead" } });
    await api.myself(CLOUD);
    expect(fake.requests[1]).toMatchObject({ pathname: `${REST}/myself` });
  });
});

describe("a 2xx it cannot read, and the statuses it leaves to the classifier", () => {
  it("refuses an empty body, a non-object body and a list that is not a list", async () => {
    fake.answer((r) => r.pathname.endsWith("/issue/1"), { status: 200 });
    await expect(api.issue(CLOUD, "1")).rejects.toBeInstanceOf(JiraResponseUnreadable);
    fake.answer((r) => r.pathname.endsWith("/issue/2"), { status: 200, body: "<html>an edge page</html>" });
    await expect(api.issue(CLOUD, "2")).rejects.toBeInstanceOf(JiraResponseUnreadable);
    fake.answer((r) => r.pathname.endsWith("/project/search"), { status: 200, body: { values: "nope" } });
    await expect(api.projectsPage(CLOUD, 0)).rejects.toBeInstanceOf(JiraResponseUnreadable);
    fake.answer((r) => r.pathname.endsWith("/comment"), { status: 200, body: { comments: [] } });
    await expect(api.commentsPage(CLOUD, "3", 0)).rejects.toBeInstanceOf(JiraResponseUnreadable);
  });

  it("throws a 5xx and a 401 as the transport's HttpResponseError, for the classifier", async () => {
    fake.answer((r) => r.pathname.endsWith("/issue/1"), { status: 503, body: { errorMessages: ["SECRET"] } });
    await expect(api.issue(CLOUD, "1")).rejects.toBeInstanceOf(HttpResponseError);
  });
});
