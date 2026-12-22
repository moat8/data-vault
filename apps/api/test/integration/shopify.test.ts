import { createHash } from "node:crypto";
import { connectWithTokenResponseSchema } from "@moat8/contract";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { normalizeShopifyEntity } from "../../src/modules/ingestion/sources/shopify/normalizer.js";
import { shopifyVaultPath } from "../../src/modules/ingestion/sources/shopify/paths.js";
import type { ShopifyRaw } from "../../src/modules/ingestion/sources/shopify/raw.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import {
  FAKE_SHOPIFY_CLIENT_ID,
  FAKE_SHOPIFY_CLIENT_SECRET,
  FAKE_SHOPIFY_SHOP,
  type FakeShopify,
  aCustomer,
  anOrder,
  aProduct,
  startFakeShopify,
} from "../support/fake-shopify.js";
import { readsSettled } from "../support/queue.js";
import { expectedCustomer, expectedOrder, expectedProduct } from "../support/shopify-expected.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **Shopify, end to end**: paste an address, a Client ID and a secret → the
 * platform trades them for a token and reads on its own → files on a Device → the 24-hour token runs
 * out and is traded again → the secret is rotated and the Connection asks to be reconnected.
 *
 * Everything in that sentence is the real component but Shopify: the connect is the real
 * `POST /api/dashboard/connections/token` of the paste form, with `client_id`; the exchange goes
 * through the guarded transport to the fake's loopback origin (`OUTBOUND_GUARD_ALLOW`); the read is a
 * Device's pulse → `RefreshConsumer` → `SourceRuntime` → the Shopify census → `fetchObject`; the bytes
 * a Device receives are the Delivery Buffer's. Bytes and paths are reached only through
 * `normalizeShopifyEntity` and `shopifyVaultPath`.
 *
 * ⚠ Needs block A's `session` platform and block C's files: red in the writer's worktree until the
 * fleet is assembled. `shopify-read.test.ts` is the part that is green on its own.
 */

const HOUR = 3_600_000;

interface ManifestPage {
  readonly items: readonly { readonly path: string; readonly content_hash: string }[];
  readonly manifest_version: string;
}

