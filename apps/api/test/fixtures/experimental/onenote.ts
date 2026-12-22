import type { ExperimentalFixture } from "./index.js";
import type { RouteMap } from "../../support/fake-vendored-provider.js";
import { GRAPH_ME } from "./word.js";
// Invented notebooks/groups/sections and HTML pages. Every relevant collection has a final page.
const json = (value: unknown) => ({ body: JSON.stringify(value) });
const base = "/v1.0/me/onenote";
const page = (id: string, title: string) => ({ id, title });
export function oneNoteRoutes(present = true): RouteMap {
  return { "GET /v1.0/me": json(GRAPH_ME),
    [`GET ${base}/notebooks`]: json({ value: present ? [{ id: "n1", displayName: "Notebook" }] : [] }),
    [`GET ${base}/notebooks/n1/sections`]: json({ value: [] }),
    [`GET ${base}/notebooks/n1/sectionGroups`]: json({ value: [{ id: "g1", displayName: "Group" }] }),
    [`GET ${base}/sectionGroups/g1/sections`]: json({ value: [] }),
    [`GET ${base}/sectionGroups/g1/sectionGroups`]: json({ value: [{ id: "g2", displayName: "Nested" }] }),
    [`GET ${base}/sectionGroups/g2/sections`]: json({ value: [{ id: "s1", displayName: "Section" }] }),
    [`GET ${base}/sectionGroups/g2/sectionGroups`]: json({ value: [] }),
    [`GET ${base}/sections/s1/pages`]: (req) => json(new URL(req.path, "https://graph.microsoft.com").searchParams.has("$skiptoken") ? { value: [page("p2", "Final page")] } : { value: [page("p1", "First page")], "@odata.nextLink": `https://graph.microsoft.com${base}/sections/s1/pages?$skiptoken=final` }),
    [`GET ${base}/pages/p1/content`]: { headers: { "content-type": "text/html" }, body: "<p>OneNote full text</p><script>alert(1)</script>" },
    [`GET ${base}/pages/p2/content`]: { headers: { "content-type": "text/html" }, body: "<p>OneNote final text</p>" },
  };
}
export const ONENOTE_FIXTURE: ExperimentalFixture = {
  account: { account: "user1", accountName: "Ada", credentialOwner: null }, unauthorized: { status: 401, body: "{}" }, routes: oneNoteRoutes(),
  files: [ { path: "onenote/OneNote 1__user1/notebook/Notebook__provider_v1.bm90ZWJvb2s.bjE.md", body: "Notebook" }, { path: "onenote/OneNote 1__user1/sectiongroup/Group__provider_v1.c2VjdGlvbmdyb3Vw.ZzE.md", body: "Notebook" }, { path: "onenote/OneNote 1__user1/sectiongroup/Nested__provider_v1.c2VjdGlvbmdyb3Vw.ZzI.md", body: "Group" }, { path: "onenote/OneNote 1__user1/section/Section__provider_v1.c2VjdGlvbg.czE.md", body: "Nested" }, { path: "onenote/OneNote 1__user1/pagefile/First page.html__provider_v1.cGFnZWZpbGU.cDE.md", body: "OneNote full text" }, { path: "onenote/OneNote 1__user1/pagefile/Final page.html__provider_v1.cGFnZWZpbGU.cDI.md", body: "OneNote final text" } ],
  oneRemoved: { routes: { ...oneNoteRoutes(), [`GET ${base}/sections/s1/pages`]: json({ value: [page("p1", "First page")] }) }, path: "onenote/OneNote 1__user1/pagefile/Final page.html__provider_v1.cGFnZWZpbGU.cDI.md" },
  empty: { routes: oneNoteRoutes(false), fileCount: 0 },
};
