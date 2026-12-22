import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { normalizeShopifyEntity } from "../../src/modules/ingestion/sources/shopify/normalizer.js";
import { shopifyVaultPath } from "../../src/modules/ingestion/sources/shopify/paths.js";
import type { ShopifyRaw } from "../../src/modules/ingestion/sources/shopify/raw.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount } from "../support/account-fixture.js";
import { quickLadder, readVault, refreshWith } from "../support/bounded-refresh.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import {
  FAKE_SHOPIFY_CLIENT_ID,
  FAKE_SHOPIFY_CLIENT_SECRET,
  FAKE_SHOPIFY_SHOP,
  type FakeShopify,
  aCustomer,
  anOrder,
  aProduct,
  mintShopifyToken,
  startFakeShopify,
} from "../support/fake-shopify.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { expectedCustomer, expectedOrder, expectedProduct } from "../support/shopify-expected.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **The Shopify Source against real Postgres: the version diff, deletion, the PII epoch, throttling and
 * Prepare**. `RefreshService` → `SourceRuntime` → the census → the diff
 * against `manifest_files.source_version` → `fetchObject` → the `Exporter` → `ReconciliationService`.
 * Only Shopify is fake, on a loopback port reached through `OUTBOUND_GUARD_ALLOW`.
 *
 * The `session` credential is **seeded directly**, as a completed connect leaves it, so this file is
 * green without the platform's connect path (block A); the connect → read → renew chain is
 * `integration/shopify.test.ts`. Bytes and paths are reached only through `normalizeShopifyEntity` and
 * `shopifyVaultPath`.
 */

const T0 = Date.parse("2026-10-05T12:00:00Z");
const MINUTE = 60_000;
/** Past the fifteen-minute floor. */
const NEXT = 16 * MINUTE;

