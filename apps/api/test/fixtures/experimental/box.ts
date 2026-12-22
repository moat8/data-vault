import type { ExperimentalFixture } from "./index.js";
import type { RouteMap } from "../../support/fake-vendored-provider.js";

// Invented Box user/folder/file metadata: marker and offset pages intentionally return one entry.
const json = (value: unknown) => ({ body: JSON.stringify(value) });
const user = { id: "1", name: "Ada", login: "ada@example.test" };
const root = { id: "0", name: "All Files", description: "Root folder prose" };
const nested = { id: "2", type: "folder", name: "Nested", description: "Nested folder prose" };
export const BOX_FILE = { id: "3", type: "file", name: "hello.txt", extension: "txt", description: "File description", size: 13, parent: { id: "2", name: "Nested" }, permissions: { can_download: true } };
const later = { ...BOX_FILE, id: "4", name: "later.txt", parent: { id: "0", name: "All Files" } };
export function boxRoutes(includeLater = true): RouteMap {
  return {
    "GET /2.0/users/me": json(user), "GET /2.0/folders/0": json(root), "GET /2.0/folders/2": json(nested),
    "GET /2.0/folders/0/items": (req) => json(new URL(req.path, "https://api.box.com").searchParams.has("marker") ? { entries: includeLater ? [later] : [] } : { entries: [nested], next_marker: "final" }),
    "GET /2.0/folders/2/items": json({ entries: [BOX_FILE] }),
    "GET /2.0/folders/2/collaborations": json({ entries: [] }),
    "GET /2.0/files/3/comments": (req) => json({ entries: [{ id: new URL(req.path, "https://api.box.com").searchParams.get("offset") === "0" ? "5" : "6", message: new URL(req.path, "https://api.box.com").searchParams.get("offset") === "0" ? "First comment" : "Final comment" }], total_count: 2, limit: 1 }),
    "GET /2.0/files/3/collaborations": (req) => json(new URL(req.path, "https://api.box.com").searchParams.has("marker") ? { entries: [{ id: "8", role: "viewer", accessible_by: { name: "Grace" } }] } : { entries: [{ id: "7", role: "viewer", accessible_by: { name: "Ada" } }], next_marker: "final" }),
    "GET /2.0/files/4/comments": json({ entries: [], total_count: 0 }), "GET /2.0/files/4/collaborations": json({ entries: [] }),
    "GET /2.0/files/3/content": { headers: { "content-type": "text/plain" }, body: "Hello from Box" },
    "GET /2.0/files/4/content": { headers: { "content-type": "text/plain" }, body: "Later from Box" },
  };
}
const path = (kind: string, name: string, id: string) => `box/Box 1__1/${kind}/${name}__provider_v1.${Buffer.from(kind).toString("base64url")}.${Buffer.from(id).toString("base64url")}.md`;
export const BOX_FIXTURE: ExperimentalFixture = {
  routes: boxRoutes(), account: { account: "1", accountName: "Ada", credentialOwner: null }, unauthorized: { status: 401, body: "{}" },
  files: [ { path: path("user", "Ada", "1"), body: "ada@example.test" }, { path: path("folder", "All Files", "0"), body: "Root folder prose" }, { path: path("folder", "Nested", "2"), body: "Nested folder prose" }, { path: path("file", "hello.txt", "3"), body: "Hello from Box" }, { path: path("file", "later.txt", "4"), body: "Later from Box" }, { path: path("comment", "First comment", "5"), body: "First comment" }, { path: path("comment", "Final comment", "6"), body: "Final comment" }, { path: path("collaboration", "viewer - Ada", "7"), body: "viewer" }, { path: path("collaboration", "viewer - Grace", "8"), body: "Grace" } ],
  oneRemoved: { routes: boxRoutes(false), path: path("file", "later.txt", "4") },
  empty: { routes: { "GET /2.0/users/me": json(user), "GET /2.0/folders/0": json(root), "GET /2.0/folders/0/items": json({ entries: [] }) }, fileCount: 2 },
};
