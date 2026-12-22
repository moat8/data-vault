import { connectWithTokenResponseSchema, dashboardConnectionsResponseSchema } from "@moat8/contract";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import type { Entity } from "../../src/modules/ingestion/entity.js";
import type { RequestBudgetDeclarations } from "../../src/modules/ingestion/request-budget.js";
import type { CensusExtractor, SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import type { FirefliesConfig } from "../../src/modules/ingestion/sources/fireflies/config.js";
import { defineFirefliesSource } from "../../src/modules/ingestion/sources/fireflies/fireflies.js";
import type { FirefliesMeetingRaw } from "../../src/modules/ingestion/sources/fireflies/raw.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeFireflies, FAKE_FIREFLIES_API_KEY, FAKE_FIREFLIES_USER, startFakeFireflies } from "../support/fake-fireflies.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { aFirefliesMeeting } from "../support/fireflies-meeting.js";
import { readsSettled } from "../support/queue.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **Fireflies' connect path, with a database** — seam 3 [fireflies-connector spec, Testing Decisions]:
 * the real `POST /api/dashboard/connections/token`, whose probe is the plugin's `user` query; the
 * repair route; disconnect. Only Fireflies is fake (`support/fake-fireflies.ts` says what that leaves
 * unproven). The read's own half is `fireflies-read.test.ts`.
 *
 * Overrides, as `integration/tldv.test.ts` makes them: the plugin is built on the fake's endpoints
 * and registered under its own `sourceType` (the real one already holds `fireflies`), its Entities
 * stamped with it, and the lane's refill lifted. ⚠ Every successful connect queues a first read, so a test that counts calls after a connect waits for it first.
 */

const FIREFLIES_UNDER_TEST = "fireflies_under_test";
const T0 = Date.parse("2026-09-30T10:00:00Z");

/** A colleague's key: another Fireflies person. */
const OTHER_KEY = "fireflies-test-key-of-a-colleague";
const OTHER_USER = { user_id: "u_0000000002", email: "colleague@example.com", name: "Colleague Person" };
/** The same person's second key. */
const SECOND_KEY = "fireflies-test-key-rotated";

function unpaced(budget: RequestBudgetDeclarations): RequestBudgetDeclarations {
  return Object.fromEntries(
    Object.entries(budget).map(([key, declaration]) => [key, { ...declaration, refillPerMinute: declaration.refillPerMinute * 100 }]),
  );
}

function stamped(
  extractor: CensusExtractor<FirefliesConfig, FirefliesMeetingRaw>,
): CensusExtractor<FirefliesConfig, FirefliesMeetingRaw> {
  return {
    ...extractor,
    fetchObject: async (session, context, ref): Promise<Entity<FirefliesMeetingRaw>> => ({
      ...(await extractor.fetchObject(session, context, ref)),
      sourceType: FIREFLIES_UNDER_TEST,
    }),
  };
}

describeIntegration("Fireflies: connect, repair, refuse, disconnect", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let fake: FakeFireflies;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    fake = await startFakeFireflies();
    api = await bootApi({ schema: schema.name, googleUrl: google.url });

    const real = defineFirefliesSource(fake.endpoints, () => T0);
    api.app.get(SourceRegistry).register({
      ...real,
      sourceType: FIREFLIES_UNDER_TEST,
      instructions: undefined,
      extractor: stamped(real.extractor as CensusExtractor<FirefliesConfig, FirefliesMeetingRaw>),
      budget: unpaced(real.budget),
    } as SourcePlugin);

    expect(api.app.get(RefreshConsumer).start()).toBe(true);
  }, 60_000);

  beforeEach(() => {
    fake.reset();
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
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `fireflies-${seq}-${newUuidV7()}`, email: `fireflies-${seq}@example.com` },
    });
  };

  const asBrowser = (fixture: TestAccountFixture, method: string, path: string, body?: unknown): Promise<Response> => {
    const headers: Record<string, string> = {
      origin: TEST_PUBLIC_ORIGIN,
      cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
    };
    if (fixture.browser.vault) headers["x-moat8-vault"] = fixture.browser.vault;
    if (fixture.browser.csrf) headers[CSRF_HEADER] = fixture.browser.csrf;
    if (body !== undefined) headers["content-type"] = "application/json";
    return fetch(`${api.baseUrl}${path}`, {
      method,
      redirect: "manual",
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  };

  /** The paste form's Connect: no name field — Fireflies names the account itself. */
  const paste = (fixture: TestAccountFixture, token: string): Promise<Response> =>
    asBrowser(fixture, "POST", "/api/dashboard/connections/token", { source_type: FIREFLIES_UNDER_TEST, config: {}, token });

  const connect = async (fixture: TestAccountFixture, token: string = FAKE_FIREFLIES_API_KEY): Promise<string> => {
    const response = await paste(fixture, token);
    expect(response.status).toBe(201);
    const { connection_id } = connectWithTokenResponseSchema.parse(await response.json());
    // The first read the connect queued, so nothing after this races it.
    await readsSettled(api.queuePrefix);
    return connection_id;
  };

  const repaste = (fixture: TestAccountFixture, connectionId: string, token: string): Promise<Response> =>
    asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/token`, { token });

  const reasonOf = async (response: Response): Promise<string> =>
    String(((await response.json()) as { details?: { reason?: unknown } }).details?.reason);

  const connectionRow = async (connectionId: string) =>
    (
      await schema.query<{ state: string; provider_account_id: string | null; path_name: string | null; account_label: string | null }>(
        "select state, provider_account_id, path_name, account_label from connections where id = $1",
        [connectionId],
      )
    ).rows[0];

  const connectionsIn = async (scope: VaultScope): Promise<number> =>
    (await schema.query("select 1 from connections where vault_id = $1", [scope.vaultId])).rows.length;

  const credentialsIn = async (scope: VaultScope): Promise<number> =>
    (
      await schema.query("select 1 from credentials c join connections k on k.id = c.connection_id where k.vault_id = $1", [
        scope.vaultId,
      ])
    ).rows.length;

  const manifestPaths = async (scope: VaultScope): Promise<string[]> =>
    (await schema.query<{ path: string }>("select path from manifest_files where vault_id = $1 order by path", [scope.vaultId])).rows.map(
      (row) => row.path,
    );

  const breakIt = (fixture: TestAccountFixture, connectionId: string) =>
    api.app.get(ConnectionLifecycleService).markNeedsReconnect(fixture.scope, connectionId, "Fireflies refused the key", false);

  it("connects with 201, names the Connection after the account, and files under <name>__<user_id>", async () => {
    fake.add(aFirefliesMeeting());
    const fixture = await enrol();

    const connectionId = await connect(fixture);

    expect(await connectionRow(connectionId)).toEqual({
      state: "active",
      provider_account_id: FAKE_FIREFLIES_USER.user_id,
      path_name: FAKE_FIREFLIES_USER.name,
      account_label: FAKE_FIREFLIES_USER.name,
    });
    // The probe is one `user` call, before anything else was asked.
    expect(fake.requests[0]?.operation).toBe("user");
    expect(fake.callsOf("user")).toBe(1);

    const cards = dashboardConnectionsResponseSchema.parse(await (await asBrowser(fixture, "GET", "/api/dashboard/connections")).json())
      .connections;
    expect(cards.find((card) => card.id === connectionId)).toMatchObject({ source_name: "Fireflies", account_label: "Owner Person" });
    // The first read after connect landed the meeting in the account folder.
    expect(await manifestPaths(fixture.scope)).toEqual([
      "fireflies/Owner Person__u_0000000001/2026/09/2026-09-23 Weekly sync__ASxwZxCstx.md",
    ]);
  }, 60_000);

  it("⚠ repairs in place with the same person's new key", async () => {
    fake.add(aFirefliesMeeting());
    fake.acceptKey(SECOND_KEY, FAKE_FIREFLIES_USER);
    const fixture = await enrol();
    const connectionId = await connect(fixture);
    const filesBefore = await manifestPaths(fixture.scope);
    await breakIt(fixture, connectionId);

    const repaired = await repaste(fixture, connectionId, SECOND_KEY);

    expect(repaired.status).toBe(200);
    expect(connectWithTokenResponseSchema.parse(await repaired.json()).connection_id).toBe(connectionId);
    expect(await connectionRow(connectionId)).toMatchObject({ state: "active", provider_account_id: FAKE_FIREFLIES_USER.user_id });
    expect(await connectionsIn(fixture.scope)).toBe(1);
    expect(await manifestPaths(fixture.scope)).toEqual(filesBefore);
  }, 60_000);

  it("⚠ refuses another person's key as different_account, and keeps the live one", async () => {
    fake.acceptKey(OTHER_KEY, OTHER_USER);
    const fixture = await enrol();
    const connectionId = await connect(fixture);
    await breakIt(fixture, connectionId);

    const refused = await repaste(fixture, connectionId, OTHER_KEY);

    expect(refused.status).toBe(409);
    expect(await reasonOf(refused)).toBe("different_account");
    expect(await connectionRow(connectionId)).toMatchObject({ provider_account_id: FAKE_FIREFLIES_USER.user_id });
  }, 60_000);

  it("⚠ refuses a key Fireflies rejects as token_rejected, storing nothing", async () => {
    const fixture = await enrol();

    const rejected = await paste(fixture, "a-key-fireflies-never-issued");

    expect(rejected.status).toBe(409);
    expect(await reasonOf(rejected)).toBe("token_rejected");
    expect(fake.requests.map((request) => request.code)).toEqual(["auth_failed"]);
    expect(await connectionsIn(fixture.scope)).toBe(0);
    expect(await credentialsIn(fixture.scope)).toBe(0);
  }, 60_000);

  it("⚠ refuses a user without a user_id as request_failed, storing nothing", async () => {
    fake.setUser({ email: "owner@example.com", name: "Owner Person" });
    const fixture = await enrol();

    const refused = await paste(fixture, FAKE_FIREFLIES_API_KEY);

    expect(refused.status).toBe(503);
    expect(((await refused.json()) as { error: string }).error).toBe("request_failed");
    expect(await connectionsIn(fixture.scope)).toBe(0);
    expect(await credentialsIn(fixture.scope)).toBe(0);
  }, 60_000);
});
