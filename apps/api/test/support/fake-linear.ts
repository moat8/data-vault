import { createServer } from "node:http";
import { listenOnEphemeralPort } from "./ephemeral-server.js";

/**
 * **A Linear workspace, in memory** — what the vendored `linear` Extractor is actually read through,
 * in the shape `fake-gmail.ts` and `fake-google-calendar.ts` establish for the Sources this
 * repository wrote itself.
 *
 * ## ⚠ Provenance: shaped from the public API and the fork's own queries, not captured from an account
 *
 * No live Linear workspace was reachable from this environment. The ticket's instruction — "record
 * from a throwaway workspace where practical" — is not practical here, so every body below is shaped
 * to Linear's *published* GraphQL API rather than observed on the wire, and every name, id and piece
 * of prose in it is invented.
 *
 * - **The successful shapes** (`teams`, `projects`, `users`, `issues`) copy their field sets
 *   field-for-field from the fork's own query templates [`platform/sources/linear.py`,
 *   `_generate_team_entities` / `_generate_project_entities` / `_generate_user_entities` /
 *   `_generate_issue_entities`], not from a guess at what Linear returns. The values inside them are
 *   fictional throughout.
 * - **Pagination** follows the documented Relay-style connection shape Linear's own docs describe —
 *   `pageInfo { hasNextPage endCursor }` and an opaque `after` argument the client is told never to
 *   decode. ⚠ **The cursor's own encoding is invented**: nothing public says what one contains, so a
 *   cursor here is a short token this fake mints and remembers rather than anything Linear would
 *   produce. An `after` this fake never issued is answered with the stale-cursor body below, which is
 *   this fixture's stand-in for "a cursor the provider no longer accepts" — the closest thing Linear
 *   has to one, since (unlike Google's `syncToken`) it keeps no separate incremental token at all; the
 *   fork's own `LinearCursor` is a plain `updatedAt` timestamp we send back to Linear as a filter, not
 *   an opaque value Linear can reject.
 * - **The refusal** (`AUTHENTICATION_ERROR`) and **the throttle** (`RATELIMITED`) reproduce Linear's
 *   documented GraphQL error envelope, `errors[].extensions.code`, and the throttle additionally
 *   carries the `X-RateLimit-Requests-*` headers Linear's rate-limiting docs describe — the same ones
 *   the fork's own `_is_graphql_rate_limited` and `_parse_reset_header` read
 *   [`platform/sources/linear.py`]. ⚠ **The exact wording is this file's best transcription of
 *   Linear's published examples, not a byte-for-byte capture** — there is no account to capture it
 *   from, and a live account may phrase either differently.
 * - **The stale-cursor body has no public specification at all.** Linear's docs do not enumerate what
 *   an unrecognised `after` produces, so its `extensions.code` and message are **invented outright**,
 *   shaped only to match the same error envelope as the other two.
 *
 * ⚠ **Nothing here proves `api.linear.app` behaves this way.** What it *is* proof of, because the
 * Source under test does the real work against it, is that this Source's pagination loop, its GraphQL
 * field reading and its two documented failure envelopes are exercised through the real transport —
 * the same bargain `fake-google-calendar.ts`'s header states for a captured provider, held here for
 * one this effort could not capture at all.
 *
 * ## What is deliberately not built here
 *
 * Reacting to any of these three failures. a refusal, a throttle, a stale cursor. This file only makes the bodies loadable and shaped correctly; nothing here asserts what
 * a read *does* with them.
 */

/** One `teams` node's optional relation — present only when the fixture gives a parent team. */
export interface FakeLinearTeamParent {
  readonly id: string;
  readonly name?: string;
}

/** A `teams` node, matching `_generate_team_entities`'s query field-for-field. */
export interface FakeLinearTeam {
  readonly id: string;
  readonly name?: string;
  readonly key?: string;
  readonly description?: string;
  readonly color?: string;
  readonly icon?: string;
  readonly private?: boolean;
  readonly timezone?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly parent?: FakeLinearTeamParent;
  readonly issueCount?: number;
}

/** A team reference as it appears embedded in a `projects` node. */
export interface FakeLinearProjectTeamRef {
  readonly id: string;
  readonly name?: string;
}

