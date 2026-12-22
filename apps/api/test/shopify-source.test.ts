import { Logger } from "@nestjs/common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sourceCredentialForTest } from "../src/modules/connections/source-credential.testing.js";
import { Exporter } from "../src/modules/export/exporter.js";
import { tokenAuthorizer } from "../src/modules/ingestion/credential-authorizer.js";
import { CredentialRenewalNotBuilt } from "../src/modules/ingestion/credential-renewal.js";
import type { Entity } from "../src/modules/ingestion/entity.js";
import { InMemoryReadProgress } from "../src/modules/ingestion/read-progress.js";
import { type BudgetKey, InMemoryRequestBudget, type RequestBudget, type RequestBudgetDeclaration } from "../src/modules/ingestion/request-budget.js";
import { ExponentialBackoffRetryPolicy } from "../src/modules/ingestion/retry-policy.js";
import { ObjectReadFailure, SourceReadAborted } from "../src/modules/ingestion/source-outcome.js";
import type { CensusEntry, ExtractorContext, SourcePlugin } from "../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { SourceRuntime } from "../src/modules/ingestion/source-runtime.js";
import { RuntimeSourceSession } from "../src/modules/ingestion/source-session.js";
import type { ShopifyConfig } from "../src/modules/ingestion/sources/shopify/config.js";
import { ShopifyConnectionUnidentified, ShopifyMissingScopes, classifyShopifyError } from "../src/modules/ingestion/sources/shopify/errors.js";
import { shopifyExtractor } from "../src/modules/ingestion/sources/shopify/extractor.js";
import { shopifySourceObjectId } from "../src/modules/ingestion/sources/shopify/ids.js";
import { normalizeShopifyEntity } from "../src/modules/ingestion/sources/shopify/normalizer.js";
import { shopifyVaultPath } from "../src/modules/ingestion/sources/shopify/paths.js";
import type { ShopifyRaw } from "../src/modules/ingestion/sources/shopify/raw.js";
import { SHOPIFY_SOURCE_TYPE, shopifySource } from "../src/modules/ingestion/sources/shopify/shopify.js";
import { FetchHttpTransport } from "../src/modules/ingestion/transport.js";
import { createOutboundAddressGuard } from "../src/platform/net/outbound-address-guard.js";
import {
  FAKE_SHOPIFY_CLIENT_ID,
  FAKE_SHOPIFY_CLIENT_SECRET,
  FAKE_SHOPIFY_LEAKED_EMAIL,
  FAKE_SHOPIFY_SHOP,
  type FakeShopify,
  aCustomer,
  anAddress,
  anOrder,
  aProduct,
  graphqlErrorAnswer,
  mintShopifyToken,
  startFakeShopify,
  throttledAnswer,
} from "./support/fake-shopify.js";
import { expectedCustomer, expectedOrder, expectedProduct } from "./support/shopify-expected.js";
import { type StoredRead, readStoring } from "./support/stored-read.js";

/**
 * **The Shopify Source: the census, `fetchObject`, the declaration and `providerAccount`**, directly
 * and through the real `SourceRuntime` against the fake Shopify.
 *
 * ⚠ No database, so every census entry compares unequal and every named object is fetched: the version
 * *diff* is `integration/shopify-read.test.ts`'s. File bytes and paths are reached only through
 * `normalizeShopifyEntity` and `shopifyVaultPath` [convention: block C owns the literals].
 */

const VAULT_ID = "018f5b3c-0000-7000-8000-00000000a101";
const CONNECTION_ID = "018f5b3c-0000-7000-8000-00000000a102";
const scope = { vaultId: VAULT_ID } as never;
const CONNECTION_NAME = FAKE_SHOPIFY_SHOP.name;

let fake: FakeShopify;
let token: string;
let runtime: SourceRuntime;
let pauses: number[];

