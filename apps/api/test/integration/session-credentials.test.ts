import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { catalogResponseSchema, connectWithTokenResponseSchema } from "@moat8/contract";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { CredentialStore } from "../../src/modules/connections/credential-store.js";
import { revealSourceSecret } from "../../src/modules/connections/source-credential.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { SourceRuntime } from "../../src/modules/ingestion/source-runtime.js";
import { classifyShopifyError } from "../../src/modules/ingestion/sources/shopify/errors.js";
import { shopifySource } from "../../src/modules/ingestion/sources/shopify/shopify.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { readStoring } from "../support/stored-read.js";
import { aTestPlugin, anEntity } from "../support/source-plugin.js";
import { readsSettled } from "../support/queue.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **The `session` AuthKind, end to end**: connect and repair
 * through the HTTP surface a browser uses, and renewal through the real runtime. The Source is the
 * Shopify plugin of the scaffold (its `identity()` and `providerAccount` are real) against a store of
 * our own, small enough to hold two routes: the token endpoint and the `ShopifyIdentity` operation.
 */

const TOKEN_PATH = "/api/dashboard/connections/token";
const CLIENT_ID = "app-client-id";
const CLIENT_SECRET = "app-client-secret-sentinel";
const ROTATED_SECRET = "app-client-secret-rotated";
/**
 * The Source every connected Connection here belongs to: Shopify's declaration, classifier and probe,
 * with an extractor of one ping. Not `shopify` itself — its first read, scheduled by the platform after
 * every connect [D27], is the real census once block B lands, and this store answers it nothing readable.
 */
const SESSION_SOURCE = "session-test";

type ExchangeMode = "ok" | "invalid_client" | "unauthorized_client" | "unreadable" | "down";

interface FakeStore {
  readonly origin: string;
  /** The `client_secret`s the token endpoint was asked with, in order. */
  readonly exchanges: string[];
  /** The `x-shopify-access-token` of every `ShopifyIdentity` and every ping. */
  readonly calls: (string | undefined)[];
  mode: ExchangeMode;
  scopes: string[];
  /** The `expires_in` the next tokens carry; `0.001` expires before the next read, while remaining a valid positive lifetime. */
  expiresIn: number;
  validSecret: string;
  /** How many tokens it has issued; the next is `shpat_<issued + 1>`. */
  issued: number;
  /** Tokens it has issued and not killed. */
  readonly live: Set<string>;
  close(): Promise<void>;
}