/** A `projects` node, matching `_generate_project_entities`'s query field-for-field. */
export interface FakeLinearProject {
  readonly id: string;
  readonly name?: string;
  readonly slugId?: string;
  readonly description?: string;
  readonly priority?: number;
  readonly startDate?: string;
  readonly targetDate?: string;
  readonly state?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly completedAt?: string;
  readonly startedAt?: string;
  readonly progress?: number;
  readonly teams?: readonly FakeLinearProjectTeamRef[];
  readonly lead?: { readonly name?: string };
}

/** A team reference as it appears embedded in a `users` node — carries `key`, which the project one does not. */
export interface FakeLinearUserTeamRef {
  readonly id: string;
  readonly name?: string;
  readonly key?: string;
}

/** A `users` node, matching `_generate_user_entities`'s query field-for-field. */
export interface FakeLinearUser {
  readonly id: string;
  readonly name?: string;
  readonly displayName?: string;
  readonly email?: string;
  readonly avatarUrl?: string;
  readonly description?: string;
  readonly timezone?: string;
  readonly active?: boolean;
  readonly admin?: boolean;
  readonly guest?: boolean;
  readonly lastSeen?: string;
  readonly statusEmoji?: string;
  readonly statusLabel?: string;
  readonly statusUntilAt?: string;
  readonly createdIssueCount?: number;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly teams?: readonly FakeLinearUserTeamRef[];
}

/** One comment, embedded in an `issues` node's `comments.nodes` — never fetched separately [`linear.py`]. */
export interface FakeLinearComment {
  readonly id: string;
  readonly body?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly user?: { readonly id: string; readonly name?: string };
}

/** An `issues` node, matching `_generate_issue_entities`'s query field-for-field. */
export interface FakeLinearIssue {
  readonly id: string;
  readonly identifier?: string;
  readonly title?: string;
  readonly description?: string;
  readonly priority?: number;
  readonly completedAt?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly dueDate?: string;
  readonly archivedAt?: string;
  readonly state?: { readonly name?: string };
  readonly team?: { readonly id: string; readonly name?: string };
  readonly project?: { readonly id: string; readonly name?: string };
  readonly assignee?: { readonly name?: string };
  readonly comments?: readonly FakeLinearComment[];
}

/**
 * One queued refusal or throttle, served once and then forgotten.
 *
 * ⚠ `body` serves a fixture verbatim — see the constants at the foot of this file — so the shaped
 * envelope reaches the Source *through the real transport* rather than through a hand-built error.
 */
export interface FakeLinearFailure {
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  /** Only refuse a request whose GraphQL query text contains this. Absent means the next request at all. */
  readonly whenQueryContains?: string;
}

/** One request this fake answered — the query text and the bearer it was presented, nothing more. */
export interface FakeLinearRequest {
  readonly authorization: string | undefined;
  readonly query: string;
}

export interface FakeLinear {
  /** `http://127.0.0.1:<port>` — what the runtime's transport is rewritten to reach. */
  readonly origin: string;
  /** `127.0.0.1:<port>` — what the transport's allowed-host list has to contain. */
  readonly host: string;
  /** Every request this fake answered, in order. Empty is a real assertion. */
  readonly requests: FakeLinearRequest[];

  /** How many nodes one page of any collection carries, regardless of the `first` a query asked for. */
  pageSize: number;
  /** What `{ viewer { id } }` answers — the id `providerAccount` and the fork's own `validate()` read. */
  viewerId: string;

  addTeam(team: FakeLinearTeam): void;
  addProject(project: FakeLinearProject): void;
  addUser(user: FakeLinearUser): void;
  addIssue(issue: FakeLinearIssue): void;

  failNext(failure: FakeLinearFailure): void;
  close(): Promise<void>;
}

/** Every parameter this Source's query templates ever place inside the pagination clause. */
const parseArg = (query: string, name: string): string | undefined => {
  const match = new RegExp(`${name}:\\s*"([^"]*)"`).exec(query);
  return match?.[1];
};

/** One page of a collection, honouring an opaque `after` this fake itself minted. */
interface PageResult<T> {
  readonly nodes: readonly T[];
  readonly hasNextPage: boolean;
  readonly endCursor: string | null;
  /** `true` when the request's `after` was never issued by this fake — the stale-cursor case. */
  readonly staleCursor: boolean;
}

