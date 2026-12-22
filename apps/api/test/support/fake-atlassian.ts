import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { type Doorkeeper, createDoorkeeper } from "./fake-doorkeeper.js";
import { listenOnEphemeralPort } from "./ephemeral-server.js";

/**
 * **Atlassian, in memory: its OAuth server and the Jira Cloud REST calls the native Source makes**. Built as
 * `fake-linear.ts` is, one loopback server; `auth.atlassian.com` and `api.atlassian.com` are both
 * served here, so a test points both hosts at `origin`.
 *
 * ## Provenance — strictly the OpenAPI (`swagger-v3.v3.json` 1.8516.140, read 2026-10-20)
 *
 * Shaped from Atlassian's public REST v3 and OAuth 2.0 (3LO) docs, including observed OAuth and pagination behavior (`expires_in` 3 600, rotating refresh, a JQL page without
 * `isLast`). Every site, project, issue, person and comment is invented. Where the provider
 * has a quirk the Source must survive, the fake has it too (trap 13) — a fake that is kinder than the
 * provider keeps every test green on a path the provider never sends:
 *
 * - **Token endpoint** — `createDoorkeeper`, with Atlassian's `expires_in: 3600`: the refresh token
 *   rotates, the old access token dies on refresh, a replay is `400 invalid_grant`.
 * - **`/oauth/token/accessible-resources`**, **`/me`**, **`myself`**, **`project/search`** and
 *   **`project/{id}`** (`startAt` paging, `isLast`; `description` and `lead` only with `expand`).
 * - **`search/jql`** is `GET`, `jql=project in (<ids>) ORDER BY id`, `fields=updated`, paged by
 *   `nextPageToken` (a keyset over the issue id, so a move between pages cannot shift a position) and
 *   `isLast`. An issue the index lags on (`lagIndex`) is absent from it and present by id.
 * - **`issue/{id}`** — `expand=names,schema,changelog`, `failFast`. ⚠ The embedded `changelog` is
 *   **newest first** and cut to the most recent `embedded.histories`; `issue/{id}/changelog` is
 *   **oldest first**. Embedded comments and worklogs are the first `embedded.comments` /
 *   `embedded.worklogs`, `total` is the whole. With `failFast=false` a field that "fails to load"
 *   (`failToLoad`) is simply absent from a `200`; with `true` the request is a `5xx`.
 * - **`issue/{id}/comment|worklog`** (`startAt`, `total`, no `isLast`), **`issue/{id}/changelog`**
 *   (`isLast`).
 * - **Failures** are queued per request with `answer` and served verbatim — on any route, and from
 *   the n-th matching request on (`skip`); `atlassianThrottle` is a `429` with `Retry-After` and
 *   `RateLimit-Reason`. `omitBlock` is the provider misbehaving: a `200` that lacks a block.
 *
 * ## What it cannot prove
 *
 * - Anything about the real Atlassian: bodies are shaped from the docs, not captured.
 * - The points-based quota: nothing here meters, and a `429` comes only when a test queues one.
 * - Atlassian's real error bodies and ADF beyond paragraphs of text.
 * - The JQL grammar: only `project in (<ids>) ORDER BY id`, the one query the Source sends.
 * - Scope checks on individual calls: a live token reaches every route.
 */

export interface FakeJiraSite {
  readonly cloudId: string;
  readonly name: string;
  /** `https://<name>.atlassian.net` — the issue permalinks are built from it. */
  readonly url: string;
}

export interface FakeJiraProject {
  readonly cloudId: string;
  readonly id: string;
  readonly key: string;
  readonly name: string;
  readonly description?: string;
  /** A display name; the `accountId` is derived from it. */
  readonly lead?: string;
}

export interface FakeJiraComment {
  readonly id?: string;
  readonly author: string;
  readonly created: string;
  readonly updated?: string;
  readonly text: string;
}

export interface FakeJiraWorklog {
  readonly id?: string;
  readonly author: string;
  readonly started: string;
  readonly seconds: number;
  readonly text?: string;
}

