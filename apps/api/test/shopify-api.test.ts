import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { tokenAuthorizer } from "../src/modules/ingestion/credential-authorizer.js";
import { RuntimeSourceSession } from "../src/modules/ingestion/source-session.js";
import { classifyShopifyError } from "../src/modules/ingestion/sources/shopify/errors.js";
import { shopifySource } from "../src/modules/ingestion/sources/shopify/shopify.js";
import { ShopifyApi, ShopifyGraphqlError } from "../src/modules/ingestion/sources/shopify/shopify-api.js";
import { FetchHttpTransport, HttpResponseError } from "../src/modules/ingestion/transport.js";
import {
  type FakeShopify,
  FAKE_SHOPIFY_LEAKED_EMAIL,
  aCustomer,
  anAddress,
  anOrder,
  aProduct,
  graphqlErrorAnswer,
  mintShopifyToken,
  startFakeShopify,
} from "./support/fake-shopify.js";

/**
 * **The GraphQL client against the fake Shopify**: one `POST` per
 * operation to the pinned version, `errors[]` read with `data` and without, the projections `raw.ts`
 * freezes, and every capped list saying whether it was cut.
 */

let fake: FakeShopify;
let api: ShopifyApi;

beforeAll(async () => {
  fake = await startFakeShopify();
});

afterAll(async () => {
  await fake.close();
});

beforeEach(async () => {
  fake.reset();
  const token = await mintShopifyToken(fake.origin);
  fake.requests.length = 0;
  const session = new RuntimeSourceSession({
    sourceType: "shopify",
    connectionId: "018f5b3c-0000-7000-8000-00000000a001",
    cursor: undefined,
    mode: "full",
    signal: new AbortController().signal,
    http: new FetchHttpTransport({ allowedHosts: [fake.host], authorize: tokenAuthorizer(shopifySource.authKind, token) }),
    origin: fake.origin,
  });
  api = new ShopifyApi(session);
});

describe("the request", () => {
  it("is one POST of {query, variables, operationName} to the pinned version, signed with the minted token", async () => {
    fake.put("order", anOrder("5001"));

    await api.order("5001");

    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]).toMatchObject({
      operation: "ShopifyOrder",
      variables: { id: "gid://shopify/Order/5001" },
      headers: { "content-type": "application/json", accept: "application/json" },
      status: 200,
    });
    expect(fake.requests[0]?.credential).toMatch(/^shpat_fake_/);
  });

  it("asks a census page for 250 by id with no `after`, and the window as `id:>N`", async () => {
    fake.put("order", anOrder("5001"));

    await api.censusPage("order", undefined);
    await api.censusPage("order", "5001");

    expect(fake.censusWindows("order")).toEqual([undefined, "id:>5001"]);
    expect(fake.requests.every((request) => !("after" in request.variables))).toBe(true);
  });
});

describe("the census page", () => {
  it("lists ids ascending, only above the boundary, each with its updatedAt", async () => {
    fake.put("customer", aCustomer("9", { updatedAt: "2026-10-02T00:00:00Z" }));
    fake.put("customer", aCustomer("10", { updatedAt: "2026-10-03T00:00:00Z" }));

    await expect(api.censusPage("customer", undefined)).resolves.toEqual([
      { legacyId: "9", updatedAt: "2026-10-02T00:00:00Z" },
      { legacyId: "10", updatedAt: "2026-10-03T00:00:00Z" },
    ]);
    await expect(api.censusPage("customer", "9")).resolves.toEqual([{ legacyId: "10", updatedAt: "2026-10-03T00:00:00Z" }]);
  });
});

