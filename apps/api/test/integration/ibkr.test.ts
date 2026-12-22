import { connectWithTokenResponseSchema } from "@moat8/contract";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import type { SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { IBKR_SOURCE_TYPE } from "../../src/modules/ingestion/sources/ibkr/config.js";
import { defineIbkrSource } from "../../src/modules/ingestion/sources/ibkr/ibkr.js";
import { ibkrVaultPath } from "../../src/modules/ingestion/sources/ibkr/paths.js";
import type { IbkrRaw } from "../../src/modules/ingestion/sources/ibkr/raw.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { readVault } from "../support/bounded-refresh.js";
import { logsDuring } from "../support/captured-logs.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { FAKE_IBKR_TOKEN, type FakeIbkr, startFakeIbkr } from "../support/fake-ibkr.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { IBKR_ACCOUNT, IBKR_QUERY, IBKR_TODAY } from "../support/ibkr-harness.js";
import { ibkrStatementXml } from "../support/ibkr-statement-xml.js";
import { readsSettled } from "../support/queue.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **IBKR's connect path, with a database** [ibkr plan Task 7]: the real `POST /api/dashboard/connections/token`
 * whose probe is the plugin's one-day statement; the repair route; the refusals and what they name.
 * Only IBKR is fake. The plugin is built on the fake's endpoints and registered under `ibkr` (the real one
 * is behind `IBKR_SOURCE_ENABLED`, off here, so the key is free).
 * ⚠ Every successful connect queues a first read: `connect` waits for it.
 * The read's own half — the files' bytes, the months — is `ibkr-read.test.ts`'s and block C's.
 */

const ALIAS = "Main account";
const OTHER_ACCOUNT = "U7654321";

function expectProbeRefusal(logs: string, vaultId: string, reason: string): void {
  const records = logs.split("\n").flatMap(line => {
    try {
      const record = JSON.parse(line) as {message?: {operation?: string}};
      return record.message?.operation === "provider_check_refused" ? [record.message] : [];
    } catch { return []; }
  });
  expect(records).toEqual([expect.objectContaining({source: "ibkr", stage: "probe", vault_id: vaultId, reason})]);
}


const statement = (accountId = IBKR_ACCOUNT, omit: string[] = []) => ibkrStatementXml({ accountId, fromDate: "20261018", toDate: "20261018", omit, account: { acctAlias: ALIAS, currency: "USD", accountType: "INDIVIDUAL", dateOpened: "20200101" } });

