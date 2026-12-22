import type { ShopifyKind } from "./ids.js";

/**
 * **`Entity.raw` — what the reader produces and the file renders**: the frozen seam between block B
 * (reads) and block C (files) of the fleet scaffold.
 *
 * These are **projections**, not GraphQL wire types: B maps whatever the 2026-10 schema answers into
 * them, C renders nothing else. Two rules hold every field here:
 *
 * - **Only what moves its object's `updatedAt`** [D6]. A field the census cannot see change is a file
 *   that goes stale forever (`source-plugin.ts`, the law on `CensusEntry`). So an order names its customer
 *   by id alone and carries its own snapshot of email, phone and addresses; a customer has no spend or
 *   order count; a product has no stock.
 * - **`null` is "Shopify did not give it"** — withheld PII on a plan without level 2 [D18], or simply
 *   empty. The file omits the line; it never prints `null`.
 *
 * Every capped nested list is a {@link ShopifyList} whose `truncated` says more exist [D19].
 */

/** Money as Shopify sends it: a decimal string and an ISO 4217 code. */
export interface ShopifyMoney {
  readonly amount: string;
  readonly currencyCode: string;
}

export interface ShopifyAddress {
  readonly name: string | null;
  readonly company: string | null;
  readonly address1: string | null;
  readonly address2: string | null;
  readonly city: string | null;
  readonly province: string | null;
  readonly zip: string | null;
  readonly country: string | null;
  readonly phone: string | null;
}

/** A nested list read up to a cap; `truncated` when Shopify has more than were read [D19]. */
export interface ShopifyList<T> {
  readonly items: readonly T[];
  readonly truncated: boolean;
}

export interface ShopifyLineItem {
  readonly title: string;
  readonly variantTitle: string | null;
  readonly sku: string | null;
  readonly quantity: number;
  readonly unitPrice: ShopifyMoney | null;
  readonly lineTotal: ShopifyMoney | null;
}

export interface ShopifyRefund {
  readonly createdAt: string;
  readonly note: string | null;
  readonly total: ShopifyMoney | null;
}

export interface ShopifyTracking {
  readonly company: string | null;
  readonly number: string | null;
  readonly url: string | null;
}

export interface ShopifyFulfillment {
  readonly createdAt: string;
  readonly status: string;
  readonly tracking: readonly ShopifyTracking[];
}

export interface ShopifyOrder {
  /** `#1001` as Shopify names it. */
  readonly name: string;
  readonly createdAt: string;
  readonly processedAt: string | null;
  readonly updatedAt: string;
  readonly cancelledAt: string | null;
  readonly cancelReason: string | null;
  readonly closedAt: string | null;
  readonly financialStatus: string | null;
  readonly fulfillmentStatus: string | null;
  /** The order's own snapshot, not the customer's current values [D6]. */
  readonly email: string | null;
  readonly phone: string | null;
  readonly note: string | null;
  readonly tags: readonly string[];
  readonly customAttributes: readonly { readonly key: string; readonly value: string | null }[];
  readonly sourceName: string | null;
  readonly discountCodes: readonly string[];
  readonly total: ShopifyMoney | null;
  readonly subtotal: ShopifyMoney | null;
  readonly shipping: ShopifyMoney | null;
  readonly tax: ShopifyMoney | null;
  readonly refunded: ShopifyMoney | null;
  /** The customer by id only — a name here would go stale when the customer is renamed [D6]. */
  readonly customerLegacyId: string | null;
  readonly billingAddress: ShopifyAddress | null;
  readonly shippingAddress: ShopifyAddress | null;
  readonly lineItems: ShopifyList<ShopifyLineItem>;
  readonly refunds: ShopifyList<ShopifyRefund>;
  readonly fulfillments: ShopifyList<ShopifyFulfillment>;
}

export interface ShopifyCustomer {
  readonly displayName: string | null;
  readonly email: string | null;
  readonly phone: string | null;
  readonly note: string | null;
  readonly tags: readonly string[];
  readonly state: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly taxExempt: boolean;
  readonly defaultAddress: ShopifyAddress | null;
  readonly addresses: ShopifyList<ShopifyAddress>;
}

export interface ShopifyVariant {
  readonly title: string;
  readonly sku: string | null;
  /** In the store's currency, `ShopifyRawBase.shopCurrency`. */
  readonly price: string | null;
  readonly compareAtPrice: string | null;
  readonly barcode: string | null;
}

export interface ShopifyProduct {
  readonly title: string;
  readonly handle: string;
  readonly status: string;
  readonly vendor: string | null;
  readonly productType: string | null;
  readonly tags: readonly string[];
  /** Shopify's plain-text description; the HTML one is never read. */
  readonly description: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly publishedAt: string | null;
  readonly onlineStoreUrl: string | null;
  readonly options: readonly { readonly name: string; readonly values: readonly string[] }[];
  readonly variants: ShopifyList<ShopifyVariant>;
}

/** What every object carries about where it lives. */
export interface ShopifyRawBase {
  readonly kind: ShopifyKind;
  /** The Connection's path name, frozen at connect — the store's name then [D4]. */
  readonly connectionName: string;
  /** The store's numeric id, from `provider_account_id` [D4, `ids.ts`]. */
  readonly shopId: string;
  readonly legacyId: string;
  /** `https://admin.shopify.com/store/<handle>/<orders|customers|products>/<legacyId>`. */
  readonly adminUrl: string;
  /** The store's currency, for variant prices. */
  readonly shopCurrency: string;
}

export type ShopifyRaw =
  | (ShopifyRawBase & { readonly kind: "order"; readonly node: ShopifyOrder })
  | (ShopifyRawBase & { readonly kind: "customer"; readonly node: ShopifyCustomer })
  | (ShopifyRawBase & { readonly kind: "product"; readonly node: ShopifyProduct });
