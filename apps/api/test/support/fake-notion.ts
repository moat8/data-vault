import { randomBytes, randomUUID } from "node:crypto";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { listenOnEphemeralPort } from "./ephemeral-server.js";
import { clientFrom } from "./oauth-client-auth.js";

/**
 * **Notion, in memory: its OAuth server and the REST calls the fork's `NotionSource` makes**. Built as
 * `fake-atlassian.ts` is, one loopback server standing in for `api.notion.com`.
 *
 * ## Provenance
 *
 * Shaped from Notion's public API reference at `Notion-Version: 2022-06-28` (the version the fork
 * sends), from the calls the fork makes (`platform/sources/notion.py`) and from what RnD's stage
 * showed: unsupported-block `400`s, child databases not
 * accessible (`400`), a block `404`, `start_cursor` invalid on a long walk. Every page, database,
 * block, person and id is invented.
 *
 * - **`/v1/oauth/authorize`** — a consent clicked through: a code bound to client and redirect URI.
 * - **`/v1/oauth/token`** — ⚠ the client **only** as HTTP Basic; a form-borne client is
 *   `401 invalid_client`. Answers `access_token`, `token_type`, `bot_id`, `workspace_id`,
 *   `workspace_name`, `workspace_icon`, `owner.user`, `duplicated_template_id` and a `refresh_token`,
 *   and **no `expires_in`**.
 * - **`POST /v1/search`** (pages or databases, `start_cursor` in the body), **`GET /v1/pages/{id}`**,
 *   **`GET /v1/blocks/{id}/children`** (nested through `has_children`, `start_cursor` in the query),
 *   **`GET /v1/databases/{id}`**, **`POST /v1/databases/{id}/query`**. Every call must carry a live
 *   bearer and a `Notion-Version`.
 * - **Failures** are queued per request with `answer`; the stage's shapes are the `NOTION_*` answers
 *   below, and `notionThrottle` is a `429` with `Retry-After`.
 *
 * ## What it cannot prove
 *
 * - Anything about the real Notion: bodies are shaped from the docs and RnD's log lines, not captured.
 * - Rate limits: the per-connection 180/min and the per-workspace limit shared with other
 *   integrations. Nothing here meters; a `429` comes only when a test queues one.
 * - `2025-09-03` behaviour: data sources, and exactly which calls a multi-source database refuses on
 *   `2022-06-28`. Which pages the person shares, a workspace-owned grant, the refresh token's use.
 * - Search's ranking and eventual consistency, rich text beyond plain runs, and block types beyond
 *   the ones a test builds.
 * - A block's `has_children` is whether blocks were appended under its id. Whether Notion reports it
 *   `true` for a `child_page` with content (the fork would then inline the sub-page) is not known here.
 */

/** A block, and its children when it has any. `id` is also the id a `child_page`/`child_database` names. */
export interface FakeNotionBlock {
  readonly id: string;
  /** Notion's block type: `paragraph`, `heading_1`, `bulleted_list_item`, `toggle`, `unsupported`, `child_page`, … */
  readonly type: string;
  /** The block's rich text, one plain run; or a `child_page`/`child_database` title. */
  readonly text?: string;
  readonly children?: readonly FakeNotionBlock[];
}

export interface FakeNotionPage {
  readonly id: string;
  readonly title: string;
  /** `undefined` is the workspace. */
  readonly parent?: { readonly pageId: string } | { readonly databaseId: string };
  readonly lastEdited: string;
  /** A database row's values, as Notion's page `properties` object, beside `title`. */
  readonly properties?: Readonly<Record<string, unknown>>;
  readonly blocks?: readonly FakeNotionBlock[];
}

export interface FakeNotionDatabase {
  readonly id: string;
  readonly title: string;
  readonly parent?: { readonly pageId: string };
  readonly lastEdited: string;
  /** The schema beside the title property, as Notion's database `properties` object. */
  readonly properties?: Readonly<Record<string, unknown>>;
}

/** One request this fake answered. */
export interface FakeNotionRequest {
  readonly method: string;
  readonly pathname: string;
  readonly query: Readonly<Record<string, string>>;
  readonly body: string;
  readonly authorization: string | undefined;
  readonly notionVersion: string | undefined;
  readonly search: string;
  status: number;
}

/** A canned answer: served instead of the route, `times` times (default once). */
export interface FakeNotionAnswer {
  /** A reset after the fake accepted the request models lost transport/result after effect. */
  readonly disconnect?: boolean;
  /** Raw bytes for malformed-response boundary checks. */
  readonly rawBody?: string;
  /** Hold a fake response for attachment-race scenarios. */
  readonly beforeReply?: () => Promise<void>;
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly times?: number;
}

