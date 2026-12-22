import { describe, expect, it } from "vitest";
import { ObjectReadFailure } from "../src/modules/ingestion/source-outcome.js";
import {
  ShopifyMissingScopes,
  ShopifyObjectGone,
  ShopifyObjectRefused,
  ShopifyObjectUnaddressable,
  classifyShopifyError,
} from "../src/modules/ingestion/sources/shopify/errors.js";
import { SHOPIFY_OPERATIONS, ShopifyGraphqlError, ShopifyResponseUnreadable } from "../src/modules/ingestion/sources/shopify/shopify-api.js";
import { HttpResponseError, RequestTimedOut, ResponseTooLarge, toHttpResponse } from "../src/modules/ingestion/transport.js";
import { FAKE_SHOPIFY_LEAKED_EMAIL } from "./support/fake-shopify.js";

/** **Every row of the classifier's table**. */

const REQUEST = { method: "POST" as const, url: "https://acme.myshopify.com/admin/api/2026-10/graphql.json" };
const http = (status: number): HttpResponseError => new HttpResponseError(REQUEST, toHttpResponse(status, {}, new Uint8Array()));

const graphql = (code: string | undefined, cost?: object): ShopifyGraphqlError =>
  new ShopifyGraphqlError(
    SHOPIFY_OPERATIONS.order,
    { message: `Refused for ${FAKE_SHOPIFY_LEAKED_EMAIL}`, extensions: { code } },
    cost,
  );

const THROTTLE = { requestedQueryCost: 252, throttleStatus: { currentlyAvailable: 100, restoreRate: 50 } };

describe("an HTTP status", () => {
  it("maps every status of the table to its outcome", () => {
    const rows: [number, string][] = [
      [401, "credentialStale"],
      [403, "retry"],
      [402, "fatal"],
      [404, "fatal"],
      [423, "fatal"],
      [429, "throttled"],
      [500, "retry"],
      [503, "retry"],
      [418, "fatal"],
    ];
    for (const [status, kind] of rows) expect(classifyShopifyError(http(status)).kind, `${status} is ${kind}`).toBe(kind);
  });
});

describe("the GraphQL errors inside a 200", () => {
  it("THROTTLED waits for the missing points at the restore rate", () => {
    expect(classifyShopifyError(graphql("THROTTLED", THROTTLE))).toMatchObject({ kind: "throttled", retryAfterMs: 3040 });
  });

  it("THROTTLED without a readable bucket is throttled without a wait", () => {
    expect(classifyShopifyError(graphql("THROTTLED"))).toEqual({ kind: "throttled", reason: expect.any(String) });
    expect(classifyShopifyError(graphql("THROTTLED", { requestedQueryCost: 10, throttleStatus: { currentlyAvailable: 100, restoreRate: 50 } }))).not.toHaveProperty(
      "retryAfterMs",
    );
  });

  it("INTERNAL_SERVER_ERROR is retry", () => {
    expect(classifyShopifyError(graphql("INTERNAL_SERVER_ERROR")).kind).toBe("retry");
  });

  it("ACCESS_DENIED, MAX_COST_EXCEEDED, SHOP_INACTIVE and no code are fatal", () => {
    for (const code of ["ACCESS_DENIED", "MAX_COST_EXCEEDED", "SHOP_INACTIVE", undefined]) {
      expect(classifyShopifyError(graphql(code)).kind, `${code} is fatal`).toBe("fatal");
    }
  });

  it("a 2xx nobody can read is retry", () => {
    expect(classifyShopifyError(new ShopifyResponseUnreadable(SHOPIFY_OPERATIONS.order, "no data")).kind).toBe("retry");
  });

  it("⚠ never carries the provider's message", () => {
    for (const code of ["THROTTLED", "INTERNAL_SERVER_ERROR", "ACCESS_DENIED"]) {
      expect(JSON.stringify(classifyShopifyError(graphql(code, THROTTLE)))).not.toContain(FAKE_SHOPIFY_LEAKED_EMAIL);
    }
  });
});

describe("the Source's own errors", () => {
  it("an object Shopify answers null for is itemGone", () => {
    expect(classifyShopifyError(new ShopifyObjectGone("order-5001")).kind).toBe("itemGone");
  });

  it("⚠ an object with no usable date is forbidden, never fatal (traps 1, 4)", () => {
    expect(classifyShopifyError(new ShopifyObjectUnaddressable("no date")).kind).toBe("forbidden");
  });

  it("⚠ one object refused while the store still answers is forbidden, never fatal (trap 1)", () => {
    expect(classifyShopifyError(new ShopifyObjectRefused("order-5001", "ACCESS_DENIED")).kind).toBe("forbidden");
  });

  it("an app short of a scope is forbidden", () => {
    expect(classifyShopifyError(new ShopifyMissingScopes(["read_orders"])).kind).toBe("forbidden");
  });

  it("a body over the cap is unretrievable, too_large", () => {
    expect(classifyShopifyError(new ResponseTooLarge(1_000))).toMatchObject({ kind: "unretrievable", code: "too_large" });
  });

  it("a transient transport failure is retry, anything else unknown is fatal", () => {
    expect(classifyShopifyError(new RequestTimedOut(REQUEST, 1_000)).kind).toBe("retry");
    expect(classifyShopifyError(new Error("surprise")).kind).toBe("fatal");
    expect(classifyShopifyError("surprise").kind).toBe("fatal");
  });

  it("is idempotent over ObjectReadFailure", () => {
    expect(classifyShopifyError(new ObjectReadFailure(http(401), "the Shopify object order-5001")).kind).toBe("credentialStale");
  });
});