export async function startFakeLinear(): Promise<FakeLinear> {
  const teams: FakeLinearTeam[] = [];
  const projects: FakeLinearProject[] = [];
  const users: FakeLinearUser[] = [];
  const issues: FakeLinearIssue[] = [];
  const failures: FakeLinearFailure[] = [];
  const requests: FakeLinearRequest[] = [];
  /** Cursor → the index it resumes from. A cursor not in here is stale, by construction. */
  const issuedCursors = new Map<string, number>();

  const state = {
    pageSize: 1,
    viewerId: "user-1",
    cursorSeq: 0,
  };

  const pageOf = <T>(all: readonly T[], query: string): PageResult<T> => {
    const after = parseArg(query, "after");
    let from = 0;
    if (after !== undefined) {
      const resumeAt = issuedCursors.get(after);
      if (resumeAt === undefined) return { nodes: [], hasNextPage: false, endCursor: null, staleCursor: true };
      from = resumeAt;
    }
    const nodes = all.slice(from, from + state.pageSize);
    const next = from + nodes.length;
    if (next >= all.length) return { nodes, hasNextPage: false, endCursor: null, staleCursor: false };
    state.cursorSeq += 1;
    const cursor = `linear-cursor-${state.cursorSeq}`;
    issuedCursors.set(cursor, next);
    return { nodes, hasNextPage: true, endCursor: cursor, staleCursor: false };
  };

  const teamNodeOf = (team: FakeLinearTeam): Record<string, unknown> => ({
    id: team.id,
    name: team.name ?? null,
    key: team.key ?? null,
    description: team.description ?? null,
    color: team.color ?? null,
    icon: team.icon ?? null,
    private: team.private ?? null,
    timezone: team.timezone ?? null,
    createdAt: team.createdAt ?? null,
    updatedAt: team.updatedAt ?? null,
    parent: team.parent === undefined ? null : { id: team.parent.id, name: team.parent.name ?? null },
    issueCount: team.issueCount ?? null,
  });

  const projectNodeOf = (project: FakeLinearProject): Record<string, unknown> => ({
    id: project.id,
    name: project.name ?? null,
    slugId: project.slugId ?? null,
    description: project.description ?? null,
    priority: project.priority ?? null,
    startDate: project.startDate ?? null,
    targetDate: project.targetDate ?? null,
    state: project.state ?? null,
    createdAt: project.createdAt ?? null,
    updatedAt: project.updatedAt ?? null,
    completedAt: project.completedAt ?? null,
    startedAt: project.startedAt ?? null,
    progress: project.progress ?? null,
    teams: { nodes: (project.teams ?? []).map((team) => ({ id: team.id, name: team.name ?? null })) },
    lead: project.lead === undefined ? null : { name: project.lead.name ?? null },
  });

  const userNodeOf = (user: FakeLinearUser): Record<string, unknown> => ({
    id: user.id,
    name: user.name ?? null,
    displayName: user.displayName ?? null,
    email: user.email ?? null,
    avatarUrl: user.avatarUrl ?? null,
    description: user.description ?? null,
    timezone: user.timezone ?? null,
    active: user.active ?? null,
    admin: user.admin ?? null,
    guest: user.guest ?? null,
    lastSeen: user.lastSeen ?? null,
    statusEmoji: user.statusEmoji ?? null,
    statusLabel: user.statusLabel ?? null,
    statusUntilAt: user.statusUntilAt ?? null,
    createdIssueCount: user.createdIssueCount ?? null,
    createdAt: user.createdAt ?? null,
    updatedAt: user.updatedAt ?? null,
    teams: {
      nodes: (user.teams ?? []).map((team) => ({ id: team.id, name: team.name ?? null, key: team.key ?? null })),
    },
  });

  const commentNodeOf = (comment: FakeLinearComment): Record<string, unknown> => ({
    id: comment.id,
    body: comment.body ?? null,
    createdAt: comment.createdAt ?? null,
    updatedAt: comment.updatedAt ?? null,
    user: comment.user === undefined ? null : { id: comment.user.id, name: comment.user.name ?? null },
  });

  const issueNodeOf = (issue: FakeLinearIssue): Record<string, unknown> => ({
    id: issue.id,
    identifier: issue.identifier ?? null,
    title: issue.title ?? null,
    description: issue.description ?? null,
    priority: issue.priority ?? null,
    completedAt: issue.completedAt ?? null,
    createdAt: issue.createdAt ?? null,
    updatedAt: issue.updatedAt ?? null,
    dueDate: issue.dueDate ?? null,
    archivedAt: issue.archivedAt ?? null,
    state: issue.state === undefined ? null : { name: issue.state.name ?? null },
    team: issue.team === undefined ? null : { id: issue.team.id, name: issue.team.name ?? null },
    project: issue.project === undefined ? null : { id: issue.project.id, name: issue.project.name ?? null },
    assignee: issue.assignee === undefined ? null : { name: issue.assignee.name ?? null },
    comments: { nodes: (issue.comments ?? []).map(commentNodeOf) },
  });

  /** Which collection a query template names, by the substring only that template can contain. */
  const collectionOf = (query: string): "teams" | "projects" | "users" | "issues" | undefined => {
    if (query.includes("teams(")) return "teams";
    if (query.includes("projects(")) return "projects";
    if (query.includes("users(")) return "users";
    if (query.includes("issues(")) return "issues";
    return undefined;
  };

  /**
   * One collection's page, already rendered to wire nodes — one branch per collection so each calls
   * `pageOf` on its own array and maps it with the matching `nodeOf`, rather than looking either up
   * through a shared table that would need a cast to paper over the mismatch between them.
   */
  const pageBodyOf = (collection: "teams" | "projects" | "users" | "issues", query: string): PageResult<unknown> => {
    switch (collection) {
      case "teams": {
        const page = pageOf(teams, query);
        return { ...page, nodes: page.nodes.map(teamNodeOf) };
      }
      case "projects": {
        const page = pageOf(projects, query);
        return { ...page, nodes: page.nodes.map(projectNodeOf) };
      }
      case "users": {
        const page = pageOf(users, query);
        return { ...page, nodes: page.nodes.map(userNodeOf) };
      }
      case "issues": {
        const page = pageOf(issues, query);
        return { ...page, nodes: page.nodes.map(issueNodeOf) };
      }
    }
  };

  /** What this fake answers a query it does not implement — its own GraphQL parse-error shape. */
  const handle = (query: string): { status: number; body: unknown } => {
    if (query.includes("viewer")) {
      return { status: 200, body: { data: { viewer: { id: state.viewerId } } } };
    }

    const collection = collectionOf(query);
    if (collection === undefined) {
      throw new UnsupportedRequest(`no field in ${JSON.stringify(query.slice(0, 80))} matches a query this fake implements`);
    }

    const page = pageBodyOf(collection, query);
    if (page.staleCursor) return { status: 400, body: LINEAR_STALE_CURSOR_BODY };

    return {
      status: 200,
      body: { data: { [collection]: { nodes: page.nodes, pageInfo: { hasNextPage: page.hasNextPage, endCursor: page.endCursor } } } },
    };
  };

  const respond = (
    query: string,
    authorization: string | undefined,
  ): { status: number; body: unknown; headers?: Record<string, string> } => {
    requests.push({ authorization, query });

    if (!/^Bearer\s+.+$/i.test(authorization ?? "")) {
      return { status: 401, body: LINEAR_AUTH_ERROR_BODY };
    }

    const queued = failures.findIndex(
      (failure) => failure.whenQueryContains === undefined || query.includes(failure.whenQueryContains),
    );
    if (queued >= 0) {
      const failure = failures.splice(queued, 1)[0] as FakeLinearFailure;
      return { status: failure.status, body: failure.body, headers: failure.headers };
    }

    try {
      return handle(query);
    } catch (error) {
      if (error instanceof UnsupportedRequest) {
        // Not one of the four collections and not a viewer query — Linear's own GraphQL validation
        // error, which is what an unrecognised operation actually earns, rather than a silent empty
        // answer.
        return {
          status: 400,
          body: { errors: [{ message: "Cannot query field on type Query.", extensions: { code: "GRAPHQL_VALIDATION_FAILED" } }] },
        };
      }
      throw error;
    }
  };

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const query = String((JSON.parse(raw || "{}") as { query?: unknown }).query ?? "");
      const answer = respond(query, request.headers.authorization);
      response
        .writeHead(answer.status, { "content-type": "application/json", ...(answer.headers ?? {}) })
        .end(JSON.stringify(answer.body));
    });
  });
  const listener = await listenOnEphemeralPort(server, "the fake Linear API");

  return {
    origin: listener.url,
    host: `127.0.0.1:${listener.port}`,
    requests,

    get pageSize() {
      return state.pageSize;
    },
    set pageSize(value: number) {
      state.pageSize = value;
    },
    get viewerId() {
      return state.viewerId;
    },
    set viewerId(value: string) {
      state.viewerId = value;
    },

    addTeam(team: FakeLinearTeam): void {
      teams.push(team);
    },
    addProject(project: FakeLinearProject): void {
      projects.push(project);
    },
    addUser(user: FakeLinearUser): void {
      users.push(user);
    },
    addIssue(issue: FakeLinearIssue): void {
      issues.push(issue);
    },

    failNext(failure: FakeLinearFailure): void {
      failures.push(failure);
    },
    close: (): Promise<void> =>
      new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}