export interface FakeJiraHistoryItem {
  readonly field: string;
  readonly fieldId?: string;
  readonly from?: string;
  /** Served as `fromString` / `toString` (the latter cannot be a key of a TypeScript literal type). */
  readonly fromText?: string;
  readonly to?: string;
  readonly toText?: string;
}

/** One change-log entry. The model keeps them **oldest first**; the routes order them as Atlassian does. */
export interface FakeJiraHistory {
  readonly id?: string;
  readonly author: string;
  readonly created: string;
  readonly items: readonly FakeJiraHistoryItem[];
}

export interface FakeJiraIssue {
  readonly cloudId: string;
  readonly projectId: string;
  readonly id: string;
  readonly key: string;
  readonly summary: string;
  /** One ADF paragraph per entry. */
  readonly description?: readonly string[];
  readonly status?: string;
  /** Defaults from the status: `Done` → `done`, `In Progress` → `indeterminate`, else `new`. */
  readonly statusCategory?: "new" | "indeterminate" | "done";
  readonly issueType?: string;
  readonly subtask?: boolean;
  /** Jira's own format, `2026-09-14T10:02:00.000+0000`; both default to one fixed instant. */
  readonly created?: string;
  readonly updated?: string;
  readonly resolution?: string;
  readonly resolved?: string;
  readonly assignee?: string;
  readonly reporter?: string;
  readonly priority?: string;
  readonly labels?: readonly string[];
  readonly components?: readonly string[];
  readonly parent?: { readonly id: string; readonly key: string };
  readonly subtasks?: readonly { readonly id: string; readonly key: string }[];
  readonly links?: readonly { readonly type: string; readonly direction: "inward" | "outward"; readonly id: string; readonly key: string }[];
  readonly sprints?: readonly { readonly id: number; readonly name: string }[];
  readonly storyPoints?: number;
  /** A plain date. */
  readonly due?: string;
  readonly attachments?: readonly { readonly id: string; readonly filename: string; readonly size: number; readonly mimeType: string; readonly author: string; readonly created: string }[];
  readonly comments?: readonly FakeJiraComment[];
  readonly worklogs?: readonly FakeJiraWorklog[];
  readonly history?: readonly FakeJiraHistory[];
  /** Any raw field value, served verbatim on `GET issue` — a bad date, a missing sub-field. */
  readonly raw?: Readonly<Record<string, unknown>>;
}

/** One request this fake answered. */
export interface FakeAtlassianRequest {
  readonly method: string;
  readonly pathname: string;
  readonly query: Readonly<Record<string, string>>;
  readonly body: string;
  readonly authorization: string | undefined;
  status: number;
}

/** A canned answer: served instead of the route, `times` times (default once). */
export interface FakeAtlassianAnswer {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  /** Malformed native JSON and lost-response fixtures for effect/result separation. */
  readonly rawBody?: string;
  readonly hang?: boolean;
  readonly times?: number;
  /** Let this many matching requests through to the route first: the n-th page of a listing fails, not the first. */
  readonly skip?: number;
}

/** How many of each list `GET issue` embeds before `total` says there is more. Atlassian's own caps are 100, 20 and 100. */
export interface FakeEmbeddedLimits {
  comments: number;
  worklogs: number;
  histories: number;
}

export interface FakeAtlassianOptions {
  readonly clientId: string;
  readonly clientSecret: string;
  /** What `/me` names. */
  readonly accountId: string;
  readonly accountName?: string;
  /** Echoed on every token `200`. */
  readonly scope?: string;
  /** Mutable token response evidence for direct-operation renewal checks. */
  readonly tokenResponseFields?: Record<string, unknown>;
}

