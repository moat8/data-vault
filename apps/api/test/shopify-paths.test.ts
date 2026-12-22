import { describe, expect, it } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import { leafCarriesStableId } from "../src/modules/export/path-rules.js";
import type { Entity } from "../src/modules/ingestion/entity.js";
import { providerObjectId } from "../src/modules/ingestion/provider-object-id.js";
import { ShopifyObjectUnaddressable } from "../src/modules/ingestion/sources/shopify/errors.js";
import { normalizeShopifyEntity } from "../src/modules/ingestion/sources/shopify/normalizer.js";
import { shopifyVaultPath } from "../src/modules/ingestion/sources/shopify/paths.js";
import type { ShopifyRaw } from "../src/modules/ingestion/sources/shopify/raw.js";

const order: ShopifyRaw = {
  kind: "order",
  connectionName: "Acme",
  shopId: "42",
  legacyId: "5001",
  adminUrl: "https://admin.shopify.com/store/acme/orders/5001",
  shopCurrency: "USD",
  node: {
    name: "#1001", createdAt: "2026-10-05T23:30:00Z", processedAt: null, updatedAt: "2026-10-06T00:00:00Z", cancelledAt: null,
    cancelReason: null, closedAt: null, financialStatus: null, fulfillmentStatus: null, email: null, phone: null, note: null,
    tags: [], customAttributes: [], sourceName: null, discountCodes: [], total: null, subtotal: null, shipping: null, tax: null,
    refunded: null, customerLegacyId: null, billingAddress: null, shippingAddress: null, lineItems: { items: [], truncated: false },
    refunds: { items: [], truncated: false }, fulfillments: { items: [], truncated: false },
  },
};

describe("Shopify Vault paths", () => {
  it("files an order by its created UTC day under the store frozen at connect", () => {
    expect(shopifyVaultPath(order).segments).toEqual([
      "shopify", "Acme__42", "orders", "2026", "10", "2026-10-05 Order 1001__order-5001.md",
    ]);
  });

  it("uses the documented fallback names for customer and product leaves", () => {
    const customer = { ...order, kind: "customer" as const, legacyId: "7", node: {
      displayName: null, email: null, phone: null, note: null, tags: [], state: null, createdAt: "2026-10-01T00:00:00Z",
      updatedAt: "2026-10-01T00:00:00Z", taxExempt: false, defaultAddress: null, addresses: { items: [], truncated: false },
    } };
    const product = { ...order, kind: "product" as const, legacyId: "8", node: {
      title: "", handle: "untitled", status: "DRAFT", vendor: null, productType: null, tags: [], description: null,
      createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z", publishedAt: null, onlineStoreUrl: null,
      options: [], variants: { items: [], truncated: false },
    } };

    expect(shopifyVaultPath(customer).segments.at(-1)).toBe("Customer__customer-7.md");
    expect(shopifyVaultPath(product).segments.at(-1)).toBe("Untitled product__product-8.md");
  });

  it("refuses an order with a date JavaScript cannot render", () => {
    for (const createdAt of ["-271821-04-19T00:00:00Z", "+010000-01-01T00:00:00Z"]) {
      const invalid = { ...order, node: { ...order.node, createdAt } };
      expect(() => shopifyVaultPath(invalid)).toThrow(ShopifyObjectUnaddressable);
    }
  });

  it("leaves the stable id token in the leaf through the real Exporter", () => {
    const entity: Entity<ShopifyRaw> = {
      stableId: providerObjectId("order-5001"), sourceType: "shopify", title: "1001", kind: "order", contentAt: new Date(),
      breadcrumbs: [], sourceUrl: order.adminUrl, body: undefined, raw: order,
    };
    const file = new Exporter().export(entity, normalizeShopifyEntity)[0];
    expect(file?.object.path).toBe("shopify/Acme__42/orders/2026/10/2026-10-05 Order 1001__order-5001.md");
    expect(leafCarriesStableId(file?.object.path.split("/").at(-1) ?? "", "order-5001")).toBe(true);
  });
});
