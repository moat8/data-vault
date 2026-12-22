import type { VaultFile } from "../../../export/vault-file.js";
import type { Entity } from "../../entity.js";
import { tableCell } from "../table-cell.js";
import { shopifyVaultPath } from "./paths.js";
import type {
  ShopifyAddress,
  ShopifyCustomer,
  ShopifyFulfillment,
  ShopifyList,
  ShopifyMoney,
  ShopifyOrder,
  ShopifyProduct,
  ShopifyRaw,
} from "./raw.js";

/**
 * **The file**: exactly one file of the object's kind at
 * `shopifyVaultPath(raw)`, a pure function of `raw`, its bytes pinned by golden files; a `null` field is
 * an omitted line, a `truncated` list says so.
 *
 * Tests outside block C reach the bytes only through this function, never as a literal.
 */
export function normalizeShopifyEntity(entity: Entity<ShopifyRaw>): readonly VaultFile[] {
  const placement = shopifyVaultPath(entity.raw);
  return [{ segments: placement.segments, content: new TextEncoder().encode(renderShopifyEntity(entity.raw)), kind: placement.kind }];
}

export function renderShopifyOrder(raw: Extract<ShopifyRaw, { readonly kind: "order" }>): string {
  const order = raw.node;
  const status = [order.financialStatus, order.fulfillmentStatus].filter(isFilled).join(" / ");
  const details = [
    line("Placed", order.createdAt),
    line("Status", status),
    order.cancelledAt === null ? undefined : line("Cancelled", joined(order.cancelledAt, order.cancelReason)),
    moneyLine("Total", order.total),
    moneyLine("Subtotal", order.subtotal),
    moneyLine("Shipping", order.shipping),
    moneyLine("Tax", order.tax),
    moneyLine("Refunded", order.refunded),
    order.customerLegacyId === null ? undefined : line("Customer", `customer-${order.customerLegacyId}`),
    line("Email", order.email),
    line("Phone", order.phone),
    line("Source", order.sourceName),
    line("Tags", joined(...order.tags)),
    line("Discount codes", joined(...order.discountCodes)),
    line("Shopify", raw.adminUrl),
  ].filter(isDefined);
  const blocks = [
    `# Order${isFilled(order.name.replace(/^#/, "")) ? ` ${oneLine(order.name.replace(/^#/, "").trim())}` : ""}`,
    details.length === 0 ? undefined : details.join("\n"),
    textSection("Note", order.note),
    attributesBlock(order.customAttributes),
    itemsBlock(order.lineItems),
    addressBlock("Shipping address", order.shippingAddress),
    addressBlock("Billing address", order.billingAddress),
    refundsBlock(order.refunds),
    fulfillmentsBlock(order.fulfillments),
  ].filter(isDefined);
  return `${blocks.join("\n\n")}\n`;
}

export function renderShopifyCustomer(raw: Extract<ShopifyRaw, { readonly kind: "customer" }>): string {
  const customer = raw.node;
  const details = [
    line("Email", customer.email),
    line("Phone", customer.phone),
    line("State", customer.state),
    line("Since", customer.createdAt),
    line("Tags", joined(...customer.tags)),
    `- **Tax exempt:** ${customer.taxExempt ? "Yes" : "No"}`,
  ].filter(isDefined);
  // Shopify's address list holds the default one too, so it is rendered once, first.
  const addresses = [customer.defaultAddress, ...customer.addresses.items].filter(
    (address): address is ShopifyAddress => address !== null,
  );
  const blocks = [
    `# ${oneLine(titleOr(customer.displayName, "Customer"))}`,
    details.length === 0 ? undefined : details.join("\n"),
    textSection("Note", customer.note),
    addressesBlock(addresses, customer.addresses.truncated),
  ].filter(isDefined);
  return `${blocks.join("\n\n")}\n`;
}

export function renderShopifyProduct(raw: Extract<ShopifyRaw, { readonly kind: "product" }>): string {
  const product = raw.node;
  const details = [
    line("Status", product.status),
    line("Vendor", product.vendor),
    line("Type", product.productType),
    line("Handle", product.handle),
    line("Tags", joined(...product.tags)),
    line("Published", product.publishedAt),
    line("Storefront", product.onlineStoreUrl),
  ].filter(isDefined);
  const blocks = [
    `# ${oneLine(titleOr(product.title, "Untitled product"))}`,
    details.length === 0 ? undefined : details.join("\n"),
    textSection("Description", product.description),
    optionsBlock(product),
    variantsBlock(product, raw.shopCurrency),
  ].filter(isDefined);
  return `${blocks.join("\n\n")}\n`;
}

function renderShopifyEntity(raw: ShopifyRaw): string {
  switch (raw.kind) {
    case "order":
      return renderShopifyOrder(raw);
    case "customer":
      return renderShopifyCustomer(raw);
    case "product":
      return renderShopifyProduct(raw);
  }
}

function itemsBlock(items: ShopifyList<ShopifyOrder["lineItems"]["items"][number]>): string | undefined {
  const rows = items.items.map((item) =>
    tableRow([item.title, item.variantTitle, item.sku, String(item.quantity), money(item.unitPrice), money(item.lineTotal)]),
  );
  return listSection("Items", rows, items.truncated, "items", "| Item | Variant | SKU | Qty | Unit price | Line total |\n| --- | --- | --- | --- | --- | --- |");
}

function attributesBlock(attributes: ShopifyOrder["customAttributes"]): string | undefined {
  const lines = attributes.flatMap((attribute) => {
    const value = joined(attribute.key, attribute.value);
    return value === undefined ? [] : [`- ${oneLine(value)}`];
  });
  return lines.length === 0 ? undefined : `## Attributes\n\n${lines.join("\n")}`;
}

function addressBlock(heading: string, address: ShopifyAddress | null): string | undefined {
  const body = addressLines(address);
  return body === undefined ? undefined : `## ${heading}\n\n${body}`;
}

function addressesBlock(addresses: readonly ShopifyAddress[], truncated: boolean): string | undefined {
  const entries = [...new Set(addresses.map(addressLines).filter(isDefined))].map((entry, index) => `### Address ${index + 1}\n\n${entry}`);
  return listSection("Addresses", entries.length === 0 ? [] : [entries.join("\n\n")], truncated, "addresses");
}

function addressLines(address: ShopifyAddress | null): string | undefined {
  if (address === null) return undefined;
  const lines = [address.name, address.company, address.address1, address.address2, joined(address.city, address.province, address.zip), address.country, address.phone]
    .filter(isFilled)
    .map((value) => `- ${oneLine(value)}`);
  return lines.length === 0 ? undefined : lines.join("\n");
}

function refundsBlock(refunds: ShopifyList<ShopifyOrder["refunds"]["items"][number]>): string | undefined {
  const lines = refunds.items.map((refund) => `- ${oneLine(joined(refund.createdAt, money(refund.total), refund.note) ?? "Refund")}`);
  return listSection("Refunds", lines, refunds.truncated, "refunds");
}

function fulfillmentsBlock(fulfillments: ShopifyList<ShopifyFulfillment>): string | undefined {
  const lines = fulfillments.items.flatMap((fulfillment) => {
    const tracking = fulfillment.tracking.map((item) => joined(item.company, item.number, item.url)).filter(isDefined);
    const body = joined(fulfillment.createdAt, fulfillment.status, ...tracking);
    return body === undefined ? [] : [`- ${oneLine(body)}`];
  });
  return listSection("Fulfillments", lines, fulfillments.truncated, "fulfillments");
}

function optionsBlock(product: ShopifyProduct): string | undefined {
  const lines = product.options.flatMap((option) => {
    const values = joined(...option.values);
    return isFilled(option.name) && values !== undefined ? [`- **${oneLine(option.name)}:** ${values}`] : [];
  });
  return lines.length === 0 ? undefined : `## Options\n\n${lines.join("\n")}`;
}

function variantsBlock(product: ShopifyProduct, currency: string): string | undefined {
  const rows = product.variants.items.map((variant) =>
    tableRow([variant.title, variant.sku, amount(variant.price, currency), amount(variant.compareAtPrice, currency), variant.barcode]),
  );
  return listSection("Variants", rows, product.variants.truncated, "variants", "| Variant | SKU | Price | Compare at | Barcode |\n| --- | --- | --- | --- | --- |");
}

/** A section of rows (under an optional table head), then the one line that says the list was cut [D19]. */
function listSection(heading: string, rows: readonly string[], truncated: boolean, what: string, head?: string): string | undefined {
  if (rows.length === 0 && !truncated) return undefined;
  const body = rows.length === 0 ? undefined : [head, ...rows].filter(isDefined).join("\n");
  return [`## ${heading}`, body, truncated ? more(what) : undefined].filter(isDefined).join("\n\n");
}

function textSection(heading: string, value: string | null): string | undefined {
  return isFilled(value) ? `## ${heading}\n\n${value.trim()}` : undefined;
}

function tableRow(values: readonly (string | null | undefined)[]): string {
  return `| ${values.map((value) => tableCell(value ?? "")).join(" | ")} |`;
}

function moneyLine(label: string, value: ShopifyMoney | null): string | undefined {
  return value === null ? undefined : line(label, money(value));
}

function money(value: ShopifyMoney | null): string | undefined {
  return value === null ? undefined : `${value.amount} ${value.currencyCode}`;
}

function amount(value: string | null, currency: string): string | null {
  return value === null ? null : `${value} ${currency}`;
}

function more(what: string): string {
  return `More ${what} are not shown`;
}

function line(label: string, value: string | null | undefined): string | undefined {
  return isFilled(value) ? `- **${label}:** ${oneLine(value)}` : undefined;
}

function joined(...values: readonly (string | null | undefined)[]): string | undefined {
  const parts = values.filter(isFilled).map(oneLine);
  return parts.length === 0 ? undefined : parts.join(" — ");
}

function titleOr(value: string | null, fallback: string): string {
  return isFilled(value) ? value : fallback;
}

function oneLine(value: string): string {
  return value.replace(/[ \t]*\r?\n\s*/g, " ");
}

function isFilled(value: string | null | undefined): value is string {
  return value !== null && value !== undefined && value.trim().length > 0;
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}