class RecordingBudget implements RequestBudget {
  readonly #inner: InMemoryRequestBudget;
  constructor(inner: InMemoryRequestBudget) {
    this.#inner = inner;
  }
  async spend(key: BudgetKey, declaration: RequestBudgetDeclaration, signal: AbortSignal): Promise<void> {
    await this.#inner.spend(key, declaration, signal);
  }
  pause(key: BudgetKey, untilMs: number): void {
    pauses.push(untilMs - Date.now());
    this.#inner.pause(key, untilMs);
  }
}

beforeEach(async () => {
  pauses = [];
  fake = await startFakeShopify();
  token = await mintShopifyToken(fake.origin);
  fake.requests.length = 0;

  const registry = new SourceRegistry();
  registry.register(shopifySource as SourcePlugin);
  const connections = {
    find: async () => ({
      id: CONNECTION_ID,
      vaultId: VAULT_ID,
      sourceType: SHOPIFY_SOURCE_TYPE,
      pathName: CONNECTION_NAME,
      accountLabel: CONNECTION_NAME,
      config: {},
      state: "active",
      providerAccountId: FAKE_SHOPIFY_SHOP.id,
      credentialOwnerId: null,
      connectedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
    markNeedsReconnect: async () => undefined as never,
  };
  const credentials = {
    open: async () =>
      sourceCredentialForTest({
        connectionId: CONNECTION_ID,
        kind: "session",
        secret: JSON.stringify({ accessToken: token, clientId: FAKE_SHOPIFY_CLIENT_ID, clientSecret: FAKE_SHOPIFY_CLIENT_SECRET, origin: fake.origin }),
      }),
  };
  const renewal = {
    renew: async () => {
      throw new CredentialRenewalNotBuilt("session");
    },
  };
  let clock = Date.now();
  runtime = new SourceRuntime(
    registry,
    connections as never,
    credentials as never,
    new Exporter(),
    new RecordingBudget(new InMemoryRequestBudget({ now: () => clock, sleep: async (ms) => void (clock += ms) })),
    new ExponentialBackoffRetryPolicy({ maxAttempts: 5, baseDelayMs: 0, maxDelayMs: 5, random: () => 0 }),
    renewal as never,
    new InMemoryReadProgress(),
    undefined,
    undefined,
    createOutboundAddressGuard({ allow: ["127.0.0.0/8"] }),
  );
});

afterEach(async () => {
  await fake?.close();
});

// ── Fixtures ─────────────────────────────────────────────────────────────────────────────────────

const seedOneOfEach = (): void => {
  fake.put("order", anOrder("5001"));
  fake.put("customer", aCustomer("7001"));
  fake.put("product", aProduct("8001"));
};

const context = (extra: Partial<ExtractorContext<ShopifyConfig>> = {}): ExtractorContext<ShopifyConfig> => ({
  config: {},
  connectionId: CONNECTION_ID,
  cursor: undefined,
  mode: "full",
  pathName: CONNECTION_NAME,
  providerAccountId: FAKE_SHOPIFY_SHOP.id,
  ...extra,
});

const sessionFor = (accessToken: string, origin: string | null = fake.origin, signal: AbortSignal = new AbortController().signal): RuntimeSourceSession =>
  new RuntimeSourceSession({
    sourceType: SHOPIFY_SOURCE_TYPE,
    connectionId: CONNECTION_ID,
    cursor: undefined,
    mode: "full",
    signal,
    http: new FetchHttpTransport({ allowedHosts: [fake.host], authorize: tokenAuthorizer(shopifySource.authKind, accessToken) }),
    ...(origin === null ? {} : { origin }),
  });

const extractor = shopifyExtractor();

async function censusOf(session: RuntimeSourceSession): Promise<CensusEntry[]> {
  const entries: CensusEntry[] = [];
  for await (const entry of (await extractor.census(session, context()))!) entries.push(entry);
  return entries;
}

const fetchOne = (session: RuntimeSourceSession, sourceObjectId: string, given = context()): Promise<Entity<ShopifyRaw>> =>
  extractor.fetchObject(session, given, { sourceObjectId, kind: sourceObjectId.split("-")[0]! });

const read = (): Promise<StoredRead> => readStoring(runtime, scope, { connectionId: CONNECTION_ID });
const pathOf = (raw: ShopifyRaw): string => shopifyVaultPath(raw).segments.join("/");
const entityOf = (raw: ShopifyRaw): Entity<ShopifyRaw> => ({ raw }) as Entity<ShopifyRaw>;
const bytesOf = (raw: ShopifyRaw): string => Buffer.from(normalizeShopifyEntity(entityOf(raw))[0]!.content ?? []).toString("utf8");

/** Every line the Nest logger was handed while `act` ran. */
async function logsOf<T>(act: () => Promise<T>): Promise<{ readonly result: T; readonly lines: string[] }> {
  const lines: string[] = [];
  const spies = (["log", "warn", "error", "debug", "verbose"] as const).map((level) =>
    vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    }),
  );
  try {
    return { result: await act(), lines };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

// ── The declaration and providerAccount ──────────────────────────────────────────────────────────

describe("the slots [D1–D5]", () => {
  it("declares a session on the store's own address, an empty config, a census and fifteen minutes flat", () => {
    expect(shopifySource.sourceType).toBe("shopify");
    expect(shopifySource.display).toMatchObject({ name: "Shopify", accountNameInPaths: true });
    expect(shopifySource.authKind).toMatchObject({
      kind: "session",
      loginEndpoint: "/admin/oauth/access_token",
      header: "x-shopify-access-token",
      personSuppliedOrigin: true,
      originHostSuffix: ".myshopify.com",
    });
    expect(shopifySource.configSchema.parse({})).toEqual({});
    expect(shopifySource.enumeration).toEqual({ kind: "census" });
    expect(shopifySource.prepare).toBe("byObject");
    expect(shopifySource.minReadInterval).toEqual({ floorMs: 900_000, passMultiple: 0 });
    expect(shopifySource.experimental).toBe(false);
  });

  it("⚠ boots: the declaration passes every registry tooth", () => {
    expect(() => new SourceRegistry().register(shopifySource as SourcePlugin)).not.toThrow();
  });
});

describe("providerAccount — one identity call [D4, D5]", () => {
  it("answers the store's GID as the account, the app as the owner, the store's name as the Connection's", async () => {
    await expect(shopifySource.providerAccount(sessionFor(token))).resolves.toEqual({
      account: FAKE_SHOPIFY_SHOP.id,
      credentialOwner: "gid://shopify/App/9001",
      accountName: FAKE_SHOPIFY_SHOP.name,
    });
    expect(fake.requests.map((request) => request.operation)).toEqual(["ShopifyIdentity"]);
  });

  it("⚠ names the scope the app's version lacks — forbidden, the route's token_missing_scopes", async () => {
    await fake.close();
    fake = await startFakeShopify({ scopes: ["read_orders"] });
    token = await mintShopifyToken(fake.origin);

    const error = await shopifySource.providerAccount(sessionFor(token)).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ShopifyMissingScopes);
    expect((error as ShopifyMissingScopes).missing).toEqual(["read_customers", "read_products"]);
    expect(shopifySource.errorClassifier(error).kind).toBe("forbidden");
  });

  it("a token Shopify refuses is credentialStale — the route's token_rejected", async () => {
    const error = await shopifySource.providerAccount(sessionFor("not-a-token")).catch((cause: unknown) => cause);

    expect(shopifySource.errorClassifier(error).kind).toBe("credentialStale");
  });
});

// ── The census [D17, D19] ────────────────────────────────────────────────────────────────────────

describe("the census", () => {
  it("walks each kind by id windows, never sends `after`, and versions every object by its updatedAt", async () => {
    for (let id = 1; id <= 600; id += 1) fake.put("order", anOrder(String(id), { updatedAt: `2026-10-05T10:${String(id % 60).padStart(2, "0")}:00Z` }));
    for (const id of [7001, 7002, 7003]) fake.put("customer", aCustomer(String(id)));

    const session = sessionFor(token);
    const entries = await censusOf(session);

    expect(entries).toHaveLength(603);
    expect(entries[0]).toEqual({ sourceObjectId: "order-1", kind: "order", version: "2026-10-05T10:01:00Z|p1" });
    expect(entries.at(-1)).toEqual({ sourceObjectId: "customer-7003", kind: "customer", version: "2026-10-01T08:00:00Z|p1" });
    expect(fake.censusWindows("order")).toEqual([undefined, "id:>250", "id:>500"]);
    expect(fake.censusWindows("customer")).toEqual([undefined]);
    expect(fake.censusWindows("product")).toEqual([undefined]);
    expect(fake.requests.every((request) => !("after" in request.variables))).toBe(true);
    expect(session.incompleteReasons).toEqual([]);
  });

  it("⚠ puts the PII epoch in every version, and a change of it changes every version at an unmoved updatedAt [D17]", async () => {
    seedOneOfEach();

    const visible = await censusOf(sessionFor(token));
    fake.withholdPii();
    const withheld = await censusOf(sessionFor(token));
    fake.withholdPii(false);
    const back = await censusOf(sessionFor(token));

    expect(visible.map((entry) => entry.version)).toEqual(["2026-10-05T10:05:00Z|p1", "2026-10-01T08:00:00Z|p1", "2026-09-01T08:00:00Z|p1"]);
    expect(withheld.map((entry) => entry.version)).toEqual(["2026-10-05T10:05:00Z|p0", "2026-10-01T08:00:00Z|p0", "2026-09-01T08:00:00Z|p0"]);
    expect(back).toEqual(visible);
  });

  it("an empty store is a complete census of nothing", async () => {
    const session = sessionFor(token);

    await expect(censusOf(session)).resolves.toEqual([]);
    expect(session.incompleteReasons).toEqual([]);
  });

  it("⚠ a page that fails makes the census throw — there is no census", async () => {
    for (let id = 1; id <= 300; id += 1) fake.put("order", anOrder(String(id)));
    fake.failNext("ShopifyCensusOrders", 500, 1);

    await expect(censusOf(sessionFor(token))).rejects.toMatchObject({ response: { status: 500 } });
  });

  it("⚠ a full page the next window repeats ends the kind, voids the census, and asks a finite number of times", async () => {
    for (let id = 1; id <= 250; id += 1) fake.put("order", anOrder(String(id)));
    const repeated = Array.from({ length: 250 }, (_, index) => ({ legacyResourceId: String(index + 1), updatedAt: "2026-10-05T10:05:00Z" }));
    fake.answerNext("ShopifyCensusOrders", { status: 200, contentType: "application/json", body: JSON.stringify({ data: { orders: { nodes: repeated } } }) }, 1);
    const session = sessionFor(token);

    const entries = await censusOf(session);

    expect(entries.filter((entry) => entry.kind === "order")).toHaveLength(250);
    expect(fake.censusWindows("order")).toEqual([undefined, "id:>250"]);
    expect(session.incompleteReasons.length).toBeGreaterThan(0);
  });

  it("⚠ a falling id is skipped and voids the census", async () => {
    fake.answerNext("ShopifyCensusOrders", {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: { orders: { nodes: [{ legacyResourceId: "5", updatedAt: "2026-10-05T10:05:00Z" }, { legacyResourceId: "3", updatedAt: "2026-10-05T10:05:00Z" }] } },
      }),
    });
    const session = sessionFor(token);

    expect((await censusOf(session)).map((entry) => entry.sourceObjectId)).toEqual(["order-5"]);
    expect(session.incompleteReasons.length).toBeGreaterThan(0);
  });

  it("⚠ an object with an unusable id or a date a Date cannot hold is left out and voids the census, without a RangeError", async () => {
    fake.put("order", anOrder("5001"));
    fake.put("order", anOrder("5002", { updatedAt: "-271821-04-19T00:00:00Z" }));
    fake.put("order", anOrder("0042"));
    const session = sessionFor(token);

    expect((await censusOf(session)).map((entry) => entry.sourceObjectId)).toEqual(["order-5001"]);
    expect(session.incompleteReasons).toHaveLength(2);
  });

  it("a session with no origin cannot say whose store it is — refused before any call", async () => {
    await expect(censusOf(sessionFor(token, null))).rejects.toBeInstanceOf(ShopifyConnectionUnidentified);
    expect(fake.requests).toEqual([]);
  });
});