describe("the projections", () => {
  it("an order: money from the shop's bag, the customer by id, lists marked not truncated", async () => {
    fake.put("order", anOrder("5001"));

    const read = await api.order("5001");

    expect(read?.shopCurrency).toBe("USD");
    expect(read?.node).toMatchObject({
      name: "#1001",
      updatedAt: "2026-10-05T10:05:00Z",
      financialStatus: "PAID",
      fulfillmentStatus: "UNFULFILLED",
      total: { amount: "42.00", currencyCode: "USD" },
      customerLegacyId: "7001",
      customAttributes: [{ key: "wrap", value: "yes" }],
      lineItems: {
        items: [{ title: "Linen shirt", variantTitle: "M / Blue", sku: "LS-M-BL", quantity: 1, unitPrice: { amount: "37.00" } }],
        truncated: false,
      },
      refunds: { items: [], truncated: false },
      fulfillments: { items: [], truncated: false },
    });
  });

  it("⚠ refunds and fulfillments are cut at their cap and say so; line items say so from pageInfo", async () => {
    const refund = { createdAt: "2026-10-06T00:00:00Z", note: null, totalRefundedSet: { shopMoney: { amount: "1.00", currencyCode: "USD" } } };
    const shipment = { createdAt: "2026-10-06T00:00:00Z", status: "SUCCESS", trackingInfo: [{ company: "UPS", number: "1Z", url: null }] };
    fake.put(
      "order",
      anOrder("5001", {
        refunds: Array.from({ length: 51 }, () => refund),
        fulfillments: Array.from({ length: 50 }, () => shipment),
        lineItems: { nodes: [], pageInfo: { hasNextPage: true } },
      }),
    );

    const node = (await api.order("5001"))?.node;

    expect(node?.refunds).toMatchObject({ truncated: true });
    expect(node?.refunds.items).toHaveLength(50);
    expect(node?.fulfillments).toMatchObject({ truncated: false });
    expect(node?.fulfillments.items[0]?.tracking).toEqual([{ company: "UPS", number: "1Z", url: null }]);
    expect(node?.lineItems.truncated).toBe(true);
  });

  it("a customer: the default email and phone flattened, addresses marked truncated from pageInfo", async () => {
    fake.put("customer", aCustomer("7001", { addressesV2: { nodes: [anAddress()], pageInfo: { hasNextPage: true } } }));

    const node = (await api.customer("7001"))?.node;

    expect(node).toMatchObject({ displayName: "Ada Buyer", email: "ada@buyer.example", phone: "+15550100", taxExempt: false });
    expect(node?.addresses).toMatchObject({ truncated: true });
    expect(node?.addresses.items).toHaveLength(1);
  });

  it("a product: variants marked truncated from pageInfo", async () => {
    fake.put("product", aProduct("8001", { variants: { nodes: [], pageInfo: { hasNextPage: true } } }));

    const node = (await api.product("8001"))?.node;

    expect(node).toMatchObject({ title: "Linen shirt", options: [{ name: "Size", values: ["S", "M"] }] });
    expect(node?.variants).toEqual({ items: [], truncated: true });
  });

  it("a missing object is null, and an object without its title is unreadable", async () => {
    await expect(api.order("404")).resolves.toBeNull();

    fake.put("product", aProduct("8002", { title: null }));
    await expect(api.product("8002")).rejects.toMatchObject({ name: "ShopifyResponseUnreadable" });
  });
});

