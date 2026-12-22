import type { ExperimentalFixture } from "./index.js";
import type { RouteMap } from "../../support/fake-vendored-provider.js";
import { stableIdToken } from "../../../src/modules/export/path-rules.js";
export const GITLAB_SHA = "d".repeat(40);
export const GITLAB_PROJECT = { id: 201, name: "Fixture", path: "fixture", path_with_namespace: "ada/fixture", created_at: "2025-01-01T00:00:00Z", last_activity_at: "2025-02-01T00:00:00Z", visibility: "private", default_branch: "main", description: "GitLab project prose", empty_repo: false };
const USER = { id: 17, name: "Ada", username: "ada", state: "active", created_at: "2025-01-01T00:00:00Z", bio: "GitLab user biography" };
export const GITLAB_CODE_PATH = `gitlab/GitLab 1__17/codefile/hello.py__${stableIdToken("code:v1.MjAx.aGVsbG8ucHk")}.md`;
export function gitlabRoutes(file: boolean): RouteMap {
  return { "GET /api/v4/user": { body: JSON.stringify(USER) }, "GET /api/v4/projects": { body: JSON.stringify([GITLAB_PROJECT]) },
    "GET /api/v4/projects/201": { body: JSON.stringify(GITLAB_PROJECT) },
    "GET /api/v4/projects/201/repository/commits/main": { body: JSON.stringify({ id: GITLAB_SHA }) },
    "GET /api/v4/projects/201/repository/tree": { body: JSON.stringify(file ? [{ type: "blob", mode: "100644", path: "hello.py", id: "e".repeat(40) }] : []) },
    "GET /api/v4/projects/201/repository/files/hello.py/raw": { headers: { "content-type": "text/plain" }, body: "print('GitLab fixture')\n" },
    "GET /api/v4/projects/201/issues": { body: JSON.stringify([]) }, "GET /api/v4/projects/201/merge_requests": { body: JSON.stringify([]) } };
}
export const GITLAB_FIXTURE: ExperimentalFixture = { routes: gitlabRoutes(true), config: {}, unauthorized: { status: 401, body: "{}" }, account: { account: "17", accountName: "ada", credentialOwner: null },
  files: [{ path: "gitlab/GitLab 1__17/user/Ada__17.md", body: "GitLab user biography" }, { path: "gitlab/GitLab 1__17/project/Fixture__201.md", body: "GitLab project prose" }, { path: GITLAB_CODE_PATH, body: "print('GitLab fixture')" }],
  oneRemoved: { routes: gitlabRoutes(false), path: GITLAB_CODE_PATH }, empty: { routes: { ...gitlabRoutes(false), "GET /api/v4/projects": { body: "[]" } }, fileCount: 1 } };