describe("the census meets THROTTLED [D18, D19]", () => {
  /** 100 points short at 1000 a second: a tenth of a second. */
  const brief = () => throttledAnswer(252, 100, 1000);
  const seedOrders = (count: number): void => {
    for (let id = 1; id <= count; id += 1) fake.put("order", anOrder(String(id)));
  };

  it("⚠⚠ waits on a middle page and asks the same window again — the walk is not thrown away", async () => {
    seedOrders(700);
    fake.answerNext("ShopifyCensusOrders", brief(), 2);
    const session = sessionFor(token);

    const entries = await censusOf(session);

    expect(entries.filter((entry) => entry.kind === "order")).toHaveLength(700);
    expect(fake.censusWindows("order")).toEqual([undefined, "id:>250", "id:>500", "id:>500"]);
    expect(session.incompleteReasons).toEqual([]);
  });

  it("⚠ spends only finitely many requests on a page that is throttled for ever, then throws it", async () => {
    seedOrders(300);
    for (let times = 0; times < 20; times += 1) fake.answerNext("ShopifyCensusOrders", brief(), times === 0 ? 1 : 0);

    const error = await censusOf(sessionFor(token)).catch((cause: unknown) => cause);

    expect(error).toMatchObject({ code: "THROTTLED" });
    // The first window, then the second asked once and five times again.
    expect(fake.censusWindows("order")).toEqual([undefined, ...Array(6).fill("id:>250")]);
    expect(classifyShopifyError(error).kind).toBe("throttled");
  }, 30_000);

  it("⚠ waits before the next page when the last answer said the bucket cannot pay for it", async () => {
    seedOrders(300);
    fake.reportCost({ available: 100, restoreRate: 1000 });
    const startedAt = performance.now();

    const entries = await censusOf(sessionFor(token));

    expect(entries).toHaveLength(300);
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(140);
    expect(fake.callsOf("ShopifyCensusOrders")).toBe(2);
  });

  it("a cancelled read cuts the wait short and stops", async () => {
    seedOrders(300);
    fake.answerNext("ShopifyCensusOrders", throttledAnswer(252, 0, 10));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const startedAt = performance.now();

    const error = await censusOf(sessionFor(token, fake.origin, controller.signal)).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(SourceReadAborted);
    expect(performance.now() - startedAt).toBeLessThan(5_000);
  });

  it("⚠ through the runtime, one attempt carries the walk to the end", async () => {
    seedOrders(300);
    fake.answerNext("ShopifyCensusOrders", brief(), 1);

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(fake.censusWindows("order")).toEqual([undefined, "id:>250", "id:>250"]);
    expect(pauses).toEqual([]);
  }, 60_000);
});

