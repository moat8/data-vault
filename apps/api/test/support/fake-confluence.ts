import { createServer } from "node:http";
import { listenOnEphemeralPort } from "./ephemeral-server.js";

/**
 * Synthetic Confluence Cloud behind Atlassian's gateway, in the shapes of the REST v2 OpenAPI (2.0.0):
 * `accessible-resources`, `/me`, one site with spaces, current pages and blog posts cursor-listed without
 * bodies, and each one whole with an ADF body. Not evidence of a live grant.
 */
export const CONFLUENCE_TEST_CLOUD = "11111111-2222-4333-8444-555555555555";
export const CONFLUENCE_TEST_ACCOUNT = "712020:3f3c1a2b-0000-4000-8000-1234567890ab";
export const CONFLUENCE_TEST_ACCESS_TOKEN = "synthetic-confluence-access";
const SPACE = { id: "98305", key: "ENG", name: "Engineering" };

export interface FakeConfluenceContent {
  readonly kind: "page" | "blogpost";
  readonly id: string;
  readonly title: string;
  readonly version: number;
  readonly text: string;
}

export async function startFakeConfluence() {
  const calls: { readonly url: URL }[] = [];
  let contents: readonly FakeConfluenceContent[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url!, "http://localhost");
    calls.push({ url });
    const json = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (request.headers.authorization !== `Bearer ${CONFLUENCE_TEST_ACCESS_TOKEN}`) return json(401, { code: 401, message: "Unauthorized" });
    if (url.pathname === "/oauth/token/accessible-resources") {
      return json(200, [{ id: CONFLUENCE_TEST_CLOUD, name: "acme", url: "https://acme.atlassian.net", scopes: ["read:page:confluence", "read:space:confluence"] }]);
    }
    if (url.pathname === "/me") return json(200, { account_id: CONFLUENCE_TEST_ACCOUNT, name: "Amelia Hart" });
    const prefix = `/ex/confluence/${CONFLUENCE_TEST_CLOUD}/wiki/api/v2`;
    if (!url.pathname.startsWith(prefix)) return json(404, { errors: [] });
    const path = url.pathname.slice(prefix.length);
    if (path === "/spaces") return json(200, { results: [SPACE], _links: {} });
    if (path === `/spaces/${SPACE.id}`) return json(200, SPACE);
    const list = /^\/spaces\/98305\/(pages|blogposts)$/.exec(path);
    if (list) {
      const kind = list[1] === "pages" ? "page" : "blogpost";
      return json(200, { results: contents.filter((one) => one.kind === kind).map((one) => ({ id: one.id, title: one.title, parentId: null, version: { number: one.version } })), _links: {} });
    }
    const single = /^\/(pages|blogposts)\/(\d+)$/.exec(path);
    const found = single && contents.find((one) => one.id === single[2] && one.kind === (single[1] === "pages" ? "page" : "blogpost"));
    if (found) {
      const adf = { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: found.text }] }] };
      return json(200, {
        id: found.id, status: "current", title: found.title, spaceId: SPACE.id, parentId: null, createdAt: "2026-10-01T09:00:00.000Z",
        version: { number: found.version, createdAt: `2026-11-0${Math.min(found.version, 9)}T10:00:00.000Z` },
        body: { atlas_doc_format: { value: JSON.stringify(adf), representation: "atlas_doc_format" } },
        _links: { webui: `/spaces/ENG/${single![1]}/${found.id}` },
      });
    }
    return json(404, { errors: [{ status: 404, title: "Not Found" }] });
  });
  const { url: origin } = await listenOnEphemeralPort(server, "fake Confluence");
  return {
    origin, calls,
    setContents: (next: readonly FakeConfluenceContent[]) => { contents = next; },
    close: async () => { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); },
  };
}
