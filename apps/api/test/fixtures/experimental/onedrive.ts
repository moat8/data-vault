import type { ExperimentalFixture } from "./index.js";
import type { RouteMap } from "../../support/fake-vendored-provider.js";
import { GRAPH_ME } from "./word.js";
// Invented own/default drive, nested folder, and final children page; no download capabilities needed.
export function oneDriveRoutes(present = true): RouteMap {
  const json = (value: unknown) => ({ body: JSON.stringify(value) });
  const txt = (id: string) => ({ id, name: `${id}.txt`, file: { mimeType: "text/plain" }, description: "Drive item prose", webUrl: `https://example.test/${id}` });
  return { "GET /v1.0/me": json(GRAPH_ME), "GET /v1.0/me/drive": json({ id: "drive1", name: "Personal", driveType: "personal" }),
    "GET /v1.0/drives/drive1/root/children": (req) => json(new URL(req.path, "https://graph.microsoft.com").searchParams.has("$skiptoken") ? { value: present ? [txt("final")] : [] } : { value: present ? [{ id: "F+", name: "Nested", folder: {} }] : [], ...(present ? { "@odata.nextLink": "https://graph.microsoft.com/v1.0/drives/drive1/root/children?$skiptoken=final" } : {}) }),
    "GET /v1.0/drives/drive1/items/F%2B/children": json({ value: [txt("hello")] }),
    "GET /v1.0/drives/drive1/items/hello/content": { headers: { "content-type": "text/plain" }, body: "Hello from drive" }, "GET /v1.0/drives/drive1/items/final/content": { headers: { "content-type": "text/plain" }, body: "Final from drive" },
  };
}
export const ONEDRIVE_FIXTURE: ExperimentalFixture = {
  account: { account: "user1", accountName: "Ada", credentialOwner: null }, unauthorized: { status: 401, body: "{}" }, routes: oneDriveRoutes(),
  files: [ { path: "onedrive/OneDrive 1__user1/drive/Personal__provider_v1.ZHJpdmU.ZHJpdmUx.md", body: "personal" }, { path: "onedrive/OneDrive 1__user1/driveitem/Nested__provider_v1.ZHJpdmVpdGVt.ZHJpdmUx.Ris.md", body: "Nested" }, { path: "onedrive/OneDrive 1__user1/driveitem/hello.txt__provider_v1.ZHJpdmVpdGVt.ZHJpdmUx.aGVsbG8.md", body: "Hello from drive" }, { path: "onedrive/OneDrive 1__user1/driveitem/final.txt__provider_v1.ZHJpdmVpdGVt.ZHJpdmUx.ZmluYWw.md", body: "Final from drive" } ],
  oneRemoved: { routes: { ...oneDriveRoutes(), "GET /v1.0/drives/drive1/root/children": { body: JSON.stringify({ value: [{ id: "F+", name: "Nested", folder: {} }] }) } }, path: "onedrive/OneDrive 1__user1/driveitem/final.txt__provider_v1.ZHJpdmVpdGVt.ZHJpdmUx.ZmluYWw.md" },
  empty: { routes: oneDriveRoutes(false), fileCount: 1 },
};
