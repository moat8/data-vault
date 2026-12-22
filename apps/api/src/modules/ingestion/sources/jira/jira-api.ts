import type { SourceSession } from "../../source-session.js";
import { HttpResponseError, type HttpResponse } from "../../transport.js";
import type { JiraSite } from "./raw.js";
import { JIRA_API_HOST } from "./config.js";
import { JiraResponseUnreadable } from "./errors.js";

/**
 * **Every call this Source makes to Atlassian**, over `session.http()` and
 * nothing else: no retry (the runtime's), no budget (the transport's), no credential (the platform's).
 *
 * **Deliberately loose**: every wire field is optional and nullable, because the body is JSON we did
 * not write and `projection.ts` is the one place that decides what an absent block means (absent is
 * not empty). What this file owns is the shape of a request, and refusing a `2xx` it cannot read.
 * Statuses are the classifier's; a body is never logged, quoted or put in an error (trap 9).
 */

export interface WirePerson {
  readonly accountId?: string | null;
  readonly displayName?: string | null;
}

export interface WireProject {
  readonly id?: string | null;
  readonly key?: string | null;
  readonly name?: string | null;
  readonly description?: string | null;
  readonly lead?: WirePerson | null;
}

export interface WireComment {
  readonly id?: string | null;
  readonly author?: WirePerson | null;
  readonly body?: unknown;
  readonly created?: string | null;
  readonly updated?: string | null;
}

export interface WireWorklog {
  readonly id?: string | null;
  readonly author?: WirePerson | null;
  readonly started?: string | null;
  readonly timeSpentSeconds?: number | null;
  readonly comment?: unknown;
}

export interface WireHistoryItem {
  readonly field?: string | null;
  readonly fieldId?: string | null;
  readonly from?: string | null;
  readonly fromString?: string | null;
  readonly to?: string | null;
  readonly toString?: string | null;
}

export interface WireHistory {
  readonly id?: string | null;
  readonly created?: string | null;
  readonly author?: WirePerson | null;
  readonly items?: readonly WireHistoryItem[] | null;
}

export interface WireIssue {
  readonly id?: string | null;
  readonly key?: string | null;
  readonly names?: Readonly<Record<string, string>> | null;
  readonly schema?: Readonly<Record<string, { readonly type?: string; readonly custom?: string }>> | null;
  readonly changelog?: { readonly histories?: readonly WireHistory[] | null; readonly total?: number | null } | null;
  /** Known fields are read by `projection.ts`; custom ones (`customfield_…`) are named by `names`/`schema`. */
  readonly fields?: Readonly<Record<string, unknown>> | null;
}

/** A page of one of the three lists an issue embeds, read whole from its own endpoint. */
export interface WirePage<T> {
  readonly items: readonly T[];
  readonly total: number;
  readonly isLast: boolean;
}

export interface WireListedIssue {
  readonly id?: unknown;
  readonly key?: unknown;
  readonly updated?: unknown;
}

export interface WireSearchPage {
  readonly issues: readonly WireListedIssue[];
  readonly nextPageToken?: string;
  readonly isLast?: boolean;
}

export const PROJECTS_PAGE_SIZE = 50;
/** One census page; also the page of an overflow list (the changelog endpoint's own maximum). */
export const SEARCH_PAGE_SIZE = 100;
export const LIST_PAGE_SIZE = 100;

export class JiraApi {
  readonly #session: SourceSession;

  constructor(session: SourceSession) {
    this.#session = session;
  }

  /** The sites this grant reaches. An entry missing its id, name or url is left out. */
  async accessibleResources(): Promise<readonly JiraSite[]> {
    const body = this.#json("the site list", await this.#get(`https://${JIRA_API_HOST}/oauth/token/accessible-resources`));
    if (!Array.isArray(body)) throw new JiraResponseUnreadable("the site list");
    const sites: JiraSite[] = [];
    for (const entry of body as readonly Record<string, unknown>[]) {
      const { id, name, url } = entry ?? {};
      if (typeof id === "string" && typeof name === "string" && typeof url === "string") sites.push({ cloudId: id, name, url });
    }
    return sites;
  }