/** What this fake answers a query it does not implement — Linear's own GraphQL parse error, served loudly. */
class UnsupportedRequest extends Error {
  constructor(message: string) {
    super(`fake-linear: ${message}`);
    this.name = "UnsupportedRequest";
  }
}

// ── The fixtures, shaped rather than captured [see the header for provenance] ──────────────────────

/**
 * ⚠⚠ **The refusal, in Linear's own documented GraphQL error envelope.**
 *
 * Linear's API does not answer an authentication failure as an ordinary `200`-shaped GraphQL
 * document — like every other documented failure it answers with a non-2xx status and an
 * `errors[]` array carrying `extensions.code`. `AUTHENTICATION_ERROR` is the code Linear's own docs
 * and error catalogue name for a missing or invalid token; the surrounding fields (`type`,
 * `userPresentableMessage`) are this file's best transcription of Linear's published error shape,
 * not a captured body.
 */
export const LINEAR_AUTH_ERROR_BODY = {
  errors: [
    {
      message: "Authentication required, not authenticated",
      extensions: {
        code: "AUTHENTICATION_ERROR",
        type: "authentication_error",
        userError: true,
        userPresentableMessage: "You need to be logged in to perform this action.",
      },
    },
  ],
};

/**
 * ⚠⚠ **The throttle, in the shape the fork's own `_is_graphql_rate_limited` and
 * `_parse_reset_header` read** [`platform/sources/linear.py`].
 *
 * Linear answers a rate-limited GraphQL call with HTTP `400` — not `429` — and an `errors[]` entry
 * whose `extensions.code` is `RATELIMITED`, exactly what `_is_graphql_rate_limited` checks for before
 * `raise_for_status` ever runs. Rate-limit headers travel alongside it either way, and
 * `X-RateLimit-Requests-Reset` is the one the fork actually reads (epoch milliseconds).
 */
