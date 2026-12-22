import { dashboardAccountResponseSchema, setAnalyticsObjectionResponseSchema } from "@moat8/contract";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { ANALYTICS_OBJECTIONS, type AnalyticsObjections } from "../../src/platform/analytics/analytics.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import {
  TEST_CLIENT_ID,
  TEST_CLIENT_SECRET,
  type TestApi,
  bootApi,
  getAsBrowser,
  putAsBrowser,
} from "../support/sign-in.js";

/**
 * **An Account objects to product analytics, and the sender's check sees it**. The route writes `accounts.analytics_objected_at`; the check the sender asks before
 * every batch is the application's own bound instance, reading the same row.
 */
describeIntegration("PUT /api/dashboard/account/analytics", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let objections: AnalyticsObjections;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    objections = api.app.get<AnalyticsObjections>(ANALYTICS_OBJECTIONS);
  }, 60_000);

  afterEach(() => {
    api.resetRegistrationLimit();
  });

  afterAll(async () => {
    await api.close();
    await google.close();
  });

  const enrol = (): Promise<TestAccountFixture> => {
    const nonce = newUuidV7();
    return createTestAccount({ api, google, schema, identity: { sub: nonce, email: `${nonce}@example.com` } });
  };

  const set = (fixture: TestAccountFixture, objected: unknown, browser = fixture.browser) =>
    putAsBrowser(api, "/api/dashboard/account/analytics", browser, { objected });

  const readAccount = async (fixture: TestAccountFixture) =>
    dashboardAccountResponseSchema.parse(await (await getAsBrowser(api, "/api/dashboard/account", fixture.browser)).json());

  it("starts with no objection, and the Settings read says so", async () => {
    const fixture = await enrol();

    expect((await readAccount(fixture)).analytics_objected_at).toBeNull();
    expect(await objections.objectedAmong([fixture.accountId])).toEqual(new Set());
  });

  it("records an objection the sender's check then sees, for this Account and no other", async () => {
    const fixture = await enrol();
    const bystander = await enrol();

    const response = await set(fixture, true);

    expect(response.status).toBe(200);
    const stored = setAnalyticsObjectionResponseSchema.parse(await response.json()).analytics_objected_at;
    expect(stored).not.toBeNull();
    expect((await readAccount(fixture)).analytics_objected_at).toBe(stored);
    expect(await objections.objectedAmong([fixture.accountId, bystander.accountId, "anon-not-an-account"])).toEqual(
      new Set([fixture.accountId]),
    );
  });

  it("keeps the first time when the objection is made again", async () => {
    const fixture = await enrol();

    const first = setAnalyticsObjectionResponseSchema.parse(await (await set(fixture, true)).json());
    const again = setAnalyticsObjectionResponseSchema.parse(await (await set(fixture, true)).json());

    expect(again.analytics_objected_at).toBe(first.analytics_objected_at);
  });

  it("withdraws the objection, and the check stops seeing it", async () => {
    const fixture = await enrol();
    await set(fixture, true);

    const response = await set(fixture, false);

    expect(response.status).toBe(200);
    expect(setAnalyticsObjectionResponseSchema.parse(await response.json()).analytics_objected_at).toBeNull();
    expect((await readAccount(fixture)).analytics_objected_at).toBeNull();
    expect(await objections.objectedAmong([fixture.accountId])).toEqual(new Set());
  });

  it("refuses a body that is not a boolean, and changes nothing", async () => {
    const fixture = await enrol();

    const response = await set(fixture, "yes");

    expect(response.status).toBe(400);
    expect((await readAccount(fixture)).analytics_objected_at).toBeNull();
  });

  it("is refused without the CSRF token, like every write", async () => {
    const fixture = await enrol();

    const response = await set(fixture, true, { session: fixture.browser.session });

    expect(response.status).toBe(403);
    expect((await readAccount(fixture)).analytics_objected_at).toBeNull();
  });

  it("is refused without a session", async () => {
    const response = await putAsBrowser(api, "/api/dashboard/account/analytics", {}, { objected: true });

    expect(response.status).toBe(401);
  });
});
