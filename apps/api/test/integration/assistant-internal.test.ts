import type { Server } from "node:http";
import { ASSISTANT_GRANT_HEADER, authSessionResponseSchema } from "@moat8/contract";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootstrap as bootAssistantRole } from "../../src/main.assistant.js";
import { readAssistantGrant } from "../../src/modules/identity/assistant-grant.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { aConnection } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { withFanOutQueue, withPrepareQueue, withRefreshQueue } from "../support/queue.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi, getAsBrowser } from "../support/sign-in.js";

/**
 * **The help assistant's grant, end to end against real Postgres and Redis**: the api issues it beside the session check, the internal role reads one Vault with
 * it — that Vault's status, cut down, and nothing that names an account, a machine or a row.
 */

const KEY = "an-assistant-grant-key-of-32-chars!!";

describeIntegration("the assistant's grant and internal role", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let role: NestExpressApplication;
  let roleUrl: string;
  let identityUrl: string;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({
      schema: schema.name,
      googleUrl: google.url,
      env: { ASSISTANT_GRANT_KEY: KEY, ASSISTANT_API_PORT: "0" },
    });
    // The same environment the api booted under, as the two roles share one `.env` in a deployment.
    role = await bootAssistantRole();
    const address = (role.getHttpServer() as Server).address();
    if (address === null || typeof address === "string") throw new Error("the internal role did not bind a TCP port");
    roleUrl = `http://127.0.0.1:${address.port}/internal/assistant/status`;
    identityUrl = `http://127.0.0.1:${address.port}/internal/assistant/identity`;
  }, 60_000);

  afterAll(async () => {
    await role.close();
    await api.close();
    await google.close();
  });

  const enrol = (deviceName: string): Promise<TestAccountFixture> => {
    api.resetRegistrationLimit();
    const nonce = newUuidV7();
    return createTestAccount({ api, google, schema, deviceName, identity: { sub: nonce, email: `${nonce}@example.com` } });
  };

  const grantFor = async (fixture: TestAccountFixture): Promise<string> => {
    const response = await getAsBrowser(api, "/api/auth/session", fixture.browser);
    expect(response.status).toBe(200);
    const grant = response.headers.get(ASSISTANT_GRANT_HEADER);
    if (!grant) throw new Error("the session check issued no assistant grant");
    return grant;
  };

  const status = (grant: string): Promise<Response> =>
    fetch(roleUrl, { headers: { [ASSISTANT_GRANT_HEADER]: grant } });

  it("issues a grant for the session's own Vault beside the session check", async () => {
    const fixture = await enrol("grant laptop");
    const response = await getAsBrowser(api, "/api/auth/session", fixture.browser);
    const session = authSessionResponseSchema.parse(await response.json());
    const grant = response.headers.get(ASSISTANT_GRANT_HEADER) ?? "";
    expect(readAssistantGrant(grant, KEY, new Date())).toEqual({ vaultId: session.vault_id });
  });

  it("answers one Vault's Sources and Devices, and only the allowed fields", async () => {
    const fixture = await enrol("MacBook");
    await aConnection(schema, fixture.scope, { sourceType: "jira", state: "needs_reconnect", accountLabel: "ivan@example.com" });
    const failing = await aConnection(schema, fixture.scope, { sourceType: "jira", accountLabel: "team@example.com" });
    await schema.query(
      "update connections set last_read_at = now() - interval '8 days', last_read_failed_at = now() - interval '10 minutes' where id = $1",
      [failing],
    );

    const response = await status(await grantFor(fixture));
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      sources: Record<string, unknown>[];
      devices: Record<string, unknown>[];
    };

    expect(Object.keys(body).sort()).toEqual(["devices", "sources"]);
    for (const source of body.sources) {
      expect(Object.keys(source).sort()).toEqual(["label", "last_read_at", "last_read_failed_at", "state"]);
    }
    for (const device of body.devices) {
      expect(Object.keys(device).sort()).toEqual(["last_seen_at", "name", "receives", "revoked_at"]);
    }
    const [first, second] = body.sources;
    expect(first?.state).toBe("needs_reconnect");
    expect(second?.state).toBe("active");
    expect(String(first?.label)).toMatch(/ 1$/);
    expect(String(second?.label)).toMatch(/ 2$/);
    expect(second?.last_read_failed_at).not.toBeNull();
    expect(body.devices).toEqual([expect.objectContaining({ name: "MacBook", receives: "all" })]);

    const text = JSON.stringify(body);
    for (const withheld of ["ivan@example.com", "team@example.com", fixture.deviceId, failing, fixture.scope.vaultId]) {
      expect(text).not.toContain(withheld);
    }
  });

  it("numbers two Sources created in the same instant by id, the same on every read", async () => {
    const fixture = await enrol("tie laptop");
    const first = await aConnection(schema, fixture.scope, { sourceType: "jira", state: "needs_reconnect" });
    const second = await aConnection(schema, fixture.scope, { sourceType: "jira" });
    // UUIDv7: minted first, sorts first.
    expect(first < second).toBe(true);
    await schema.query("update connections set created_at = $1 where id in ($2, $3)", [new Date(), first, second]);

    const grant = await grantFor(fixture);
    const read = async (): Promise<string[][]> => {
      const body = (await (await status(grant)).json()) as { sources: { label: string; state: string }[] };
      return body.sources.map((source) => [source.label, source.state]);
    };
    const once = await read();
    expect(await read()).toEqual(once);
    expect(once.find(([, state]) => state === "needs_reconnect")?.[0]).toMatch(/ 1$/);
    expect(once.find(([, state]) => state === "active")?.[0]).toMatch(/ 2$/);
  });

  it("reads the grant's Vault and no other", async () => {
    const owner = await enrol("owner laptop");
    await aConnection(schema, owner.scope, { sourceType: "jira" });
    const stranger = await enrol("stranger laptop");

    const body = (await (await status(await grantFor(stranger))).json()) as {
      sources: unknown[];
      devices: { name: string }[];
    };
    expect(body.sources).toEqual([]);
    expect(body.devices.map((device) => device.name)).toEqual(["stranger laptop"]);
  });

  it("answers the grant's own account email, one field and no other account's", async () => {
    const person = async (): Promise<{ fixture: TestAccountFixture; email: string }> => {
      api.resetRegistrationLimit();
      const nonce = newUuidV7();
      const email = `${nonce}@example.com`;
      return { fixture: await createTestAccount({ api, google, schema, identity: { sub: nonce, email } }), email };
    };
    const read = async (fixture: TestAccountFixture): Promise<unknown> => {
      const response = await fetch(identityUrl, { headers: { [ASSISTANT_GRANT_HEADER]: await grantFor(fixture) } });
      expect(response.status).toBe(200);
      return response.json();
    };
    const owner = await person();
    const stranger = await person();
    expect(await read(owner.fixture)).toEqual({ email: owner.email });
    expect(await read(stranger.fixture)).toEqual({ email: stranger.email });
  });

  it("puts nothing on a queue", async () => {
    const fixture = await enrol("queue laptop");
    await aConnection(schema, fixture.scope, { sourceType: "jira" });
    const grant = await grantFor(fixture);
    const counts = async (): Promise<number[]> =>
      Promise.all([
        withFanOutQueue(api.queuePrefix, async (queue) => Object.values(await queue.getJobCounts()).reduce((a, b) => a + b, 0)),
        withRefreshQueue(api.queuePrefix, async (queue) => Object.values(await queue.getJobCounts()).reduce((a, b) => a + b, 0)),
        withPrepareQueue(api.queuePrefix, async (queue) => Object.values(await queue.getJobCounts()).reduce((a, b) => a + b, 0)),
      ]);
    const before = await counts();
    expect((await status(grant)).status).toBe(200);
    expect(await counts()).toEqual(before);
  });
});

describeIntegration("the session check without an assistant key", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
  }, 60_000);

  afterAll(async () => {
    await api.close();
    await google.close();
  });

  describe("GET /api/auth/session", () => {
    it("issues no grant at all", async () => {
      const nonce = newUuidV7();
      const fixture = await createTestAccount({ api, google, schema, identity: { sub: nonce, email: `${nonce}@example.com` } });
      const response = await getAsBrowser(api, "/api/auth/session", fixture.browser);
      expect(response.status).toBe(200);
      expect(response.headers.get(ASSISTANT_GRANT_HEADER)).toBeNull();
    });
  });
});