// ── fetchObject ──────────────────────────────────────────────────────────────────────────────────

describe("fetchObject [D22]", () => {
  it("answers each kind as the Entity the frozen types describe, in one call", async () => {
    seedOneOfEach();
    const session = sessionFor(token);

    const order = await fetchOne(session, "order-5001");
    const customer = await fetchOne(session, "customer-7001");
    const product = await fetchOne(session, "product-8001");

    expect(order).toMatchObject({
      sourceType: "shopify",
      kind: "order",
      title: "Order #1001",
      contentAt: new Date("2026-10-05T10:05:00Z"),
      sourceUrl: expectedOrder(fake.origin).adminUrl,
      raw: expectedOrder(fake.origin),
    });
    expect(String(order.stableId)).toBe("order-5001");
    expect(customer).toMatchObject({ kind: "customer", title: "Ada Buyer", contentAt: new Date("2026-10-01T08:00:00Z"), raw: expectedCustomer(fake.origin) });
    expect(product).toMatchObject({ kind: "product", title: "Linen shirt", contentAt: new Date("2026-09-01T08:00:00Z"), raw: expectedProduct(fake.origin) });
    // The store's currency rides on the object's own query: three objects, three calls.
    expect(fake.requests.map((request) => request.operation)).toEqual(["ShopifyOrder", "ShopifyCustomer", "ShopifyProduct"]);
  });

  it("a withheld PII field lands null and the fetch succeeds", async () => {
    seedOneOfEach();
    fake.withholdPii();

    const { raw } = await fetchOne(sessionFor(token), "order-5001");

    expect(raw.node).toMatchObject({ email: null, phone: null, billingAddress: null, shippingAddress: null, name: "#1001" });
  });

  it("⚠ an object Shopify answers null for is itemGone, and so is an address nobody can parse", async () => {
    for (const id of ["customer-7", "invoice-1", "order-x"]) {
      const error = await fetchOne(sessionFor(token), id).catch((cause: unknown) => cause);

      expect(error).toBeInstanceOf(ObjectReadFailure);
      expect(classifyShopifyError(error).kind).toBe("itemGone");
    }
  });

  it("⚠ an order with a createdAt a Date cannot hold is skipped as forbidden, never fatal", async () => {
    fake.put("order", anOrder("5001", { createdAt: "-271821-04-19T00:00:00Z" }));

    const error = await fetchOne(sessionFor(token), "order-5001").catch((cause: unknown) => cause);

    expect(classifyShopifyError(error).kind).toBe("forbidden");
  });

  it("⚠ a 401 inside a fetch is still credentialStale through the wrapper, so renewal can hang on it", async () => {
    seedOneOfEach();

    const error = await fetchOne(sessionFor("a-dead-token"), "order-5001").catch((cause: unknown) => cause);

    expect(classifyShopifyError(error).kind).toBe("credentialStale");
  });

  it("⚠⚠ an ACCESS_DENIED on one object, while the token still reads the store, is forbidden — not read-wide fatal", async () => {
    fake.put("order", anOrder("5001"));
    fake.answerNext("ShopifyOrder", graphqlErrorAnswer("ACCESS_DENIED"));

    const error = await fetchOne(sessionFor(token), "order-5001").catch((cause: unknown) => cause);

    expect(classifyShopifyError(error).kind).toBe("forbidden");
    expect(classifyShopifyError(error).reason).toContain("ACCESS_DENIED");
    expect(fake.requests.map((request) => request.operation)).toEqual(["ShopifyOrder", "ShopifyIdentity"]);
  });

  it.each([
    ["a code of nobody's table", () => fake.answerNext("ShopifyOrder", graphqlErrorAnswer("undefinedField"))],
    ["MAX_COST_EXCEEDED", () => fake.answerNext("ShopifyOrder", graphqlErrorAnswer("MAX_COST_EXCEEDED"))],
    ["an HTTP status of nobody's table", () => fake.failNext("ShopifyOrder", 418)],
  ])("⚠⚠ %s stays fatal with its code — the query's, the same for every order — and asks nothing more", async (_name, arrange) => {
    fake.put("order", anOrder("5001"));
    arrange();

    const error = await fetchOne(sessionFor(token), "order-5001").catch((cause: unknown) => cause);

    expect(classifyShopifyError(error).kind).toBe("fatal");
    expect(fake.callsOf("ShopifyIdentity")).toBe(0);
    expect(classifyShopifyError(error).reason).toMatch(/undefinedField|MAX_COST_EXCEEDED|418/);
  });

  it("⚠ a year the path cannot print is one object skipped, not a failed pass", async () => {
    fake.put("order", anOrder("5001", { createdAt: "+010000-01-01T00:00:00Z" }));
    fake.put("order", anOrder("5002", { updatedAt: "-000001-01-01T00:00:00Z" }));

    for (const id of ["order-5001", "order-5002"]) {
      const error = await fetchOne(sessionFor(token), id).catch((cause: unknown) => cause);

      expect(classifyShopifyError(error).kind).toBe("forbidden");
    }
  });

  it("⚠ the re-check's own error is what stands: a token that no longer reads is credentialStale, a locked store fatal", async () => {
    fake.put("order", anOrder("5001"));
    fake.answerNext("ShopifyOrder", graphqlErrorAnswer("ACCESS_DENIED"));
    fake.failNext("ShopifyIdentity", 401);
    const dead = await fetchOne(sessionFor(token), "order-5001").catch((cause: unknown) => cause);

    fake.answerNext("ShopifyOrder", graphqlErrorAnswer("ACCESS_DENIED"));
    fake.failNext("ShopifyIdentity", 423);
    const locked = await fetchOne(sessionFor(token), "order-5001").catch((cause: unknown) => cause);

    expect(classifyShopifyError(dead).kind).toBe("credentialStale");
    expect(classifyShopifyError(locked).kind).toBe("fatal");
  });

  it("a THROTTLED inside a fetch is waited out and asked again; a server fault is retry — neither is re-checked", async () => {
    fake.put("order", anOrder("5001"));
    fake.answerNext("ShopifyOrder", throttledAnswer(252, 100, 1000));

    await expect(fetchOne(sessionFor(token), "order-5001")).resolves.toMatchObject({ kind: "order" });
    expect(fake.callsOf("ShopifyOrder")).toBe(2);

    fake.failNext("ShopifyOrder", 503);
    const error = await fetchOne(sessionFor(token), "order-5001").catch((cause: unknown) => cause);

    expect(classifyShopifyError(error).kind).toBe("retry");
    expect(fake.callsOf("ShopifyIdentity")).toBe(0);
  });

  it.each([
    ["no path name", { pathName: null }],
    ["a provider account that is not a store GID", { providerAccountId: "https://acme.myshopify.com" }],
    ["no provider account", { providerAccountId: undefined }],
  ])("⚠ refuses %s before any call, unwrapped — not about one object", async (_name, given) => {
    seedOneOfEach();

    const error = await fetchOne(sessionFor(token), "order-5001", context(given as Partial<ExtractorContext<ShopifyConfig>>)).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ShopifyConnectionUnidentified);
    expect(fake.requests).toEqual([]);
  });
});

