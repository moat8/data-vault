import { collectEntities, withToken } from "./support/vendored-worker.js";
import { InMemoryRequestBudget, type BudgetKey, type RequestBudget } from "../src/modules/ingestion/request-budget.js";
import { sourceCredentialForTest } from "../src/modules/connections/source-credential.testing.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GITHUB } from "../src/modules/ingestion/sources/github/github.js";
import { GITLAB } from "../src/modules/ingestion/sources/gitlab/gitlab.js";
import { GITLAB_FIXTURE, GITLAB_SHA, GITLAB_PROJECT, gitlabRoutes } from "./fixtures/experimental/gitlab.js";
import { BITBUCKET } from "../src/modules/ingestion/sources/bitbucket/bitbucket.js";
import { BITBUCKET_FIXTURE, BITBUCKET_SHA, BITBUCKET_ACCOUNT, BITBUCKET_OWNER, BITBUCKET_REPO_UUID, BITBUCKET_REPO, bitbucketRoutes } from "./fixtures/experimental/bitbucket.js";
import { PIPEDRIVE } from "../src/modules/ingestion/sources/pipedrive/pipedrive.js";
import { PIPEDRIVE_FIXTURE, PIPEDRIVE_RECORDS, pipedriveRoutes } from "./fixtures/experimental/pipedrive.js";
import { defineExperimentalSource } from "../src/modules/ingestion/vendored/experimental-source.js";
import { GITHUB_FIXTURE, GITHUB_SHA, GITHUB_REPO, githubRoutes } from "./fixtures/experimental/github.js";
import { airweaveBackendDir, describeWithFork, beginForkRead, rewritingTransport } from "./support/airweave-fork.js";
import { harness, KEY, scope, silenceNestLogger } from "./support/experimental-harness.js";
import { routed, startFakeProvider, type FakeProvider, type RouteMap } from "./support/fake-vendored-provider.js";
import { readStoring } from "./support/stored-read.js";

