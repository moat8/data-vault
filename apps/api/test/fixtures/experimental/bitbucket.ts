import type { ExperimentalFixture } from "./index.js";
import type { RouteMap } from "../../support/fake-vendored-provider.js";
import { stableIdToken } from "../../../src/modules/export/path-rules.js";
export const BITBUCKET_OWNER = "{11111111-1111-4111-8111-111111111111}";
export const BITBUCKET_WORKSPACE = "{22222222-2222-4222-8222-222222222222}";
export const BITBUCKET_REPO_UUID = "{33333333-3333-4333-8333-333333333333}";
export const BITBUCKET_SHA = "f".repeat(40);
export const BITBUCKET_ACCOUNT = `${BITBUCKET_WORKSPACE}:${BITBUCKET_OWNER}`;
export const BITBUCKET_REPO = { uuid: BITBUCKET_REPO_UUID, name: "Fixture", slug: "fixture", full_name: "ada/fixture", created_on: "2025-01-01T00:00:00Z", updated_on: "2025-02-01T00:00:00Z", mainbranch: { name: "main" }, description: "Bitbucket repository prose", links: { html: { href: "https://bitbucket.org/ada/fixture" } } };
const codeId = `code:v1.${Buffer.from(BITBUCKET_REPO_UUID).toString("base64url")}.aGVsbG8ucHk`;
const root = `bitbucket/Bitbucket 1__${BITBUCKET_ACCOUNT.replace(/:/g, "_")}`;
export const BITBUCKET_CODE_PATH = `${root}/codefile/hello.py__${stableIdToken(codeId)}.md`;
export function bitbucketRoutes(file: boolean): RouteMap {
  return { "GET /2.0/user": { body: JSON.stringify({ uuid: BITBUCKET_OWNER, display_name: "Ada" }) },
    "GET /2.0/workspaces/ada": { body: JSON.stringify({ uuid: BITBUCKET_WORKSPACE, slug: "ada", name: "Ada workspace", links: { html: { href: "https://bitbucket.org/ada" } } }) },
    "GET /2.0/repositories/ada": { body: JSON.stringify({ values: [BITBUCKET_REPO] }) }, "GET /2.0/repositories/ada/fixture": { body: JSON.stringify(BITBUCKET_REPO) },
    "GET /2.0/repositories/ada/fixture/refs/branches/main": { body: JSON.stringify({ target: { hash: BITBUCKET_SHA } }) },
    [`GET /2.0/repositories/ada/fixture/src/${BITBUCKET_SHA}/`]: { body: JSON.stringify({ values: file ? [{ type: "commit_file", path: "hello.py", size: 26 }] : [] }) },
    [`GET /2.0/repositories/ada/fixture/src/${BITBUCKET_SHA}/hello.py`]: { headers: { "content-type": "text/plain" }, body: "print('Bitbucket fixture')\n" } };
}
export const BITBUCKET_FIXTURE: ExperimentalFixture = { routes: bitbucketRoutes(true), config: { workspace: "ada" }, unauthorized: { status: 401, body: "{}" }, account: { account: BITBUCKET_ACCOUNT, accountName: "Ada workspace", credentialOwner: BITBUCKET_OWNER },
  files: [{ path: `${root}/workspace/Ada workspace__${BITBUCKET_WORKSPACE}.md`, body: "ada" }, { path: `${root}/repository/Fixture__${BITBUCKET_REPO_UUID}.md`, body: "Bitbucket repository prose" }, { path: BITBUCKET_CODE_PATH, body: "print('Bitbucket fixture')" }], oneRemoved: { routes: bitbucketRoutes(false), path: BITBUCKET_CODE_PATH }, empty: { routes: { ...bitbucketRoutes(false), "GET /2.0/repositories/ada": { body: JSON.stringify({ values: [] }) } }, fileCount: 1 } };