describeIntegration("Shopify, end to end", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let fake: FakeShopify;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    fake = await startFakeShopify();
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { OUTBOUND_GUARD_ALLOW: "127.0.0.0/8", SHOPIFY_SOURCE_ENABLED: "true" } });
    // The worker's consumer, in process: it runs the refresh job the platform queues after a connect.
    expect(api.app.get(RefreshConsumer).start()).toBe(true);
  }, 60_000);

  beforeEach(() => {
    fake.reset();
    fake.put("order", anOrder("5001"));
    fake.put("customer", aCustomer("7001"));
    fake.put("product", aProduct("8001"));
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
      identity: { sub: `shopify-${seq}-${newUuidV7()}`, email: `shopify-${seq}@example.com` },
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
    return fetch(`${api.baseUrl}${path}`, { method, redirect: "manual", headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  };

  /** The paste form's Connect for a session Source: address, Client ID, and the secret as `token`. */
  const paste = (fixture: TestAccountFixture, origin: string, secret: string): Promise<Response> =>
    asBrowser(fixture, "POST", "/api/dashboard/connections/token", {
      source_type: "shopify",
      config: {},
      token: secret,
      instance_address: origin,
      client_id: FAKE_SHOPIFY_CLIENT_ID,
    });

  /** The `details.reason` of a refusal: the platform's wire names the cause there, the status is shared [D15]. */
  const refusalOf = async (response: Response): Promise<string> => {
    const body = (await response.json()) as { details?: { reason?: unknown } };
    return String(body.details?.reason);
  };

  const connectionRow = async (connectionId: string) =>
    (
      await schema.query<{ state: string; provider_account_id: string | null; path_name: string | null }>(
        "select state, provider_account_id, path_name from connections where id = $1",
        [connectionId],
      )
    ).rows[0];

  const connectionsIn = async (fixture: TestAccountFixture): Promise<number> =>
    (await schema.query("select 1 from connections where vault_id = $1", [fixture.scope.vaultId])).rows.length;

  const manifestUntil = async (fixture: TestAccountFixture, wanted: (page: ManifestPage) => boolean, what: string): Promise<ManifestPage> => {
    const deadline = performance.now() + 40_000;
    for (;;) {
      const page = (await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage;
      if (page.manifest_version !== "0" && wanted(page)) return page;
      if (performance.now() > deadline) throw new Error(`the Manifest never ${what}; it holds ${page.items.map((item) => item.path).join(", ")}`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };

  /** The first read, which the platform queues itself after a connect [D27]: waited for. */
  const firstReadLanded = async (fixture: TestAccountFixture, files: number): Promise<ManifestPage> => {
    const page = await manifestUntil(fixture, (current) => current.items.length === files, `held ${files} file(s)`);
    await readsSettled(api.queuePrefix);
    return page;
  };

  /** A pulse and the read it queues, fifteen minutes on without the wall clock: the attempt stamps move back. */
  const readAgain = async (fixture: TestAccountFixture, connectionId: string): Promise<void> => {
    await schema.query(
      `update connections
          set last_read_at = last_read_at - interval '2 hours',
              last_read_failed_at = last_read_failed_at - interval '2 hours'
        where id = $1`,
      [connectionId],
    );
    expect((await fixture.client.post("/api/device/pulse", { manifest_version: null })).status).toBe(200);
    await readsSettled(api.queuePrefix);
  };

  /** The token ran out: the stored `expires_at` is an hour ago, as a day later it would be. */
  const expireToken = (connectionId: string) =>
    schema.query("update credentials set expires_at = now() - interval '1 hour' where connection_id = $1", [connectionId]);

  const pathOf = (raw: ShopifyRaw): string => shopifyVaultPath(raw).segments.join("/");
  const bytesOf = (raw: ShopifyRaw): Buffer => Buffer.from(normalizeShopifyEntity({ raw } as never)[0]!.content ?? new Uint8Array());
  const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

  const download = async (fixture: TestAccountFixture, path: string): Promise<Buffer> => {
    const response = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(path)}`);
    expect(response.status).toBe(200);
    return Buffer.from(await response.arrayBuffer());
  };

  it("connects, reads on its own, renews an expired token, and asks to reconnect when the secret is rotated", async () => {
    const fixture = await enrol();

    // ── Connect: the exchange goes to the store's own address, and the store is the account [D3, D4, D13].
    const response = await paste(fixture, fake.origin, FAKE_SHOPIFY_CLIENT_SECRET);
    expect(response.status).toBe(201);
    const { connection_id: connectionId } = connectWithTokenResponseSchema.parse(await response.json());
    expect(await connectionRow(connectionId)).toMatchObject({
      state: "active",
      provider_account_id: FAKE_SHOPIFY_SHOP.id,
      path_name: FAKE_SHOPIFY_SHOP.name,
    });
    const exchanges = fake.requests.filter((request) => request.operation === "token");
    expect(exchanges).toHaveLength(1);
    expect(exchanges[0]?.variables).toMatchObject({ grant_type: "client_credentials", client_id: FAKE_SHOPIFY_CLIENT_ID });

    // ── Read: the platform's own first read lands one file per object, bytes as the Normalizer renders them.
    const expected = [expectedOrder(fake.origin), expectedCustomer(fake.origin), expectedProduct(fake.origin)];
    const page = await firstReadLanded(fixture, 3);
    expect(page.items.map((item) => item.path).sort()).toEqual(expected.map(pathOf).sort());
    for (const raw of expected) expect(sha256(await download(fixture, pathOf(raw)))).toBe(sha256(bytesOf(raw)));

    // ── Renew: the 24-hour token ran out, so the read trades the pair again, probes the new token, and goes on.
    fake.requests.length = 0;
    const edited = { note: "Edited after renewal", updatedAt: "2026-10-06T09:00:00Z" };
    fake.update("order", "5001", edited);
    // Renewal waits for Shopify to refuse the token (`credentialStale`), and only then looks at `expires_at`: both must be true.
    fake.expireTokens();
    await expireToken(connectionId);
    await readAgain(fixture, connectionId);

    expect(fake.callsOf("token")).toBe(1);
    expect(fake.callsOf("ShopifyIdentity")).toBeGreaterThanOrEqual(1);
    expect(await connectionRow(connectionId)).toMatchObject({ state: "active" });
    const renewed = expectedOrder(fake.origin, edited);
    const afterRenewal = await manifestUntil(
      fixture,
      (current) => current.items.some((item) => item.path === pathOf(renewed) && item.content_hash === sha256(bytesOf(renewed))),
      "held the edited order",
    );
    expect(afterRenewal.items).toHaveLength(3);

    // ── Rotate: Shopify kills the old secret (`rotateSecret` kills the minted tokens with it, so the API answers 401); the next exchange is `invalid_client` and the Connection ends [D15].
    fake.rotateSecret("a-rotated-secret");
    await expireToken(connectionId);
    await readAgain(fixture, connectionId);

    expect(await connectionRow(connectionId)).toMatchObject({ state: "needs_reconnect" });
    expect(fake.requests.filter((request) => request.operation === "token").at(-1)?.status).toBe(400);
  }, 180_000);

  it("refuses a secret Shopify does not know, and keeps no Connection", async () => {
    const fixture = await enrol();

    const response = await paste(fixture, fake.origin, "not-the-secret");

    expect(response.status).toBe(409);
    expect(await refusalOf(response)).toBe("token_rejected");
    expect(await connectionsIn(fixture)).toBe(0);
  }, 60_000);

  it("refuses an app short of a scope by name, and keeps no Connection", async () => {
    const fixture = await enrol();
    const short = await startFakeShopify({ scopes: ["read_orders"] });
    try {
      const response = await paste(fixture, short.origin, FAKE_SHOPIFY_CLIENT_SECRET);

      expect(response.status).toBe(409);
      expect(await refusalOf(response)).toBe("token_missing_scopes");
      expect(await connectionsIn(fixture)).toBe(0);
    } finally {
      await short.close();
    }
  }, 60_000);
});