// ── Through the runtime ──────────────────────────────────────────────────────────────────────────

describe("a first read", () => {
  it("lands one file per object at its path, rendered exactly as the Normalizer renders it", async () => {
    seedOneOfEach();

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(new Map(outcome.files.map((file) => [file.object.path, Buffer.from(file.content ?? []).toString("utf8")]))).toEqual(
      new Map([expectedOrder(fake.origin), expectedCustomer(fake.origin), expectedProduct(fake.origin)].map((raw) => [pathOf(raw), bytesOf(raw)])),
    );
    expect(outcome.skipped).toEqual([]);
    const census = outcome.enumeration.result.outcome === "completed" ? outcome.enumeration.result.census : undefined;
    expect(census?.map((entry) => entry.sourceObjectId).sort()).toEqual(
      [shopifySourceObjectId("order", "5001"), shopifySourceObjectId("customer", "7001"), shopifySourceObjectId("product", "8001")].sort(),
    );
  });

  it("⚠ a census throttled past the walk's own patience pauses the bucket for the missing points and then goes on", async () => {
    seedOneOfEach();
    // Six in a row: the first and its five retries. The runtime's pause is the answer after that.
    for (let times = 0; times < 6; times += 1) fake.answerNext("ShopifyCensusOrders", throttledAnswer(252, 100, 1000));

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(outcome.files).toHaveLength(3);
    expect(pauses.some((ms) => ms > 0 && ms <= 152)).toBe(true);
  }, 60_000);

  it("⚠⚠ logs the operation and the code and never what Shopify said", async () => {
    seedOneOfEach();
    fake.answerNext("ShopifyCensusProducts", graphqlErrorAnswer("ACCESS_DENIED"));
    fake.failNext("ShopifyCustomer", 503);

    const { lines } = await logsOf(read);

    expect(lines.join("\n")).not.toContain(FAKE_SHOPIFY_LEAKED_EMAIL);
    expect(lines.join("\n")).not.toContain(token);
  });
});

