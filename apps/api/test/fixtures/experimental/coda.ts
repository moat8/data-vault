import type { RouteMap } from "../../support/fake-vendored-provider.js";
import type { ExperimentalFixture } from "./index.js";

/**
 * **Coda, from its docs, with invented content** [docs.superhuman.com/developers/apis/v1:
 * `whoami`, `listDocs`, `listPages`, `getPageContent`, `listTables`].
 *
 * ⚠ What the docs could not tell us:
 * - **The HTTP status of a refused token.** The fork's own `raise_for_status` reads it as a plain
 *   status line, and `401` is the fixture's assumption.
 * - **Whether any listing pages past one call** with `nextPageToken`; one doc and one page fit the
 *   fork's single page of each here.
 *
 * The doc has no table: `coda`'s lane is `{4, 40}`, the tightest of the
 * nineteen, but the shared suite's budget clock now moves when a read waits on it, so the
 * fixture is shaped by the fork's own calls rather than by the test harness — a table would cost two
 * more calls (its own detail fetch and its rows) for no more coverage than the doc and page already
 * give: one record-shaped kind (`doc`) and one prose kind (`page`).
 */

const WHOAMI = { loginId: "login-ada", name: "Ada Lovelace" };

const DOC_ID = "doc-genesis";
const PAGE_ID = "page-welcome";

const DOC = {
  id: DOC_ID,
  name: "Genesis",
  owner: "ada@example.com",
  ownerName: "Ada Lovelace",
  createdAt: "2025-08-01T00:00:00.000Z",
  updatedAt: "2025-09-01T00:00:00.000Z",
  browserLink: `https://coda.io/d/Genesis_d${DOC_ID}`,
};
const PAGE = {
  id: PAGE_ID,
  name: "Welcome",
  subtitle: null,
  contentType: "canvas",
  createdAt: "2025-08-02T00:00:00.000Z",
  updatedAt: "2025-09-01T00:00:00.000Z",
  browserLink: `https://coda.io/d/Genesis_d${DOC_ID}/Welcome_su${PAGE_ID}`,
  isHidden: false,
  isEffectivelyHidden: false,
};
const PAGE_CONTENT = { items: [{ itemContent: { content: "Welcome to the Genesis doc." } }] };

function over(includePage: boolean): RouteMap {
  return {
    "GET /apis/v1/docs": () => ({ body: JSON.stringify({ items: [DOC] }) }),
    [`GET /apis/v1/docs/${DOC_ID}/pages`]: () => ({ body: JSON.stringify({ items: includePage ? [PAGE] : [] }) }),
    [`GET /apis/v1/docs/${DOC_ID}/pages/${PAGE_ID}/content`]: () => ({ body: JSON.stringify(PAGE_CONTENT) }),
    [`GET /apis/v1/docs/${DOC_ID}/tables`]: () => ({ body: JSON.stringify({ items: [] }) }),
  };
}

const FILES = [
  { path: `coda/Coda 1__login-ada/page/Welcome__${PAGE_ID}.md`, body: "Welcome to the Genesis doc." },
  { path: `coda/Coda 1__login-ada/doc/Genesis__${DOC_ID}.md`, body: "Ada Lovelace" },
];

export const CODA_FIXTURE: ExperimentalFixture = {
  routes: { "GET /apis/v1/whoami": () => ({ body: JSON.stringify(WHOAMI) }), ...over(true) },
  unauthorized: { status: 401, body: JSON.stringify({ statusCode: 401, statusMessage: "Unauthorized", message: "Invalid token" }) },
  account: { account: WHOAMI.loginId, credentialOwner: null, accountName: WHOAMI.name },
  files: FILES,
  // The page, deleted at the provider.
  oneRemoved: {
    routes: { "GET /apis/v1/whoami": () => ({ body: JSON.stringify(WHOAMI) }), ...over(false) },
    path: FILES[0]!.path,
  },
};
