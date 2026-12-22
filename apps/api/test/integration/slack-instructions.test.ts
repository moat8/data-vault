import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import type { IncomingMessage, Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ClientInfo, type LocalVault, claimLocalVault, createMoat8V1Backend, loadState, runPulseLoop } from "@moat8/client-core";
import { instructionsSnapshotSchema } from "@moat8/contract";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { defineSlackSource } from "../../src/modules/ingestion/sources/slack/slack.js";
import { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import { ReconciliationService } from "../../src/modules/vault/reconciliation.service.js";
import { ManifestFilesRepository } from "../../src/modules/vault/manifest-files.repository.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount, type TestAccountFixture } from "../support/account-fixture.js";
import { refreshWith, quickLadder } from "../support/bounded-refresh.js";
import { aConnection, reconcileLive } from "../support/connection-fixture.js";
import { aCompletedPartialEnumeration, anObject } from "../support/enumeration.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { startFakeSlack, type FakeSlack } from "../support/fake-slack.js";
import { requireDatabaseUrl } from "../support/integration-env.js";
import { bootApi, postAsBrowser, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi } from "../support/sign-in.js";

const NOW = Date.UTC(2026, 2, 4, 12);
const ts = (daysAgo: number, hour = 9): string => `${Math.floor((NOW - daysAgo * 86_400_000) / 1000) + hour * 3600}.000000`;

describeIntegration("Slack instruction catalogs through ingestion, Device HTTP and the shared client", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let slack: FakeSlack;
  let api: TestApi;
  const paths: string[] = [];
  const client: ClientInfo = { id: newUuidV7(), name: "Slack instructions", version: "9.9.9", platform: "test", kind: "cli" };

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
  });
  beforeEach(async () => {
    slack = await startFakeSlack();
    slack.listPageSize = 200;
    // Keep the production Source identity/layout; only its external endpoints and clock change.
    Object.assign(api.app.get(SourceRegistry).require("slack"), defineSlackSource(slack.endpoints, () => NOW));
  });
  afterEach(async () => {
    api.resetRegistrationLimit();
    slack.rewriteResponse("conversations.list");
    await slack.close();
    await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  });
  afterAll(async () => {
    await api?.close();
    await google?.close();
  });

  async function enrol(): Promise<TestAccountFixture> {
    api.resetRegistrationLimit();
    const id = newUuidV7();
    return createTestAccount({ api, google, schema, identity: { sub: id, email: `${id}@example.com` } });
  }

  async function connect(fixture: TestAccountFixture, selection: readonly string[] = []): Promise<string> {
    const response = await postAsBrowser(api, "/api/dashboard/connections/token", fixture.browser, {
      source_type: "slack", config: { selection, horizonDays: 30 }, token: "xoxp-instructions-test",
    });
    expect(response.status).toBe(201);
    return (await response.json() as { connection_id: string }).connection_id;
  }

  async function ingest(fixture: TestAccountFixture, connectionId: string): Promise<void> {
    expect((await fixture.client.post("/api/device/pulse", { manifest_version: null })).status).toBe(200);
    // Drive the real refresh job directly with the established no-delay provider budget/retry seam.
    expect(await refreshWith(api.app, quickLadder()).readConnection(fixture.scope, connectionId, new Date())).toEqual({ kind: "read" });
  }

  async function localVault(fixture: TestAccountFixture): Promise<LocalVault> {
    const path = await mkdtemp(join(tmpdir(), "moat8-slack-instructions-"));
    paths.push(path);
    claimLocalVault(path, { vaultId: fixture.scope.vaultId, installId: client.id, clientKind: "cli" });
    return { vaultId: fixture.scope.vaultId, label: "Slack", path };
  }

  async function tick(fixture: TestAccountFixture, vault: LocalVault, token = fixture.accessToken, baseUrl = api.baseUrl): Promise<void> {
    const backend = createMoat8V1Backend({ baseUrl, maxRetries: 0 }).connect({
      baseUrl, token, vaultId: fixture.scope.vaultId, client,
    });
    const abort = new AbortController();
    await runPulseLoop(backend, vault, {
      signal: abort.signal, clock: { now: () => Date.now(), sleep: async () => { abort.abort(); } }, sync: { attempts: 1 },
    });
  }

  async function snapshot(fixture: TestAccountFixture) {
    const response = await fixture.client.get("/api/device/instructions");
    expect(response.status).toBe(200);
    return instructionsSnapshotSchema.parse(await response.json());
  }

  it("upgrades a legacy Local Vault after an interrupted catalog backfill and expired Buffer", async () => {
    const channel = "CUPGRADE";
    slack.addChannel({ id: channel, name: "retained-reference" });
    slack.post({ channelId: channel, ts: ts(2), text: "original provider message" });
    const fixture = await enrol();
    const id = await connect(fixture, [channel]);
    await ingest(fixture, id);
    const { items: data } = await (await fixture.client.get("/api/device/manifest")).json() as { items: { path: string; kind: string }[] };
    const day = data.find((item) => item.path.includes("/days/"))!;
    const directory = day.path.split("/").slice(0, 2).join("/");
    const legacy = anObject({ sourceType: "slack", sourceObjectId: slack.teamId, kind: "slackWorkspace",
      path: `${directory}/README__${slack.teamId}.md`, body: "legacy reference, never parsed", version: "legacy-matching-version" });
    await reconcileLive(api.app.get(ReconciliationService), schema, fixture.scope,
      aCompletedPartialEnumeration(id, "incremental", [legacy]));
    await api.app.get(DeliveryBufferService).store(fixture.scope, legacy.contentHash!, Buffer.from("legacy reference, never parsed"));
    await schema.query("update connections set instruction_catalog_sealed=null,instruction_catalog_revision=null,cursor='legacy-quiescence' where id=$1", [id]);
    const vault = await localVault(fixture);
    await tick(fixture, vault);
    const original = await readFile(join(vault.path, day.path), "utf8");
    expect(await readFile(join(vault.path, legacy.path), "utf8")).toBe("legacy reference, never parsed");

    await schema.query("update buffer_objects set expires_at=now()-interval '1 day' where vault_id=$1", [fixture.scope.vaultId]);
    await api.app.get(DeliveryBufferService).sweep(new Date());
    slack.rewriteResponse("conversations.list", () => ({ ok: false, error: "missing_scope", needed: "channels:read" }));
    expect(await refreshWith(api.app, quickLadder()).readConnection(fixture.scope, id, new Date())).toEqual({ kind: "failed" });
    await tick(fixture, vault);
    expect(await readFile(join(vault.path, legacy.path), "utf8")).toBe("legacy reference, never parsed");
    expect(await readFile(join(vault.path, day.path), "utf8")).toBe(original);

    slack.rewriteResponse("conversations.list");
    await ingest(fixture, id);
    await tick(fixture, vault);
    expect(await lstat(join(vault.path, legacy.path)).catch(() => null)).toBeNull();
    expect(await readFile(join(vault.path, day.path), "utf8")).toBe(original);
    expect(await readFile(join(vault.path, "slack/AGENTS.md"), "utf8")).toContain("retained-reference");
    expect(Object.keys((await loadState(vault.path)).files)).toEqual([day.path]);
    expect((await loadState(vault.path)).deliveryReport).toMatchObject({ listed: 1, written: 0, present: 1, missing: 0 });
  }, 60_000);

  it("updates read-all channels from ordinary reads and keeps new messages out of the guide version", async () => {
    const channel = "CINSTRUCTION1";
    slack.addChannel({ id: channel, name: "general" });
    slack.post({ channelId: channel, ts: ts(2), text: "first message" });
    const fixture = await enrol();
    const id = await connect(fixture);
    const initialRead = slack.requests.length;
    await ingest(fixture, id);
    expect(slack.requests.slice(initialRead).map((request) => request.split("?")[0]).sort()).toEqual([
      "auth.test", "conversations.history", "conversations.history", "conversations.list", "usergroups.list", "users.list",
    ]);
    const vault = await localVault(fixture);
    const requests: string[] = [];
    const record = (request: IncomingMessage): void => { requests.push(request.url ?? ""); };
    const server = api.app.getHttpServer() as Server;
    server.on("request", record);
    try {
      const providerMark = slack.requests.length;
      await tick(fixture, vault);
      const first = await snapshot(fixture);
      const guide = await readFile(join(vault.path, "slack/AGENTS.md"), "utf8");
      expect(guide).toContain(channel);
      expect(guide).toContain("general");
      expect(await readFile(join(vault.path, "slack/CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n");
      expect(slack.requests.slice(providerMark)).toEqual([]);
      const instructionFetches = requests.filter((path) => path === "/api/device/instructions").length;

      slack.post({ channelId: channel, ts: ts(1), text: "ordinary new message" });
      await ingest(fixture, id);
      await tick(fixture, vault);
      expect(requests.filter((path) => path === "/api/device/instructions")).toHaveLength(instructionFetches);
      expect((await snapshot(fixture)).version).toBe(first.version);
      expect(Object.keys((await loadState(vault.path)).files).some((path) => path.includes("2026-03-03"))).toBe(true);

      const added = "CINSTRUCTION2";
      slack.addChannel({ id: added, name: "new-project" });
      slack.post({ channelId: added, ts: ts(1), text: "new channel message" });
      await ingest(fixture, id);
      await tick(fixture, vault);
      expect(await readFile(join(vault.path, "slack/AGENTS.md"), "utf8")).toContain(added);
      expect((await snapshot(fixture)).version).not.toBe(first.version);

      slack.renameChannel(channel, "renamed-general");
      slack.post({ channelId: channel, ts: ts(0, -3), text: "message after rename" });
      await ingest(fixture, id);
      await tick(fixture, vault);
      const renamed = await readFile(join(vault.path, "slack/AGENTS.md"), "utf8");
      expect(renamed).toContain("renamed-general");
      expect(renamed).toContain(`general__${channel}`);
      expect(renamed).toContain(`renamed-general__${channel}`);
      expect((await snapshot(fixture)).version).not.toBe(first.version);

      slack.removeChannel(added);
      await ingest(fixture, id);
      await tick(fixture, vault);
      expect(await readFile(join(vault.path, "slack/AGENTS.md"), "utf8")).not.toContain(added);
      const manifest = await fixture.client.get("/api/device/manifest");
      const { items } = await manifest.json() as { items: { kind: string }[] };
      expect(items.some((item) => item.kind === "slackWorkspace")).toBe(false);
      expect((await loadState(vault.path)).deliveryReport?.listed).toBe(items.length);
    } finally {
      server.off("request", record);
    }
  }, 60_000);

  it("projects filename-filtered channels and history per Connection, excluding unselected and ungranted data", async () => {
    const alpha = "CVISIBLEALPHA";
    const beta = "CFILTEREDBETA";
    const other = "COTHERSLACK";
    const secret = "CUNSELECTEDSECRET";
    for (const [id, name] of [[alpha, "alpha-old"], [beta, "beta-secret"], [other, "other-team"], [secret, "unselected-secret"]]) {
      slack.addChannel({ id: id!, name: name!, previousNames: ["never-visible-history"] });
      slack.post({ channelId: id!, ts: ts(2), text: name });
    }
    const fixture = await enrol();
    slack.teamId = "TGUIDEA";
    const first = await connect(fixture, [alpha, beta]);
    await ingest(fixture, first);
    slack.renameChannel(alpha, "alpha-current");
    slack.post({ channelId: alpha, ts: ts(1), text: "current name" });
    await ingest(fixture, first);
    slack.teamId = "TGUIDEB";
    const second = await connect(fixture, [other]);
    await ingest(fixture, second);
    slack.teamId = "TGUIDEC";
    const ungranted = await connect(fixture, [secret]);
    await ingest(fixture, ungranted);
    const minted = await postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, {
      device_name: "filtered Slack", sources: [first, second], file_filters: { [first]: { include: [alpha] } },
    });
    expect(minted.status).toBe(201);
    const { code } = await minted.json() as { code: string };
    const redeemed = await fetch(`${api.baseUrl}/api/device/redeem`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, device_name: "filtered Slack" }),
    });
    expect(redeemed.status).toBe(200);
    const { access_token: token } = await redeemed.json() as { access_token: string };
    const vault = await localVault(fixture);
    const mark = slack.requests.length;
    await tick(fixture, vault, token);
    const guide = await readFile(join(vault.path, "slack/AGENTS.md"), "utf8");
    expect(guide).toContain(`## Connection ${first}`);
    expect(guide).toContain(`## Connection ${second}`);
    expect(guide).toContain(alpha);
    expect(guide).toContain(other);
    expect(guide).toContain("alpha-old");
    expect(guide).toContain("alpha-current");
    for (const hidden of [beta, secret, ungranted, "never-visible-history", "beta-secret", "unselected-secret"]) {
      expect(guide).not.toContain(hidden);
    }
    expect(slack.requests.slice(mark)).toEqual([]);
    const files = Object.keys((await loadState(vault.path)).files);
    expect(files.some((path) => path.includes(alpha))).toBe(true);
    expect(files.some((path) => path.includes(beta) || path.includes(secret))).toBe(false);
  }, 60_000);

  it("retains the last successful catalog when channel listing fails or a body read is truncated", async () => {
    const channel = "CRETENTION";
    slack.addChannel({ id: channel, name: "retained-name" });
    slack.post({ channelId: channel, ts: ts(2), text: "retained message" });
    const fixture = await enrol();
    const id = await connect(fixture, [channel]);
    await ingest(fixture, id);
    const before = await snapshot(fixture);
    const bodyFetchBudgetBytes = 5000;

    slack.renameChannel(channel, "not-yet-authoritative");
    slack.rewriteResponse("conversations.list", () => ({ ok: false, error: "missing_scope", needed: "channels:read" }));
    expect(await refreshWith(api.app, quickLadder()).readConnection(fixture.scope, id, new Date())).toEqual({ kind: "failed" });
    expect(await snapshot(fixture)).toEqual(before);
    slack.rewriteResponse("conversations.list");

    slack.post({ channelId: channel, ts: ts(1), text: "a new message exceeding the bounded body budget" });
    for (let day = 3; day <= 24; day++) slack.post({ channelId: channel, ts: ts(day), text: `new day ${day}` });
    // Each four-parent fetch batch fits; the whole changed corpus does not.
    const bounded = refreshWith(api.app, { ...quickLadder(), bounds: { bodyFetchBudgetBytes, firstPortionMs: 0, portionEveryMs: 0 } });
    await bounded.readConnection(fixture.scope, id, new Date());
    const truncated = await snapshot(fixture);
    const guide = truncated.files.find((file) => file.path === "slack/AGENTS.md")!.content;
    expect(guide).toContain("| retained-name |");
    expect(guide).not.toContain("| not-yet-authoritative |");
    let current = guide;
    for (let pass = 0; pass < 3 && !current.includes("| not-yet-authoritative |"); pass++) {
      await bounded.readConnection(fixture.scope, id, new Date());
      current = (await snapshot(fixture)).files.find((file) => file.path === "slack/AGENTS.md")!.content;
    }
    expect(current).toContain("| not-yet-authoritative |");
  }, 60_000);

  it("backfills an unchanged existing Connection after Buffer expiry and delivers the same guide from a cold API cache", async () => {
    const channel = "CBACKFILL";
    slack.addChannel({ id: channel, name: "quiet-channel" });
    slack.post({ channelId: channel, ts: ts(2), text: "quiet old message" });
    const fixture = await enrol();
    const id = await connect(fixture, [channel]);
    await ingest(fixture, id);
    const before = await snapshot(fixture);
    await schema.query("update connections set instruction_catalog_sealed=null,instruction_catalog_revision=null where id=$1", [id]);
    await schema.query("update buffer_objects set expires_at=now()-interval '1 day' where vault_id=$1", [fixture.scope.vaultId]);
    expect((await api.app.get(DeliveryBufferService).sweep(new Date())).collected).toBeGreaterThan(0);
    const mark = slack.requests.length;
    await ingest(fixture, id);
    expect(slack.requests.slice(mark).map((request) => request.split("?")[0]).sort()).toEqual([
      "auth.test", "conversations.history", "conversations.list", "usergroups.list", "users.list",
    ]);
    expect(await snapshot(fixture)).toEqual(before);

    const coldApi = await bootApi({ schema: schema.name, googleUrl: google.url });
    try {
      const vault = await localVault(fixture);
      const providerMark = slack.requests.length;
      await tick(fixture, vault, fixture.accessToken, coldApi.baseUrl);
      expect(await readFile(join(vault.path, "slack/AGENTS.md"), "utf8")).toBe(
        before.files.find((file) => file.path === "slack/AGENTS.md")!.content,
      );
      expect(slack.requests.slice(providerMark)).toEqual([]);
      expect((await loadState(vault.path)).deliveryReport).toMatchObject({ listed: 1, written: 0, missing: 1 });
    } finally {
      await coldApi.close();
    }
  }, 60_000);

  it("bounds visibility results by channel directories and measures actual scoped query work", async () => {
    const fixture = await enrol();
    const foreign = await enrol();
    const first = await aConnection(schema, fixture.scope, { sourceType: "slack" });
    const second = await aConnection(schema, fixture.scope, { sourceType: "slack" });
    const unrelated = await aConnection(schema, foreign.scope, { sourceType: "slack" });
    for (const [vaultId, connectionId, workspace, count] of [
      [fixture.scope.vaultId, first, "TPERF1", 3000], [fixture.scope.vaultId, second, "TPERF2", 3000],
      [foreign.scope.vaultId, unrelated, "TFOREIGN", 12000],
    ] as const) {
      // Representative Manifest corpus, not provider ingestion: this seam measures the actual SQL plan.
      await schema.query(`insert into manifest_files
        (id,vault_id,connection_id,source_type,source_object_id,kind,path,content_hash,size_bytes)
        select gen_random_uuid(),$1,$2,'slack','perf-'||n,'slackDay',
          'slack/'||$3||'/channel-'||(n%3)||'__CPERF'||(n%3)||'/days/2026/03/file-'||n||'.md',repeat('a',64),1
        from generate_series(1,$4::int) n`, [vaultId, connectionId, workspace, count]);
    }
    await schema.query("analyze manifest_files");
    const pool = new pg.Pool({ connectionString: requireDatabaseUrl(), options: `-c search_path=${schema.name}`, max: 1 });
    const queries: { text: string; params: unknown[] }[] = [];
    const database = drizzle({ client: pool, logger: { logQuery: (text, params) => { queries.push({ text, params }); } } });
    try {
      const repository = new ManifestFilesRepository(database);
      const declaration = [{ sourceType: "slack", pathDepth: 3, kinds: ["slackDay", "slackThread"] }];
      expect(await repository.instructionDirectories(fixture.scope, "all", {}, declaration)).toHaveLength(6);
      expect(await repository.instructionDirectories(fixture.scope, [first], {
        [first]: { include: ["file-"], exclude: ["file-1"] },
      }, declaration)).toHaveLength(3);
      expect(queries).toHaveLength(2);
      type Plan = { "Node Type": string; "Relation Name"?: string; "Actual Rows": number; "Actual Loops": number; "Rows Removed by Filter"?: number; Plans?: Plan[] };
      const work = [];
      for (const query of queries) {
        const explained = await pool.query<{ "QUERY PLAN": { Plan: Plan }[] }>(`explain (analyze,buffers,format json) ${query.text}`, query.params);
        const root = explained.rows[0]!["QUERY PLAN"][0]!.Plan;
        const nodes = [root];
        for (let at = 0; at < nodes.length; at++) nodes.push(...(nodes[at]!.Plans ?? []));
        const scans = nodes.filter((node) => node["Relation Name"] === "manifest_files");
        const scanned = scans.reduce((sum, node) => sum + (node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0)) * node["Actual Loops"], 0);
        expect(scanned).toBeLessThanOrEqual(18000);
        expect(root["Actual Rows"]).toBeLessThanOrEqual(6);
        work.push({ returned: root["Actual Rows"], scanned, scans: scans.map((node) => node["Node Type"]) });
      }
      process.stdout.write(`Slack guide visibility: ${JSON.stringify({ ownFiles: 6000, unrelatedFiles: 12000, work })}\n`);
    } finally {
      await pool.end();
    }
  }, 60_000);
});
