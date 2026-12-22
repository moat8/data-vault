import type { ExperimentalFixture } from "./index.js";
import { stableIdToken } from "../../../src/modules/export/path-rules.js";
import type { RouteMap } from "../../support/fake-vendored-provider.js";

// Invented GitHub REST metadata, never a live compatibility claim. Raw Contents ignores download_url.
export const GITHUB_SHA = "a".repeat(40);
export const GITHUB_REPO = { id: 101, name: "fixture", full_name: "ada/fixture", default_branch: "main", created_at: "2025-01-01T00:00:00Z", updated_at: "2025-02-01T00:00:00Z", pushed_at: "2025-02-01T00:00:00Z", size: 1, fork: false, description: "Repository fixture prose" };
export const GITHUB_CODE_ID = "code:v1.MTAx.aGVsbG8ucHk";
export const GITHUB_CODE_PATH = `github/GitHub 1__17/codefile/hello.py__${stableIdToken(GITHUB_CODE_ID)}.md`;
export function githubRoutes(file: boolean): RouteMap {
  return {
    "GET /user": { body: JSON.stringify({ id: 17, login: "ada" }) },
    "GET /repos/ada/fixture": { body: JSON.stringify(GITHUB_REPO) },
    "GET /repos/ada/fixture/commits/main": { body: JSON.stringify({ sha: GITHUB_SHA, commit: { tree: { sha: "b".repeat(40) } } }) },
    [`GET /repos/ada/fixture/git/trees/${"b".repeat(40)}`]: { body: JSON.stringify({ truncated: false, tree: file ? [{ path: "hello.py", type: "blob", mode: "100644", sha: "c".repeat(40), size: 16, download_url: "https://attacker.invalid/TOKEN", raw_url: "https://attacker.invalid/CAPABILITY" }] : [] }) },
    "GET /repos/ada/fixture/contents/hello.py": { headers: { "content-type": "text/plain" }, body: "print('Привет')\n" },
  };
}
export const GITHUB_FIXTURE: ExperimentalFixture = {
  config: { repo_name: "ada/fixture" }, routes: githubRoutes(true), account: { account: "17", accountName: "ada", credentialOwner: null },
  unauthorized: { status: 401, body: "{}" },
  files: [{ path: "github/GitHub 1__17/repository/fixture__101.md", body: "Repository fixture prose" }, { path: GITHUB_CODE_PATH, body: "print('Привет')" }],
  oneRemoved: { routes: githubRoutes(false), path: GITHUB_CODE_PATH },
  empty: { routes: { ...githubRoutes(false), "GET /repos/ada/fixture": { body: JSON.stringify({ ...GITHUB_REPO, size: 0, pushed_at: null }) } }, fileCount: 1 },
};