export interface FakeNotionOptions {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  /** `owner.user.id` on the token response. */
  readonly userId: string;
}

export interface FakeNotion {
  readonly origin: string;
  readonly host: string;
  readonly tokenEndpoint: string;
  readonly requests: FakeNotionRequest[];
  /** Results per page of search, a query and a block's children. The fork asks for 100. */
  pageSize: number;
  /** `owner.user.id` on the next token response — another member's consent. Reset restores it. */
  userId: string;
  workspaceId: string;
  /**
   * `workspace_name` on the next token response — a rename at the provider, read again on reconnect. `null` is Notion's own answer for a workspace with no
   * name — the field is nullable in its API. Reset restores it.
   */
  workspaceName: string | null;

  /** A live bearer token, as a completed consent leaves one. */
  grant(): string;
  addPage(page: FakeNotionPage): void;
  addDatabase(database: FakeNotionDatabase): void;
  /** Appends blocks under a page or a block. */
  appendBlocks(parentId: string, blocks: readonly FakeNotionBlock[]): void;
  /** The integration no longer sees the page: search omits it, a retrieve is `404`. */
  unshare(id: string): void;
  /** Serves `answer` for requests `match` accepts, before the route and before the bearer check. */
  answer(match: (request: FakeNotionRequest) => boolean, answer: FakeNotionAnswer): void;
  /** Forgets the corpus, the requests and the queued answers. Live tokens stay live. */
  reset(): void;
  close(): Promise<void>;
}

const notionError = (status: number, code: string, message: string, times?: number): FakeNotionAnswer => ({
  status,
  body: { object: "error", status, code, message },
  ...(times === undefined ? {} : { times }),
});

/** A block type the API has no shape for: its children answer this [stage: 4 258 per read]. */
export const NOTION_UNSUPPORTED_BLOCK = notionError(
  400,
  "validation_error",
  "Block type external_object_instance_page is not supported via the API.",
);

/** A linked child database whose source is not shared with the integration [stage: ~1 195 per read]. */
export const NOTION_LINKED_DATABASE = notionError(
  400,
  "validation_error",
  "Database with ID 5f1e0000-0000-4000-8000-00000000dead does not contain any data sources accessible by this API bot.",
);

/** A block that went away between the listing and its children. */
export const NOTION_BLOCK_GONE = notionError(
  404,
  "object_not_found",
  "Could not find block. Make sure the relevant pages and databases are shared with your integration.",
);

/** A database with more than one data source, read on `2022-06-28` — on every read, so `times` is large. */
export const NOTION_MULTI_SOURCE_DATABASE = notionError(
  400,
  "validation_error",
  "Databases with multiple data sources are not supported in this API version.",
  1_000,
);

/** A continuation cursor Notion no longer honours, on a long walk [stage: twice in five days]. */
export const NOTION_CURSOR_INVALID = notionError(400, "validation_error", "The start_cursor provided is invalid.");

/** Notion's throttle: a `429` naming its wait. */
export function notionThrottle(retryAfterSeconds: number): FakeNotionAnswer {
  return {
    status: 429,
    headers: { "retry-after": String(retryAfterSeconds) },
    body: { object: "error", status: 429, code: "rate_limited", message: "You have been rate limited." },
  };
}

const richText = (text: string): unknown[] =>
  text === ""
    ? []
    : [
        {
          type: "text",
          text: { content: text, link: null },
          annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: "default" },
          plain_text: text,
          href: null,
        },
      ];

const compact = (id: string): string => id.replaceAll("-", "");

