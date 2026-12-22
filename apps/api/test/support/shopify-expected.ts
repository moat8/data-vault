import type { ShopifyAddress, ShopifyMoney, ShopifyRaw } from "../../src/modules/ingestion/sources/shopify/raw.js";
import { FAKE_SHOPIFY_SHOP } from "./fake-shopify.js";

/**
 * **What `fetchObject` should make of the fake Shopify's default seeds** — `anOrder("5001")`,
 * `aCustomer("7001")`, `aProduct("8001")` — written out as the `ShopifyRaw` the frozen types describe.
 * `change` overrides node fields: a note edited, a field Shopify withheld. File bytes and paths are
 * reached from these only through `normalizeShopifyEntity` and `shopifyVaultPath`.
 */

const usd = (amount: string): ShopifyMoney => ({ amount, currencyCode: "USD" });
const ADDRESS: ShopifyAddress = {
  name: "Ada Buyer",
  company: null,
  address1: "1 Main Street",
  address2: null,
  city: "Springfield",
  province: "Illinois",
  zip: "62701",
  country: "United States",
  phone: null,
};
const base = (origin: string, kind: ShopifyRaw["kind"], legacyId: string, section: string) => ({
  kind,
  connectionName: FAKE_SHOPIFY_SHOP.name,
  shopId: "6001",
  legacyId,
  adminUrl: `https://admin.shopify.com/store/${new URL(origin).hostname}/${section}/${legacyId}`,
  shopCurrency: "USD",
});

/** What `fetchObject` should make of the default seeds `anOrder("5001")`, `aCustomer("7001")`, `aProduct("8001")`. */
export const expectedOrder = (origin: string, change: object = {}): ShopifyRaw => ({
  ...base(origin, "order", "5001", "orders"),
  kind: "order",
  node: {
    name: "#1001",
    createdAt: "2026-10-05T10:00:00Z",
    processedAt: "2026-10-05T10:00:00Z",
    updatedAt: "2026-10-05T10:05:00Z",
    cancelledAt: null,
    cancelReason: null,
    closedAt: null,
    financialStatus: "PAID",
    fulfillmentStatus: "UNFULFILLED",
    email: "ada@buyer.example",
    phone: "+15550100",
    note: "Leave at the door",
    tags: ["gift"],
    customAttributes: [{ key: "wrap", value: "yes" }],
    sourceName: "web",
    discountCodes: ["WELCOME10"],
    total: usd("42.00"),
    subtotal: usd("37.00"),
    shipping: usd("5.00"),
    tax: usd("0.00"),
    refunded: usd("0.00"),
    customerLegacyId: "7001",
    billingAddress: ADDRESS,
    shippingAddress: ADDRESS,
    lineItems: {
      items: [{ title: "Linen shirt", variantTitle: "M / Blue", sku: "LS-M-BL", quantity: 1, unitPrice: usd("37.00"), lineTotal: usd("37.00") }],
      truncated: false,
    },
    refunds: { items: [], truncated: false },
    fulfillments: { items: [], truncated: false },
    ...change,
  } as never,
});

export const expectedCustomer = (origin: string, change: object = {}): ShopifyRaw => ({
  ...base(origin, "customer", "7001", "customers"),
  kind: "customer",
  node: {
    displayName: "Ada Buyer",
    email: "ada@buyer.example",
    phone: "+15550100",
    note: null,
    tags: ["vip"],
    state: "ENABLED",
    createdAt: "2026-09-01T08:00:00Z",
    updatedAt: "2026-10-01T08:00:00Z",
    taxExempt: false,
    defaultAddress: ADDRESS,
    addresses: { items: [ADDRESS], truncated: false },
    ...change,
  } as never,
});

export const expectedProduct = (origin: string, change: object = {}): ShopifyRaw => ({
  ...base(origin, "product", "8001", "products"),
  kind: "product",
  node: {
    title: "Linen shirt",
    handle: "linen-shirt",
    status: "ACTIVE",
    vendor: "Acme",
    productType: "Shirt",
    tags: ["summer"],
    description: "A light linen shirt.",
    createdAt: "2026-08-01T08:00:00Z",
    updatedAt: "2026-09-01T08:00:00Z",
    publishedAt: "2026-08-02T08:00:00Z",
    onlineStoreUrl: "https://acme-goods.example/products/linen-shirt",
    options: [{ name: "Size", values: ["S", "M"] }],
    variants: { items: [{ title: "M", sku: "LS-M", price: "37.00", compareAtPrice: null, barcode: null }], truncated: false },
    ...change,
  } as never,
});

