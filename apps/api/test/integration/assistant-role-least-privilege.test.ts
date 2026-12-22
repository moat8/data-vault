import type { Server } from "node:http";
import { ASSISTANT_GRANT_HEADER } from "@moat8/contract";
import type { NestExpressApplication } from "@nestjs/platform-express";
import pgModule from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { bootstrap as bootAssistantRole } from "../../src/main.assistant.js";
import { ASSISTANT_DB_ROLE, provisionAssistantRole } from "../../src/modules/assistant/assistant-db-role.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount } from "../support/account-fixture.js";
import { aConnection } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { requireDatabaseUrl } from "../support/integration-env.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi, getAsBrowser } from "../support/sign-in.js";

/**
 * **The assistant's internal role, booted the way production boots it**: in `production`, with no variable but its own three, on the
 * `moat8_assistant` login `assistant-db-role.ts` provisions. Both reads must work under it, and the
 * login must be refused everything else — a whole row, an ungranted column, another table, a write.
 */

const KEY = "an-assistant-grant-key-of-32-chars!!";
const PASSWORD = "0123456789abcdef0123456789abcdef";

describeIntegration("the assistant's internal role on its own login and its own variables", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let role: NestExpressApplication;
  let base: string;
  let restricted: InstanceType<typeof pgModule.Client>;
  let roleUrl: URL;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { ASSISTANT_GRANT_KEY: KEY } });

    const owner = new pgModule.Client({ connectionString: requireDatabaseUrl() });
    await owner.connect();
    await provisionAssistantRole(owner, { schema: schema.name, password: PASSWORD });
    await owner.end();

    roleUrl = new URL(requireDatabaseUrl());
    roleUrl.username = ASSISTANT_DB_ROLE;
    roleUrl.password = PASSWORD;
    roleUrl.searchParams.set("options", `-c search_path=${schema.name}`);
    restricted = new pgModule.Client({ connectionString: roleUrl.toString() });
    await restricted.connect();

    // The whole environment the role gets in a deployment — and nothing the api booted under.
    const saved = process.env;
    process.env = {
      PATH: saved.PATH,
      NODE_ENV: "production",
      DATABASE_URL: roleUrl.toString(),
      ASSISTANT_GRANT_KEY: KEY,
      ASSISTANT_API_PORT: "0",
      API_HOST: "127.0.0.1",
    };
    try {
      role = await bootAssistantRole();
    } finally {
      process.env = saved;
    }
    const address = (role.getHttpServer() as Server).address();
    if (address === null || typeof address === "string") throw new Error("the internal role did not bind a TCP port");
    base = `http://127.0.0.1:${address.port}`;
  }, 60_000);

  afterAll(async () => {
    await role?.close();
    await restricted?.end();
    await api?.close();
    await google?.close();
  });

  it("answers both reads under the read-only login", async () => {
    api.resetRegistrationLimit();
    const nonce = newUuidV7();
    const fixture = await createTestAccount({
      api,
      google,
      schema,
      deviceName: "MacBook",
      identity: { sub: nonce, email: `${nonce}@example.com` },
    });
    await aConnection(schema, fixture.scope, { sourceType: "jira", accountLabel: "ivan@example.com" });
    const session = await getAsBrowser(api, "/api/auth/session", fixture.browser);
    const grant = session.headers.get(ASSISTANT_GRANT_HEADER) ?? "";

    const status = await fetch(`${base}/internal/assistant/status`, { headers: { [ASSISTANT_GRANT_HEADER]: grant } });
    expect(status.status).toBe(200);
    const body = (await status.json()) as { sources: { label: string }[]; devices: { name: string }[] };
    expect(body.sources).toHaveLength(1);
    expect(body.devices.map((device) => device.name)).toEqual(["MacBook"]);

    const identity = await fetch(`${base}/internal/assistant/identity`, { headers: { [ASSISTANT_GRANT_HEADER]: grant } });
    expect(await identity.json()).toEqual({ email: `${nonce}@example.com` });
  });

  it("is refused a whole row, an ungranted column, another table and every write", async () => {
    const refused = async (text: string): Promise<string | undefined> => {
      try {
        await restricted.query(text);
        return undefined;
      } catch (error) {
        return (error as { code?: string }).code;
      }
    };
    const PERMISSION_DENIED = "42501";
    expect(await refused("select * from connections")).toBe(PERMISSION_DENIED);
    expect(await refused("select cursor from connections")).toBe(PERMISSION_DENIED);
    expect(await refused("select config from connections")).toBe(PERMISSION_DENIED);
    expect(await refused("select ip from devices")).toBe(PERMISSION_DENIED);
    expect(await refused("select google_sub from accounts")).toBe(PERMISSION_DENIED);
    expect(await refused("select plan_choice_completed_at from accounts")).toBe(PERMISSION_DENIED);
    expect(await refused("select 1 from sessions")).toBe(PERMISSION_DENIED);
    expect(await refused("select 1 from connection_quota_selections")).toBe(PERMISSION_DENIED);
    for (const table of ["billing_customers", "billing_transactions", "billing_paddle_transactions", "account_subscriptions", "billing_operations", "billing_inbox"])
      expect(await refused(`select 1 from ${table}`), table).toBe(PERMISSION_DENIED);
    expect(await refused("update devices set name = 'x'")).toBe(PERMISSION_DENIED);
    expect(await refused("delete from connections")).toBe(PERMISSION_DENIED);
    expect(await refused("create table assistant_was_here (id int)")).toBe(PERMISSION_DENIED);
    // What PUBLIC would otherwise give every login: a temporary table, a large object.
    expect(await refused("create temp table t (i int)")).toBe(PERMISSION_DENIED);
    expect(await refused("select lo_from_bytea(0, 'x')")).toBe(PERMISSION_DENIED);

    const { rows } = await restricted.query<{ rolsuper: boolean; rolcreaterole: boolean; rolbypassrls: boolean }>(
      "select rolsuper, rolcreaterole, rolbypassrls from pg_roles where rolname = current_user",
    );
    expect(rows).toEqual([{ rolsuper: false, rolcreaterole: false, rolbypassrls: false }]);
  });

  it("re-provisions idempotently, and a column dropped from the list loses its grant", async () => {
    const owner = new pgModule.Client({ connectionString: requireDatabaseUrl() });
    await owner.connect();
    try {
      await owner.query(`grant select (cursor) on ${schema.name}.connections to ${ASSISTANT_DB_ROLE}`);
      await provisionAssistantRole(owner, { schema: schema.name, password: PASSWORD });
    } finally {
      await owner.end();
    }
    await expect(restricted.query("select cursor from connections")).rejects.toMatchObject({ code: "42501" });
    await expect(restricted.query("select id, state from connections limit 1")).resolves.toBeDefined();
  });

  it("refuses to commit when PUBLIC holds a table privilege the role would inherit", async () => {
    const owner = new pgModule.Client({ connectionString: requireDatabaseUrl() });
    await owner.connect();
    try {
      await owner.query(`grant select on ${schema.name}.sessions to public`);
      await expect(provisionAssistantRole(owner, { schema: schema.name, password: PASSWORD })).rejects.toThrow(
        /table privilege on .*sessions/,
      );
    } finally {
      await owner.query(`revoke select on ${schema.name}.sessions from public`);
      await owner.end();
    }
    await expect(restricted.query("select 1 from sessions")).rejects.toMatchObject({ code: "42501" });
  });
});