describe("a read through the runtime when Shopify's answers are not all good", () => {
  it("⚠⚠ a query Shopify cannot parse fails the read fatal on every pass, with the code — it never becomes five quiet skips", async () => {
    for (const id of ["5001", "5002", "5003"]) fake.put("order", anOrder(id));
    for (let times = 0; times < 20; times += 1) fake.answerNext("ShopifyOrder", graphqlErrorAnswer("undefinedField"));

    const outcome = await read();

    expect(outcome.enumeration.result).toMatchObject({ outcome: "failed", kind: "fatal" });
    expect(outcome.enumeration.result.outcome === "failed" ? outcome.enumeration.result.reason : "").toContain("undefinedField");
    expect(fake.callsOf("ShopifyIdentity")).toBe(0);
  }, 60_000);

  it("⚠ an object Shopify refuses to this app is one skip: the others are read", async () => {
    for (const id of ["5001", "5002", "5003"]) fake.put("order", anOrder(id));
    fake.answerNext(
      "ShopifyOrder",
      { status: 200, contentType: "application/json", body: JSON.stringify({ data: { shop: { currencyCode: "USD" }, order: null }, errors: [{ message: "x", path: ["order"], extensions: { code: "ACCESS_DENIED" } }] }) },
      1,
    );

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(outcome.files).toHaveLength(2);
    expect(outcome.skipped.map((item) => item.outcome.kind)).toEqual(["forbidden"]);
  }, 60_000);
});