export const LINEAR_RATE_LIMIT_BODY = {
  errors: [
    {
      message: "You have been rate limited, please try again later.",
      extensions: { code: "RATELIMITED", type: "ratelimited_error", userError: true },
    },
  ],
};

/** The headers Linear's documented rate limiting sends beside {@link LINEAR_RATE_LIMIT_BODY}. */
export const LINEAR_RATE_LIMIT_HEADERS = {
  "x-ratelimit-requests-limit": "1500",
  "x-ratelimit-requests-remaining": "0",
  "x-ratelimit-requests-reset": String(Date.UTC(2026, 8, 8, 12, 0, 0)),
};

/**
 * ⚠⚠ **The stale-cursor body, and the one fixture in this file with no public specification at
 * all.** Linear's docs say an `after` cursor is opaque and to be treated as such; they do not say
 * what an unrecognised one produces. `extensions.code` here is **invented outright**, shaped only to
 * match the same envelope as {@link LINEAR_AUTH_ERROR_BODY} and {@link LINEAR_RATE_LIMIT_BODY} — see
 * the header's note on what this stands in for and why.
 */
export const LINEAR_STALE_CURSOR_BODY = {
  errors: [
    {
      message: "Cannot use an expired or unrecognised pagination cursor.",
      extensions: { code: "INVALID_CURSOR", type: "invalid_input_error", userError: true },
    },
  ],
};
