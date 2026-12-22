import { type IncomingMessage, type Server, createServer } from "node:http";
import {
  catalogResponseSchema,
  connectWithTokenResponseSchema,
  connectionSchema,
  dashboardConnectionsResponseSchema,
} from "@moat8/contract";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { CredentialStore } from "../../src/modules/connections/credential-store.js";
import { revealSourceSecret } from "../../src/modules/connections/source-credential.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **The Metabase address is sealed with the key**  — through the HTTP surface a browser uses, against a fake Metabase over the real transport.
 *
 * The fake listens on a random loopback port, reached because the boot lists `127.0.0.0/8` in
 * `OUTBOUND_GUARD_ALLOW`  — the same lever a developer uses, no Source named. A second fake
 * on another port is the host a key must never reach.
 */

const TOKEN_PATH = "/api/dashboard/connections/token";

interface FakeMetabase {
  readonly origin: string;
  readonly requests: { readonly path: string; readonly key: string | undefined }[];
  close(): Promise<void>;
}

/**
 * The key → its own Metabase user, as Metabase keeps it: *Regenerate* keeps the user, a new key gets
 * another. Any other key is refused with 401.
 */
const KEY_USERS: Readonly<Record<string, number>> = { mb_key_one: 7, mb_key_regenerated: 7, mb_key_new: 9 };