describe("PII [D17, D18]", () => {
  it("a withheld field comes back null, the call succeeds, and the epoch probe says so", async () => {
    fake.put("order", anOrder("5001"));
    fake.put("customer", aCustomer("7001"));
    await expect(api.piiVisible()).resolves.toBe(true);

    fake.withholdPii();

    await expect(api.piiVisible()).resolves.toBe(false);
    expect((await api.order("5001"))?.node).toMatchObject({ email: null, phone: null, billingAddress: null, shippingAddress: null });
    // Refused by the leaf: `emailAddress` is `String!`, so Shopify takes `defaultEmailAddress` down with it, and the
    // name Shopify would have derived from names, email or phone has nothing left to stand on.
    expect((await api.customer("7001"))?.node).toMatchObject({
      displayName: null,
      email: null,
      phone: null,
      defaultAddress: null,
      addresses: { items: [] },
    });
  });

  it("⚠ an ACCESS_DENIED on a field that is not PII is an error, even beside data", async () => {
    fake.put("order", anOrder("5001"));
    fake.answerNext("ShopifyOrder", {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: { shop: { currencyCode: "USD" }, order: { ...anOrder("5001"), note: null } },
        errors: [{ message: "denied", path: ["order", "note"], extensions: { code: "ACCESS_DENIED" } }],
      }),
    });

    await expect(api.order("5001")).rejects.toMatchObject({ code: "ACCESS_DENIED" });
  });

  it("⚠ a PII path that still holds a value is not a refusal; nor is another code on a PII path", async () => {
    fake.put("order", anOrder("5001"));
    for (const [code, email] of [["ACCESS_DENIED", "ada@buyer.example"], ["INTERNAL_SERVER_ERROR", null]] as const) {
      fake.answerNext("ShopifyOrder", {
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          data: { shop: { currencyCode: "USD" }, order: { ...anOrder("5001"), email } },
          errors: [{ message: "x", path: ["order", "email"], extensions: { code } }],
        }),
      });
      await expect(api.order("5001")).rejects.toMatchObject({ code });
    }
  });

  it("⚠ a PII refusal that took the whole object with it is not tolerated", async () => {
    fake.answerNext("ShopifyCustomer", {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: { shop: { currencyCode: "USD" }, customer: null },
        errors: [{ message: "x", path: ["customer", "displayName"], extensions: { code: "ACCESS_DENIED" } }],
      }),
    });

    await expect(api.customer("7001")).rejects.toMatchObject({ code: "ACCESS_DENIED" });
  });
});

describe("a refusal by the leaf [D18]", () => {
  it("⚠ a String! leaf refused takes its nullable parent down, and the epoch probe says p0 rather than fail", async () => {
    fake.withholdPii();

    await expect(api.piiVisible()).resolves.toBe(false);
  });

  it("a customer keeps what was not refused: the names alone make the display name, the email stands in for them", async () => {
    fake.put("customer", aCustomer("7001"));
    fake.answerNext("ShopifyCustomer", {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: { shop: { currencyCode: "USD" }, customer: { ...aCustomer("7001"), firstName: null, lastName: null } },
        errors: [
          { message: "x", path: ["customer", "firstName"], extensions: { code: "ACCESS_DENIED" } },
          { message: "x", path: ["customer", "lastName"], extensions: { code: "ACCESS_DENIED" } },
        ],
      }),
    });

    expect((await api.customer("7001"))?.node).toMatchObject({ displayName: "ada@buyer.example", email: "ada@buyer.example" });
  });

  it("an order's refund with no createdAt takes the order's, so the order still lands", async () => {
    const refund = { createdAt: null, note: "late", totalRefundedSet: { shopMoney: { amount: "1.00", currencyCode: "USD" } } };
    fake.put("order", anOrder("5001", { refunds: [refund] }));

    const node = (await api.order("5001"))?.node;

    expect(node?.refunds.items).toEqual([{ createdAt: "2026-10-05T10:00:00Z", note: "late", total: { amount: "1.00", currencyCode: "USD" } }]);
  });
});

