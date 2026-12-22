import { sessionVaultOf } from "../support/sign-in.js";
import { billingSummaryResponseSchema } from "@moat8/contract";
import { beforeAll, beforeEach, afterAll, expect, it } from "vitest";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import {
  bootApi,
  getAsBrowser,
  postAsBrowser,
  signInThroughGoogle,
  TEST_CLIENT_ID,
  TEST_CLIENT_SECRET,
  type TestApi,
  type BrowserCredentials,
} from "../support/sign-in.js";

describeIntegration("Account billing boundaries", () => {
  const schema = useIntegrationSchema();
  let api: TestApi;
  let google: FakeGoogle;
  let browser: BrowserCredentials;
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: {BILLING_ENABLED: "true"} });
  });
  beforeEach(async () => {
    api.resetRegistrationLimit();
    const signed = await signInThroughGoogle({
      api,
      google,
      identity: { sub: "billing-owner", email: "billing@example.com" },
    });
    browser = { session: signed.sessionCookie!, csrf: signed.csrfCookie, vault: await sessionVaultOf(api, signed.sessionCookie!) };
  });
  afterAll(async () => {
    await api?.close();
    await google?.close();
  });
  it("serves only the owner's billing summary while purchases are off", async () => {
    const response = await getAsBrowser(api, "/api/dashboard/billing", browser);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(
      billingSummaryResponseSchema.parse(await response.json()),
    ).toMatchObject({
      subscriptions: [],
      checkout: { state: "none" },
      permitted_intervals: [],
    });
  });
  it("does not accept browser price or customer authority", async () => {
    const response = await postAsBrowser(
      api,
      "/api/dashboard/billing/checkout",
      browser,
      {
        interval: "monthly",
        customer_id: "ctm_foreign",
        price_id: "pri_foreign",
      },
    );
    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 400,
      body: { error: "validation_failed", message: "Invalid billing request" },
    });
  });
});
