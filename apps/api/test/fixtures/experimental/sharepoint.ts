import type { ExperimentalFixture } from "./index.js";
import type { RouteMap } from "../../support/fake-vendored-provider.js";
import { GRAPH_ME } from "./word.js";
// Invented explicit sites with colliding list IDs/item IDs; no directory or Purview responses offered.
export const SP_SITES = ["example.test,s1,w1", "example.test,s2,w2"] as const;
const json = (value: unknown) => ({ body: JSON.stringify(value) });
export function sharePointRoutes(present = true): RouteMap {
  const routes: Record<string, RouteMap[string]> = { "GET /v1.0/me": json(GRAPH_ME) };
  SP_SITES.forEach((site, index) => {
    const base = `/v1.0/sites/${encodeURIComponent(site)}`;
    routes[`GET ${base}`] = json({ id: site, displayName: `Site ${index + 1}`, description: "Site prose", webUrl: `https://example.test/sites/${index + 1}` });
    routes[`GET ${base}/lists`] = json({ value: present ? [{ id: "l1", displayName: "List", description: "List prose" }] : [] });
    routes[`GET ${base}/lists/l1/items`] = json({ value: [{ id: "1", fields: { Title: "Row", Prose: `Row site ${index + 1}` } }] });
    routes[`GET ${base}/pages/microsoft.graph.sitePage`] = json({ value: present ? [{ id: "p1" }] : [] });
    routes[`GET ${base}/pages/p1/microsoft.graph.sitePage`] = json({ id: "p1", title: "Page", canvasLayout: { horizontalSections: [{ columns: [{ webparts: [{ innerHtml: "<p>Horizontal text</p>" }] }] }], verticalSection: { webparts: [{ innerHtml: "<p>Vertical text</p><script>alert(1)</script>" }] } } });
    routes[`GET ${base}/drives`] = json({ value: present ? [{ id: `d${index + 1}`, name: "Documents", description: "Drive prose" }] : [] });
    routes[`GET /v1.0/drives/d${index + 1}/root/children`] = json({ value: [{ id: "same", name: "hello.txt", file: { mimeType: "text/plain" }, description: "Item prose" }] });
    routes[`GET /v1.0/drives/d${index + 1}/items/same/content`] = { headers: { "content-type": "text/plain" }, body: `Drive ${index + 1} text` };
  });
  return routes;
}
const id = (kind: string, ...parts: string[]) => `provider_v1.${[kind, ...parts].map((value) => Buffer.from(value).toString("base64url")).join(".")}`;
const path = (kind: string, title: string, ...parts: string[]) => `sharepoint/SharePoint 1__user1/${kind}/${title}__${id(kind, ...parts)}.md`;
export const SHAREPOINT_FIXTURE: ExperimentalFixture = {
  config: { site_ids: SP_SITES.join(";") }, account: { account: "user1", accountName: "Ada", credentialOwner: null }, unauthorized: { status: 401, body: "{}" }, routes: sharePointRoutes(),
  files: SP_SITES.flatMap((site, index) => [ { path: path("site", `Site ${index + 1}`, site), body: "Site prose" }, { path: path("list", "List", site, "l1"), body: "List prose" }, { path: path("listitem", "Row", site, "l1", "1"), body: `Row site ${index + 1}` }, { path: path("page", "Page", site, "p1"), body: "Vertical text" }, { path: path("drive", "Documents", `d${index + 1}`), body: "Drive prose" }, { path: path("driveitem", "hello.txt", `d${index + 1}`, "same"), body: `Drive ${index + 1} text` } ]),
  oneRemoved: { routes: { ...sharePointRoutes(), [`GET /v1.0/sites/${encodeURIComponent(SP_SITES[1])}/lists/l1/items`]: json({ value: [] }) }, path: path("listitem", "Row", SP_SITES[1], "l1", "1") },
  empty: { routes: sharePointRoutes(false), fileCount: 2 },
};