/** An empty instance: no collections, nothing in the root. Enough for the probe and a whole read. */
async function startFakeMetabase(port: number): Promise<FakeMetabase> {
  const requests: { path: string; key: string | undefined }[] = [];
  const server: Server = createServer((request: IncomingMessage, response) => {
    const path = new URL(request.url ?? "/", "http://fake").pathname;
    const key = request.headers["x-api-key"];
    requests.push({ path, key: typeof key === "string" ? key : undefined });
    response.setHeader("content-type", "application/json");
    const user = typeof key === "string" ? KEY_USERS[key] : undefined;
    if (user === undefined) {
      response.statusCode = 401;
      return void response.end('"Unauthenticated"');
    }
    if (path === "/api/user/current") {
      // The synthetic user Metabase makes per key; only `id` is identity, the rest is editable.
      return void response.end(
        JSON.stringify({ id: user, email: `api-key-user-${user}@api-key.invalid`, first_name: "Moat8", is_superuser: false }),
      );
    }
    if (path === "/api/collection") return void response.end("[]");
    if (path === "/api/collection/root/items") return void response.end(JSON.stringify({ data: [], total: 0 }));
    response.statusCode = 404;
    response.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { origin, requests, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

describeIntegration("Metabase: the address is sealed with the key", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let metabase: FakeMetabase;
  /** Another host. Nothing sealed for the first origin may ever reach it. */
  let elsewhere: FakeMetabase;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    metabase = await startFakeMetabase(0);
    elsewhere = await startFakeMetabase(0);
    api = await bootApi({
      schema: schema.name,
      googleUrl: google.url,
      // Shopify is the other Source asking for an address, and it is in the catalog only behind its flag.
      env: { OUTBOUND_GUARD_ALLOW: "127.0.0.0/8", SHOPIFY_SOURCE_ENABLED: "true" },
    });
  }, 60_000);

  beforeEach(() => {
    metabase.requests.length = 0;
    elsewhere.requests.length = 0;
  });

  afterAll(async () => {
    await api?.close();
    await metabase?.close();
    await elsewhere?.close();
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
      identity: { sub: `metabase-${seq}-${newUuidV7()}`, email: `metabase-${seq}@example.com` },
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
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  };

  const connect = (fixture: TestAccountFixture, extra: Record<string, unknown>) =>
    asBrowser(fixture, "POST", TOKEN_PATH, { source_type: "metabase", config: {}, token: "mb_key_one", ...extra });

  const connected = async (fixture: TestAccountFixture): Promise<string> => {
    const response = await connect(fixture, { instance_address: metabase.origin });
    expect(response.status).toBe(201);
    return connectWithTokenResponseSchema.parse(await response.json()).connection_id;
  };

  const sealedOf = async (fixture: TestAccountFixture, connectionId: string): Promise<Record<string, unknown>> => {
    const credential = await api.app.get(CredentialStore).open(fixture.scope, connectionId);
    return JSON.parse(revealSourceSecret(credential!)) as Record<string, unknown>;
  };

  const refusalOf = async (
    response: Response,
  ): Promise<{ status: number; error: string; message: string; reason: unknown }> => {
    const body = (await response.json()) as { error: string; message: string; details?: { reason?: unknown } };
    return { status: response.status, error: body.error, message: body.message, reason: body.details?.reason };
  };

  const connectionRows = async (fixture: TestAccountFixture): Promise<number> =>
    Number(
      (await schema.query<{ n: string }>("select count(*)::text as n from connections where vault_id = $1", [fixture.scope.vaultId]))
        .rows[0]?.n,
    );

  it("says in the catalog that Metabase and Shopify ask for an address", async () => {
    const fixture = await enrol();
    const catalog = catalogResponseSchema.parse(await (await asBrowser(fixture, "GET", "/api/dashboard/catalog")).json());
    const asking = catalog.sources.filter((source) => source.needs_instance_address).map((source) => source.source_type);
    expect(asking).toEqual(["metabase", "shopify", "freshdesk", "zendesk", "salesforce", "servicenow"]);
    const metabaseEntry = catalog.sources.find((source) => source.source_type === "metabase");
    // Settings never show an address: there is nothing to configure.
    expect(metabaseEntry?.config_schema).not.toHaveProperty("properties.baseUrl");
  });

  it("seals the address beside the key, and the card shows the host", async () => {
    const fixture = await enrol();
    const connectionId = await connected(fixture);

    expect(await sealedOf(fixture, connectionId)).toEqual({ accessToken: "mb_key_one", origin: metabase.origin });
    const connection = connectionSchema.parse(
      await (await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}/config`)).json(),
    );
    expect(connection.provider_account_id).toBe(metabase.origin);
    const card = dashboardConnectionsResponseSchema
      .parse(await (await asBrowser(fixture, "GET", "/api/dashboard/connections")).json())
      .connections.find((one) => one.id === connectionId);
    expect(card?.account_label).toBe(new URL(metabase.origin).host);
    expect(connection.config).toEqual({});
    // The probe asked the sealed address, with the key.
    expect(metabase.requests.length).toBeGreaterThan(0);
    expect(metabase.requests.every((request) => request.key === "mb_key_one")).toBe(true);
  });

  it("refuses an address that is not a public HTTPS origin, before asking anyone and writing anything", async () => {
    const fixture = await enrol();
    for (const address of [
      "http://analytics.example.com",
      "https://10.0.0.1",
      "https://192.168.1.20",
      "https://[::1]",
      "https://metabase",
      "https://metabase.local",
      "https://metabase.internal",
      "https://metabase.home.arpa",
      "https://localhost",
      "https://analytics.example.com/metabase",
      "https://analytics.example.com/?q=1",
      "https://user:pass@analytics.example.com",
      "https://analytics.example.com/#top",
      "not a url",
    ]) {
      const refusal = await refusalOf(await connect(fixture, { instance_address: address }));
      expect(refusal, address).toMatchObject({ status: 400, error: "validation_failed" });
      expect(refusal.message, address).toContain("public HTTPS origin");
    }
    expect(metabase.requests).toEqual([]);
    expect(await connectionRows(fixture)).toBe(0);
  });

  it("requires the address for Metabase and refuses it for a Source that does not ask", async () => {
    const fixture = await enrol();

    const missing = await refusalOf(await connect(fixture, {}));
    expect(missing).toMatchObject({ status: 400, error: "validation_failed" });
    expect(missing.message).toContain("instance address");

    const unasked = await refusalOf(
      await asBrowser(fixture, "POST", TOKEN_PATH, {
        source_type: "tldv",
        config: {},
        token: "tldv-key",
        typed_name: "Meetings",
        instance_address: "https://analytics.example.com",
      }),
    );
    expect(unasked).toMatchObject({ status: 400, error: "validation_failed" });
    expect(unasked.message).toContain("does not take an instance address");
    expect(await connectionRows(fixture)).toBe(0);
  });

  it("repairs with the key alone and keeps the sealed address", async () => {
    const fixture = await enrol();
    const connectionId = await connected(fixture);
    metabase.requests.length = 0;

    const repaired = await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/token`, {
      token: "mb_key_regenerated",
    });
    expect(repaired.status).toBe(200);
    expect(await sealedOf(fixture, connectionId)).toEqual({
      accessToken: "mb_key_regenerated",
      origin: metabase.origin,
    });
    expect(metabase.requests.every((request) => request.key === "mb_key_regenerated")).toBe(true);
  });

  it("refuses a key Metabase rejects before a Connection exists, and writes nothing", async () => {
    const fixture = await enrol();

    const refusal = await refusalOf(await connect(fixture, { instance_address: metabase.origin, token: "mb_key_revoked" }));
    expect(refusal).toMatchObject({ status: 409, error: "request_failed", reason: "token_rejected" });
    expect(await connectionRows(fixture)).toBe(0);
  });

  it("refuses a repair with a new key of another Metabase user, and keeps the sealed key", async () => {
    const fixture = await enrol();
    const connectionId = await connected(fixture);

    const refused = await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/token`, {
      token: "mb_key_new",
    });
    const refusal = await refusalOf(refused);
    expect(refusal).toMatchObject({ status: 409, error: "request_failed", reason: "different_account" });
    expect(refusal.message).toContain("new Connection");
    expect(await sealedOf(fixture, connectionId)).toEqual({ accessToken: "mb_key_one", origin: metabase.origin });
  });

  it("refuses a second Connection to one instance in one Vault, and lets another Vault connect it", async () => {
    const fixture = await enrol();
    await connected(fixture);

    const again = await refusalOf(await connect(fixture, { instance_address: metabase.origin, token: "mb_key_new" }));
    expect(again).toMatchObject({ status: 409, error: "request_failed", reason: "already_connected" });
    expect(await connectionRows(fixture)).toBe(1);

    const other = await enrol();
    await connected(other);
    expect(await connectionRows(other)).toBe(1);
  });

  it("never sends the key to another host, whatever the settings say", async () => {
    const fixture = await enrol();
    const connectionId = await connected(fixture);

    // The old config field is gone: a settings save that names another address changes nothing.
    const saved = await asBrowser(fixture, "PUT", `/api/dashboard/connections/${connectionId}/config`, {
      config: { baseUrl: elsewhere.origin },
    });
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as { connection: { config: unknown } }).connection.config).toEqual({});

    metabase.requests.length = 0;
    const now = new Date();
    await api.app.get(PulseService).pulse(fixture.scope, { manifestVersion: null }, now);
    const outcome = await api.app.get(RefreshService).readConnection(fixture.scope, connectionId, now);

    expect(outcome.kind).not.toBe("failed");
    expect(metabase.requests.map((request) => request.path)).toContain("/api/collection");
    expect(metabase.requests.every((request) => request.key === "mb_key_one")).toBe(true);
    expect(elsewhere.requests).toEqual([]);
  });
});

describeIntegration("Metabase: a loopback address needs OUTBOUND_GUARD_ALLOW", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let metabase: FakeMetabase;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    metabase = await startFakeMetabase(0);
    // No allowlist: a plain development boot, as production would refuse it too.
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { OUTBOUND_GUARD_ALLOW: undefined } });
  }, 60_000);

  afterAll(async () => {
    await api?.close();
    await metabase?.close();
    await google?.close();
  });

  it("refuses a loopback http origin when the guard does not list it, and asks nobody", async () => {
    api.resetRegistrationLimit();
    const fixture = await createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `metabase-noallow-${newUuidV7()}`, email: "metabase-noallow@example.com" },
    });
    const response = await fetch(`${api.baseUrl}${TOKEN_PATH}`, {
      method: "POST",
      headers: {
        origin: TEST_PUBLIC_ORIGIN,
        cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
        "x-moat8-vault": fixture.browser.vault!, [CSRF_HEADER]: fixture.browser.csrf!,
        "content-type": "application/json",
      },
      body: JSON.stringify({ source_type: "metabase", config: {}, token: "mb_key_one", instance_address: metabase.origin }),
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe("validation_failed");
    expect(metabase.requests).toEqual([]);
  });
});
