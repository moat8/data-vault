import { stableIdToken } from "../../../export/path-rules.js";
import { type ShopifyKind, shopifySourceObjectId } from "./ids.js";
import { ShopifyObjectUnaddressable } from "./errors.js";
import type { ShopifyRaw } from "./raw.js";

/**
 * **Where a Shopify object lands in the Vault**. Layout:
 * `shopify/<connectionName>__<shopId>/` then
 * `orders/<yyyy>/<mm>/<yyyy-mm-dd> Order <name without #>__<token>.md`,
 * `customers/<displayName or "Customer">__<token>.md`, `products/<title or "Untitled product">__<token>.md`,
 * where the token is `stableIdToken(sourceObjectId)` and the order date is `createdAt` in UTC.
 *
 * Tests outside block C reach a path only through this function, never as a literal.
 */
export interface ShopifyVaultPath {
  readonly segments: readonly string[];
  readonly sourceObjectId: string;
  readonly kind: ShopifyKind;
}

export function shopifyVaultPath(raw: ShopifyRaw): ShopifyVaultPath {
  const sourceObjectId = shopifySourceObjectId(raw.kind, raw.legacyId);
  const account = `${raw.connectionName}__${raw.shopId}`;
  const leaf =
    raw.kind === "order"
      ? orderLeaf(raw.node.name, raw.node.createdAt, sourceObjectId)
      : raw.kind === "customer"
        ? `${titleOr(raw.node.displayName, "Customer")}__${stableIdToken(sourceObjectId)}.md`
        : `${titleOr(raw.node.title, "Untitled product")}__${stableIdToken(sourceObjectId)}.md`;

  return {
    segments:
      raw.kind === "order"
        ? ["shopify", account, "orders", leaf.slice(0, 4), leaf.slice(5, 7), leaf]
        : ["shopify", account, `${raw.kind}s`, leaf],
    sourceObjectId,
    kind: raw.kind,
  };
}

function orderLeaf(name: string, createdAt: string, sourceObjectId: string): string {
  const date = new Date(createdAt);
  if (!Number.isFinite(date.getTime())) throw new ShopifyObjectUnaddressable(`${sourceObjectId} has no usable createdAt`);
  const year = date.getUTCFullYear();
  if (year < 0 || year > 9999) throw new ShopifyObjectUnaddressable(`${sourceObjectId} has no usable createdAt`);
  const number = name.replace(/^#/, "").trim();
  return `${date.toISOString().slice(0, 10)} Order${number === "" ? "" : ` ${number}`}__${stableIdToken(sourceObjectId)}.md`;
}

function titleOr(value: string | null, fallback: string): string {
  return value !== null && value.trim().length > 0 ? value : fallback;
}
