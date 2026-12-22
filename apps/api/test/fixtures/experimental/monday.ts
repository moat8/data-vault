import type { RouteMap } from "../../support/fake-vendored-provider.js";
import type { ExperimentalFixture } from "./index.js";

/**
 * **monday, from its docs, with invented content** [developer.monday.com/api-reference/docs:
 * `boards`, `groups`, `columns`, `items`, `subitems`, `updates`].
 *
 * One GraphQL route serves everything the fork asks, picked by the query's own shape — the account
 * lookup (which also answers the fork's own account-slug lookup, a subset of the same fields), then
 * per board: its listing, its groups, its columns, its items, and per item its subitems and updates,
 * and finally the board-level updates [`monday.py`'s own call order].
 *
 * ⚠ What the docs could not tell us:
 * - **The body of a refused token.** The docs describe a GraphQL `errors` array for a bad query, not
 *   a dead token; this fixture answers an HTTP `401` with an empty body, which is what an expired
 *   OAuth grant returns at the gateway rather than inside a GraphQL response.
 * - **Whether `items_page` ever needs a `cursor`.** The fork asks for 500 without one; this fixture's
 *   one board fits on the first page.
 */

const ACCOUNT = { id: "acct7000001", name: "Acme Works", slug: "acme-works" };
const ME = { id: "monUsr1", name: "Nora Newton" };

const BOARD = {
  id: 30000001,
  name: "Product Roadmap",
  type: "board",
  state: "active",
  workspace_id: 500001,
  updated_at: "2025-09-01T10:00:00Z",
  owners: [{ id: ME.id, name: ME.name }],
  groups: [{ id: "grp1", title: "Backlog" }],
  columns: [{ id: "col1", title: "Status", type: "status" }],
};

const GROUP = { id: "grp1", title: "Backlog", color: "grey", archived: false };
const COLUMN = { id: "col1", title: "Status", type: "status" };

const ITEM = {
  id: 40000001,
  name: "Design the landing page",
  group: { id: "grp1" },
  state: "active",
  creator: { id: ME.id, name: ME.name },
  created_at: "2025-09-02T09:00:00Z",
  updated_at: "2025-09-03T09:00:00Z",
  column_values: [{ id: "col1", text: "Working on it", value: "{}" }],
};

const SUBITEM = {
  id: 50000001,
  name: "Draft copy",
  board: { id: BOARD.id },
  group: { id: "grp1" },
  state: "active",
  creator: { id: ME.id, name: ME.name },
  created_at: "2025-09-02T10:00:00Z",
  updated_at: "2025-09-02T11:00:00Z",
  column_values: [],
};

const ITEM_UPDATE = {
  id: 60000001,
  body: "Added the hero image draft for review.",
  created_at: "2025-09-03T12:00:00Z",
  creator: { id: ME.id },
  assets: [],
};

const BOARD_UPDATE = {
  id: 60000002,
  body: "Kickoff notes posted for the whole team.",
  created_at: "2025-09-01T09:30:00Z",
  creator: { id: ME.id },
  assets: [],
};

const json = (data: unknown): { readonly body: string } => ({ body: JSON.stringify({ data }) });

/** The provider's one GraphQL route, over a given items page — `oneRemoved` empties it. */
const over = (items: readonly (typeof ITEM)[]): RouteMap => ({
  "POST /v2": (request) => {
    const { query, variables } = JSON.parse(request.body) as { query: string; variables?: { boardIds?: unknown; itemIds?: unknown } };
    // Answers both the fork's own `{ me { account { slug } } }` lookup and this plugin's own
    // `{ me { id name account { id name slug } } }` identity call: a superset of either's fields.
    if (query.includes("slug")) return json({ me: { id: ME.id, name: ME.name, account: ACCOUNT } });
    if (query.includes("boards (limit: 100)")) return json({ boards: [BOARD] });
    const boardIds = variables?.boardIds as readonly string[] | undefined;
    const itemIds = variables?.itemIds as readonly string[] | undefined;
    if (itemIds && query.includes("subitems")) return json({ items: [{ subitems: [SUBITEM] }] });
    if (itemIds && query.includes("updates")) return json({ items: [{ updates: [ITEM_UPDATE] }] });
    if (boardIds && query.includes("updates")) return json({ boards: [{ updates: [BOARD_UPDATE] }] });
    if (boardIds && query.includes("items_page")) return json({ boards: [{ items_page: { items } }] });
    if (boardIds && query.includes("archived")) return json({ boards: [{ groups: [GROUP] }] });
    if (boardIds && query.includes("columns")) return json({ boards: [{ columns: [COLUMN] }] });
    return { body: JSON.stringify({ errors: [{ message: `no fixture route for this query: ${query}` }] }) };
  },
});

const previewOf = (body: string): string => (body.length > 50 ? `${body.slice(0, 50)}...` : body);

const ACCOUNT_SEGMENT = `monday 1__${ACCOUNT.id}`;

export const MONDAY_FIXTURE: ExperimentalFixture = {
  routes: over([ITEM]),
  unauthorized: { status: 401, body: "" },
  account: { account: ACCOUNT.id, credentialOwner: null, accountName: ACCOUNT.name },
  files: [
    { path: `monday/${ACCOUNT_SEGMENT}/board/${BOARD.name}__${BOARD.id}.md`, body: BOARD.name },
    { path: `monday/${ACCOUNT_SEGMENT}/group/${GROUP.title}__${BOARD.id}-${GROUP.id}.md`, body: GROUP.title },
    { path: `monday/${ACCOUNT_SEGMENT}/column/${COLUMN.title}__${BOARD.id}-${COLUMN.id}.md`, body: COLUMN.title },
    { path: `monday/${ACCOUNT_SEGMENT}/item/${ITEM.name}__${ITEM.id}.md`, body: ITEM.name },
    { path: `monday/${ACCOUNT_SEGMENT}/subitem/${SUBITEM.name}__${SUBITEM.id}.md`, body: SUBITEM.name },
    { path: `monday/${ACCOUNT_SEGMENT}/update/${previewOf(ITEM_UPDATE.body)}__${ITEM_UPDATE.id}.md`, body: ITEM_UPDATE.body },
    { path: `monday/${ACCOUNT_SEGMENT}/update/${previewOf(BOARD_UPDATE.body)}__${BOARD_UPDATE.id}.md`, body: BOARD_UPDATE.body },
  ],
  oneRemoved: {
    routes: over([]),
    path: `monday/${ACCOUNT_SEGMENT}/item/${ITEM.name}__${ITEM.id}.md`,
  },
};
