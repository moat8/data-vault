import { type MockInstance, afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { AnalyticsService } from "../../src/platform/analytics/analytics.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { ensureConnection } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi, postAsBrowser } from "../support/sign-in.js";

/**
 * **`setup_code_created`**  — sent by the
 * real mint route as the session's Account: whether the code covers every Source and whether it
 * filters, never which Sources, which filters or the Device's name.
 */
describeIntegration("setup code events", () => {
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

  const enrol = (): Promise<TestAccountFixture> => {
    api.resetRegistrationLimit();
    const nonce = newUuidV7();
    return createTestAccount({ api, google, schema, identity: { sub: `codes-${nonce}`, email: `codes-${nonce}@example.com` } });
  };

  const mint = (fixture: TestAccountFixture, body: object): Promise<Response> =>
    postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, { device_name: "a laptop", ...body });

  const sent = () => capture.mock.calls.filter(([event]) => event === "setup_code_created");

  it("a code for every Source sends scope all, unfiltered", async () => {
    const fixture = await enrol();
    capture.mockClear();

    expect((await mint(fixture, { sources: "all" })).status).toBe(201);

    expect(sent()).toEqual([
      ["setup_code_created", { accountId: fixture.accountId }, { scope: "all", has_filters: false }],
    ]);
  });

  it("a code for chosen Sources sends scope chosen, with and without a filter", async () => {
    const fixture = await enrol();
    const connectionId = await ensureConnection(schema, fixture.scope, newUuidV7());
    capture.mockClear();

    expect((await mint(fixture, { sources: [connectionId] })).status).toBe(201);
    expect(
      (await mint(fixture, { sources: [connectionId], file_filters: { [connectionId]: { include: ["invoice"] } } })).status,
    ).toBe(201);
    // A filter of blanks matches nothing and is stored as no filter, so the code is unfiltered.
    expect(
      (await mint(fixture, { sources: [connectionId], file_filters: { [connectionId]: { include: ["  "] } } })).status,
    ).toBe(201);

    expect(sent()).toEqual([
      ["setup_code_created", { accountId: fixture.accountId }, { scope: "chosen", has_filters: false }],
      ["setup_code_created", { accountId: fixture.accountId }, { scope: "chosen", has_filters: true }],
      ["setup_code_created", { accountId: fixture.accountId }, { scope: "chosen", has_filters: false }],
    ]);
  });

  it("a refused mint sends nothing", async () => {
    const fixture = await enrol();
    capture.mockClear();

    expect((await mint(fixture, { sources: [] })).status).toBe(400);

    expect(sent()).toEqual([]);
  });
});
