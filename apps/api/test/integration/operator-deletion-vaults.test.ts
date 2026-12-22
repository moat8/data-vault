import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { BillingOperatorService } from "../../src/modules/billing/billing-operator.service.js";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { vaultScopeForTest } from "../../src/platform/db/scope/vault-scope.testing.js";
import { addVault, createTestAccount } from "../support/account-fixture.js";
import { aConnection } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { bootApi, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi } from "../support/sign-in.js";

describeIntegration("operator deletion across vaults", () => {
  const schema = useIntegrationSchema();
  let api: TestApi, google: FakeGoogle;
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { BILLING_ENABLED: "true" } });
  });
  afterAll(async () => { await api?.close(); await google?.close(); });

  it("operator deletion disconnects live connections in every vault before deleting the account", async () => {
    const person = await createTestAccount({ api, google, schema, identity: { sub: randomUUID(), email: `${randomUUID()}@example.test` } });
    const other = await addVault(schema, person.accountId, "Other");
    const first = await aConnection(schema, person.scope);
    const second = await aConnection(schema, vaultScopeForTest(other));
    const disconnect = vi.spyOn(api.app.get(ConnectionLifecycleService), "disconnect");
    const result = await api.app.get(BillingOperatorService).execute({ action: "delete-account", accountId: person.accountId,
      operationId: randomUUID(), actor: "fixture", reason: "fixture" });
    expect(result.exitCode).toBe(0);
    expect(disconnect).toHaveBeenCalledTimes(2);
    expect(disconnect.mock.calls.map(([scope, id]) => [scope.vaultId, id])).toEqual(expect.arrayContaining([
      [person.scope.vaultId, first], [other, second],
    ]));
    disconnect.mockRestore();
  });
});