const loop = vi.hoisted(() => ({ host: "", realHosts: ["api.github.com", "gitlab.com", "api.bitbucket.org", "api.pipedrive.com"] }));
vi.mock(import("../src/modules/ingestion/transport.js"), async (original) => {
  const actual = await original(); const { toLoopback } = await import("./support/vendored-under-test.js");
  return { ...actual, FetchHttpTransport: toLoopback(actual.FetchHttpTransport, (host) => loop.realHosts.includes(host), loop) };
});
describeWithFork("GitLab's actual fork generator and Runtime", () => {
  it("reads membership projects and defers raw Files at the immutable commit", async () => {
    provider = await startFakeProvider(routed(GITLAB_FIXTURE.routes)); loop.host = provider.host;
    const { runtime, entities } = harness(defineExperimentalSource(GITLAB, { backendDir: BACKEND }), "17");
    const read = await readStoring(runtime, scope, { connectionId: "018f5b3c-0000-7000-8000-00000000e002" });
    expect(read.enumeration.result.outcome, JSON.stringify(read.enumeration.result)).toBe("completed");
    expect(entities.find((entity) => entity.kind === "codefile")?.stableId).toBe("code:v1.MjAx.aGVsbG8ucHk");
    const raw = provider.requests.find((request) => request.path.includes("/repository/files/"));
    expect(raw?.path).toBe(`/api/v4/projects/201/repository/files/hello.py/raw?ref=${GITLAB_SHA}`);
    expect(provider.requests.find((request) => request.path.startsWith("/api/v4/projects?"))?.path).toContain("membership=true");
    expect(read.files.some((file) => Buffer.from(file.content ?? []).toString().includes("print('GitLab fixture')"))).toBe(true);
  });
});
const BACKEND = airweaveBackendDir() ?? "";
let provider: FakeProvider | undefined;
beforeEach(silenceNestLogger);
afterEach(async () => { loop.host = ""; await provider?.close(); provider = undefined; });
describeWithFork("Pipedrive's actual fork generator and Runtime", () => {
  it("maps five v2 collections and two v1 collections without synthetic dates or query tokens", async () => {
    provider = await startFakeProvider(routed(PIPEDRIVE_FIXTURE.routes)); loop.host = provider.host;
    const { runtime, entities } = harness(defineExperimentalSource(PIPEDRIVE, { backendDir: BACKEND }), "99:17");
    const read = await readStoring(runtime, scope, { connectionId: "018f5b3c-0000-7000-8000-00000000e002" });
    expect(read.enumeration.result.outcome, JSON.stringify(read.enumeration.result)).toBe("completed");
    expect(entities).toHaveLength(7);
    expect(entities.every((entity) => entity.contentAt === undefined)).toBe(true);
    expect(provider.requests.filter((request) => request.path.startsWith("/api/v2/"))).toHaveLength(5);
    expect(provider.requests.every((request) => request.headers["x-api-token"] === KEY && !request.path.includes("api_token"))).toBe(true);
    const person = entities.find((entity) => entity.kind === "person");
    expect(person?.raw.dump.email).toBe("ada@example.test");
    expect(read.files.some((file) => Buffer.from(file.content ?? []).toString().includes("```html\n<script>"))).toBe(true);
  });
});
describeWithFork("Bitbucket's actual fork generator and Runtime", () => {
  it("creates without credentials or Basic API auth and defers UUID-bound files", async () => {
    provider = await startFakeProvider(routed(BITBUCKET_FIXTURE.routes)); loop.host = provider.host;
    const { runtime, entities } = harness(defineExperimentalSource(BITBUCKET, { backendDir: BACKEND }), BITBUCKET_ACCOUNT, BITBUCKET_FIXTURE.config, { credentialOwner: BITBUCKET_OWNER });
    const read = await readStoring(runtime, scope, { connectionId: "018f5b3c-0000-7000-8000-00000000e002" });
    expect(read.enumeration.result.outcome, JSON.stringify(read.enumeration.result)).toBe("completed");
    expect(entities.find((entity) => entity.kind === "codefile")?.stableId).toBe(`code:v1.${Buffer.from(BITBUCKET_REPO_UUID).toString("base64url")}.aGVsbG8ucHk`);
    const raw = provider.requests.find((request) => request.path.endsWith("/hello.py"));
    expect(raw?.path).toBe(`/2.0/repositories/ada/fixture/src/${BITBUCKET_SHA}/hello.py`);
    expect(provider.requests.every((request) => request.headers.authorization === `Bearer ${KEY}`)).toBe(true);
  });
});
describeWithFork("GitHub's actual fork generator and Runtime", () => {
  it("defers immutable raw bytes, ignores provider download URLs and rerenders unchanged", async () => {
    provider = await startFakeProvider(routed(GITHUB_FIXTURE.routes)); loop.host = provider.host;
    const { runtime, entities } = harness(defineExperimentalSource(GITHUB, { backendDir: BACKEND }), "17", GITHUB_FIXTURE.config);
    const first = await readStoring(runtime, scope, { connectionId: "018f5b3c-0000-7000-8000-00000000e002" });
    expect(first.enumeration.result.outcome, JSON.stringify(first.enumeration.result)).toBe("completed");
    const code = entities.find((entity) => entity.kind === "codefile");
    expect(code?.stableId).toBe("code:v1.MTAx.aGVsbG8ucHk");
    expect(Buffer.from(first.files.find((file) => file.object.path.includes("hello.py"))?.content ?? []).toString()).toContain("print('Привет')");
    expect(JSON.stringify(entities)).not.toMatch(/attacker|CAPABILITY|TOKEN|moat8-file|local_path/);
    const raw = provider.requests.find((request) => request.path.startsWith("/repos/ada/fixture/contents/"));
    expect(raw?.path).toBe(`/repos/ada/fixture/contents/hello.py?ref=${GITHUB_SHA}`);
    expect(raw?.headers.accept).toBe("application/vnd.github.raw+json");
    expect(raw?.headers.authorization).toBe(`Bearer ${KEY}`);
    const second = await readStoring(runtime, scope, { connectionId: "018f5b3c-0000-7000-8000-00000000e002" });
    expect(second.files.map((file) => [file.object.path, Buffer.from(file.content ?? []).toString()])).toEqual(first.files.map((file) => [file.object.path, Buffer.from(file.content ?? []).toString()]));
  });
});