export async function startFakeNotion(options: FakeNotionOptions): Promise<FakeNotion> {
  let pages = new Map<string, FakeNotionPage>();
  let databases = new Map<string, FakeNotionDatabase>();
  /** Children by parent id — a page's top-level blocks, or a block's. */
  let children = new Map<string, FakeNotionBlock[]>();
  let unshared = new Set<string>();
  const liveTokens = new Set<string>();
  const codes = new Map<string, { readonly clientId: string; readonly redirectUri: string }>();
  const requests: FakeNotionRequest[] = [];
  const answers: { match: (request: FakeNotionRequest) => boolean; answer: FakeNotionAnswer; left: number }[] = [];
  const state: { pageSize: number; userId: string; workspaceId: string; workspaceName: string | null } = {
    pageSize: 100,
    userId: options.userId,
    workspaceId: options.workspaceId,
    workspaceName: options.workspaceName,
  };

  const send = (response: ServerResponse, record: FakeNotionRequest, status: number, body: unknown, headers = {}): void => {
    record.status = status;
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(body === undefined ? "" : JSON.stringify(body));
  };

  const visible = (id: string): boolean => !unshared.has(id);

  const parentOf = (parent: FakeNotionPage["parent"]): unknown =>
    parent === undefined
      ? { type: "workspace", workspace: true }
      : "pageId" in parent
        ? { type: "page_id", page_id: parent.pageId }
        : { type: "database_id", database_id: parent.databaseId };

  const pageObject = (page: FakeNotionPage): unknown => ({
    object: "page",
    id: page.id,
    created_time: page.lastEdited,
    last_edited_time: page.lastEdited,
    archived: false,
    in_trash: false,
    icon: null,
    cover: null,
    parent: parentOf(page.parent),
    url: `https://www.notion.so/${compact(page.id)}`,
    properties: { ...page.properties, Name: { id: "title", type: "title", title: richText(page.title) } },
  });

  const databaseObject = (database: FakeNotionDatabase): unknown => ({
    object: "database",
    id: database.id,
    created_time: database.lastEdited,
    last_edited_time: database.lastEdited,
    archived: false,
    in_trash: false,
    is_inline: database.parent !== undefined,
    icon: null,
    cover: null,
    title: richText(database.title),
    description: [],
    parent: parentOf(database.parent),
    url: `https://www.notion.so/${compact(database.id)}`,
    properties: { Name: { id: "title", name: "Name", type: "title", title: {} }, ...database.properties },
  });

  const blockObject = (block: FakeNotionBlock): unknown => ({
    object: "block",
    id: block.id,
    type: block.type,
    // ⚠ Real Notion always answers `false` here for a `child_page`/`child_database` block, whatever
    // the page or database it points at holds: their content is a *separate* call keyed by this same
    // id, never nested children of this listing. Without this the fork's
    // generic block-content walk (`_process_blocks`, `has_children` → recurse) would inline a
    // sub-page's own blocks into its parent's rendering — which contradicts §10's *"a sub-page arrives
    // as its own Entity"* and is not what this id is for.
    has_children: block.type === "child_page" || block.type === "child_database" ? false : (children.get(block.id)?.length ?? 0) > 0,
    archived: false,
    in_trash: false,
    [block.type]:
      block.type === "child_page" || block.type === "child_database"
        ? { title: block.text ?? "" }
        : { rich_text: richText(block.text ?? ""), color: "default" },
  });

  /** One page of `all`, from an opaque cursor `cursor-<offset>`. */
  const paged = (all: readonly unknown[], cursor: string | undefined, askedSize: unknown): unknown => {
    const from = cursor === undefined ? 0 : Number(cursor.replace(/^cursor-/, ""));
    const size = Math.min(typeof askedSize === "number" ? askedSize : Number(askedSize ?? 100) || 100, state.pageSize);
    const next = from + size;
    return {
      object: "list",
      results: all.slice(from, next),
      has_more: next < all.length,
      next_cursor: next < all.length ? `cursor-${next}` : null,
    };
  };

  const route = (record: FakeNotionRequest, response: ServerResponse): void => {
    const { method, pathname, query } = record;
    const notFound = (object: string): void =>
      send(response, record, 404, {
        object: "error",
        status: 404,
        code: "object_not_found",
        message: `Could not find ${object}. Make sure the relevant pages and databases are shared with your integration.`,
      });

    if (method === "GET" && pathname === "/v1/users/me") {
      send(response, record, 200, { object: "user", id: options.userId, type: "bot" });
      return;
    }

    if (method === "POST" && pathname === "/v1/search") {
      const body = JSON.parse(record.body || "{}") as { filter?: { value?: string }; start_cursor?: string; page_size?: number };
      const all =
        body.filter?.value === "data_source"
          ? [...databases.values()].filter((one) => visible(one.id)).map((one) => ({
              ...(databaseObject(one) as Record<string, unknown>),
              object: "data_source",
              parent: { type: "database_id", database_id: one.id },
            }))
          : body.filter?.value === "database"
            ? [...databases.values()].filter((one) => visible(one.id)).map(databaseObject)
            : [...pages.values()].filter((one) => visible(one.id)).map(pageObject);
      send(response, record, 200, paged(all, body.start_cursor, body.page_size));
      return;
    }

    if (method === "POST" && pathname === "/v1/pages") {
      const body = JSON.parse(record.body) as {parent: {page_id?: string}; properties?: Record<string, unknown>; children?: {type: string}[]};
      const parent = body.parent.page_id;
      if (!parent || !pages.has(parent) || !visible(parent)) return notFound("parent");
      const created: FakeNotionPage = {id: randomUUID(), title: "", lastEdited: "2026-11-05T00:00:00Z", parent: {pageId: parent}, properties: body.properties};
      pages.set(created.id, created);
      addChildren(created.id, (body.children ?? []).map(block => ({id: randomUUID(), type: block.type})));
      send(response, record, 200, pageObject(created));
      return;
    }

    const append = /^\/v1\/blocks\/([^/]+)\/children$/.exec(pathname);
    if (method === "PATCH" && append) {
      const parent = append[1]!;
      if (!visible(parent) || (!pages.has(parent) && ![...children.values()].some(list => list.some(block => block.id === parent)))) return notFound("parent");
      const body = JSON.parse(record.body) as {children: {type: string}[]; position?: {type: string; after_block?: {id: string}}};
      const existing = children.get(parent) ?? [];
      const at = body.position?.type === "start" ? 0 : body.position?.type === "after_block" ? existing.findIndex(block => block.id === body.position?.after_block?.id) + 1 : existing.length;
      if (body.position?.type === "after_block" && at === 0) return notFound("position");
      const created = body.children.map(block => ({id: randomUUID(), type: block.type}));
      children.set(parent, [...existing.slice(0, at), ...created, ...existing.slice(at)]);
      send(response, record, 200, {object: "list", type: "block", results: created.map(blockObject), has_more: false, next_cursor: null});
      return;
    }

    const page = /^\/v1\/pages\/([^/]+)$/.exec(pathname);
    if (method === "GET" && page !== null) {
      const found = pages.get(page[1] as string);
      if (found === undefined || !visible(found.id)) return notFound("page");
      send(response, record, 200, pageObject(found));
      return;
    }

    const blocks = /^\/v1\/blocks\/([^/]+)\/children$/.exec(pathname);
    if (method === "GET" && blocks !== null) {
      const id = blocks[1] as string;
      if (!visible(id) || (pages.has(id) === false && ![...children.values()].some((list) => list.some((one) => one.id === id)))) {
        return notFound("block");
      }
      send(response, record, 200, {...paged((children.get(id) ?? []).map(blockObject), query.start_cursor, query.page_size) as object, type: "block"});
      return;
    }

    const database = /^\/v1\/databases\/([^/]+)(\/query)?$/.exec(pathname);
    if (database !== null) {
      const found = databases.get(database[1] as string);
      if (found === undefined || !visible(found.id)) return notFound("database");
      if (method === "GET" && database[2] === undefined) {
        send(response, record, 200, databaseObject(found));
        return;
      }
      if (method === "POST" && database[2] === "/query") {
        const body = JSON.parse(record.body || "{}") as { start_cursor?: string; page_size?: number };
        const rows = [...pages.values()].filter(
          (one) => visible(one.id) && one.parent !== undefined && "databaseId" in one.parent && one.parent.databaseId === found.id,
        );
        send(response, record, 200, paged(rows.map(pageObject), body.start_cursor, body.page_size));
        return;
      }
    }

    send(response, record, 400, { object: "error", status: 400, code: "invalid_request_url", message: "Invalid request URL." });
  };

  const handle = async (request: IncomingMessage, response: ServerResponse, body: string): Promise<void> => {
    const url = new URL(request.url ?? "/", "http://fake-notion");
    const record: FakeNotionRequest = {
      method: request.method ?? "GET",
      pathname: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body,
      authorization: request.headers.authorization,
      notionVersion: request.headers["notion-version"] as string | undefined,
      search: url.search,
      status: 0,
    };
    requests.push(record);

    if (record.method === "GET" && record.pathname === "/v1/oauth/authorize") {
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      const clientId = url.searchParams.get("client_id") ?? "";
      if (url.searchParams.get("response_type") !== "code" || redirectUri === "" || clientId !== options.clientId) {
        send(response, record, 400, undefined);
        return;
      }
      const code = `code-${randomBytes(8).toString("hex")}`;
      codes.set(code, { clientId, redirectUri });
      const back = new URL(redirectUri);
      back.searchParams.set("code", code);
      if (url.searchParams.has("state")) back.searchParams.set("state", url.searchParams.get("state") ?? "");
      send(response, record, 302, undefined, { location: back.toString() });
      return;
    }

    if (record.method === "POST" && record.pathname === "/v1/oauth/token") {
      token(record, response);
      return;
    }

    const queued = answers.find((one) => one.match(record));
    if (queued !== undefined) {
      queued.left -= 1;
      if (queued.left <= 0) answers.splice(answers.indexOf(queued), 1);
      await queued.answer.beforeReply?.();
      if (queued.answer.disconnect) {response.destroy(); return;}
      if (queued.answer.rawBody !== undefined) {
        record.status = queued.answer.status;
        response.writeHead(queued.answer.status, {"content-type": "application/json", ...queued.answer.headers});
        response.end(queued.answer.rawBody);
        return;
      }
      send(response, record, queued.answer.status, queued.answer.body, queued.answer.headers);
      return;
    }

    const bearer = /^Bearer\s+(.+)$/i.exec(record.authorization ?? "")?.[1];
    if (bearer === undefined || !liveTokens.has(bearer)) {
      send(response, record, 401, { object: "error", status: 401, code: "unauthorized", message: "API token is invalid." });
      return;
    }
    if (request.headers["notion-version"] === undefined) {
      send(response, record, 400, { object: "error", status: 400, code: "missing_version", message: "Notion-Version header failed validation." });
      return;
    }
    route(record, response);
  };

  /** The code exchange, the client **only** as Basic. */
  const token = (record: FakeNotionRequest, response: ServerResponse): void => {
    const form = record.body.trim().startsWith("{")
      ? (JSON.parse(record.body) as Record<string, string>)
      : Object.fromEntries(new URLSearchParams(record.body));
    const client = clientFrom(record.authorization, form);
    const viaBasic = /^Basic\s/i.test(record.authorization ?? "");
    if (!viaBasic || client?.clientId !== options.clientId || client.clientSecret !== options.clientSecret) {
      send(response, record, 401, { error: "invalid_client" });
      return;
    }
    const bound = codes.get(form.code ?? "");
    codes.delete(form.code ?? "");
    if (form.grant_type !== "authorization_code" || bound === undefined || bound.redirectUri !== form.redirect_uri) {
      send(response, record, 400, { error: "invalid_grant" });
      return;
    }
    send(response, record, 200, {
      access_token: mint(),
      token_type: "bearer",
      refresh_token: `nrt_${randomBytes(12).toString("hex")}`,
      bot_id: "b0770000-0000-4000-8000-000000000001",
      workspace_id: state.workspaceId,
      workspace_name: state.workspaceName,
      workspace_icon: null,
      owner: { type: "user", user: { object: "user", id: state.userId } },
      duplicated_template_id: null,
      request_id: randomBytes(8).toString("hex"),
    });
  };

  const mint = (): string => {
    const accessToken = `ntn_${randomBytes(12).toString("hex")}`;
    liveTokens.add(accessToken);
    return accessToken;
  };

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => handle(request, response, Buffer.concat(chunks).toString("utf8")));
  });
  const listener = await listenOnEphemeralPort(server, "the fake Notion");

  return {
    origin: listener.url,
    host: `127.0.0.1:${listener.port}`,
    tokenEndpoint: `${listener.url}/v1/oauth/token`,
    requests,
    get pageSize() {
      return state.pageSize;
    },
    set pageSize(value: number) {
      state.pageSize = value;
    },
    get userId() {
      return state.userId;
    },
    set userId(value: string) {
      state.userId = value;
    },
    get workspaceId() {return state.workspaceId;},
    set workspaceId(value: string) {state.workspaceId = value;},
    get workspaceName() {
      return state.workspaceName;
    },
    set workspaceName(value: string | null) {
      state.workspaceName = value;
    },
    grant: mint,
    addPage: (page) => {
      pages.set(page.id, page);
      if (page.blocks !== undefined) addChildren(page.id, page.blocks);
    },
    addDatabase: (database) => {
      databases.set(database.id, database);
    },
    appendBlocks: (parentId, blocks) => addChildren(parentId, blocks),
    unshare: (id) => {
      unshared.add(id);
    },
    answer: (match, answer) => {
      answers.push({ match, answer, left: answer.times ?? 1 });
    },
    reset: () => {
      pages = new Map();
      databases = new Map();
      children = new Map();
      unshared = new Set();
      requests.length = 0;
      answers.length = 0;
      state.pageSize = 100;
      state.userId = options.userId;
      state.workspaceId = options.workspaceId;
      state.workspaceName = options.workspaceName;
    },
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };

  function addChildren(parentId: string, blocks: readonly FakeNotionBlock[]): void {
    children.set(parentId, [...(children.get(parentId) ?? []), ...blocks]);
    for (const block of blocks) if (block.children !== undefined) addChildren(block.id, block.children);
  }
}