  /** One page of `project/search`. `isLast` is Atlassian's own, or `startAt + length ≥ total` where it is absent. */
  async projectsPage(cloudId: string, startAt: number): Promise<{ readonly values: readonly WireProject[]; readonly isLast: boolean }> {
    const page = this.#object("the project list", await this.#get(this.#url(cloudId, "project/search", {
      startAt: String(startAt),
      maxResults: String(PROJECTS_PAGE_SIZE),
      expand: "description,lead",
    })));
    const values = list<WireProject>(page.values, "the project list");
    const isLast = typeof page.isLast === "boolean" ? page.isLast : typeof page.total === "number" && startAt + values.length >= page.total;
    return { values, isLast };
  }

  /**
   * One page of the one listing of a site. **Returned as it came**: whether a page with no `isLast` and
   * no token is an honest ending is the census's to say, not the client's.
   */
  async issueIdsPage(cloudId: string, projectIds: readonly string[], nextPageToken?: string): Promise<WireSearchPage> {
    const query: Record<string, string> = {
      jql: `project in (${projectIds.join(",")}) ORDER BY id`,
      fields: "updated",
      maxResults: String(SEARCH_PAGE_SIZE),
    };
    if (nextPageToken !== undefined) query.nextPageToken = nextPageToken;
    const page = this.#object("the issue listing", await this.#get(this.#url(cloudId, "search/jql", query)));
    const issues = list<{ id?: unknown; key?: unknown; fields?: { updated?: unknown } | null }>(page.issues, "the issue listing");
    return {
      issues: issues.map((issue) => ({ id: issue?.id, key: issue?.key, updated: issue?.fields?.updated })),
      ...(typeof page.nextPageToken === "string" ? { nextPageToken: page.nextPageToken } : {}),
      ...(typeof page.isLast === "boolean" ? { isLast: page.isLast } : {}),
    };
  }

  /** A stored issue, asked by id — a read by id, not through the index. `404` is `undefined`: it is gone. */
  async issueHead(cloudId: string, issueId: string): Promise<{ readonly key: string; readonly updated: string; readonly projectId: string } | undefined> {
    let response: HttpResponse;
    try {
      response = await this.#get(this.#url(cloudId, `issue/${encodeURIComponent(issueId)}`, { fields: "updated,project" }));
    } catch (error) {
      if (error instanceof HttpResponseError && error.response.status === 404) return undefined;
      throw error;
    }
    const issue = this.#object("an issue", response) as WireIssue;
    const project = issue.fields?.project as { id?: unknown } | null | undefined;
    const { updated } = issue.fields ?? {};
    if (typeof issue.key !== "string" || typeof updated !== "string" || typeof project?.id !== "string") {
      throw new JiraResponseUnreadable("an issue");
    }
    return { key: issue.key, updated, projectId: project.id };
  }

  /** ⚠ `failFast=true`: the default `false` answers `200` without whatever failed to load. */
  async issue(cloudId: string, issueId: string): Promise<WireIssue> {
    return this.#object("an issue", await this.#get(this.#url(cloudId, `issue/${encodeURIComponent(issueId)}`, {
      fields: "*all",
      expand: "names,schema,changelog",
      failFast: "true",
    }))) as WireIssue;
  }

  commentsPage(cloudId: string, issueId: string, startAt: number): Promise<WirePage<WireComment>> {
    return this.#listPage(cloudId, issueId, "comment", "comments", startAt, { orderBy: "created" });
  }

  worklogsPage(cloudId: string, issueId: string, startAt: number): Promise<WirePage<WireWorklog>> {
    return this.#listPage(cloudId, issueId, "worklog", "worklogs", startAt, {});
  }

  /** Oldest first, where the embedded `changelog` is newest first [OpenAPI] — so it is only ever read whole. */
  changelogPage(cloudId: string, issueId: string, startAt: number): Promise<WirePage<WireHistory>> {
    return this.#listPage(cloudId, issueId, "changelog", "values", startAt, {});
  }

  async project(cloudId: string, projectId: string): Promise<WireProject> {
    return this.#object("a project", await this.#get(this.#url(cloudId, `project/${encodeURIComponent(projectId)}`, { expand: "description,lead" }))) as WireProject;
  }

  /** The cheap call a refused object is re-checked with (trap 2): it answers, or its own error is the read's. */
  async myself(cloudId: string): Promise<void> {
    await this.#get(this.#url(cloudId, "myself", {}));
  }

  async #listPage<T>(cloudId: string, issueId: string, endpoint: string, field: string, startAt: number, extra: Record<string, string>): Promise<WirePage<T>> {
    const what = `the ${endpoint} list`;
    const page = this.#object(what, await this.#get(this.#url(cloudId, `issue/${encodeURIComponent(issueId)}/${endpoint}`, {
      startAt: String(startAt),
      maxResults: String(LIST_PAGE_SIZE),
      ...extra,
    })));
    const items = list<T>(page[field], what);
    if (typeof page.total !== "number") throw new JiraResponseUnreadable(what);
    // The comment and worklog pages carry no `isLast`; the changelog's is Atlassian's own.
    const isLast = typeof page.isLast === "boolean" ? page.isLast : startAt + items.length >= page.total;
    return { items, total: page.total, isLast };
  }

  #url(cloudId: string, rest: string, query: Readonly<Record<string, string>>): string {
    const url = new URL(`https://${JIRA_API_HOST}/ex/jira/${encodeURIComponent(cloudId)}/rest/api/3/${rest}`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    return url.toString();
  }

  #get(url: string): Promise<HttpResponse> {
    return this.#session.http().send({ method: "GET", url, headers: { accept: "application/json" } });
  }

  #json(what: string, response: HttpResponse): unknown {
    try {
      return response.json();
    } catch {
      throw new JiraResponseUnreadable(what);
    }
  }

  #object(what: string, response: HttpResponse): Record<string, unknown> {
    const body = this.#json(what, response);
    if (body === null || typeof body !== "object" || Array.isArray(body)) throw new JiraResponseUnreadable(what);
    return body as Record<string, unknown>;
  }
}

/** A list that is absent or `null` is an empty page of a listing; anything else that is not an array is unreadable. */
function list<T>(value: unknown, what: string): readonly T[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new JiraResponseUnreadable(what);
  return value as readonly T[];
}
