import { VAULT_HEADER } from "@moat8/contract";
import { afterAll, beforeAll, expect, it } from "vitest";
import { addVault, createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi, getAsBrowser, postAsBrowser } from "../support/sign-in.js";

describeIntegration("vault header guard", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let serial = 0;
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
  });
  afterAll(async () => { await api.close(); await google.close(); });

  async function account() {
    serial++;
    return createTestAccount({ api, google, schema, identity: { sub: `vault-header-${serial}`, email: `vault-header-${serial}@example.com` } });
  }
  async function count(table: "connections" | "setup_codes") {
    return (await schema.query(`select count(*) from ${table}`)).rows;
  }

  it("a dashboard request naming the session's vault passes", async () => {
    const fixture = await account();
    expect((await getAsBrowser(api, "/api/dashboard/connections", { ...fixture.browser, vault: fixture.scope.vaultId })).status).toBe(200);
  });
  it("a GET without the header passes", async () => {
    const fixture = await account();
    expect((await getAsBrowser(api, "/api/dashboard/connections", { ...fixture.browser, vault: undefined })).status).toBe(200);
  });
  it("a POST naming another vault answers 409 vault_switched and creates no connection", async () => {
    const fixture = await account();
    const other = await addVault(schema, fixture.accountId, "Other");
    const before = await count("connections");
    const response = await postAsBrowser(api, "/api/dashboard/connections", { ...fixture.browser, vault: other });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "vault_switched" });
    expect(await count("connections")).toEqual(before);
  });
  it("a GET naming another vault answers 409 vault_switched", async () => {
    const fixture = await account();
    const other = await addVault(schema, fixture.accountId, "Other");
    const response = await getAsBrowser(api, "/api/dashboard/connections", { ...fixture.browser, vault: other });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "vault_switched" });
  });
  it("a write without the header answers 409 even with one vault", async () => {
    const fixture = await account();
    const response = await postAsBrowser(api, "/api/dashboard/setup-codes", { ...fixture.browser, vault: undefined }, { device_name: "Another device", sources: "all" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "vault_switched" });
  });
  it("with a second vault, a write without the header answers 409 and creates nothing", async () => {
    const fixture = await account();
    await addVault(schema, fixture.accountId, "Other");
    const before = await count("setup_codes");
    const response = await postAsBrowser(api, "/api/dashboard/setup-codes", { ...fixture.browser, vault: undefined }, { device_name: "Another device", sources: "all" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "vault_switched" });
    expect(await count("setup_codes")).toEqual(before);
  });
  it("with a second vault, the step-up email confirmation without the header answers 409", async () => {
    const fixture = await account();
    await addVault(schema, fixture.accountId, "Other");
    const response = await postAsBrowser(api, "/api/auth/step-up/email/confirm", { ...fixture.browser, vault: undefined }, { token: "unused" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "vault_switched" });
  });
  it("a device-token request ignores the header", async () => {
    const fixture = await account();
    expect((await fixture.client.get("/api/device/manifest", { headers: { [VAULT_HEADER]: "another-vault" } })).status).toBe(200);
  });
  it("sign-out from a tab naming another vault still ends the session", async () => {
    const fixture = await account();
    const other = await addVault(schema, fixture.accountId, "Other");
    expect((await postAsBrowser(api, "/api/auth/logout", { ...fixture.browser, vault: other })).status).toBe(204);
    expect((await getAsBrowser(api, "/api/dashboard/connections", fixture.browser)).status).toBe(401);
  });
  it("with a second vault, terminate-all without the header still ends the session", async () => {
    const fixture = await account();
    await addVault(schema, fixture.accountId, "Other");
    expect((await postAsBrowser(api, "/api/auth/sessions/terminate-all", { ...fixture.browser, vault: undefined })).status).toBe(200);
    expect((await getAsBrowser(api, "/api/dashboard/connections", fixture.browser)).status).toBe(401);
  });
});