const json = (value: unknown, headers?: Record<string, string>) => ({ body: JSON.stringify(value), ...(headers ? { headers } : {}) });
async function run(row: typeof GITHUB | typeof GITLAB | typeof BITBUCKET | typeof PIPEDRIVE, routes: RouteMap, config: Record<string, unknown> = {}, account?: string, owner?: string) {
  provider = await startFakeProvider(routed(routes)); loop.host = provider.host;
  const built = harness(defineExperimentalSource(row, { backendDir: BACKEND }), account ?? (row.sourceType === "pipedrive" ? "99:17" : row.sourceType === "bitbucket" ? BITBUCKET_ACCOUNT : "17"), config, { credentialOwner: owner });
  const read = await readStoring(built.runtime, scope, { connectionId: "018f5b3c-0000-7000-8000-00000000e002" });
  return { ...built, read };
}
describeWithFork("remaining provider traversal and refusal contracts", () => {
  it.each(["retry-after", "reset", "reset-with-invalid-retry"] as const)("GitHub raw content allocation403 (%s) aborts and pauses the verified account lane", async (hint) => {
    provider = await startFakeProvider(routed({ ...githubRoutes(true),
      "GET /repos/ada/fixture/contents/hello.py": () => ({ status: 403, headers: {
        "x-ratelimit-remaining": "0", ...(hint === "retry-after" ? { "retry-after": "0.01" } : { "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 1) }),
        ...(hint === "reset-with-invalid-retry" ? { "retry-after": "1e308" } : {}),
      }, body: JSON.stringify({ message: "SECRET https://attacker.invalid/CAPABILITY" }) }),
    })); loop.host = provider.host;
    const pauses: Array<{ key: BudgetKey; until: number }> = [];
    const requestBudget: RequestBudget = { spend: async () => undefined, pause: async (key, until) => { pauses.push({ key, until }); } };
    const { runtime, state } = harness(defineExperimentalSource(GITHUB, { backendDir: BACKEND }), "17", GITHUB_FIXTURE.config, { requestBudget });
    const before = Date.now();
    const read = await readStoring(runtime, scope, { connectionId: "018f5b3c-0000-7000-8000-00000000e002" });
    expect(read.enumeration.result.outcome, JSON.stringify(read.enumeration.result)).toBe("failed");
    if (read.enumeration.result.outcome === "failed") expect(read.enumeration.result.kind).toBe("throttled");
    expect(read.skipped).toHaveLength(0);
    expect(read.files).toHaveLength(0);
    expect(state.current).toBe("active");
    expect(pauses.length).toBeGreaterThan(0);
    expect(pauses.every(({ key, until }) => key.quota === "github" && key.providerAccountId === "17" && Number.isFinite(until) && until > before)).toBe(true);
    expect(JSON.stringify(read)).not.toMatch(/SECRET|attacker|CAPABILITY/);
  });
  it.each([{}, { "x-ratelimit-remaining": "1", "retry-after": "1" }, { "x-ratelimit-remaining": "00", "retry-after": "1" }, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "invalid" }, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1" }, { "x-ratelimit-remaining": "0", "retry-after": "1e308" }] as Array<Record<string, string>>)("GitHub raw ordinary403 skips the file and continues (%j)", async (headers) => {
    const { read, state } = await run(GITHUB, { ...githubRoutes(true),
      [`GET /repos/ada/fixture/git/trees/${"b".repeat(40)}`]: json({ truncated: false, tree: ["hello.py", "next.py"].map((path) => ({ path, type: "blob", mode: "100644", sha: "c".repeat(40), size: 16 })) }),
      "GET /repos/ada/fixture/contents/hello.py": { status: 403, headers, body: "{}" },
      "GET /repos/ada/fixture/contents/next.py": { body: "print('next file')\n" },
    }, GITHUB_FIXTURE.config);
    expect(read.enumeration.result.outcome).toBe("completed");
    expect(read.skipped).toMatchObject([{ outcome: { kind: "forbidden" } }]);
    expect(read.files.some((file) => Buffer.from(file.content ?? []).toString().includes("next file"))).toBe(true);
    expect(state.current).toBe("active");
  });
  it("GitHub raw401 still marks a refused PAT as needing reconnect", async () => {
    const { read, state } = await run(GITHUB, { ...githubRoutes(true), "GET /repos/ada/fixture/contents/hello.py": { status: 401, body: "{}" } }, GITHUB_FIXTURE.config);
    expect(read.enumeration.result.outcome).toBe("failed");
    expect(read.skipped).toHaveLength(0);
    expect(state.current).toBe("needs_reconnect");
  });
  it("Bitbucket renews centrally on the second tree page and continues raw reads with the replacement", async () => {
    const fresh = "new-central-bitbucket-access-token";
    let renewals = 0;
    provider = await startFakeProvider(routed({ ...bitbucketRoutes(true),
      [`GET /2.0/repositories/ada/fixture/src/${BITBUCKET_SHA}/`]: (request) => {
        if (new URL(request.path, "http://fixture").searchParams.get("page") !== "2") return json({ values: [], next: `https://api.bitbucket.org/2.0/repositories/ada/fixture/src/${BITBUCKET_SHA}/?format=meta&page=2` });
        return request.headers.authorization === `Bearer ${KEY}` ? { status: 401, body: "{}" } : json({ values: [{ type: "commit_file", path: "hello.py", size: 26 }] });
      },
    })); loop.host = provider.host;
    const { runtime, state } = harness(defineExperimentalSource(BITBUCKET, { backendDir: BACKEND }), BITBUCKET_ACCOUNT, BITBUCKET_FIXTURE.config, {
      credentialOwner: BITBUCKET_OWNER,
      renewer: { renew: async ({ connectionId }) => {
        renewals += 1;
        return { credential: sourceCredentialForTest({ connectionId, kind: "oauth2-refresh", secret: JSON.stringify({ accessToken: fresh }) }) };
      } },
    });
    const read = await readStoring(runtime, scope, { connectionId: "018f5b3c-0000-7000-8000-00000000e002" });
    expect(read.enumeration.result.outcome, JSON.stringify(read.enumeration.result)).toBe("completed");
    expect(renewals).toBe(1);
    expect(state.current).toBe("active");
    expect(provider.requests.filter((request) => request.path.includes("page=2")).map((request) => request.headers.authorization)).toEqual([`Bearer ${KEY}`, `Bearer ${fresh}`]);
    expect(provider.requests.find((request) => request.path.endsWith("/hello.py"))?.headers.authorization).toBe(`Bearer ${fresh}`);
  });
  it("Pipedrive v2 selects the declared primary contact and preserves product prices and owner IDs", async () => {
    const { read, entities } = await run(PIPEDRIVE, { ...pipedriveRoutes(),
      "GET /api/v2/persons": json({ success: true, data: [{ ...PIPEDRIVE_RECORDS.persons, emails: [{ value: "secondary@example.test", primary: false }, { value: "primary@example.test", primary: true }], phones: [{ value: "secondary", primary: false }, { value: "primary", primary: true }] }], additional_data: { next_cursor: null } }),
    });
    expect(read.enumeration.result.outcome).toBe("completed");
    const person = entities.find((entity) => entity.kind === "person")!;
    expect(person.raw.dump.email).toBe("primary@example.test");
    expect(person.raw.dump.phone).toBe("primary");
    expect(entities.find((entity) => entity.kind === "product")?.raw.dump.prices).toEqual([{ currency: "GBP", price: 42 }]);
    expect(entities.find((entity) => entity.kind === "deal")?.raw.dump.owner_id).toBe(17);
    expect(entities.find((entity) => entity.kind === "activity")?.raw.dump.owner_id).toBe(17);
  });
  it.each(["empty", "unavailable", "small-populated"] as const)("GitHub distinguishes %s repositories even with zero reported KB and a push date", async (variant) => {
    const routes: RouteMap = { ...githubRoutes(true),
      "GET /repos/ada/fixture": json({ ...GITHUB_REPO, size: 0 }),
      ...(variant === "small-populated" ? {} : { "GET /repos/ada/fixture/commits/main": { status: 409, body: JSON.stringify({ message: variant === "empty" ? "Git Repository is empty." : "Repository temporarily unavailable." }) } }),
    };
    const { read, entities } = await run(GITHUB, routes, GITHUB_FIXTURE.config);
    expect(read.enumeration.result.outcome, JSON.stringify(read.enumeration.result)).toBe(variant === "unavailable" ? "failed" : "completed");
    if (variant === "empty") {
      expect(read.files).toHaveLength(1);
      expect(provider!.requests).toHaveLength(2);
    }
    if (variant === "small-populated") expect(entities.some((entity) => entity.kind === "codefile")).toBe(true);
  });
  it("GitHub sends an admitted PDF's untouched bytes to the existing Converter route", async () => {
    const bytes = Buffer.from("%PDF-invented-provider-bytes\x00\xff", "latin1");
    provider = await startFakeProvider(routed({ ...githubRoutes(false),
      [`GET /repos/ada/fixture/git/trees/${"b".repeat(40)}`]: json({ truncated: false, tree: [{ path: "document.pdf", type: "blob", mode: "100644", sha: "c".repeat(40), size: bytes.length }] }),
      "GET /repos/ada/fixture/contents/document.pdf": { body: bytes, headers: { "content-type": "application/pdf" } },
    })); loop.host = provider.host;
    const converted: Uint8Array[] = [];
    const plugin = defineExperimentalSource(GITHUB, { backendDir: BACKEND }, { convert: async (input) => {
      converted.push(input.bytes);
      return { kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "Converted provider document prose" }] };
    } });
    const { runtime } = harness(plugin, "17", GITHUB_FIXTURE.config);
    const read = await readStoring(runtime, scope, { connectionId: "018f5b3c-0000-7000-8000-00000000e002" });
    expect(read.enumeration.result.outcome).toBe("completed");
    expect(converted).toHaveLength(1);
    expect(Buffer.from(converted[0]!)).toEqual(bytes);
    expect(read.files.some((file) => Buffer.from(file.content ?? []).toString().includes("Converted provider document prose"))).toBe(true);
  });
  it("Bitbucket shares spend and pause across one principal's workspaces while two principals remain distinct", async () => {
    let now = 0;
    const waits: number[] = [], keys: BudgetKey[] = [];
    const inner = new InMemoryRequestBudget({ now: () => now, sleep: async (ms) => { waits.push(ms); now += ms; } });
    const budget: RequestBudget = { spend: async (key, declaration, signal, options) => { keys.push(key); await inner.spend(key, declaration, signal, options); }, pause: (key, until) => inner.pause(key, until) };
    const firstWorkspace = "{22222222-2222-4222-8222-222222222222}";
    const secondWorkspace = "{44444444-4444-4444-8444-444444444444}";
    const secondOwner = "{55555555-5555-4555-8555-555555555555}";
    provider = await startFakeProvider(routed({ ...bitbucketRoutes(false),
      "GET /2.0/repositories/ada": json({ values: [] }),
      "GET /2.0/workspaces/ada2": json({ uuid: secondWorkspace, slug: "ada2", name: "Second workspace", links: { html: { href: "https://bitbucket.org/ada2" } } }),
      "GET /2.0/repositories/ada2": json({ values: [] }),
    })); loop.host = provider.host;
    const readWorkspace = async (slug: string, workspace: string, owner: string) => {
      const { runtime } = harness(defineExperimentalSource(BITBUCKET, { backendDir: BACKEND }), `${workspace}:${owner}`, { workspace: slug }, { credentialOwner: owner, requestBudget: budget });
      return readStoring(runtime, scope, { connectionId: "018f5b3c-0000-7000-8000-00000000e002" });
    };
    expect((await readWorkspace("ada", firstWorkspace, BITBUCKET_OWNER)).enumeration.result.outcome).toBe("completed");
    expect(waits).toHaveLength(0);
    inner.pause(keys[0]!, now + 10000);
    expect((await readWorkspace("ada2", secondWorkspace, BITBUCKET_OWNER)).enumeration.result.outcome).toBe("completed");
    expect(waits.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThanOrEqual(10000);
    expect(keys[2]).toEqual(keys[0]);
    const previousWaits = waits.length;
    expect((await readWorkspace("ada2", secondWorkspace, secondOwner)).enumeration.result.outcome).toBe("completed");
    expect(waits).toHaveLength(previousWaits);
    expect(keys[4]).not.toEqual(keys[0]);
    expect(provider.requests).toHaveLength(6);
  });
  it("github quota refusal stays active and carries a finite pause", async () => {
    const { read, state } = await run(GITHUB, { ...githubRoutes(false), "GET /repos/ada/fixture": { status: 403, headers: { "retry-after": "2", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 30) }, body: "{}" } }, GITHUB_FIXTURE.config);
    expect(read.enumeration.result.outcome).toBe("failed");
    if (read.enumeration.result.outcome === "failed") expect(read.enumeration.result.kind).toBe("throttled");
    expect(state.current).toBe("active");
    expect(provider!.requests.length).toBeGreaterThan(1);
    expect(provider!.requests.length).toBeLessThan(10);
  });
  it("a normal GitHub forbidden response and a dead PAT keep their distinct outcomes", async () => {
    const forbidden = await run(GITHUB, { ...githubRoutes(false), "GET /repos/ada/fixture": { status: 403, body: "{}" } }, GITHUB_FIXTURE.config);
    expect(forbidden.read.enumeration.result.outcome).toBe("failed");
    if (forbidden.read.enumeration.result.outcome === "failed") expect(forbidden.read.enumeration.result.kind).toBe("forbidden");
    expect(forbidden.state.current).toBe("active");
    await provider!.close(); provider = undefined;
    const dead = await run(GITHUB, { ...githubRoutes(false), "GET /repos/ada/fixture": { status: 401, body: "{}" } }, GITHUB_FIXTURE.config);
    expect(dead.read.enumeration.result.outcome).toBe("failed");
    expect(dead.state.current).toBe("needs_reconnect");
  });
  // Production is alwaysFull. The public worker job cursor seam proves the retained fork branch,
  // while the normal Runtime cases above prove descriptor validation, central signing and landing.
  it("GitHub's retained changed-file generator defers the individual immutable commit and rejects the 3000-file cap", async () => {
    const changed = "9".repeat(40);
    provider = await startFakeProvider(routed({ ...githubRoutes(false),
      "GET /repos/ada/fixture/commits": json([{ sha: changed }]),
      [`GET /repos/ada/fixture/commits/${changed}`]: json({ files: [{ filename: "hello.py", sha: "c".repeat(40), status: "modified", raw_url: "https://attacker.invalid/SECRET" }] }),
    }));
    const job = { source: "github", config: { repo_name: "ada/fixture" }, cursor: { last_repository_pushed_at: "2025-01-01T00:00:00Z" }, selection: [], experimental: true, deferredFiles: true };
    const changedRead = beginForkRead(BACKEND, job, withToken(KEY, { http: rewritingTransport("api.github.com", provider) }));
    const dumps = await collectEntities(changedRead) as Array<Record<string, unknown>>;
    const code = dumps.find((dump) => dump.entity_id === "code:v1.MTAx.aGVsbG8ucHk");
    expect(code?.commit_id).toBe(changed);
    expect(JSON.stringify(code)).toContain(`/contents/hello.py?ref=${changed}`);
    expect(JSON.stringify(dumps)).not.toMatch(/attacker|SECRET|local_path/);
    expect(provider.requests.some((request) => request.path.includes("/contents/"))).toBe(false);
    await provider.close(); provider = undefined;
    provider = await startFakeProvider(routed({ ...githubRoutes(false),
      "GET /repos/ada/fixture/commits": json([{ sha: changed }]),
      [`GET /repos/ada/fixture/commits/${changed}`]: json({ files: Array.from({ length: 100 }, (_, i) => ({ filename: `${i}.py`, sha: "c".repeat(40), status: "modified" })) }, { link: '<https://api.github.com/next>; rel="next"' }),
    }));
    const capped = beginForkRead(BACKEND, job, withToken(KEY, { http: rewritingTransport("api.github.com", provider) }));
    await expect(collectEntities(capped)).rejects.toThrow(/cap prevents complete coverage/);
    expect(provider.requests.filter((request) => request.path.startsWith(`/repos/ada/fixture/commits/${changed}`))).toHaveLength(30);
  });
  it("GitLab bounds the missing-header fallback on a full page and treats an empty repo distinctly from a missing branch", async () => {
    const routes: RouteMap = { ...gitlabRoutes(false),
      "GET /api/v4/projects/201/repository/tree": (request) => json(new URL(request.path, "http://fixture").searchParams.get("page") === "1"
        ? Array.from({ length: 100 }, (_, i) => ({ type: "commit", mode: "160000", path: `sub${i}`, id: "a".repeat(40) })) : []),
    };
    const { read } = await run(GITLAB, routes);
    expect(read.enumeration.result.outcome).toBe("completed");
    expect(provider!.requests.filter((request) => request.path.includes("/repository/tree"))).toHaveLength(2);
    await provider!.close(); provider = undefined;
    const empty = await run(GITLAB, { ...gitlabRoutes(false), "GET /api/v4/projects/201": json({ ...GITLAB_PROJECT, empty_repo: true, default_branch: null }) });
    expect(empty.read.enumeration.result.outcome).toBe("completed");
    expect(provider!.requests.some((request) => request.path.includes("/repository/"))).toBe(false);
    await provider!.close(); provider = undefined;
    const missing = await run(GITLAB, { ...gitlabRoutes(false), "GET /api/v4/projects/201": json({ ...GITLAB_PROJECT, default_branch: null }) });
    expect(missing.read.enumeration.result.outcome).toBe("failed");
  });
  it("GitHub falls back from truncated recursive trees and keeps 1001 directory entries, hostile Unicode and empty text", async () => {
    const tree = "b".repeat(40); const path = "Папка #?/empty.py";
    const dirs = Array.from({ length: 1001 }, (_, i) => ({ path: `dir${i}`, type: "tree", sha: (i + 1).toString(16).padStart(40, "0"), mode: "040000" }));
    const routes: Record<string, RouteMap[string]> = { ...githubRoutes(false) };
    routes[`GET /repos/ada/fixture/git/trees/${tree}`] = (request) => new URL(request.path, "http://fixture").searchParams.has("recursive")
      ? json({ truncated: true, tree: [] }) : json({ truncated: false, tree: [...dirs, { path, type: "blob", sha: "c".repeat(40), mode: "100644", size: 0 }, { path: "link.py", type: "blob", mode: "120000", sha: "c".repeat(40) }, { path: "submodule", type: "commit", mode: "160000", sha: "c".repeat(40) }] });
    for (const dir of dirs) routes[`GET /repos/ada/fixture/git/trees/${dir.sha}`] = json({ truncated: false, tree: [] });
    routes[`GET /repos/ada/fixture/contents/${encodeURI(path).replace(/#/g, "%23").replace(/\?/g, "%3F")}`] = { body: "", headers: { "content-type": "text/plain" } };
    const { read, entities } = await run(GITHUB, routes, GITHUB_FIXTURE.config);
    expect(read.enumeration.result.outcome, JSON.stringify(read.enumeration.result)).toBe("completed");
    expect(entities.filter((e) => e.kind === "directory")).toHaveLength(1001);
    expect(entities.filter((e) => e.kind === "codefile")).toHaveLength(1);
    expect(provider!.requests.filter((request) => request.path.includes("/contents/"))).toHaveLength(1);
    expect(entities.find((e) => e.kind === "codefile")?.stableId).toBe(`code:v1.MTAx.${Buffer.from(path).toString("base64url")}`);
    expect(read.files.some((file) => Buffer.from(file.content ?? []).toString().includes("```text\n\n```"))).toBe(true);
  }, 30000);
  it.each(["nul", "malformed", "unsupported", "oversized"] as const)("GitHub leaves explicit %s refusal with no classifier or decoder replacement", async (variant) => {
    const name = variant === "unsupported" ? "payload.unknown" : "hello.py";
    const routes: Record<string, RouteMap[string]> = { ...githubRoutes(false) };
    routes[`GET /repos/ada/fixture/git/trees/${"b".repeat(40)}`] = json({ truncated: false, tree: [{ path: name, type: "blob", mode: "100644", sha: "c".repeat(40), size: variant === "oversized" ? 32 * 1024 * 1024 + 1 : 2 }] });
    routes[`GET /repos/ada/fixture/contents/${name}`] = { body: variant === "nul" ? new Uint8Array([65, 0]) : new Uint8Array([0xc3, 0x28]), headers: { "content-type": "text/plain" } };
    const { read } = await run(GITHUB, routes, GITHUB_FIXTURE.config);
    expect(read.enumeration.result.outcome, JSON.stringify(read.enumeration.result)).toBe("completed");
    const body = read.files.map((file) => Buffer.from(file.content ?? []).toString()).join("\n");
    expect(body).not.toContain("�");
    if (variant === "malformed") expect(read.files.find((file) => file.object.kind === "codefile")?.object.unretrievable)
      .toEqual({ code: "refused_by_source", detail: "malformed text for declared encoding" });
    else expect(JSON.stringify(read.files.map((file) => file.object))).toMatch(/supported format|unsupported|too_large|invalid_utf8|embedded_nul|not_utf8|NUL|UTF-8/);
    if (variant === "unsupported" || variant === "oversized") expect(provider!.requests.some((request) => request.path.includes("/contents/"))).toBe(false);
  });
  it("GitHub renders actual PR review diff hunks in an adaptive literal multiline fence", async () => {
    const dates = { created_at: "2025-01-01T00:00:00Z", updated_at: "2025-01-02T00:00:00Z" };
    const diff = "@@ -1 +1 @@\n-old\n+new\n```\n<script>literal</script>";
    const { read, entities } = await run(GITHUB, { ...githubRoutes(true),
      "GET /repos/ada/fixture/pulls": json([{ ...dates, number: 1, title: "Review", body: "Pull prose", state: "closed", merged_at: dates.updated_at }]),
      "GET /repos/ada/fixture/pulls/1/files": json([{ filename: "hello.py" }]),
      "GET /repos/ada/fixture/pulls/1/comments": json([{ ...dates, id: 51, body: "Comment prose", path: "hello.py", diff_hunk: diff, user: { login: "ada" } }]),
    }, { ...GITHUB_FIXTURE.config, sync_pull_requests: true });
    expect(read.enumeration.result.outcome, JSON.stringify(read.enumeration.result)).toBe("completed");
    expect(entities.some((e) => e.kind === "prcomment")).toBe(true);
    expect(read.files.map((file) => Buffer.from(file.content ?? []).toString()).join("\n")).toContain("\n````text\n" + diff + "\n````");
  });
  it("GitLab pages membership and tree results, preserves unknown size and fully encodes Unicode raw paths", async () => {
    const path = "dir/Привет #?.py";
    const { read, entities } = await run(GITLAB, { ...gitlabRoutes(false),
      "GET /api/v4/projects": (request) => json(new URL(request.path, "http://fixture").searchParams.get("page") === "1" ? [] : [GITLAB_PROJECT], { "x-next-page": new URL(request.path, "http://fixture").searchParams.get("page") === "1" ? "2" : "" }),
      "GET /api/v4/projects/201/repository/tree": (request) => {
        const params = new URL(request.path, "http://fixture").searchParams;
        if (params.get("path") === "dir") return json([{ type: "blob", mode: "100644", path, id: "e".repeat(40) }], { "x-next-page": "" });
        return json(params.get("page") === "1" ? [{ type: "commit", mode: "160000", path: "submodule", id: "a".repeat(40) }] : [{ type: "tree", mode: "040000", path: "dir", id: "e".repeat(40) }], { "x-next-page": params.get("page") === "1" ? "2" : "" });
      },
      [`GET /api/v4/projects/201/repository/files/${encodeURIComponent(path)}/raw`]: { body: "version https://git-lfs.github.com/spec/v1\noid sha256:" + "a".repeat(64), headers: { "content-type": "text/plain" } },
    });
    expect(read.enumeration.result.outcome, JSON.stringify(read.enumeration.result)).toBe("completed");
    expect(entities.filter((e) => e.kind === "codefile")).toHaveLength(1);
    expect(entities.filter((e) => e.kind === "directory")).toHaveLength(1);
    expect(entities.find((e) => e.kind === "codefile")?.raw.dump.size).toBeNull();
    expect(provider!.requests.filter((r) => r.path.includes("/repository/files/"))).toHaveLength(1);
    expect(provider!.requests.find((r) => r.path.includes("/repository/files/"))?.path).toContain(`${encodeURIComponent(path)}/raw?ref=${GITLAB_SHA}`);
    expect(provider!.requests.every((r) => !r.path.includes("git-lfs"))).toBe(true);
  });
  it("GitLab selects a numeric project without membership listing and preserves issue/MR body kinds", async () => {
    const dates = { created_at: "2025-01-01T00:00:00Z", updated_at: "2025-01-02T00:00:00Z" };
    const { read, entities } = await run(GITLAB, { ...gitlabRoutes(false),
      "GET /api/v4/projects/201/issues": json([{ ...dates, id: 50, iid: 1, title: "Issue", description: "Issue prose", state: "opened" }]),
      "GET /api/v4/projects/201/merge_requests": json([{ ...dates, id: 60, iid: 1, title: "Merge", description: "Merge prose", state: "opened", source_branch: "feature", target_branch: "main" }]),
    }, { project_id: "201" });
    expect(read.enumeration.result.outcome, JSON.stringify(read.enumeration.result)).toBe("completed");
    expect(provider!.requests.some((r) => r.path.startsWith("/api/v4/projects?"))).toBe(false);
    expect(entities.find((e) => e.kind === "issue")?.stableId).toBe("issue:201:50");
    expect(entities.find((e) => e.kind === "mergerequest")?.stableId).toBe("mergerequest:201:60");
    expect(read.files.map((file) => Buffer.from(file.content ?? []).toString()).join("\n")).toMatch(/Issue prose[\s\S]*Merge prose/);
  });
  it("Bitbucket preserves repository and tree pages and refuses foreign next links before HTTP", async () => {
    const routes: RouteMap = { ...bitbucketRoutes(false),
      "GET /2.0/repositories/ada": (request) => new URL(request.path, "http://fixture").searchParams.get("page") === "2" ? json({ values: [BITBUCKET_REPO] }) : json({ values: [], next: "https://api.bitbucket.org/2.0/repositories/ada?page=2" }),
      [`GET /2.0/repositories/ada/fixture/src/${BITBUCKET_SHA}/`]: (request) => new URL(request.path, "http://fixture").searchParams.get("page") === "2" ? json({ values: [{ type: "commit_file", path: "hello.py", size: 26 }] }) : json({ values: [], next: `https://api.bitbucket.org/2.0/repositories/ada/fixture/src/${BITBUCKET_SHA}/?format=meta&page=2` }),
    };
    const { read } = await run(BITBUCKET, routes, BITBUCKET_FIXTURE.config, BITBUCKET_ACCOUNT, BITBUCKET_OWNER);
    expect(read.enumeration.result.outcome, JSON.stringify(read.enumeration.result)).toBe("completed");
    expect(provider!.requests.some((r) => r.path.includes("page=2"))).toBe(true);
    await provider!.close(); provider = undefined;
    const failed = await run(BITBUCKET, { ...bitbucketRoutes(false), "GET /2.0/repositories/ada": json({ values: [], next: "https://foreign.invalid/capability?token=SECRET" }) }, BITBUCKET_FIXTURE.config, BITBUCKET_ACCOUNT, BITBUCKET_OWNER);
    expect(failed.read.enumeration.result.outcome).toBe("failed");
    expect(provider!.requests).toHaveLength(2);
  });
  it.each(["absent-owner", "absent-workspace"] as const)("Bitbucket refuses %s before HTTP", async (variant) => {
    if (variant === "absent-workspace") {
      await expect(run(BITBUCKET, bitbucketRoutes(true), {}, BITBUCKET_ACCOUNT, BITBUCKET_OWNER)).rejects.toThrow();
    } else {
      const { read } = await run(BITBUCKET, bitbucketRoutes(true), BITBUCKET_FIXTURE.config, BITBUCKET_ACCOUNT);
      expect(read.enumeration.result.outcome).toBe("failed");
    }
    expect(provider!.requests).toHaveLength(0);
  });
  it("Pipedrive traverses all five opaque v2 cursors and both numeric v1 offsets with byte-stable data", async () => {
    const routes: Record<string, RouteMap[string]> = { ...pipedriveRoutes() };
    for (const [endpoint, record] of Object.entries(PIPEDRIVE_RECORDS)) {
      const v2 = !["leads", "notes"].includes(endpoint);
      routes[`GET ${v2 ? "/api/v2" : "/v1"}/${endpoint}`] = (request) => {
        const params = new URL(request.path, "http://fixture").searchParams;
        const next = v2 ? params.get("cursor") === "opaque+/=?&" : params.get("start") === "17";
        return json({ success: true, data: next ? [record] : [], additional_data: v2 ? { next_cursor: next ? null : "opaque+/=?&" } : { pagination: { more_items_in_collection: !next, ...(next ? {} : { next_start: 17 }) } } });
      };
    }
    const { read, runtime, entities } = await run(PIPEDRIVE, routes);
    expect(read.enumeration.result.outcome, JSON.stringify(read.enumeration.result)).toBe("completed");
    expect(entities).toHaveLength(7);
    expect(provider!.requests).toHaveLength(15);
    expect(provider!.requests.every((r) => !r.path.includes("api_token") && r.headers["x-api-token"] === KEY)).toBe(true);
    const second = await readStoring(runtime, scope, { connectionId: "018f5b3c-0000-7000-8000-00000000e002" });
    expect(second.files.map((f) => [f.object.path, Buffer.from(f.content ?? []).toString()])).toEqual(read.files.map((f) => [f.object.path, Buffer.from(f.content ?? []).toString()]));
  });
  it.each(["false", "missing-cursor", "repeated-cursor", "malformed-date", "missing-id", "missing-name"] as const)("Pipedrive refuses %s without claiming completion", async (variant) => {
    const record = { ...PIPEDRIVE_RECORDS.persons, ...(variant === "malformed-date" ? { add_time: "not-a-date" } : {}), ...(variant === "missing-id" ? { id: null } : {}), ...(variant === "missing-name" ? { name: null } : {}) };
    const { read } = await run(PIPEDRIVE, { ...pipedriveRoutes(), "GET /api/v2/persons": json({ success: variant !== "false", data: variant === "repeated-cursor" ? [] : [record], additional_data: variant === "missing-cursor" ? {} : { next_cursor: variant === "repeated-cursor" ? "same" : null } }) });
    expect(read.enumeration.result.outcome).toBe("failed");
    expect(provider!.requests.every((r) => !r.path.includes("api_token"))).toBe(true);
    expect(provider!.requests.length).toBeLessThan(5);
  });
  it("Pipedrive's declared empty pass is eight company-shared weighted requests", async () => {
    const { read } = await run(PIPEDRIVE, pipedriveRoutes(true, true));
    expect(read.enumeration.result.outcome).toBe("completed");
    expect(read.files).toHaveLength(0);
    expect(provider!.requests).toHaveLength(8);
    const weighted = provider!.requests.reduce((sum, r) => sum + (r.path.includes("/users/me") ? 2 : r.path.includes("/api/v2/") ? 10 : 20), 0);
    expect(weighted).toBe(92);
  });
});
