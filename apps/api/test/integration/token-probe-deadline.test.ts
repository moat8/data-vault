import { connectWithTokenResponseSchema } from "@moat8/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConnectService, TOKEN_PROBE_DEADLINE_MS } from "../../src/modules/connections/connect.service.js";
import { CredentialStore } from "../../src/modules/connections/credential-store.js";
import { revealSourceSecret } from "../../src/modules/connections/source-credential.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { type FakeSourceProvider, startFakeSourceProvider } from "../support/fake-source-provider.js";
import { aPastedTokenSourcePlugin } from "../support/pasted-token-source-plugin.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **The pasted-token probe has a deadline of its own**: 30 s for
 * `probeProviderAccount` and nothing else, for every pasted-token Source — shortened to
 * {@link DEADLINE_MS} here so the suite does not wait the real 30 s. The plugin here is synthetic —
 * its `providerAccount` polls until the session's signal is aborted — so the test holds the platform,
 * not any one provider: past the deadline the route answers `503 request_failed`, the plugin is
 * cancelled and stops asking, a create wrote no Connection and a repair changed nothing.
 */
const SLOW_SOURCE_TYPE = "slow-probe-test-source";
const POLL_MS = 100;
/** The route may answer a little after the deadline (queueing, the response itself), never long after. */
const SLACK_MS = 5_000;
const DEADLINE_MS = 1_000;

describeIntegration("the pasted-token probe deadline", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let provider: FakeSourceProvider;
  let api: TestApi;
  /** One entry per ask the plugin makes of its "provider"; the probe's, not the fake provider's. */
  const asked: number[] = [];
  let slow = false;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    provider = await startFakeSourceProvider({ clientId: "unused", clientSecret: "unused" });
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    const connect = api.app.get(ConnectService);
    expect(connect.tokenProbeDeadlineMs).toBe(TOKEN_PROBE_DEADLINE_MS);
    connect.tokenProbeDeadlineMs = DEADLINE_MS;
    api.app.get(SourceRegistry).register(
      aPastedTokenSourcePlugin(provider, {
        sourceType: SLOW_SOURCE_TYPE,
        providerAccount: async (session) => {
          while (slow && !session.signal.aborted) {
            asked.push(Date.now());
            await new Promise((resolve) => setTimeout(resolve, POLL_MS));
          }
          if (slow) throw new Error("the probe was cancelled");
          return { account: "T-SLOW", credentialOwner: null, accountName: null };
        },
      }),
    );
  });
  afterAll(async () => {
    await api.close();
    await provider.close();
    await google.close();
  });

  const enrol = async (): Promise<TestAccountFixture> => {
    api.resetRegistrationLimit();
    return createTestAccount({ api, google, schema, identity: { sub: `slow-${newUuidV7()}`, email: `${newUuidV7()}@example.com` } });
  };

  const post = (fixture: TestAccountFixture, path: string, body: unknown): Promise<Response> =>
    fetch(`${api.baseUrl}${path}`, {
      method: "POST",
      redirect: "manual",
      headers: {
        origin: TEST_PUBLIC_ORIGIN,
        cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
        "x-moat8-vault": fixture.browser.vault!, [CSRF_HEADER]: fixture.browser.csrf!,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });

  /** The answer, how long it took, and whether the plugin kept asking after the route had answered. */
  type Timed = { response: Response; ms: number; askedAfter: number };

  const expectDeadline = async (result: Timed): Promise<void> => {
    expect(result.response.status).toBe(503);
    expect(await result.response.json()).toMatchObject({ error: "request_failed" });
    expect(result.ms).toBeGreaterThanOrEqual(DEADLINE_MS - POLL_MS);
    expect(result.ms).toBeLessThan(DEADLINE_MS + SLACK_MS);
    expect(asked.length).toBeGreaterThan(1);
    expect(result.askedAfter).toBe(0);
  };

  it("answers 503 on a create and on a repair that run past the deadline, writing no Connection and leaving the repaired Connection and its credential as they were", async () => {
    const creating = await enrol();
    const repairing = await enrol();
    slow = false;
    const created = await post(repairing, "/api/dashboard/connections/token", { source_type: SLOW_SOURCE_TYPE, config: {}, token: "slow-old-key" });
    expect(created.status).toBe(201);
    const connectionId = connectWithTokenResponseSchema.parse(await created.json()).connection_id;
    await schema.query("update connections set state = 'needs_reconnect' where id = $1", [connectionId]);
    const snapshot = async () => ({
      row: (await schema.query("select * from connections where id = $1", [connectionId])).rows,
      secret: revealSourceSecret((await api.app.get(CredentialStore).open(repairing.scope, connectionId))!),
    });
    const before = await snapshot();
    slow = true;

    // Both run past the deadline at once, so the suite waits for it once, not twice.
    asked.length = 0;
    const started = Date.now();
    const answered = (request: () => Promise<Response>) => request().then((response) => ({ response, ms: Date.now() - started }));
    const [create, repair] = await Promise.all([
      answered(() => post(creating, "/api/dashboard/connections/token", { source_type: SLOW_SOURCE_TYPE, config: {}, token: "slow-create" })),
      answered(() => post(repairing, `/api/dashboard/connections/${connectionId}/token`, { token: "slow-new-key" })),
    ]);
    const askedBefore = asked.length;
    await new Promise((resolve) => setTimeout(resolve, 4 * POLL_MS));
    const askedAfter = asked.length - askedBefore;

    await expectDeadline({ ...create, askedAfter });
    await expectDeadline({ ...repair, askedAfter });
    const rows = await schema.query("select id from connections where vault_id = $1 and source_type = $2", [creating.scope.vaultId, SLOW_SOURCE_TYPE]);
    expect(rows.rows).toEqual([]);
    expect(await snapshot()).toEqual(before);
  }, 60_000);
});