describeIntegration("Shopify: the version diff, deletion, the PII epoch and Prepare", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let fake: FakeShopify;
  let api: TestApi;
  let refresh: RefreshService;
  let pulses: PulseService;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    fake = await startFakeShopify();
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { OUTBOUND_GUARD_ALLOW: "127.0.0.0/8", SHOPIFY_SOURCE_ENABLED: "true" } });
    pulses = api.app.get(PulseService);
    // A quick ladder and a budget whose pause is one hop of a clock: a THROTTLED pauses for seconds, not for real.
    refresh = refreshWith(api.app, quickLadder());
  }, 60_000);

  beforeEach(() => {
    fake.reset();
  });

  afterAll(async () => {
    await api?.close();
    await fake?.close();
    await google?.close();
  });

  interface Fixture {
    readonly scope: VaultScope;
    readonly connectionId: string;
  }

  /** A Vault with one active Connection, as a completed `session` connect leaves it: named after the store. */
  const aConnectedVault = async (): Promise<Fixture> => {
    api.resetRegistrationLimit();
    const account = await createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `shopify-${newUuidV7()}`, email: `shopify-${newUuidV7()}@example.com` },
    });
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const created = await lifecycle.beginConnect(account.scope, { sourceType: "shopify", typedName: null, config: {} });
    await lifecycle.completeConnect(account.scope, created.id, {
      providerAccountId: FAKE_SHOPIFY_SHOP.id,
      accountName: FAKE_SHOPIFY_SHOP.name,
      nameEntersPath: { orElse: "Shopify" },
      credentialOwnerId: null,
      credential: {
        kind: "session",
        secret: JSON.stringify({
          accessToken: await mintShopifyToken(fake.origin),
          clientId: FAKE_SHOPIFY_CLIENT_ID,
          clientSecret: FAKE_SHOPIFY_CLIENT_SECRET,
          origin: fake.origin,
        }),
      },
    });
    fake.requests.length = 0;
    return { scope: account.scope, connectionId: created.id };
  };

  /** One pulse and one read at `atMs`; the tally is returned, not asserted. */
  const readAt = async (fixture: Fixture, atMs: number) => {
    const at = new Date(atMs);
    await pulses.pulse(fixture.scope, { manifestVersion: null }, at);
    return readVault(refresh, fixture.scope, at);
  };

  const readsClean = async (fixture: Fixture, atMs: number): Promise<void> => {
    expect(await readAt(fixture, atMs)).toEqual({ kind: "refreshed", connections: 1, failedReads: 0, skippedByInterval: 0 });
  };

  interface ManifestRow {
    readonly source_object_id: string;
    readonly kind: string;
    readonly path: string;
    readonly source_version: string | null;
    readonly content_hash: string | null;
  }

  const rowsOf = async (scope: VaultScope): Promise<ManifestRow[]> =>
    (
      await schema.query<ManifestRow>(
        "select source_object_id, kind, path, source_version, content_hash from manifest_files where vault_id = $1 order by path",
        [scope.vaultId],
      )
    ).rows;

  const idsOf = async (scope: VaultScope): Promise<string[]> => (await rowsOf(scope)).map((row) => row.source_object_id).sort();

  const seedOneOfEach = (): void => {
    fake.put("order", anOrder("5001"));
    fake.put("customer", aCustomer("7001"));
    fake.put("product", aProduct("8001"));
  };

  const pathOf = (raw: ShopifyRaw): string => shopifyVaultPath(raw).segments.join("/");
  const hashOf = (raw: ShopifyRaw): string =>
    createHash("sha256").update(normalizeShopifyEntity({ raw } as never)[0]!.content ?? new Uint8Array()).digest("hex");

  const WITHHELD = { email: null, phone: null, billingAddress: null, shippingAddress: null };

  it("lands one file per order, customer and product at their paths with their bytes, and the version carries the epoch", async () => {
    const fixture = await aConnectedVault();
    seedOneOfEach();

    await readsClean(fixture, T0);

    const expected = [expectedOrder(fake.origin), expectedCustomer(fake.origin), expectedProduct(fake.origin)];
    const rows = await rowsOf(fixture.scope);
    expect(rows.map((row) => [row.kind, row.path, row.content_hash]).sort()).toEqual(
      expected.map((raw) => [raw.kind, pathOf(raw), hashOf(raw)]).sort(),
    );
    expect(rows.map((row) => row.source_version).sort()).toEqual(
      ["2026-09-01T08:00:00Z|p1", "2026-10-01T08:00:00Z|p1", "2026-10-05T10:05:00Z|p1"].sort(),
    );
  }, 60_000);

  it("⚠⚠ re-reads every object once when Shopify stops giving customer data, and again when it gives it back [D17]", async () => {
    const fixture = await aConnectedVault();
    seedOneOfEach();
    await readsClean(fixture, T0);

    fake.withholdPii();
    fake.requests.length = 0;
    await readsClean(fixture, T0 + NEXT);

    expect([fake.callsOf("ShopifyOrder"), fake.callsOf("ShopifyCustomer"), fake.callsOf("ShopifyProduct")]).toEqual([1, 1, 1]);
    const withheld = expectedOrder(fake.origin, WITHHELD);
    expect((await rowsOf(fixture.scope)).find((row) => row.kind === "order")).toMatchObject({
      content_hash: hashOf(withheld),
      source_version: "2026-10-05T10:05:00Z|p0",
    });

    // Unchanged while withheld: nothing is read again.
    fake.requests.length = 0;
    await readsClean(fixture, T0 + 2 * NEXT);
    expect(fake.callsOf("ShopifyOrder")).toBe(0);

    fake.withholdPii(false);
    fake.requests.length = 0;
    await readsClean(fixture, T0 + 3 * NEXT);
    expect(fake.callsOf("ShopifyOrder")).toBe(1);
    expect((await rowsOf(fixture.scope)).find((row) => row.kind === "order")?.content_hash).toBe(hashOf(expectedOrder(fake.origin)));
  }, 60_000);

  it("⚠⚠ retires a deleted object after a complete census, and keeps everything after a census that broke", async () => {
    const fixture = await aConnectedVault();
    seedOneOfEach();
    fake.put("order", anOrder("5002"));
    await readsClean(fixture, T0);
    expect(await idsOf(fixture.scope)).toEqual(["customer-7001", "order-5001", "order-5002", "product-8001"]);

    // Deleted in Shopify, while the products page fails on every attempt: nothing may be called absent.
    fake.remove("order", "5002");
    for (let attempt = 0; attempt < 6; attempt += 1) fake.failNext("ShopifyCensusProducts", 500);
    expect(await readAt(fixture, T0 + NEXT)).toMatchObject({ failedReads: 1 });
    expect(await idsOf(fixture.scope)).toEqual(["customer-7001", "order-5001", "order-5002", "product-8001"]);

    fake.clearForced();
    await readsClean(fixture, T0 + 2 * NEXT);
    expect(await idsOf(fixture.scope)).toEqual(["customer-7001", "order-5001", "product-8001"]);
  }, 60_000);

  it("⚠ a census that cannot be addressed deletes nothing", async () => {
    const fixture = await aConnectedVault();
    seedOneOfEach();
    await readsClean(fixture, T0);

    fake.remove("customer", "7001");
    fake.put("order", anOrder("5003", { updatedAt: "-271821-04-19T00:00:00Z" }));
    await readsClean(fixture, T0 + NEXT);

    expect(await idsOf(fixture.scope)).toEqual(["customer-7001", "order-5001", "product-8001"]);
  }, 60_000);

  it("⚠ a THROTTLED census is waited out and the read still completes", async () => {
    const fixture = await aConnectedVault();
    seedOneOfEach();
    fake.throttleNext("ShopifyCensusOrders");

    await readsClean(fixture, T0);

    expect(fake.callsOf("ShopifyCensusOrders")).toBe(2);
    expect(await idsOf(fixture.scope)).toEqual(["customer-7001", "order-5001", "product-8001"]);
  }, 60_000);
});