async function startFakeStore(): Promise<FakeStore> {
  const store: FakeStore = {
    issued: 0,
    origin: "",
    exchanges: [],
    calls: [],
    mode: "ok",
    scopes: ["read_orders", "read_customers", "read_products"],
    expiresIn: 86_399,
    validSecret: CLIENT_SECRET,
    live: new Set(),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
  const answer = (response: ServerResponse, status: number, body: unknown): void => {
    response.statusCode = status;
    response.setHeader("content-type", "application/json");
    response.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  const server: Server = createServer((request: IncomingMessage, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => void (body += chunk.toString()));
    request.on("end", () => {
      const path = new URL(request.url ?? "/", "http://fake").pathname;
      if (path === "/admin/oauth/access_token") {
        const form = new URLSearchParams(body);
        store.exchanges.push(form.get("client_secret") ?? "");
        if (store.mode === "down") return answer(response, 503, "{}");
        if (store.mode === "unreadable") return answer(response, 400, { error: "something_shopify_invented" });
        if (store.mode !== "ok" || form.get("client_id") !== CLIENT_ID || form.get("client_secret") !== store.validSecret) {
          return answer(response, 400, { error: store.mode === "unauthorized_client" ? "unauthorized_client" : "invalid_client" });
        }
        store.issued += 1;
        const token = `shpat_${store.issued}`;
        store.live.add(token);
        return answer(response, 200, { access_token: token, scope: store.scopes.join(","), expires_in: store.expiresIn });
      }
      const token = request.headers["x-shopify-access-token"];
      store.calls.push(typeof token === "string" ? token : undefined);
      if (typeof token !== "string" || !store.live.has(token)) return answer(response, 401, "{}");
      if (path === "/ping") return answer(response, 200, "{}");
      answer(response, 200, {
        data: {
          shop: { id: "gid://shopify/Shop/77", name: "Acme Store", currencyCode: "EUR", myshopifyDomain: "acme.myshopify.com" },
          currentAppInstallation: { app: { id: "gid://shopify/App/5" }, accessScopes: store.scopes.map((handle) => ({ handle })) },
        },
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return Object.assign(store, { origin: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
}

describeIntegration("session: client credentials on an address the person supplies", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let store: FakeStore;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    store = await startFakeStore();
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { OUTBOUND_GUARD_ALLOW: "127.0.0.0/8", SHOPIFY_SOURCE_ENABLED: "true" } });
    // The worker's consumer, in process: it runs the first read the platform schedules after a connect.
    expect(api.app.get(RefreshConsumer).start()).toBe(true);
    api.app.get(SourceRegistry).register(
      aTestPlugin({
        sourceType: SESSION_SOURCE,
        authKind: shopifySource.authKind,
        budget: shopifySource.budget,
        errorClassifier: classifyShopifyError,
        providerAccount: shopifySource.providerAccount,
        extractor: {
          enumerate: async function* (session) {
            await session.http().send({ method: "GET", url: `${session.origin}/ping` });
            yield anEntity("order");
          },
        },
      }),
    );
  }, 60_000);

  beforeEach(() => {
    store.exchanges.length = 0;
    store.calls.length = 0;
    store.live.clear();
    store.issued = 0;
    store.mode = "ok";
    store.expiresIn = 86_399;
    store.validSecret = CLIENT_SECRET;
    store.scopes = ["read_orders", "read_customers", "read_products"];
  });

  afterAll(async () => {
    await api?.close();
    await store?.close();
    await google?.close();
  });

  let seq = 0;
  const enrol = async (): Promise<TestAccountFixture> => {
    seq += 1;
    api.resetRegistrationLimit();
    return createTestAccount({ api, google, schema, identity: { sub: `session-${seq}-${newUuidV7()}`, email: `session-${seq}@example.com` } });
  };

  const asBrowser = (fixture: TestAccountFixture, method: string, path: string, body?: unknown): Promise<Response> => {
    const headers: Record<string, string> = {
      origin: TEST_PUBLIC_ORIGIN,
      cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
    };
    if (fixture.browser.vault) headers["x-moat8-vault"] = fixture.browser.vault;
    if (fixture.browser.csrf) headers[CSRF_HEADER] = fixture.browser.csrf;
    if (body !== undefined) headers["content-type"] = "application/json";
    return fetch(`${api.baseUrl}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  };

  const connect = (fixture: TestAccountFixture, extra: Record<string, unknown> = {}, sourceType = SESSION_SOURCE) =>
    asBrowser(fixture, "POST", TOKEN_PATH, {
      source_type: sourceType,
      config: {},
      token: CLIENT_SECRET,
      instance_address: store.origin,
      client_id: CLIENT_ID,
      ...extra,
    });

  /** The first read the platform schedules after a connect [D27]: pulsed, and waited for until it has landed. */
  const readOnce = async (fixture: TestAccountFixture): Promise<void> => {
    expect((await fixture.client.post("/api/device/pulse", { manifest_version: null })).status).toBe(200);
    await readsSettled(api.queuePrefix);
  };

  /** Connected, its first read awaited, and the store's journal cleared — what a test then asserts is its own. */
  const connected = async (fixture: TestAccountFixture, sourceType = SESSION_SOURCE): Promise<string> => {
    const response = await connect(fixture, {}, sourceType);
    expect(response.status).toBe(201);
    const connectionId = connectWithTokenResponseSchema.parse(await response.json()).connection_id;
    await readOnce(fixture);
    store.exchanges.length = 0;
    store.calls.length = 0;
    return connectionId;
  };

  const sealedOf = async (fixture: TestAccountFixture, connectionId: string) => {
    const credential = await api.app.get(CredentialStore).open(fixture.scope, connectionId);
    return { credential: credential!, document: JSON.parse(revealSourceSecret(credential!)) as Record<string, unknown> };
  };

  const refusalOf = async (response: Response) => {
    const body = (await response.json()) as { error: string; message: string; details?: { reason?: unknown } };
    return { status: response.status, error: body.error, message: body.message, reason: body.details?.reason };
  };

  const connectionRows = async (fixture: TestAccountFixture): Promise<number> =>
    Number(
      (await schema.query<{ n: string }>("select count(*)::text as n from connections where vault_id = $1", [fixture.scope.vaultId]))
        .rows[0]?.n,
    );

  const stateOf = async (fixture: TestAccountFixture, connectionId: string) =>
    (await api.app.get(ConnectionLifecycleService).find(fixture.scope, connectionId))?.state;

  const read = (fixture: TestAccountFixture, connectionId: string) =>
    readStoring(api.app.get(SourceRuntime), fixture.scope, { connectionId });

  it("says in the catalog that a session Source is pasted, with an address and a client ID", async () => {
    const fixture = await enrol();
    const catalog = catalogResponseSchema.parse(await (await asBrowser(fixture, "GET", "/api/dashboard/catalog")).json());

    expect(catalog.sources.filter((source) => source.needs_client_id).map((source) => source.source_type)).toContain("shopify");
    expect(catalog.sources.filter((source) => !source.needs_client_id).map((source) => source.source_type)).toContain("metabase");
    expect(catalog.sources.find((source) => source.source_type === "shopify")).toMatchObject({
      connect_via: "pasted_token",
      needs_instance_address: true,
      needs_client_id: true,
    });
  });

  it("exchanges the pair, probes with the minted token, and seals the token, the pair and the origin", async () => {
    const fixture = await enrol();
    const response = await connect(fixture);
    expect(response.status).toBe(201);
    const text = await response.text();
    const connectionId = connectWithTokenResponseSchema.parse(JSON.parse(text)).connection_id;
    await readOnce(fixture);

    expect(text).not.toContain(CLIENT_SECRET);
    // One exchange, and everything asked of the store afterwards — the probe and the first read — carried its token.
    expect(store.exchanges).toEqual([CLIENT_SECRET]);
    expect(new Set(store.calls)).toEqual(new Set(["shpat_1"]));
    const { credential, document } = await sealedOf(fixture, connectionId);
    expect(document).toEqual({ accessToken: "shpat_1", clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, origin: store.origin });
    expect(credential.kind).toBe("session");
    expect(credential.expiresAt?.getTime()).toBeGreaterThan(Date.now());
    expect(await stateOf(fixture, connectionId)).toBe("active");
  });

  it("refuses an address outside the suffix, and a client ID that is missing or unasked, before anyone is asked", async () => {
    const fixture = await enrol();

    expect(await refusalOf(await connect(fixture, { instance_address: "https://acme.example.com" }))).toMatchObject({
      status: 400,
      error: "validation_failed",
    });
    expect(
      await refusalOf(await asBrowser(fixture, "POST", TOKEN_PATH, { source_type: SESSION_SOURCE, config: {}, token: CLIENT_SECRET, instance_address: store.origin })),
    ).toMatchObject({ status: 400, error: "validation_failed" });
    expect(
      await refusalOf(await asBrowser(fixture, "POST", TOKEN_PATH, { source_type: "tldv", config: {}, token: "key", typed_name: "x", client_id: CLIENT_ID })),
    ).toMatchObject({ status: 400, error: "validation_failed" });

    expect(store.exchanges).toEqual([]);
    expect(await connectionRows(fixture)).toBe(0);
  });

  it("answers token_rejected only for invalid_client and unauthorized_client, and 503 for everything else", async () => {
    const fixture = await enrol();

    for (const mode of ["invalid_client", "unauthorized_client"] as const) {
      store.mode = mode;
      expect(await refusalOf(await connect(fixture)), mode).toMatchObject({ status: 409, error: "request_failed", reason: "token_rejected" });
    }
    for (const mode of ["unreadable", "down"] as const) {
      store.mode = mode;
      expect(await refusalOf(await connect(fixture)), mode).toMatchObject({ status: 503, error: "request_failed" });
    }
    expect(await connectionRows(fixture)).toBe(0);
  });

  it("refuses an app short of a scope by name, and writes nothing", async () => {
    const fixture = await enrol();
    store.scopes = ["read_orders"];

    expect(await refusalOf(await connect(fixture))).toMatchObject({ status: 409, error: "request_failed", reason: "token_missing_scopes" });
    expect(await connectionRows(fixture)).toBe(0);
  });

  it("repairs with a new secret alone: the client ID and the address are the sealed ones", async () => {
    const fixture = await enrol();
    const connectionId = await connected(fixture);
    store.validSecret = ROTATED_SECRET;
    store.exchanges.length = 0;

    const repaired = await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/token`, { token: ROTATED_SECRET });

    expect(repaired.status).toBe(200);
    expect(store.exchanges).toEqual([ROTATED_SECRET]);
    expect((await sealedOf(fixture, connectionId)).document).toEqual({
      accessToken: "shpat_2",
      clientId: CLIENT_ID,
      clientSecret: ROTATED_SECRET,
      origin: store.origin,
    });
  });

  it("refuses a repair with a secret the store rejects, and keeps the sealed pair", async () => {
    const fixture = await enrol();
    const connectionId = await connected(fixture);

    const refused = await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/token`, { token: "not-the-secret" });

    expect(await refusalOf(refused)).toMatchObject({ status: 409, error: "request_failed", reason: "token_rejected" });
    expect((await sealedOf(fixture, connectionId)).document).toMatchObject({ clientSecret: CLIENT_SECRET });
  });

  describe("a read that meets a dead token", () => {
    it("renews by the same exchange, probes at the sealed origin, and carries on", async () => {
      const fixture = await enrol();
      store.expiresIn = 0.001;
      const connectionId = await connected(fixture);
      store.live.clear();
      await schema.query("update connections set operation_capabilities=$2::jsonb where id=$1", [connectionId, JSON.stringify({read_content: true})]);

      const outcome = await read(fixture, connectionId);

      expect(outcome.enumeration.result.outcome).toBe("completed");
      expect(store.exchanges).toEqual([CLIENT_SECRET]);
      // The dead token's 401, the probe of the minted one at the sealed origin, then the read on it.
      expect(store.calls).toEqual(["shpat_1", "shpat_2", "shpat_2"]);
      expect((await sealedOf(fixture, connectionId)).document).toEqual({
        accessToken: "shpat_2",
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        origin: store.origin,
      });
      expect(await stateOf(fixture, connectionId)).toBe("active");
      expect((await schema.query("select operation_capabilities from connections where id=$1", [connectionId])).rows[0]!.operation_capabilities).toBeNull();
    });

    it("does not renew a token the store refused before its expiry: no exchange, the read fails, the Connection stays active", async () => {
      // Rule 3 [credential-renewal.ts]: a token that has not expired and is refused is not the pair's
      // fault, so nothing is POSTed. The price: a token the store kills early (secret rotated, app
      // uninstalled) fails reads until `expiresAt` and the person is not told to reconnect before then.
      const fixture = await enrol();
      const connectionId = await connected(fixture);
      store.live.clear();

      const outcome = await read(fixture, connectionId);

      expect(outcome.enumeration.result.outcome).toBe("failed");
      expect(outcome.connectionBroken).toBe(false);
      expect(store.exchanges).toEqual([]);
      expect(await stateOf(fixture, connectionId)).toBe("active");
    });

    it("makes one exchange for two reads that meet the dead token at once", async () => {
      const fixture = await enrol();
      store.expiresIn = 0.001;
      const connectionId = await connected(fixture);
      store.live.clear();

      const outcomes = await Promise.all([read(fixture, connectionId), read(fixture, connectionId)]);

      expect(outcomes.map((outcome) => outcome.enumeration.result.outcome)).toEqual(["completed", "completed"]);
      expect(store.exchanges).toEqual([CLIENT_SECRET]);
    });

    it("ends the Connection when the store refuses the pair", async () => {
      const fixture = await enrol();
      store.expiresIn = 0.001;
      const connectionId = await connected(fixture);
      store.live.clear();
      store.mode = "invalid_client";

      const outcome = await read(fixture, connectionId);

      expect(outcome.connectionBroken).toBe(true);
      expect(await stateOf(fixture, connectionId)).toBe("needs_reconnect");
    });

    it("fails the read and leaves the Connection active when the exchange is unavailable or unreadable", async () => {
      const fixture = await enrol();
      store.expiresIn = 0.001;
      const connectionId = await connected(fixture);
      store.live.clear();

      for (const mode of ["down", "unreadable"] as const) {
        store.mode = mode;
        const outcome = await read(fixture, connectionId);

        expect(outcome.enumeration.result.outcome, mode).toBe("failed");
        expect(outcome.connectionBroken, mode).toBe(false);
        expect(await stateOf(fixture, connectionId), mode).toBe("active");
      }
    });
  });
});
