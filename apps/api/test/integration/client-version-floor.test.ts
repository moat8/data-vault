import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { createTestAccount } from "../support/account-fixture.js";
import type { TestAccountFixture } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi, postAsBrowser } from "../support/sign-in.js";

/**
 * **The `426` client version floor**, on a server that
 * has one configured.
 *
 * It is a separate file rather than a case in `devices.test.ts` because the floor is *configuration*:
 * the interesting behaviour is a whole server that has one, and booting a second app inside one test
 * to change an environment variable would be a worse way to say that.
 *
 * The floor exists because the desktop's kill-switch only nags — below `minSupportedVersion` it
 * shows a banner, disables auto-install and keeps syncing, so a user who ignores it calls the old
 * API forever. This is the half that does not rely on asking.
 */

const FLOOR = "1.5.0";

describeIntegration("the client version floor", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({
      schema: schema.name,
      googleUrl: google.url,
      env: { DEVICE_MIN_CLIENT_VERSION: FLOOR },
    });
  });

  afterEach(() => {
    api.resetRegistrationLimit();
  });

  afterAll(async () => {
    await api.close();
    await google.close();
  });

  let nextIdentity = 0;
  function enrol(clientVersion: string): Promise<TestAccountFixture> {
    nextIdentity += 1;
    return createTestAccount({
      api,
      google,
      schema,
      clientVersion,
      identity: { sub: `google-sub-floor-${nextIdentity}`, email: `floor${nextIdentity}@example.com` },
    });
  }

  function redeemAs(clientVersion: string | undefined, code: string): Promise<Response> {
    return fetch(`${api.baseUrl}/api/device/redeem`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(clientVersion === undefined ? {} : { "x-moat8-client-version": clientVersion }),
      },
      body: JSON.stringify({ code, device_name: "an old laptop" }),
    });
  }

  it("answers 426 and client_too_old below the floor", async () => {
    const fixture = await enrol("1.4.9");

    const response = await fixture.client.post("/api/device/revoke");

    expect(response.status).toBe(426);
    expect(await response.json()).toEqual({
      error: "client_too_old",
      message: "This client is too old to talk to this server",
      details: { minimum_client_version: FLOOR },
    });
  });

  it("ignores the header entirely at or above the floor", async () => {
    const atFloor = await enrol(FLOOR);
    const above = await enrol("2.0.0");

    expect((await atFloor.client.post("/api/device/revoke")).status).toBe(200);
    expect((await above.client.post("/api/device/revoke")).status).toBe(200);
  });

  it("turns an old client away at enrollment, which is the earliest moment to say so", async () => {
    const fixture = await enrol("2.0.0");
    const minted = await postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, { device_name: "Test device", sources: "all" });
    const { code } = (await minted.json()) as { code: string };

    const tooOld = await redeemAs("0.1.2", code);

    expect(tooOld.status).toBe(426);
    // Refused *before* the credential was spent — the code still works from a current client.
    expect((await redeemAs("1.5.1", code)).status).toBe(200);
  });

  it("says nothing about a caller that sends no version — an agent is a Device too", async () => {
    const fixture = await enrol("2.0.0");
    const minted = await postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, { device_name: "Test device", sources: "all" });
    const { code } = (await minted.json()) as { code: string };

    // A third-party agent never sends our header, and the floor is a compatibility
    // control rather than a security one — refusing it would break every integration to force an
    // update only our own clients need.
    expect((await redeemAs(undefined, code)).status).toBe(200);
  });

  it("leaves the Dashboard API alone — the browser cannot be out of date", async () => {
    const fixture = await enrol("2.0.0");

    const minted = await postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, { device_name: "Test device", sources: "all" });
    const session = await fetch(`${api.baseUrl}/api/auth/session`, {
      headers: { cookie: `session=${fixture.browser.session}`, "x-moat8-client-version": "0.0.1" },
    });

    expect(minted.status).toBe(201);
    expect(session.status).toBe(200);
  });
});
