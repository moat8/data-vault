import { ANALYTICS_EVENTS, apiErrorCodeSchema } from "@moat8/contract";
import { type MockInstance, afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { AnalyticsService } from "../../src/platform/analytics/analytics.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { enrolmentReported } from "../support/analytics-spy.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi, postAsBrowser } from "../support/sign-in.js";

/** **`source_requested`**. */
describeIntegration("POST /api/dashboard/analytics/source-requests", () => {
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

  const request = (fixture: TestAccountFixture, body: unknown, browser = fixture.browser) =>
    postAsBrowser(api, "/api/dashboard/analytics/source-requests", browser, body);

  const errorCodeOf = async (response: Response) => apiErrorCodeSchema.parse(((await response.json()) as { error: unknown }).error);

  it("sends a listed Source as its slug, matched by name or slug, whatever the case and spacing", async () => {
    const fixture = await enrol();

    const responses = [
      await request(fixture, { requested: "  microsoft   TEAMS " }),
      await request(fixture, { requested: "Zoho_CRM" }),
      await request(fixture, { requested: "Google Drive", note: "  the team's folders  " }),
    ];

    expect(responses.map((response) => response.status)).toEqual([204, 204, 204]);
    expect(capture.mock.calls).toEqual([
      ["source_requested", { accountId: fixture.accountId }, { requested: "teams", known: true }],
      ["source_requested", { accountId: fixture.accountId }, { requested: "zoho_crm", known: true }],
      ["source_requested", { accountId: fixture.accountId }, { requested: "google_drive", known: true, note: "the team's folders" }],
    ]);
  });

  it("sends free text lowercased with its whitespace collapsed, and drops a blank note", async () => {
    const fixture = await enrol();

    const response = await request(fixture, { requested: "  Our   Internal Wiki ", note: "   " });

    expect(response.status).toBe(204);
    expect(capture.mock.calls).toEqual([
      ["source_requested", { accountId: fixture.accountId }, { requested: "our internal wiki", known: false }],
    ]);
  });

  it("strips control and format characters from both fields, newlines becoming spaces", async () => {
    const fixture = await enrol();

    const response = await request(fixture, {
      requested: "My\u202EWi\u200Bki\u0007",
      note: "line one\r\nline\u200B two\u202E\u0000",
    });

    expect(response.status).toBe(204);
    expect(capture.mock.calls).toEqual([
      ["source_requested", { accountId: fixture.accountId }, { requested: "mywiki", known: false, note: "line one line two" }],
    ]);
  });

  it("quotes text a spreadsheet would read as a formula, in both fields, and keeps it within the limits", async () => {
    const fixture = await enrol();

    await request(fixture, { requested: "=cmd", note: "=cmd" });
    await request(fixture, { requested: "@x", note: "@x" });
    await request(fixture, { requested: "-1", note: "-1" });
    await request(fixture, { requested: `+${"x".repeat(99)}`, note: `+${"x".repeat(499)}` });

    expect(capture.mock.calls.map(([, , properties]) => properties)).toEqual([
      { requested: "'=cmd", known: false, note: "'=cmd" },
      { requested: "'@x", known: false, note: "'@x" },
      { requested: "'-1", known: false, note: "'-1" },
      { requested: `'+${"x".repeat(98)}`, known: false, note: `'+${"x".repeat(498)}` },
    ]);
    for (const [, , properties] of capture.mock.calls) {
      expect(ANALYTICS_EVENTS.source_requested.safeParse(properties).success).toBe(true);
    }
  });

  it("sends a listed Source's slug as it is, and drops a note that cleans to nothing", async () => {
    const fixture = await enrol();

    const response = await request(fixture, { requested: "\u200BZoho\u202E CRM", note: "\u200B\u0007" });

    expect(response.status).toBe(204);
    expect(capture.mock.calls).toEqual([["source_requested", { accountId: fixture.accountId }, { requested: "zoho_crm", known: true }]]);
  });

  it.each([
    ["only control and format characters", { requested: "\u0007\u200B\u202E" }],
    ["blank", { requested: "   " }],
    ["missing", {}],
    ["too long", { requested: "x".repeat(101) }],
    ["a note too long", { requested: "Figma", note: "x".repeat(501) }],
  ])("refuses a request that is %s, and sends nothing", async (_, body) => {
    const fixture = await enrol();

    const response = await request(fixture, body);

    expect(response.status).toBe(400);
    expect(await errorCodeOf(response)).toBe("validation_failed");
    expect(capture).not.toHaveBeenCalled();
  });

  it("is refused without the CSRF token, like every write", async () => {
    const fixture = await enrol();

    const response = await request(fixture, { requested: "Figma" }, { session: fixture.browser.session });

    expect(response.status).toBe(403);
    expect(capture).not.toHaveBeenCalled();
  });

  it("is refused without a session", async () => {
    const response = await postAsBrowser(api, "/api/dashboard/analytics/source-requests", {}, { requested: "Figma" });

    expect(response.status).toBe(401);
    expect(capture).not.toHaveBeenCalled();
  });
});
