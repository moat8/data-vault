/**
 * **How a Shopify object and the store are addressed** — a frozen seam of the fleet scaffold. The census, `fetchObject` and the path all read these; none may re-derive them.
 *
 * A source object id is `<kind>-<legacyResourceId>` (`order-5001`): unique across the three kinds of one
 * Connection, readable in a leaf, and free of the `gid://` slashes a path segment cannot carry.
 */

export const SHOPIFY_KINDS = ["order", "customer", "product"] as const;

export type ShopifyKind = (typeof SHOPIFY_KINDS)[number];

const LEGACY_ID = /^[1-9][0-9]{0,19}$/;
const SOURCE_OBJECT_ID = /^(order|customer|product)-([1-9][0-9]{0,19})$/;
const SHOP_GID = /^gid:\/\/shopify\/Shop\/([1-9][0-9]{0,19})$/;

export class ShopifyIdUnusable extends Error {
  constructor(what: string) {
    super(`a Shopify id is unusable: ${what}`);
    this.name = "ShopifyIdUnusable";
  }
}

/** `order-5001`. Throws on a legacy id that is not a positive decimal integer. */
export function shopifySourceObjectId(kind: ShopifyKind, legacyId: string): string {
  if (!LEGACY_ID.test(legacyId)) throw new ShopifyIdUnusable(`${kind} legacy id ${JSON.stringify(legacyId)}`);
  return `${kind}-${legacyId}`;
}

/** The kind and the legacy id back out of a source object id, or `undefined` for anything else. */
export function parseShopifySourceObjectId(id: string): { readonly kind: ShopifyKind; readonly legacyId: string } | undefined {
  const match = SOURCE_OBJECT_ID.exec(id);
  return match ? { kind: match[1] as ShopifyKind, legacyId: match[2]! } : undefined;
}

/**
 * **The store's numeric id out of `provider_account_id`** [D4] — which is `shop.id`, a GID
 * (`gid://shopify/Shop/123`) — or `undefined` when the value is not one.
 */
export function shopifyShopIdOf(providerAccountId: string | undefined): string | undefined {
  if (providerAccountId === undefined) return undefined;
  return SHOP_GID.exec(providerAccountId)?.[1];
}