export interface FakeAtlassian {
  readonly origin: string;
  readonly host: string;
  readonly tokenEndpoint: string;
  readonly doorkeeper: Doorkeeper;
  readonly requests: FakeAtlassianRequest[];
  /** Issues per JQL page; a small page makes paging observable. */
  jqlPageSize: number;
  /** Per page of `issue/{id}/comment`, `…/worklog` and `…/changelog`, likewise. */
  commentPageSize: number;
  worklogPageSize: number;
  changelogPageSize: number;
  readonly embedded: FakeEmbeddedLimits;
  /** `/me`'s `account_id`; `undefined` leaves it out. */
  accountId: string | undefined;
  /**
   * A JQL page that is not the last carries neither `nextPageToken` nor `isLast` — the shape that
   * lost stage 389 issues.
   */
  losePaging: boolean;

  addSite(site: FakeJiraSite): void;
  addProject(project: FakeJiraProject): void;
  /** Drops the project from `project/search` only — its issues, if any, are untouched. */
  removeProject(cloudId: string, id: string): void;
  addIssue(issue: FakeJiraIssue): void;
  removeIssue(cloudId: string, id: string): void;
  /** Replaces fields of a stored issue; `updated` is the caller's to move. */
  updateIssue(cloudId: string, id: string, patch: Partial<FakeJiraIssue>): void;
  /** The issue now belongs to another project (and, with `key`, has another key); its id is the same. */
  moveIssue(cloudId: string, id: string, projectId: string, key?: string): void;
  /** The search index lags: the issue is absent from `search/jql` and present by id. */
  lagIndex(cloudId: string, id: string): void;
  /** With `failFast=false`, `GET issue` answers `200` without `field`; with `true`, a `503`. */
  failToLoad(cloudId: string, id: string, field: "comment" | "worklog"): void;
  /** The provider misbehaving: `GET issue` answers `200` without this block, whatever `failFast` says. */
  omitBlock(cloudId: string, id: string, block: "comment" | "worklog" | "changelog" | "names" | "schema"): void;
  /** How many requests `match` accepts so far. */
  count(match: (request: FakeAtlassianRequest) => boolean): number;
  /** Serves `answer` for requests `match` accepts, before the route and before the bearer check. */
  answer(match: (request: FakeAtlassianRequest) => boolean, answer: FakeAtlassianAnswer): void;
  /**
   * Runs `act` once, when the first request `match` accepts arrives — before it is judged. An `act`
   * that returns a promise holds that request until it settles.
   */
  before(match: (request: FakeAtlassianRequest) => boolean, act: () => void | Promise<void>): void;
  /** Forgets the corpus, the requests, the queued answers and the flags. Live tokens stay live. */
  reset(): void;
  close(): Promise<void>;
}

/** Atlassian's throttle: a `429` naming its wait and which limit it hit. */
export function atlassianThrottle(retryAfterSeconds: number, reason = "jira-quota-global-based"): FakeAtlassianAnswer {
  return {
    status: 429,
    headers: { "retry-after": String(retryAfterSeconds), "ratelimit-reason": reason },
    body: { errorMessages: ["Rate limit exceeded."] },
  };
}

const adf = (paragraphs: readonly string[]): unknown => ({
  type: "doc",
  version: 1,
  content: paragraphs.map((text) => ({ type: "paragraph", content: [{ type: "text", text }] })),
});

const accountIdOf = (displayName: string): string => `acc-${displayName.toLowerCase().replaceAll(" ", "-")}`;

/** Atlassian usually hides the address, sometimes shows it: the fake shows it, and no file may. */
const person = (displayName: string | undefined): unknown =>
  displayName === undefined
    ? null
    : { accountId: accountIdOf(displayName), displayName, emailAddress: `${accountIdOf(displayName)}@example.invalid`, active: true };

/** A stable small id for a name (`status`, `issuetype`, `priority`, a component), so tests need not invent ones. */
const idOf = (name: string): string => String(1000 + (Array.from(name).reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) % 9000, 7)));

const FIXED_INSTANT = "2026-09-01T09:00:00.000+0000";
const SPRINT_FIELD = "customfield_10020";
const POINTS_FIELD = "customfield_10016";