describe("what is not a withheld field [D18]", () => {
  const denied = (path: (string | number)[], data: object) => ({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ data, errors: [{ message: "x", path, extensions: { code: "ACCESS_DENIED" } }] }),
  });

  it("⚠ the customer object itself refused is an error — not a customer that is gone", async () => {
    fake.put("customer", aCustomer("7001"));
    fake.answerNext("ShopifyCustomer", denied(["customer"], { shop: { currencyCode: "USD" }, customer: null }));

    await expect(api.customer("7001")).rejects.toMatchObject({ code: "ACCESS_DENIED" });
  });

  it("⚠ a refused field that is not PII is an error even on a customer, and so is a refused order root", async () => {
    fake.answerNext("ShopifyCustomer", denied(["customer", "note"], { shop: { currencyCode: "USD" }, customer: { ...aCustomer("7001"), note: null } }));
    fake.answerNext("ShopifyOrder", denied(["order"], { shop: { currencyCode: "USD" }, order: null }));

    await expect(api.customer("7001")).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    await expect(api.order("5001")).rejects.toMatchObject({ code: "ACCESS_DENIED" });
  });

  it("an order's customer link withheld is tolerated: the PCD object, below the root", async () => {
    fake.answerNext("ShopifyOrder", denied(["order", "customer"], { shop: { currencyCode: "USD" }, order: { ...anOrder("5001"), customer: null } }));

    expect((await api.order("5001"))?.node.customerLegacyId).toBeNull();
  });

  it.each([
    ["no shop currency", () => fake.answerNext("ShopifyOrder", { status: 200, contentType: "application/json", body: JSON.stringify({ data: { shop: null, order: anOrder("5001") } }) })],
    ["a line item without a title", () => fake.put("order", anOrder("5001", { lineItems: { nodes: [{ quantity: 1 }], pageInfo: { hasNextPage: false } } }))],
    ["a variant without a title", () => fake.put("product", aProduct("8001", { variants: { nodes: [{ sku: "x" }], pageInfo: { hasNextPage: false } } }))],
  ])("%s is unreadable, never a string that says null", async (_name, arrange) => {
    arrange();
    const read = _name.includes("variant") ? api.product("8001") : api.order("5001");

    await expect(read).rejects.toMatchObject({ name: "ShopifyResponseUnreadable" });
  });
});

describe("errors [D18]", () => {
  it("THROTTLED without data carries the throttle status", async () => {
    fake.throttleNext("ShopifyCensusOrders");

    const error = await api.censusPage("order", undefined).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ShopifyGraphqlError);
    expect(error).toMatchObject({ code: "THROTTLED", throttle: { requested: 252, available: 100, restoreRate: 50 } });
    expect(classifyShopifyError(error)).toMatchObject({ kind: "throttled", retryAfterMs: 3040 });
  });

  it("⚠ THROTTLED beside data is still throttled", async () => {
    fake.answerNext("ShopifyOrder", {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: { shop: { currencyCode: "USD" }, order: anOrder("5001") },
        errors: [{ message: "x", extensions: { code: "THROTTLED" } }],
        extensions: { cost: { requestedQueryCost: 10, throttleStatus: { currentlyAvailable: 0, restoreRate: 100 } } },
      }),
    });

    await expect(api.order("5001")).rejects.toMatchObject({ code: "THROTTLED", throttle: { requested: 10, available: 0, restoreRate: 100 } });
  });

  it.each(["ACCESS_DENIED", "MAX_COST_EXCEEDED", "INTERNAL_SERVER_ERROR"])("%s without data is an error with that code", async (code) => {
    fake.answerNext("ShopifyCensusProducts", graphqlErrorAnswer(code));

    await expect(api.censusPage("product", undefined)).rejects.toMatchObject({ name: "ShopifyGraphqlError", code });
  });

  it("⚠ an error keeps the operation and the code and never the provider's message", async () => {
    fake.answerNext("ShopifyCensusProducts", graphqlErrorAnswer("ACCESS_DENIED"));

    const error = (await api.censusPage("product", undefined).catch((cause: unknown) => cause)) as Error;

    expect(error.message).toBe("Shopify answered ShopifyCensusProducts with the error ACCESS_DENIED");
    expect(error.message).not.toContain(FAKE_SHOPIFY_LEAKED_EMAIL);
  });

  it("a non-2xx is the transport's HttpResponseError", async () => {
    fake.failNext("ShopifyCensusOrders", 503);

    await expect(api.censusPage("order", undefined)).rejects.toBeInstanceOf(HttpResponseError);
  });

  it.each([
    ["not JSON", "<html>ok</html>"],
    ["no data and no errors", "{}"],
    ["errors that are not a list", '{"errors":"nope"}'],
  ])("a 2xx with %s is unreadable", async (_name, body) => {
    fake.answerNext("ShopifyCensusOrders", { status: 200, contentType: "application/json", body });

    await expect(api.censusPage("order", undefined)).rejects.toMatchObject({ name: "ShopifyResponseUnreadable" });
  });
});
