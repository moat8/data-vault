import { describe, expect, it } from "vitest";
import type { Entity } from "../src/modules/ingestion/entity.js";
import { providerObjectId } from "../src/modules/ingestion/provider-object-id.js";
import { normalizeShopifyEntity } from "../src/modules/ingestion/sources/shopify/normalizer.js";
import type { ShopifyRaw } from "../src/modules/ingestion/sources/shopify/raw.js";
import { shopifyVaultPath } from "../src/modules/ingestion/sources/shopify/paths.js";
import { shopifySource } from "../src/modules/ingestion/sources/shopify/shopify.js";
import { expectGoldenFile } from "./support/golden.js";

const address = { name: "Ada Lovelace", company: null, address1: "1 Main St", address2: null, city: "London", province: null, zip: "N1", country: "GB", phone: null };
const order: ShopifyRaw = {
  kind: "order", connectionName: "Acme", shopId: "42", legacyId: "5001", shopCurrency: "USD",
  adminUrl: "https://admin.shopify.com/store/acme/orders/5001",
  node: {
    name: "#1001", createdAt: "2026-10-05T23:30:00Z", processedAt: null, updatedAt: "2026-10-06T00:00:00Z", cancelledAt: null,
    cancelReason: null, closedAt: null, financialStatus: "PAID", fulfillmentStatus: "FULFILLED", email: "ada@example.com", phone: "+44 20", note: "Leave at reception.",
    tags: ["priority"], customAttributes: [{ key: "Gift", value: "Yes" }], sourceName: "web", discountCodes: ["WELCOME"],
    total: { amount: "15.00", currencyCode: "USD" }, subtotal: { amount: "12.00", currencyCode: "USD" }, shipping: { amount: "2.00", currencyCode: "USD" }, tax: { amount: "1.00", currencyCode: "USD" }, refunded: null,
    customerLegacyId: "7", billingAddress: address, shippingAddress: address,
    lineItems: { items: [{ title: "Mug", variantTitle: "Blue", sku: "MUG|BLUE", quantity: 1, unitPrice: { amount: "12.00", currencyCode: "USD" }, lineTotal: { amount: "12.00", currencyCode: "USD" } }], truncated: false },
    refunds: { items: [], truncated: false }, fulfillments: { items: [{ createdAt: "2026-10-06T01:00:00Z", status: "SUCCESS", tracking: [{ company: "Post", number: "TRACK1", url: "https://track.example/1" }] }], truncated: false },
  },
};
const customer: ShopifyRaw = {
  kind: "customer", connectionName: "Acme", shopId: "42", legacyId: "7", shopCurrency: "USD", adminUrl: "https://admin.shopify.com/store/acme/customers/7",
  node: { displayName: "Ada Lovelace", email: "ada@example.com", phone: "+44 20", note: "VIP", tags: ["priority"], state: "ENABLED", createdAt: "2020-01-01T00:00:00Z", updatedAt: "2026-10-06T00:00:00Z", taxExempt: false, defaultAddress: address, addresses: { items: [], truncated: false } },
};
const product: ShopifyRaw = {
  kind: "product", connectionName: "Acme", shopId: "42", legacyId: "9", shopCurrency: "USD", adminUrl: "https://admin.shopify.com/store/acme/products/9",
  node: { title: "Mug", handle: "mug", status: "ACTIVE", vendor: "Acme", productType: "Home", tags: ["ceramic"], description: "A good mug.", createdAt: "2020-01-01T00:00:00Z", updatedAt: "2026-10-06T00:00:00Z", publishedAt: "2020-01-02T00:00:00Z", onlineStoreUrl: "https://acme.example/products/mug", options: [{ name: "Color", values: ["Blue", "Red"] }], variants: { items: [{ title: "Blue", sku: "MUG|BLUE", price: "12.00", compareAtPrice: null, barcode: "123" }], truncated: false } },
};

function entity(raw: ShopifyRaw): Entity<ShopifyRaw> {
  const sourceObjectId = `${raw.kind}-${raw.legacyId}`;
  return { stableId: providerObjectId(sourceObjectId), sourceType: "shopify", title: raw.legacyId, kind: raw.kind, contentAt: new Date(), breadcrumbs: [], sourceUrl: raw.adminUrl, body: undefined, raw };
}

const money = (amount: string) => ({ amount, currencyCode: "USD" });
const piiWithheld: ShopifyRaw = { ...order, node: { ...order.node, email: null, phone: null, billingAddress: null, shippingAddress: null } };
const truncated: ShopifyRaw = {
  ...order,
  node: {
    ...order.node, financialStatus: "PARTIALLY_REFUNDED", fulfillmentStatus: null, email: null, phone: null, note: null, tags: [], customAttributes: [],
    discountCodes: [], subtotal: null, shipping: null, tax: null, refunded: money("5.00"), customerLegacyId: null, billingAddress: null, shippingAddress: null,
    lineItems: { ...order.node.lineItems, truncated: true },
    refunds: { items: [{ createdAt: "2026-10-07T09:00:00Z", note: "Damaged", total: money("5.00") }], truncated: true },
    fulfillments: { items: [], truncated: true },
  },
};

// Shopify's address list holds the default address too: it is rendered once. The list is cut, so the line says so.
const customerTruncated: ShopifyRaw = { ...customer, node: { ...customer.node, addresses: { items: [address], truncated: true } } };
const productTruncated: ShopifyRaw = { ...product, node: { ...product.node, variants: { ...product.node.variants, truncated: true } } };

describe("Shopify files", () => {
  it.each([["order", order], ["order-pii-withheld", piiWithheld], ["order-truncated", truncated], ["customer", customer], ["customer-truncated", customerTruncated], ["product", product], ["product-truncated", productTruncated]] as const)("renders %s byte for byte", (name, raw) => {
    expectGoldenFile(name, shopifySource, entity(raw));
  });

  it("names an order without a number just Order", () => {
    const raw = { ...order, node: { ...order.node, name: "" } };
    const text = Buffer.from(normalizeShopifyEntity(entity(raw))[0]?.content ?? []).toString("utf8");
    expect(text).toMatch(/^# Order\n/);
    expect(shopifyVaultPath(raw).segments.at(-1)).toBe("2026-10-05 Order__order-5001.md");
  });
});