const categoryOf = (issue: FakeJiraIssue): "new" | "indeterminate" | "done" =>
  issue.statusCategory ?? (issue.status === "Done" ? "done" : issue.status === "In Progress" ? "indeterminate" : "new");

const commentsOf = (issue: FakeJiraIssue) =>
  (issue.comments ?? []).map((one, index) => ({
    id: one.id ?? String(index + 1),
    author: person(one.author),
    body: adf([one.text]),
    created: one.created,
    updated: one.updated ?? one.created,
  }));

const worklogsOf = (issue: FakeJiraIssue) =>
  (issue.worklogs ?? []).map((one, index) => ({
    id: one.id ?? String(index + 1),
    author: person(one.author),
    started: one.started,
    timeSpentSeconds: one.seconds,
    ...(one.text === undefined ? {} : { comment: adf([one.text]) }),
  }));

/** Oldest first, as the model keeps them. */
const historiesOf = (issue: FakeJiraIssue) =>
  (issue.history ?? []).map((one, index) => ({
    id: one.id ?? String(index + 1),
    author: person(one.author),
    created: one.created,
    items: one.items.map((item) => ({
      fieldtype: "jira",
      field: item.field,
      fieldId: item.fieldId ?? item.field,
      from: item.from ?? null,
      fromString: item.fromText ?? null,
      to: item.to ?? null,
      toString: item.toText ?? null,
    })),
  }));

const issueFields = (issue: FakeJiraIssue, site: FakeJiraSite, project: FakeJiraProject | undefined, embedded: FakeEmbeddedLimits, omit: ReadonlySet<string>, broken: ReadonlySet<string>) => {
  const comments = commentsOf(issue);
  const worklogs = worklogsOf(issue);
  return {
    summary: issue.summary,
    description: issue.description === undefined ? null : adf(issue.description),
    status: {
      id: idOf(issue.status ?? "To Do"),
      name: issue.status ?? "To Do",
      statusCategory: { id: 1, key: categoryOf(issue), name: categoryOf(issue) },
    },
    issuetype: { id: idOf(issue.issueType ?? "Task"), name: issue.issueType ?? "Task", subtask: issue.subtask ?? false },
    project: { id: issue.projectId, key: project?.key ?? issue.key.split("-")[0], name: project?.name ?? "Project" },
    created: issue.created ?? FIXED_INSTANT,
    updated: issue.updated ?? issue.created ?? FIXED_INSTANT,
    resolution: issue.resolution === undefined ? null : { id: idOf(issue.resolution), name: issue.resolution },
    resolutiondate: issue.resolved ?? null,
    priority: issue.priority === undefined ? null : { id: idOf(issue.priority), name: issue.priority },
    assignee: person(issue.assignee),
    reporter: person(issue.reporter),
    creator: person(issue.reporter),
    labels: issue.labels ?? [],
    components: (issue.components ?? []).map((name) => ({ id: idOf(name), name })),
    ...(issue.parent === undefined ? {} : { parent: issue.parent }),
    subtasks: issue.subtasks ?? [],
    issuelinks: (issue.links ?? []).map((one, index) => ({
      id: String(10300 + index),
      type: { name: one.type, inward: `is ${one.type} by`, outward: one.type.toLowerCase() },
      [one.direction === "outward" ? "outwardIssue" : "inwardIssue"]: { id: one.id, key: one.key },
    })),
    [SPRINT_FIELD]: issue.sprints ?? null,
    [POINTS_FIELD]: issue.storyPoints ?? null,
    duedate: issue.due ?? null,
    attachment: issue.attachments ?? [],
    ...(omit.has("comment") || broken.has("comment")
      ? {}
      : { comment: { comments: comments.slice(0, embedded.comments), total: comments.length, maxResults: embedded.comments, startAt: 0 } }),
    ...(omit.has("worklog") || broken.has("worklog")
      ? {}
      : { worklog: { worklogs: worklogs.slice(0, embedded.worklogs), total: worklogs.length, maxResults: embedded.worklogs, startAt: 0 } }),
    ...issue.raw,
    self: `${site.url}/rest/api/3/issue/${issue.id}`,
  };
};