describe("a store bigger than its bucket [D18, D19]", () => {
  /** A fake with a bucket of points whose clock runs fast, and a session on it. */
  async function withBucket(orders: number, bucket: { maximum: number; restoreRate: number }, timeScale = 200): Promise<void> {
    await fake.close();
    fake = await startFakeShopify({ bucket: { ...bucket, timeScale } });
    token = await mintShopifyToken(fake.origin);
    for (let id = 1; id <= orders; id += 1) fake.put("order", anOrder(String(id)));
    fake.requests.length = 0;
  }

  it.each([
    [2000, 100, 3500],
    [1000, 50, 1000],
  ])("⚠⚠ bucket %i + %i/s, %i orders: the pass reaches the files, and the census is walked once", async (maximum, restoreRate, orders) => {
    await withBucket(orders, { maximum, restoreRate });
    // The runtime built in `beforeEach` opens its credential from `fake` and `token` as they are now.
    const outcome = await read();

    expect(outcome.enumeration.result).toMatchObject({ outcome: "completed" });
    expect(outcome.files).toHaveLength(orders);
    // Never restarted: the first window is asked once.
    expect(fake.censusWindows("order").filter((window) => window === undefined)).toHaveLength(1);
  }, 120_000);

  it("⚠ the object reads wait for the points their own cost needs: after the first one has taught the price, none is throttled again", async () => {
    // At 200× speed one wall-clock millisecond restores ten points, swamping timer precision.
    await withBucket(600, { maximum: 1000, restoreRate: 50 }, 20);
    const session = sessionFor(token);
    await censusOf(session);

    for (let id = 1; id <= 20; id += 1) await fetchOne(session, `order-${id}`);

    const calls = fake.callsOf("ShopifyOrder");
    expect(calls).toBeGreaterThanOrEqual(20);
    // 20 reads, and at most the one THROTTLED that tells the client what an order costs.
    expect(calls).toBeLessThanOrEqual(21);
  }, 60_000);
});
