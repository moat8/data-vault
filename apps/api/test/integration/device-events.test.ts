import { type MockInstance, afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { DeliveriesRepository } from "../../src/modules/vault/deliveries.repository.js";
import { AnalyticsService } from "../../src/platform/analytics/analytics.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi, postAsBrowser } from "../support/sign-in.js";

/**
 * **`device_enrolled`, `device_first_seen`**  — sent by the real redeem route and the real bearer authenticator as the Vault's
 * Account. Only the folded platform and a version that parses; never the name the client reports,
 * which embeds a hostname.
 */
describeIntegration("device events", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let capture: MockInstance<AnalyticsService["capture"]>;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    capture = vi.spyOn(api.app.get(AnalyticsService), "capture").mockImplementation(() => undefined);
  }, 60_000);

  afterEach(() => capture.mockClear());

  afterAll(async () => {
    vi.restoreAllMocks();
    await api.close();
    await google.close();
  });

  const sent = (event: string) => capture.mock.calls.filter(([name]) => name === event);

  /** An Account with one enrolled, never-used Device — its own `device_enrolled` already landed. */
  const enrol = async (): Promise<TestAccountFixture> => {
    api.resetRegistrationLimit();
    const nonce = newUuidV7();
    const fixture = await createTestAccount({ api, google, schema, identity: { sub: `devices-${nonce}`, email: `devices-${nonce}@example.com` } });
    await vi.waitFor(() => expect(sent("device_enrolled").length).toBeGreaterThan(0));
    return fixture;
  };
  const settled = () => new Promise((resolve) => setTimeout(resolve, 250));

  const redeem = async (fixture: TestAccountFixture, headers: Record<string, string>): Promise<Response> => {
    const minted = await postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, { device_name: "a laptop", sources: "all" });
    const { code } = (await minted.json()) as { code: string };
    return fetch(`${api.baseUrl}/api/device/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ code, device_name: "Alices-MacBook-Pro · CLI" }),
    });
  };

  it("a redeem sends device_enrolled with the folded platform and the version", async () => {
    const fixture = await enrol();
    capture.mockClear();

    expect(
      (
        await redeem(fixture, {
          "x-moat8-client-name": "Alices-MacBook-Pro · CLI",
          "x-moat8-client-version": "1.4.2",
          "x-moat8-client-platform": "darwin",
        })
      ).status,
    ).toBe(200);
    expect(
      (await redeem(fixture, { "x-moat8-client-version": "not a version", "x-moat8-client-platform": "freebsd" })).status,
    ).toBe(200);

    await vi.waitFor(() =>
      expect(sent("device_enrolled")).toEqual([
        ["device_enrolled", { accountId: fixture.accountId }, { platform: "darwin", app_version: "1.4.2" }, {}],
        ["device_enrolled", { accountId: fixture.accountId }, { platform: "other" }, {}],
      ]),
    );
  });

  it("the first authenticated request sends device_first_seen once", async () => {
    const fixture = await enrol();
    capture.mockClear();
    const manifest = () => fixture.client.get("/api/device/manifest", { headers: { "x-moat8-client-platform": "linux" } });

    expect((await manifest()).status).toBe(200);
    await vi.waitFor(() =>
      expect(sent("device_first_seen")).toEqual([
        [
          "device_first_seen",
          { accountId: fixture.accountId },
          { platform: "linux" },
          { at: expect.any(Date), onceKey: fixture.deviceId },
        ],
      ]),
    );
    const at = sent("device_first_seen")[0]?.[3]?.at;
    const { rows } = await schema.query<{ last_seen_at: Date }>("select last_seen_at from devices where id = $1", [fixture.deviceId]);
    expect(at).toEqual(rows[0]?.last_seen_at);

    // Past the throttle, so `last_seen_at` is written again — but it is no longer the first time.
    await schema.query("update devices set last_seen_at = now() - interval '1 hour' where id = $1", [fixture.deviceId]);
    capture.mockClear();
    expect((await manifest()).status).toBe(200);
    await settled();
    expect(sent("device_first_seen")).toEqual([]);
  });

  it("a capture that throws never fails an authentication", async () => {
    const fixture = await enrol();
    capture.mockImplementation(() => {
      throw new Error("analytics is down");
    });
    try {
      expect((await fixture.client.get("/api/device/manifest")).status).toBe(200);
      await vi.waitFor(() => expect(sent("device_first_seen")).toHaveLength(1));
    } finally {
      capture.mockImplementation(() => undefined);
    }
  });

  const report = (manifestVersion: string, counts: { written: number; present: number }) => ({
    manifest_version: manifestVersion,
    last_sync: {
      manifest_version: manifestVersion,
      listed: counts.written + counts.present,
      ...counts,
      missing: 0,
      failed: 0,
      too_large: 0,
      finished_at: "2026-09-29T10:00:00.000Z",
    },
  });

  it("the first report with files on disk sends device_files_delivered, and only the first", async () => {
    const fixture = await enrol();
    const pulse = (body: object) => fixture.client.post("/api/device/pulse", body);
    // An empty first pass has delivered nothing yet.
    expect((await pulse(report("1", { written: 0, present: 0 }))).status).toBe(200);
    await settled();
    capture.mockClear();
    const checked = vi.spyOn(DeliveriesRepository.prototype, "deliveredBefore");

    // A first pass writes what it downloaded; nothing was on disk before it.
    expect((await pulse(report("2", { written: 3, present: 0 }))).status).toBe(200);
    await vi.waitFor(() =>
      expect(sent("device_files_delivered")).toEqual([
        ["device_files_delivered", { accountId: fixture.accountId }, {}, { at: expect.any(Date), onceKey: fixture.deviceId }],
      ]),
    );
    expect(checked).toHaveBeenCalledTimes(1);

    // The same version reported again is an update of its row: no check, no event.
    expect((await pulse(report("2", { written: 0, present: 3 }))).status).toBe(200);
    // A new version is a new row, so it is checked once — and files were delivered before.
    expect((await pulse(report("3", { written: 0, present: 3 }))).status).toBe(200);
    await settled();
    expect(checked).toHaveBeenCalledTimes(2);
    expect(sent("device_files_delivered")).toHaveLength(1);
    checked.mockRestore();
  });

  it("a check that throws never fails the pulse", async () => {
    const fixture = await enrol();
    capture.mockClear();
    const checked = vi.spyOn(DeliveriesRepository.prototype, "deliveredBefore").mockRejectedValue(new Error("db gone"));
    try {
      expect((await fixture.client.post("/api/device/pulse", report("1", { written: 2, present: 0 }))).status).toBe(200);
      await settled();
      expect(checked).toHaveBeenCalledTimes(1);
      expect(sent("device_files_delivered")).toEqual([]);
    } finally {
      checked.mockRestore();
    }
  });

  it("a refused redeem sends nothing", async () => {
    await enrol();
    capture.mockClear();

    const response = await fetch(`${api.baseUrl}/api/device/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "M8-AAAA-AAAA-AAAA", device_name: "a laptop" }),
    });

    expect(response.status).toBe(401);
    await settled();
    expect(sent("device_enrolled")).toEqual([]);
  });
});