export async function startFakeAtlassian(options: FakeAtlassianOptions): Promise<FakeAtlassian> {
  const doorkeeper = createDoorkeeper({
    clientId: options.clientId,
    clientSecret: options.clientSecret,
    expiresInSeconds: 3_600,
    scope: options.scope,
    tokenResponseFields: options.tokenResponseFields,
  });
  let sites: FakeJiraSite[] = [];
  let projects: FakeJiraProject[] = [];
  let issues: FakeJiraIssue[] = [];
  const requests: FakeAtlassianRequest[] = [];
  const answers: { match: (request: FakeAtlassianRequest) => boolean; answer: FakeAtlassianAnswer; left: number; skipped: number }[] = [];
  const hooks: { match: (request: FakeAtlassianRequest) => boolean; act: () => void | Promise<void> }[] = [];
  const state = {
    jqlPageSize: 50,
    commentPageSize: 100,
    worklogPageSize: 100,
    changelogPageSize: 100,
    accountId: options.accountId as string | undefined,
    losePaging: false,
  };
  const embedded: FakeEmbeddedLimits = { comments: 100, worklogs: 20, histories: 100 };
  const lagging = new Set<string>();
  const omitted = new Map<string, Set<string>>();
  const failing = new Map<string, Set<string>>();
  const markOf = (map: Map<string, Set<string>>, cloudId: string, id: string, what: string): void => {
    const key = `${cloudId}:${id}`;
    map.set(key, (map.get(key) ?? new Set()).add(what));
  };

  const send = (response: ServerResponse, record: FakeAtlassianRequest, status: number, body: unknown, headers = {}): void => {
    record.status = status;
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(body === undefined ? "" : JSON.stringify(body));
  };

  const route = (record: FakeAtlassianRequest, response: ServerResponse): void => {
    const { method, pathname, query } = record;

    if (method === "GET" && pathname === "/oauth/token/accessible-resources") {
      send(response, record, 200, sites.map((site) => ({ id: site.cloudId, url: site.url, name: site.name, scopes: [], avatarUrl: "" })));
      return;
    }

    if (method === "GET" && pathname === "/me") {
      send(response, record, 200, {
        ...(state.accountId === undefined ? {} : { account_id: state.accountId }),
        name: options.accountName ?? "Invented Person",
        email: "invented@example.invalid",
        account_type: "atlassian",
        account_status: "active",
      });
      return;
    }

    const jira = /^\/ex\/jira\/([^/]+)\/rest\/api\/3\/(.+)$/.exec(pathname);
    const site = jira === null ? undefined : sites.find((one) => one.cloudId === jira[1]);
    if (jira === null || site === undefined) {
      send(response, record, 404, { errorMessages: ["Not found."] });
      return;
    }
    const rest = jira[2] as string;
    const projectOf = (id: string): FakeJiraProject | undefined => projects.find((one) => one.cloudId === site.cloudId && one.id === id);
    const projectBody = (project: FakeJiraProject, expand: boolean): unknown => ({
      id: project.id,
      key: project.key,
      name: project.name,
      ...(expand && project.description !== undefined ? { description: project.description } : {}),
      ...(expand && project.lead !== undefined ? { lead: person(project.lead) } : {}),
    });
    const notFound = (): void => send(response, record, 404, { errorMessages: ["Issue does not exist or you do not have permission to see it."], errors: {} });

    if (method === "GET" && rest === "myself") {
      send(response, record, 200, { accountId: state.accountId, displayName: options.accountName ?? "Invented Person", active: true });
      return;
    }

    if (method === "GET" && rest === "project/search") {
      const all = projects.filter((project) => project.cloudId === site.cloudId);
      const startAt = Number(query.startAt ?? 0);
      const maxResults = Number(query.maxResults ?? 50);
      const page = all.slice(startAt, startAt + maxResults);
      const expand = (query.expand ?? "").split(",");
      send(response, record, 200, {
        startAt,
        maxResults,
        total: all.length,
        isLast: startAt + page.length >= all.length,
        values: page.map((project) => ({
          ...(projectBody(project, false) as object),
          ...(expand.includes("description") && project.description !== undefined ? { description: project.description } : {}),
          ...(expand.includes("lead") && project.lead !== undefined ? { lead: person(project.lead) } : {}),
        })),
      });
      return;
    }

    const oneProject = /^project\/([^/]+)$/.exec(rest);
    if (method === "GET" && oneProject !== null) {
      const project = projectOf(oneProject[1] as string);
      if (project === undefined) send(response, record, 404, { errorMessages: ["No project could be found with id."], errors: {} });
      else send(response, record, 200, projectBody(project, (query.expand ?? "").split(",").some((one) => one === "description" || one === "lead")));
      return;
    }

    if (method === "GET" && rest === "search/jql") {
      const ids = /^project in \(([\d,]+)\) ORDER BY id$/.exec(query.jql ?? "")?.[1]?.split(",");
      if (ids === undefined) {
        send(response, record, 400, { errorMessages: ["The fake understands only project in (<ids>) ORDER BY id."], errors: {} });
        return;
      }
      // A token is `after-<id>`; anything after the digits is ignored, so a test can mint a fresh token for the same place.
      const after = query.nextPageToken === undefined ? undefined : BigInt(/^after-(\d+)/.exec(query.nextPageToken)?.[1] ?? "0");
      const all = issues
        .filter((issue) => issue.cloudId === site.cloudId && ids.includes(issue.projectId) && !lagging.has(`${issue.cloudId}:${issue.id}`))
        .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))
        .filter((issue) => after === undefined || BigInt(issue.id) > after);
      const size = Math.min(Number(query.maxResults ?? 50), state.jqlPageSize);
      const page = all.slice(0, size);
      const last = page.at(-1);
      send(response, record, 200, {
        issues: page.map((issue) => ({ id: issue.id, key: issue.key, fields: { updated: issue.updated ?? issue.created ?? FIXED_INSTANT } })),
        // The OpenAPI omits the token only on the last page.
        ...(all.length <= size || last === undefined ? { isLast: true } : state.losePaging ? {} : { nextPageToken: `after-${last.id}`, isLast: false }),
      });
      return;
    }

    const one = /^issue\/([^/]+)(?:\/(comment|worklog|changelog))?$/.exec(rest);
    if (method !== "GET" || one === null) {
      send(response, record, 404, { errorMessages: ["Not found."] });
      return;
    }
    const issue = issues.find((candidate) => candidate.cloudId === site.cloudId && (candidate.id === one[1] || candidate.key === one[1]));
    if (issue === undefined) {
      notFound();
      return;
    }
    const mark = `${issue.cloudId}:${issue.id}`;
    const startAt = Number(query.startAt ?? 0);
    const paged = (items: readonly unknown[], cap: number, field: string, withIsLast: boolean): unknown => {
      const maxResults = Math.min(Number(query.maxResults ?? 50), cap);
      const values = items.slice(startAt, startAt + maxResults);
      return { startAt, maxResults, total: items.length, ...(withIsLast ? { isLast: startAt + values.length >= items.length } : {}), [field]: values };
    };

    if (one[2] === "comment") {
      send(response, record, 200, paged(commentsOf(issue), state.commentPageSize, "comments", false));
      return;
    }
    if (one[2] === "worklog") {
      send(response, record, 200, paged(worklogsOf(issue), state.worklogPageSize, "worklogs", false));
      return;
    }
    if (one[2] === "changelog") {
      // ⚠ oldest first — the embedded changelog of `GET issue` is the opposite [OpenAPI].
      send(response, record, 200, paged(historiesOf(issue), state.changelogPageSize, "values", true));
      return;
    }

    const requested = (query.fields ?? "").split(",");
    if (!requested.includes("*all")) {
      // `fields=updated,project` and the like: only what was asked for.
      const full = issueFields(issue, site, projectOf(issue.projectId), embedded, new Set(), new Set()) as Record<string, unknown>;
      send(response, record, 200, {
        id: issue.id,
        key: issue.key,
        fields: Object.fromEntries(requested.filter((name) => name in full).map((name) => [name, full[name]])),
      });
      return;
    }

    const failToLoad = failing.get(mark) ?? new Set<string>();
    if (query.failFast === "true" && failToLoad.size > 0) {
      send(response, record, 503, { errorMessages: ["The fake failed to load a field."], errors: {} });
      return;
    }
    const omit = omitted.get(mark) ?? new Set<string>();
    const expand = (query.expand ?? "").split(",");
    const histories = historiesOf(issue);
    send(response, record, 200, {
      id: issue.id,
      key: issue.key,
      self: `${site.url}/rest/api/3/issue/${issue.id}`,
      ...(expand.includes("names") && !omit.has("names")
        ? { names: { summary: "Summary", status: "Status", [SPRINT_FIELD]: "Sprint", [POINTS_FIELD]: "Story point estimate" } }
        : {}),
      ...(expand.includes("schema") && !omit.has("schema")
        ? {
            schema: {
              summary: { type: "string", system: "summary" },
              [SPRINT_FIELD]: { type: "array", items: "json", custom: "com.pyxis.greenhopper.jira:gh-sprint", customId: 10020 },
              [POINTS_FIELD]: { type: "number", custom: "com.atlassian.jira.plugin.system.customfieldtypes:float", customId: 10016 },
            },
          }
        : {}),
      ...(expand.includes("changelog") && !omit.has("changelog")
        ? { changelog: { startAt: 0, maxResults: embedded.histories, total: histories.length, histories: [...histories].reverse().slice(0, embedded.histories) } }
        : {}),
      fields: issueFields(issue, site, projectOf(issue.projectId), embedded, omit, failToLoad),
    });
  };

  const handle = async (request: IncomingMessage, response: ServerResponse, body: string): Promise<void> => {
    const url = new URL(request.url ?? "/", "http://fake-atlassian");
    const record: FakeAtlassianRequest = {
      method: request.method ?? "GET",
      pathname: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body,
      authorization: request.headers.authorization,
      status: 0,
    };
    requests.push(record);

    const hook = hooks.find((one) => one.match(record));
    if (hook !== undefined) {
      hooks.splice(hooks.indexOf(hook), 1);
      await hook.act();
    }

    if (record.method === "GET" && record.pathname === "/authorize") {
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      const code =
        url.searchParams.get("response_type") === "code" && redirectUri !== ""
          ? doorkeeper.consent({
              clientId: url.searchParams.get("client_id") ?? "",
              redirectUri,
              codeChallenge: url.searchParams.get("code_challenge") ?? "",
              codeChallengeMethod: url.searchParams.get("code_challenge_method") ?? "",
            })
          : undefined;
      if (code === undefined) {
        send(response, record, 400, undefined);
        return;
      }
      const back = new URL(redirectUri);
      back.searchParams.set("code", code);
      if (url.searchParams.has("state")) back.searchParams.set("state", url.searchParams.get("state") ?? "");
      send(response, record, 302, undefined, { location: back.toString() });
      return;
    }

    const queued = answers.find((one) => one.match(record) && (one.skipped >= (one.answer.skip ?? 0) || ((one.skipped += 1), false)));
    if (queued !== undefined) {
      queued.left -= 1;
      if (queued.left <= 0) answers.splice(answers.indexOf(queued), 1);
      if (queued.answer.hang) return;
      if (queued.answer.rawBody !== undefined) {
        record.status = queued.answer.status;
        response.writeHead(queued.answer.status, {"content-type": "application/json", ...queued.answer.headers});
        response.end(queued.answer.rawBody);
      } else send(response, record, queued.answer.status, queued.answer.body, queued.answer.headers);
      return;
    }

    const bearer = /^Bearer\s+(.+)$/i.exec(record.authorization ?? "")?.[1];
    if (!doorkeeper.isLive(bearer)) {
      send(response, record, 401, { code: 401, message: "Unauthorized" });
      return;
    }
    route(record, response);
  };

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://fake-atlassian");
    if (request.method === "POST" && url.pathname === "/oauth/token") {
      const record: FakeAtlassianRequest = {
        method: "POST",
        pathname: url.pathname,
        query: {},
        body: "",
        authorization: undefined,
        status: 0,
      };
      requests.push(record);
      response.on("finish", () => {
        record.status = response.statusCode;
      });
      doorkeeper.answerTokenRequest(request, response);
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => void handle(request, response, Buffer.concat(chunks).toString("utf8")));
  });
  const listener = await listenOnEphemeralPort(server, "the fake Atlassian");

  return {
    origin: listener.url,
    host: `127.0.0.1:${listener.port}`,
    tokenEndpoint: `${listener.url}/oauth/token`,
    doorkeeper,
    requests,
    get jqlPageSize() {
      return state.jqlPageSize;
    },
    set jqlPageSize(value: number) {
      state.jqlPageSize = value;
    },
    get commentPageSize() {
      return state.commentPageSize;
    },
    set commentPageSize(value: number) {
      state.commentPageSize = value;
    },
    get worklogPageSize() {
      return state.worklogPageSize;
    },
    set worklogPageSize(value: number) {
      state.worklogPageSize = value;
    },
    get changelogPageSize() {
      return state.changelogPageSize;
    },
    set changelogPageSize(value: number) {
      state.changelogPageSize = value;
    },
    embedded,
    get accountId() {
      return state.accountId;
    },
    set accountId(value: string | undefined) {
      state.accountId = value;
    },
    get losePaging() {
      return state.losePaging;
    },
    set losePaging(value: boolean) {
      state.losePaging = value;
    },
    addSite: (site) => {
      sites.push(site);
    },
    addProject: (project) => {
      projects.push(project);
    },
    removeProject: (cloudId, id) => {
      projects = projects.filter((project) => !(project.cloudId === cloudId && project.id === id));
    },
    addIssue: (issue) => {
      issues.push(issue);
    },
    removeIssue: (cloudId, id) => {
      issues = issues.filter((issue) => !(issue.cloudId === cloudId && issue.id === id));
    },
    updateIssue: (cloudId, id, patch) => {
      issues = issues.map((issue) => (issue.cloudId === cloudId && issue.id === id ? { ...issue, ...patch } : issue));
    },
    moveIssue: (cloudId, id, projectId, key) => {
      issues = issues.map((issue) => (issue.cloudId === cloudId && issue.id === id ? { ...issue, projectId, ...(key === undefined ? {} : { key }) } : issue));
    },
    lagIndex: (cloudId, id) => {
      lagging.add(`${cloudId}:${id}`);
    },
    failToLoad: (cloudId, id, field) => markOf(failing, cloudId, id, field),
    omitBlock: (cloudId, id, block) => markOf(omitted, cloudId, id, block),
    count: (match) => requests.filter(match).length,
    answer: (match, answer) => {
      answers.push({ match, answer, left: answer.times ?? 1, skipped: 0 });
    },
    before: (match, act) => {
      hooks.push({ match, act });
    },
    reset: () => {
      sites = [];
      projects = [];
      issues = [];
      requests.length = 0;
      answers.length = 0;
      hooks.length = 0;
      lagging.clear();
      omitted.clear();
      failing.clear();
      Object.assign(embedded, { comments: 100, worklogs: 20, histories: 100 });
      Object.assign(state, {
        jqlPageSize: 50,
        commentPageSize: 100,
        worklogPageSize: 100,
        changelogPageSize: 100,
        accountId: options.accountId,
        losePaging: false,
      });
    },
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}