describeIntegration("IBKR: connect, repair, refuse", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let fake: FakeIbkr;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    fake = await startFakeIbkr({ now: () => IBKR_TODAY });
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { OUTBOUND_GUARD_ALLOW: "127.0.0.0/8" } });
    const real = defineIbkrSource(fake.endpoints, () => IBKR_TODAY, async () => undefined);
    api.app.get(SourceRegistry).register({ ...real, instructions: undefined } as SourcePlugin);
    expect(api.app.get(RefreshConsumer).start()).toBe(true);
  }, 60_000);

  beforeEach(() => {
    fake.reset();
    fake.setStatements(IBKR_QUERY, (window) => (window === "p=1" || window === "p=365" ? statement() : undefined));
    fake.setStatements("999", (window) => (window === "p=1" || window === "p=365" ? statement(OTHER_ACCOUNT) : undefined));
  });

  afterAll(async () => {
    await api?.close();
    await fake?.close();
    await google?.close();
  });

  let seq = 0;
  const enrol = async (): Promise<TestAccountFixture> => {
    seq += 1;
    api.resetRegistrationLimit();
    return createTestAccount({ api, google, schema, identity: { sub: `ibkr-${seq}-${newUuidV7()}`, email: `ibkr-${seq}@example.com` } });
  };

  const asBrowser = (fixture: TestAccountFixture, method: string, path: string, body?: unknown): Promise<Response> => {
    const headers: Record<string, string> = {
      origin: TEST_PUBLIC_ORIGIN,
      cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
    };
    if (fixture.browser.vault) headers["x-moat8-vault"] = fixture.browser.vault;
    if (fixture.browser.csrf) headers[CSRF_HEADER] = fixture.browser.csrf;
    if (body !== undefined) headers["content-type"] = "application/json";
    return fetch(`${api.baseUrl}${path}`, { method, redirect: "manual", headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  };

  const paste = (fixture: TestAccountFixture, token: string, queryId = IBKR_QUERY): Promise<Response> =>
    asBrowser(fixture, "POST", "/api/dashboard/connections/token", { source_type: IBKR_SOURCE_TYPE, config: { query_id: queryId }, token });

  const connect = async (fixture: TestAccountFixture, token = FAKE_IBKR_TOKEN): Promise<string> => {
    const response = await paste(fixture, token);
    expect(response.status).toBe(201);
    const { connection_id } = connectWithTokenResponseSchema.parse(await response.json());
    await readsSettled(api.queuePrefix);
    return connection_id;
  };

  const repaste = (fixture: TestAccountFixture, connectionId: string, token: string): Promise<Response> =>
    asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/token`, { token });

  const detailsOf = async (response: Response): Promise<{ reason?: string; missing?: unknown }> => ((await response.json()) as { details?: { reason?: string; missing?: unknown } }).details ?? {};

  const connectionRow = async (connectionId: string) =>
    (await schema.query<{ state: string; provider_account_id: string | null; path_name: string | null }>("select state, provider_account_id, path_name from connections where id = $1", [connectionId])).rows[0];

  const connectionsIn = async (scope: VaultScope): Promise<number> => (await schema.query("select 1 from connections where vault_id = $1", [scope.vaultId])).rows.length;
  const credentialsIn = async (scope: VaultScope): Promise<number> =>
    (await schema.query("select 1 from credentials c join connections k on k.id = c.connection_id where k.vault_id = $1", [scope.vaultId])).rows.length;
  const manifestPaths = async (scope: VaultScope): Promise<string[]> =>
    (await schema.query<{ path: string }>("select path from manifest_files where vault_id = $1 order by path", [scope.vaultId])).rows.map((row) => row.path);

  const breakIt = (fixture: TestAccountFixture, connectionId: string) =>
    api.app.get(ConnectionLifecycleService).markNeedsReconnect(fixture.scope, connectionId, "IBKR refused the token", false);

  it("connects with 201, names the Connection after the account's alias, and the probe is one day", async () => {
    const fixture = await enrol();

    const connectionId = await connect(fixture);

    expect(await connectionRow(connectionId)).toEqual({ state: "active", provider_account_id: IBKR_ACCOUNT, path_name: ALIAS });
    expect(fake.requests[0]).toMatchObject({ operation: "SendRequest", window: "p=1" });
    const folder = ibkrVaultPath({ kind: "positions", connectionName: ALIAS, account: IBKR_ACCOUNT } as IbkrRaw).segments.slice(0, 2).join("/");
    // positions.md and account.md from the first read [D18]; this account has no operations, so no month.
    expect([...(await manifestPaths(fixture.scope))].sort()).toEqual([`${folder}/account.md`, `${folder}/positions.md`].map((path) => expect.stringContaining(path)));
  }, 60_000);

  it("⚠ a token outside the key grammar that the body schema lets through is token_rejected and IBKR is not asked at all", async () => {
    const fixture = await enrol();

    const { result: response, logs } = await logsDuring(() => paste(fixture, "abc&t=1"));

    expect(response.status).toBe(409);
    expect((await detailsOf(response)).reason).toBe("token_rejected");
    expect(fake.requests).toEqual([]);
    expect(await connectionsIn(fixture.scope)).toBe(0);
    expectProbeRefusal(logs, fixture.scope.vaultId, "token_rejected");
    expect(logs).not.toContain("abc&t=1");
  }, 60_000);

  it("⚠ a Query missing a section is token_missing_scopes with the missing named, nothing stored", async () => {
    fake.setStatement(IBKR_QUERY, "p=1", statement(IBKR_ACCOUNT, ["Transfers"]));
    const fixture = await enrol();

    const { result: response, logs } = await logsDuring(() => paste(fixture, FAKE_IBKR_TOKEN));

    expect(response.status).toBe(409);
    const details = await detailsOf(response);
    expect(details.reason).toBe("token_missing_scopes");
    expect(JSON.stringify(details.missing)).toContain("Transfers");
    expect(await connectionsIn(fixture.scope)).toBe(0);
    expect(await credentialsIn(fixture.scope)).toBe(0);
    expectProbeRefusal(logs, fixture.scope.vaultId, "token_missing_scopes");
    expect(logs).not.toContain(String(details.missing));
    expect(logs).not.toContain(FAKE_IBKR_TOKEN);
  }, 60_000);

  it("logs the fixed refusal while keeping the date-format hint only in the response", async () => {
    fake.setStatement(IBKR_QUERY, "p=1", ibkrStatementXml({ nav: [{ reportDate: "18/10/2026", total: "98765.43" }] }));
    const fixture = await enrol();

    const { result: response, logs } = await logsDuring(() => paste(fixture, FAKE_IBKR_TOKEN));

    expect(response.status).toBe(409);
    expect((await detailsOf(response)).missing).toBe("Net Asset Value (NAV): date format is not selected");
    expectProbeRefusal(logs, fixture.scope.vaultId, "token_missing_scopes");
    expect(logs).not.toContain("Net Asset Value (NAV): date format is not selected");
    expect(logs).not.toContain(FAKE_IBKR_TOKEN);
    expect(logs).not.toContain("98765.43");
    expect(await connectionsIn(fixture.scope)).toBe(0);
  }, 60_000);

  it("⚠ while the Query is still broken the repair is refused with token_missing_scopes; after the fix it succeeds", async () => {
    const fixture = await enrol();
    const connectionId = await connect(fixture);
    await breakIt(fixture, connectionId);
    fake.setStatement(IBKR_QUERY, "p=1", statement(IBKR_ACCOUNT, ["CorporateActions"]));

    const { result: refused, logs } = await logsDuring(() => repaste(fixture, connectionId, FAKE_IBKR_TOKEN));
    expect(refused.status).toBe(409);
    const details = await detailsOf(refused);
    expect(details.reason).toBe("token_missing_scopes");
    expectProbeRefusal(logs, fixture.scope.vaultId, "token_missing_scopes");
    expect(logs).not.toContain(String(details.missing));
    expect(logs).not.toContain(FAKE_IBKR_TOKEN);
    expect(await connectionRow(connectionId)).toMatchObject({ state: "needs_reconnect" });

    fake.setStatement(IBKR_QUERY, "p=1", statement());
    const fixed = await repaste(fixture, connectionId, FAKE_IBKR_TOKEN);
    expect(fixed.status).toBe(200);
    expect(await connectionRow(connectionId)).toMatchObject({ state: "active" });
  }, 60_000);

  it("⚠ PUT config with the Query ID of another account: the next read ends in needs_reconnect and the files stay", async () => {
    const fixture = await enrol();
    const connectionId = await connect(fixture);
    const filesBefore = await manifestPaths(fixture.scope);
    expect(filesBefore).toHaveLength(2);

    const changed = await asBrowser(fixture, "PUT", `/api/dashboard/connections/${connectionId}/config`, { config: { query_id: "999" } });
    expect(changed.status).toBe(200);

    // A read past the twelve-hour floor, in line: the Query is checked against the Connection's account.
    const at = new Date(Date.now() + 13 * 3_600_000);
    await api.app.get(PulseService).pulse(fixture.scope, { manifestVersion: null }, at);
    expect(await readVault(api.app.get(RefreshService), fixture.scope, at)).toEqual({ kind: "refreshed", connections: 1, failedReads: 1, skippedByInterval: 0 });

    expect(await connectionRow(connectionId)).toMatchObject({ state: "needs_reconnect", provider_account_id: IBKR_ACCOUNT });
    expect(await manifestPaths(fixture.scope)).toEqual(filesBefore);
  }, 60_000);
});
