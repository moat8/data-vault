import { apiErrorCodeSchema } from "@moat8/contract";
import { type MockInstance, afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { AnalyticsService } from "../../src/platform/analytics/analytics.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { enrolmentReported } from "../support/analytics-spy.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi, postAsBrowser } from "../support/sign-in.js";

/**
 * **`source_clicked`, sent for the catalog's Link**.
 * The sender is the one `AnalyticsService` the controller was handed, recorded in place.
 */
describeIntegration("POST /api/dashboard/analytics/events", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let capture: MockInstance<AnalyticsService["capture"]>;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    capture = vi.spyOn(api.app.get(AnalyticsService), "capture").mockImplementation(() => undefined);
  }, 60_000);

  afterEach(() => {
    capture.mockClear();
    api.resetRegistrationLimit();
  });

  afterAll(async () => {
    capture.mockRestore();
    await api.close();
    await google.close();
  });

  /** Signing in sends its own events (`sign-in-events.test.ts`); these cases start after it. */
  const enrol = async (): Promise<TestAccountFixture> => {
    const nonce = newUuidV7();
    const fixture = await createTestAccount({ api, google, schema, identity: { sub: nonce, email: `${nonce}@example.com` } });
    await enrolmentReported(capture);
    capture.mockClear();
    return fixture;
  };

  const click = (fixture: TestAccountFixture, body: unknown, browser = fixture.browser) =>
    postAsBrowser(api, "/api/dashboard/analytics/events", browser, body);

  const errorCodeOf = async (response: Response) => apiErrorCodeSchema.parse(((await response.json()) as { error: unknown }).error);

  it("sends source_clicked once, as the session's Account, with the Source's mark", async () => {
    const fixture = await enrol();

    const verified = await click(fixture, { event: "source_clicked", source_type: "google_drive" });
    const experimental = await click(fixture, { event: "source_clicked", source_type: "slab" });

    expect(verified.status).toBe(204);
    expect(experimental.status).toBe(204);
    expect(capture.mock.calls).toEqual([
      ["source_clicked", { accountId: fixture.accountId }, { source_type: "google_drive", experimental: false }],
      ["source_clicked", { accountId: fixture.accountId }, { source_type: "slab", experimental: true }],
    ]);
  });

  it("never takes the Account from the body", async () => {
    const fixture = await enrol();

    const response = await click(fixture, {
      event: "source_clicked",
      source_type: "google_drive",
      account_id: newUuidV7(),
      distinct_id: "someone-else",
    });

    expect(response.status).toBe(204);
    expect(capture.mock.calls).toEqual([
      ["source_clicked", { accountId: fixture.accountId }, { source_type: "google_drive", experimental: false }],
    ]);
  });

  it("refuses an event outside the closed set, and sends nothing", async () => {
    const fixture = await enrol();

    const response = await click(fixture, { event: "connect_started", source_type: "google_drive" });

    expect(response.status).toBe(400);
    expect(await errorCodeOf(response)).toBe("validation_failed");
    expect(capture).not.toHaveBeenCalled();
  });

  it("refuses a Source the catalog does not have, and sends nothing", async () => {
    const fixture = await enrol();

    const response = await click(fixture, { event: "source_clicked", source_type: "no-such-source" });

    expect(response.status).toBe(400);
    expect(await errorCodeOf(response)).toBe("validation_failed");
    expect(capture).not.toHaveBeenCalled();
  });

  it("is refused without the CSRF token, like every write", async () => {
    const fixture = await enrol();

    const response = await click(
      fixture,
      { event: "source_clicked", source_type: "google_drive" },
      { session: fixture.browser.session },
    );

    expect(response.status).toBe(403);
    expect(capture).not.toHaveBeenCalled();
  });

  it("is refused without a session", async () => {
    const response = await postAsBrowser(api, "/api/dashboard/analytics/events", {}, {
      event: "source_clicked",
      source_type: "google_drive",
    });

    expect(response.status).toBe(401);
    expect(capture).not.toHaveBeenCalled();
  });
});
