import { ConfigService } from "../../src/platform/config/config.service.js";
import { RefreshQueue } from "../../src/modules/vault/refresh-queue.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import { SlackArchiveService } from "../../src/modules/ingestion/sources/slack/archive.service.js";
import { gatingFor } from "../../src/modules/identity/step-up.operations.js";
import { rereadHistoryResponseSchema } from "@moat8/contract";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { decodeSlackParent } from "../../src/modules/ingestion/sources/slack/paths.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { aConnection } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";

describeIntegration("Slack history settings action", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    const slack = api.app.get(SourceRegistry).require("slack");
    Object.assign(slack, { enumeration: { kind: "census", bounded: { decodeParent: decodeSlackParent } } });
  }, 60_000);
  afterAll(async () => { await api?.close(); await google?.close(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
  const enrol = async () => {
    api.resetRegistrationLimit();
    return createTestAccount({ api, google, schema,
      identity: { sub: `history-${newUuidV7()}`, email: `history-${newUuidV7()}@example.com` } });
  };
  const browser = (fixture: TestAccountFixture, path: string, body?: unknown) => fetch(`${api.baseUrl}${path}`, {
    method: body === undefined ? "GET" : "POST", headers: {
      origin: TEST_PUBLIC_ORIGIN, cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
      ...(fixture.browser.csrf ? { [CSRF_HEADER]: fixture.browser.csrf } : {}), "x-moat8-vault": fixture.browser.vault!, "content-type": "application/json",
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  it("durably accepts cold work and replays a lost response without reading Slack", async () => {
    const fixture = await enrol();
    const connectionId = await aConnection(schema, fixture.scope, { sourceType: "slack", config: { horizonDays: 30, selection: [] } });
    const path = `/api/dashboard/connections/${connectionId}/reread-history`;
    const requestId = randomUUID();
    const accepted = await browser(fixture, path, { request_id: requestId });
    expect(accepted.status).toBe(202);
    const result = rereadHistoryResponseSchema.parse(await accepted.json());
    expect(result).toMatchObject({ archive_status: { available: true, state: "queued", kind: "reread", waiting_for_device: true } });
    const replay = await browser(fixture, path, { request_id: requestId });
    expect(replay.status).toBe(202);
    expect(await replay.json()).toEqual(result);
    const config = await browser(fixture, `/api/dashboard/connections/${connectionId}`);
    expect(await config.json()).toMatchObject({ connection: { archive_status: result.archive_status } });
  });
  it("uses owned active capability, central never-step-up and ordinary CSRF/origin protection", async () => {
    const fixture = await enrol(); const other = await enrol();
    const id = await aConnection(schema, fixture.scope, { sourceType: "slack", config: { horizonDays: 30, selection: [] } });
    const path = `/api/dashboard/connections/${id}/reread-history`;
    expect(gatingFor("POST", path)).toBe("never");
    expect((await fixture.client.post(path, {})).status).toBe(403);
    const missing = await browser(fixture, `/api/dashboard/connections/${randomUUID()}/reread-history`, {});
    const foreign = await browser(other, path, {});
    expect(missing.status).toBe(404); expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual(await missing.json());
    const headers = { cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`, "content-type": "application/json" };
    expect((await fetch(`${api.baseUrl}${path}`, { method: "POST", headers, body: "{}" })).status).toBe(403);
    expect((await fetch(`${api.baseUrl}${path}`, { method: "POST", headers: { ...headers,
      "x-moat8-vault": fixture.browser.vault!, [CSRF_HEADER]: fixture.browser.csrf!, origin: "https://another.example" }, body: "{}" })).status).toBe(403);
    expect((await browser(fixture, path, { archive_days: 730 })).status).toBe(400);
    const unsupported = await aConnection(schema, fixture.scope, { sourceType: "fixture" });
    expect((await browser(fixture, `/api/dashboard/connections/${unsupported}/reread-history`, {})).status).toBe(409);
    await schema.query("update connections set state='needs_reconnect' where id=$1", [id]);
    expect((await browser(fixture, path, {})).status).toBe(409);
    await schema.query("update connections set state='disconnected' where id=$1", [id]);
    expect((await browser(fixture, path, {})).status).toBe(404);
    await schema.query("update connections set state='active' where id=$1", [id]);
    await schema.query("update sessions set authenticated_at=now()-interval '2 hours' where account_id=$1", [fixture.accountId]);
    expect((await browser(fixture, path, {})).status).toBe(202);
  });

  it("serializes different launches and enforces 24 elapsed hours after completed work", async () => {
    const fixture = await enrol();
    const id = await aConnection(schema, fixture.scope, { sourceType: "slack", config: { horizonDays: 30, selection: [] } });
    const path = `/api/dashboard/connections/${id}/reread-history`;
    const requestIds = [randomUUID(), randomUUID()];
    const attempts = await Promise.all(requestIds.map((request_id) => browser(fixture, path, { request_id })));
    expect(attempts.map((response) => response.status).sort()).toEqual([202, 409]);
    const accepted = rereadHistoryResponseSchema.parse(await attempts.find((response) => response.status === 202)!.json());
    const deadline = Date.parse(accepted.archive_status.next_manual_at!);
    await schema.query("update slack_archive_operations set lifecycle='completed',completed_at=now() where connection_id=$1", [id]);
    const replay = await browser(fixture, path, { request_id: requestIds[attempts.findIndex((response) => response.status === 202)] });
    expect(replay.status).toBe(202);
    expect(await replay.json()).toMatchObject({ archive_status: { operation_id: accepted.archive_status.operation_id, state: "completed", next_manual_at: accepted.archive_status.next_manual_at } });
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(deadline - 1);
    const denied = await browser(fixture, path, {});
    expect(denied.status).toBe(429); expect(denied.headers.get("retry-after")).toBe("1");
    expect(await denied.json()).toMatchObject({ details: { reason: "history_cooldown", next_manual_at: accepted.archive_status.next_manual_at } });
    vi.setSystemTime(deadline);
    expect((await browser(fixture, path, {})).status).toBe(202);
  });

  it("does not spend cooldown while automatic import is unfinished and survives a failed Redis nudge", async () => {
    const fixture = await enrol();
    const id = await aConnection(schema, fixture.scope, { sourceType: "slack", config: { horizonDays: 30, selection: [] } });
    const path = `/api/dashboard/connections/${id}/reread-history`;
    await api.app.get(SlackArchiveService).start(fixture.scope, id, { origin: "rollout", at: new Date() });
    expect((await browser(fixture, path, {})).status).toBe(409);
    await schema.query("update slack_archive_operations set lifecycle='interrupted' where connection_id=$1", [id]);
    const detail = await browser(fixture, `/api/dashboard/connections/${id}`);
    expect(await detail.json()).toMatchObject({ connection: { archive_status: { kind: "import", state: "paused", next_manual_at: null } } });
    await schema.query("update slack_archive_operations set lifecycle='completed',completed_at=now() where connection_id=$1", [id]);
    await api.app.get(PulseService).pulse(fixture.scope, { manifestVersion: null }, new Date());
    const nudge = vi.spyOn(api.app.get(RefreshQueue), "enqueueArchive").mockRejectedValue(new Error("test Redis unavailable"));
    const requestId = randomUUID();
    const first = await browser(fixture, path, { request_id: requestId });
    expect(first.status).toBe(202);
    const accepted = rereadHistoryResponseSchema.parse(await first.json());
    expect(accepted.archive_status.waiting_for_device).toBe(false);
    const replay = await browser(fixture, path, { request_id: requestId });
    expect(replay.status).toBe(202); expect(await replay.json()).toEqual(accepted);
    expect(nudge).toHaveBeenCalledTimes(2);
  });

  it("accepts history work on Free within quota while enforcement is enabled", async () => {
    const fixture = await enrol();
    const id = await aConnection(schema, fixture.scope, { sourceType: "slack", config: { horizonDays: 30, selection: [] } });
    const config = api.app.get(ConfigService).config;
    Object.assign(config, { billingEnforcementEnabled: true });
    try {
      const response = await browser(fixture, `/api/dashboard/connections/${id}/reread-history`, {});
      expect(response.status).toBe(202);
      expect(rereadHistoryResponseSchema.parse(await response.json()).archive_status.state).toBe("queued");
    } finally { Object.assign(config, { billingEnforcementEnabled: false }); }
  });

  it.each(["over-limit", "tariff-paused"])("refuses %s history work without accepting an operation or consuming cooldown", async (stop) => {
    const fixture = await enrol();
    const id = await aConnection(schema, fixture.scope, { sourceType: "slack", config: { horizonDays: 30, selection: [] } });
    const config = api.app.get(ConfigService).config;
    if (stop === "over-limit") {
      for (let n = 0; n < 3; n++) await aConnection(schema, fixture.scope, { sourceType: "fixture" });
    } else await schema.query("update connections set tariff_paused=true where id=$1", [id]);
    // Free quota and tariff pause exist only while billing is switched on [billing-feature-switch].
    Object.assign(config, { billingEnabled: true, billingEnforcementEnabled: true });
    try {
      const response = await browser(fixture, `/api/dashboard/connections/${id}/reread-history`, {});
      expect(response.status).toBe(409);
      expect((await schema.query("select count(*) from slack_archive_operations where connection_id=$1", [id])).rows[0]!.count).toBe("0");
      const detail = await browser(fixture, `/api/dashboard/connections/${id}`);
      expect(await detail.json()).toMatchObject({ connection: { archive_status: { state: "idle", next_manual_at: null, disabled_reason: "platform_access" } } });
    } finally { Object.assign(config, { billingEnabled: false, billingEnforcementEnabled: false }); }
  });

  it("withholds the native action until bounded Slack capability is enabled", async () => {
    const fixture = await enrol();
    const id = await aConnection(schema, fixture.scope, { sourceType: "slack", config: { horizonDays: 30, selection: [] } });
    const plugin = api.app.get(SourceRegistry).require("slack"); const previous = plugin.enumeration;
    Object.assign(plugin, { enumeration: { kind: "census" } });
    try {
      const detail = await browser(fixture, `/api/dashboard/connections/${id}`);
      expect(await detail.json()).not.toHaveProperty("connection.archive_status");
      const response = await browser(fixture, `/api/dashboard/connections/${id}/reread-history`, {});
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ details: { reason: "history_unavailable" } });
    } finally { Object.assign(plugin, { enumeration: previous }); }
  });

  it("accepts a recent-only manual reread when internal depth equals the public refresh window", async () => {
    const fixture = await enrol();
    const id = await aConnection(schema, fixture.scope, { sourceType: "slack", config: { horizonDays: 30, selection: [] } });
    const config = api.app.get(ConfigService).config; const depth = config.slackArchiveDays;
    Object.assign(config, { slackArchiveDays: 30 });
    try {
      const response = await browser(fixture, `/api/dashboard/connections/${id}/reread-history`, {});
      expect(response.status).toBe(202);
      expect(rereadHistoryResponseSchema.parse(await response.json()).archive_status).toMatchObject({ state: "queued", kind: "reread" });
    } finally { Object.assign(config, { slackArchiveDays: depth }); }
  });

});
