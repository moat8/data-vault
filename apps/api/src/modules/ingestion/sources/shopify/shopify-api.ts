import type { SourceSession } from "../../source-session.js";
import type { ShopifyKind } from "./ids.js";
import type {
  ShopifyAddress,
  ShopifyCustomer,
  ShopifyList,
  ShopifyMoney,
  ShopifyOrder,
  ShopifyProduct,
} from "./raw.js";

/**
 * **Every call the Shopify Source makes: one `POST` to the Admin GraphQL API of the sealed origin**
 * . Through the session and never with a
 * credential — the runtime signs `x-shopify-access-token` — and with no retry, no budget and no
 * classification: those are the runtime's and `errors.ts`'s.
 *
 * `identity()` is the connect probe's [D20]; `censusPage` and the three object reads are the Extractor's.
 * `errors[]` is read always, with `data` or without [D18]: `THROTTLED` and everything else throws, and
 * only a Protected-customer-data refusal on a known optional PII field — its value `null` in the data —
 * is tolerated.
 */

/** Pinned; supported until 2027-10. */
export const SHOPIFY_API_VERSION = "2026-10";

/** The `operationName` of every request — what the fake routes on. */
export const SHOPIFY_OPERATIONS = {
  identity: "ShopifyIdentity",
  pii: "ShopifyPii",
  censusOrders: "ShopifyCensusOrders",
  censusCustomers: "ShopifyCensusCustomers",
  censusProducts: "ShopifyCensusProducts",
  order: "ShopifyOrder",
  customer: "ShopifyCustomer",
  product: "ShopifyProduct",
} as const;

export type ShopifyOperation = (typeof SHOPIFY_OPERATIONS)[keyof typeof SHOPIFY_OPERATIONS];

const IDENTITY_QUERY = `query ShopifyIdentity {
  shop { id name currencyCode myshopifyDomain }
  currentAppInstallation { app { id } accessScopes { handle } }
}`;

/** Ids are sorted and windowed as numbers: `id:>N` takes the legacy id, no cursor [D19]. */
export const CENSUS_PAGE_SIZE = 250;

export const CENSUS_OPERATION: Record<ShopifyKind, ShopifyOperation> = {
  order: SHOPIFY_OPERATIONS.censusOrders,
  customer: SHOPIFY_OPERATIONS.censusCustomers,
  product: SHOPIFY_OPERATIONS.censusProducts,
};

/** The operation that reads one object of a kind. */
export const OBJECT_OPERATION: Record<ShopifyKind, ShopifyOperation> = {
  order: SHOPIFY_OPERATIONS.order,
  customer: SHOPIFY_OPERATIONS.customer,
  product: SHOPIFY_OPERATIONS.product,
};

const censusQuery = (operation: ShopifyOperation, root: string): string =>
  `query ${operation}($query: String) {
  ${root}(first: ${CENSUS_PAGE_SIZE}, sortKey: ID, query: $query) { nodes { legacyResourceId updatedAt } }
}`;

const CENSUS_QUERIES: Record<ShopifyKind, string> = {
  order: censusQuery(SHOPIFY_OPERATIONS.censusOrders, "orders"),
  customer: censusQuery(SHOPIFY_OPERATIONS.censusCustomers, "customers"),
  product: censusQuery(SHOPIFY_OPERATIONS.censusProducts, "products"),
};

/** One order and one customer, asked for the cheapest PII there is: email. Does Shopify give level 2 [D17]? */
const PII_QUERY = `query ShopifyPii {
  orders(first: 1) { nodes { email } }
  customers(first: 1) { nodes { defaultEmailAddress { emailAddress } } }
}`;

/** Nested lists are read to a cap; `refunds` and `fulfillments` are plain lists, so one more is asked for [D19]. */
const LINE_ITEM_CAP = 100;
const REFUND_CAP = 50;
const FULFILLMENT_CAP = 50;
const ADDRESS_CAP = 10;
const VARIANT_CAP = 100;

const MONEY = "{ shopMoney { amount currencyCode } }";
const ADDRESS = "name company address1 address2 city province zip country phone";

const ORDER_QUERY = `query ShopifyOrder($id: ID!) {
  shop { currencyCode }
  order(id: $id) {
    legacyResourceId name createdAt processedAt updatedAt cancelledAt cancelReason closedAt
    displayFinancialStatus displayFulfillmentStatus email phone note tags
    customAttributes { key value } sourceName discountCodes
    totalPriceSet ${MONEY} subtotalPriceSet ${MONEY} totalShippingPriceSet ${MONEY}
    totalTaxSet ${MONEY} totalRefundedSet ${MONEY}
    customer { legacyResourceId }
    billingAddress { ${ADDRESS} } shippingAddress { ${ADDRESS} }
    lineItems(first: ${LINE_ITEM_CAP}) {
      nodes { title variantTitle sku quantity originalUnitPriceSet ${MONEY} discountedTotalSet ${MONEY} }
      pageInfo { hasNextPage }
    }
    refunds(first: ${REFUND_CAP + 1}) { createdAt note totalRefundedSet ${MONEY} }
    fulfillments(first: ${FULFILLMENT_CAP + 1}) { createdAt status trackingInfo { company number url } }
  }
}`;

const CUSTOMER_QUERY = `query ShopifyCustomer($id: ID!) {
  shop { currencyCode }
  customer(id: $id) {
    legacyResourceId firstName lastName defaultEmailAddress { emailAddress } defaultPhoneNumber { phoneNumber }
    note tags state createdAt updatedAt taxExempt
    defaultAddress { ${ADDRESS} }
    addressesV2(first: ${ADDRESS_CAP}) { nodes { ${ADDRESS} } pageInfo { hasNextPage } }
  }
}`;

const PRODUCT_QUERY = `query ShopifyProduct($id: ID!) {
  shop { currencyCode }
  product(id: $id) {
    legacyResourceId title handle status vendor productType tags description
    createdAt updatedAt publishedAt onlineStoreUrl options { name values }
    variants(first: ${VARIANT_CAP}) {
      nodes { title sku price compareAtPrice barcode }
      pageInfo { hasNextPage }
    }
  }
}`;

/**
 * The fields Shopify withholds without Protected-customer-data level 2:
 * a refusal is tolerated only when its `path` runs through one of these and ends on a `null`.
 */
const PII_FIELDS: ReadonlySet<string> = new Set([
  "customer",
  "email",
  "phone",
  "firstName",
  "lastName",
  "billingAddress",
  "shippingAddress",
  "defaultEmailAddress",
  "defaultPhoneNumber",
  "defaultAddress",
  "addressesV2",
]);

/** Who the minted token reads for: the store, its app, and the scopes the app's version was granted. */
export interface ShopifyIdentity {
  /** `shop.id`, a GID — the Connection's `provider_account_id` [D4]. */
  readonly shopId: string;
  readonly shopName: string;
  readonly shopCurrency: string;
  readonly myshopifyDomain: string;
  /** `currentAppInstallation.app.id` — the principal the minted token acts as. */
  readonly appId: string;
  readonly scopes: readonly string[];
}

/** A 2xx this Source cannot read. Never evidence that an object is gone. */
export class ShopifyResponseUnreadable extends Error {
  constructor(operation: ShopifyOperation, why: string) {
    super(`Shopify answered ${operation} with a 2xx this Source cannot read: ${why}`);
    this.name = "ShopifyResponseUnreadable";
  }
}

/**
 * **A non-empty `errors[]`, from its first entry**: the `extensions.code` and, on `THROTTLED`, the
 * throttle status. The entry's `message` is never kept, so it cannot reach a log line or a `reason` [D25].
 */
export class ShopifyGraphqlError extends Error {
  readonly operation: ShopifyOperation;
  readonly code: string | undefined;
  readonly throttle: { readonly requested: number; readonly available: number; readonly restoreRate: number } | undefined;

  constructor(operation: ShopifyOperation, entry: unknown, cost: unknown) {
    const extensions = (entry as { extensions?: { code?: unknown } } | null)?.extensions;
    const code = typeof extensions?.code === "string" ? extensions.code : undefined;
    super(`Shopify answered ${operation} with the error ${code ?? "(no code)"}`);
    this.name = "ShopifyGraphqlError";
    this.operation = operation;
    this.code = code;
    this.throttle = throttleOf(cost);
  }
}

/** The wait that restores the missing points at the restore rate, or `undefined` when nothing is missing or nothing is known. */
export function throttleWaitMs(bucket: Bucket | undefined): number | undefined {
  if (bucket === undefined) return undefined;
  const wait = Math.ceil(((bucket.requested - bucket.available) / bucket.restoreRate) * 1000);
  return Number.isFinite(wait) && wait > 0 ? wait : undefined;
}

function throttleOf(cost: unknown): Bucket | undefined {
  const { requestedQueryCost, throttleStatus } = (cost ?? {}) as {
    requestedQueryCost?: unknown;
    throttleStatus?: { currentlyAvailable?: unknown; restoreRate?: unknown } | null;
  };
  const available = throttleStatus?.currentlyAvailable;
  const restoreRate = throttleStatus?.restoreRate;
  return typeof requestedQueryCost === "number" && typeof available === "number" && typeof restoreRate === "number"
    ? { requested: requestedQueryCost, available, restoreRate }
    : undefined;
}

/** A census row: the legacy id and the `updatedAt` the version is built from. */
export interface ShopifyListed {
  readonly legacyId: string;
  readonly updatedAt: string;
}

/** One object, with the store's currency the same query carried — no call of its own per object. */
export interface ShopifyRead<T> {
  readonly node: T;
  readonly shopCurrency: string;
}

type Json = Record<string, unknown>;

/**
 * **A store's bucket, as its last answer left it** — one per origin, for the life of the process, because
 * a pass is many calls on many `ShopifyApi`s and the bucket is the store's. Points come back at the
 * reported rate, so a stale entry only ever errs towards a wait that has already passed.
 * ponytail: one entry per Connection, never evicted; a cap if Connections ever number in the thousands.
 */
const BUCKETS = new Map<
  string,
  { available: number; restoreRate: number; maximum: number | undefined; at: number; requested: Map<string, number> }
>();

/** What a response's `extensions.cost` says: points asked for, points left, points restored a second. */
interface Bucket {
  readonly requested: number;
  readonly available: number;
  readonly restoreRate: number;
}

export class ShopifyApi {
  readonly #session: SourceSession;
  readonly #origin: string;

  constructor(session: SourceSession) {
    // The origin sealed with the client, validated at connect; the transport admits it and no other.
    if (session.origin === undefined) throw new Error("a Shopify session carries the origin sealed with its client");
    this.#session = session;
    this.#origin = session.origin;
  }

  get origin(): string {
    return this.#origin;
  }

  /** The store, its app and the granted scopes — the connect probe and every renewal's probe [D5, D14]. */
  async identity(): Promise<ShopifyIdentity> {
    const { data } = await this.#query(SHOPIFY_OPERATIONS.identity, IDENTITY_QUERY, {});
    const shop = data.shop as { id?: unknown; name?: unknown; currencyCode?: unknown; myshopifyDomain?: unknown } | null;
    const installation = data.currentAppInstallation as {
      app?: { id?: unknown } | null;
      accessScopes?: readonly ({ handle?: unknown } | null)[] | null;
    } | null;
    if (typeof shop?.id !== "string" || typeof shop.name !== "string" || typeof installation?.app?.id !== "string") {
      throw new ShopifyResponseUnreadable(SHOPIFY_OPERATIONS.identity, "no shop id, shop name or app id");
    }
    const scopes = (installation.accessScopes ?? [])
      .map((scope) => scope?.handle)
      .filter((handle): handle is string => typeof handle === "string");
    return {
      shopId: shop.id,
      shopName: shop.name,
      shopCurrency: typeof shop.currencyCode === "string" ? shop.currencyCode : "",
      myshopifyDomain: typeof shop.myshopifyDomain === "string" ? shop.myshopifyDomain : "",
      appId: installation.app.id,
      scopes,
    };
  }

  /**
   * How long to wait before `operation` can be paid for, from what this store's bucket held when it last
   * answered, restored at its own rate since — or 0 when nothing is known yet. The memory is the store's,
   * not this object's, so every call of a pass sees what the last one left [`BUCKETS`].
   */
  shortfallMs(operation: ShopifyOperation): number {
    const state = BUCKETS.get(this.#origin);
    const need = state?.requested.get(operation);
    if (state === undefined || need === undefined || !(state.restoreRate > 0)) return 0;
    const restored = state.available + ((Date.now() - state.at) / 1000) * state.restoreRate;
    const available = Math.min(state.maximum ?? Infinity, restored);
    return available >= need ? 0 : Math.ceil(((need - available) / state.restoreRate) * 1000);
  }

  /** Does Shopify give this app customer data of level 2 right now? One cheap call per census [D17]. */
  async piiVisible(): Promise<boolean> {
    const { piiWithheld } = await this.#query(SHOPIFY_OPERATIONS.pii, PII_QUERY, {});
    return !piiWithheld;
  }

  /** Up to {@link CENSUS_PAGE_SIZE} objects of `kind` whose legacy id is above `afterLegacyId`, ids ascending [D19]. */
  async censusPage(kind: ShopifyKind, afterLegacyId: string | undefined): Promise<readonly ShopifyListed[]> {
    const operation = CENSUS_OPERATION[kind];
    const variables = afterLegacyId === undefined ? {} : { query: `id:>${afterLegacyId}` };
    const { data } = await this.#query(operation, CENSUS_QUERIES[kind], variables);
    const nodes = (data[`${kind}s`] as { nodes?: unknown } | null)?.nodes;
    if (!Array.isArray(nodes)) throw new ShopifyResponseUnreadable(operation, `no ${kind}s page`);
    return nodes.map((node: Json | null) => ({ legacyId: String(node?.legacyResourceId), updatedAt: String(node?.updatedAt) }));
  }

  async order(legacyId: string): Promise<ShopifyRead<ShopifyOrder> | null> {
    return this.#object(SHOPIFY_OPERATIONS.order, ORDER_QUERY, "Order", "order", legacyId, projectOrder);
  }

  async customer(legacyId: string): Promise<ShopifyRead<ShopifyCustomer> | null> {
    return this.#object(SHOPIFY_OPERATIONS.customer, CUSTOMER_QUERY, "Customer", "customer", legacyId, projectCustomer);
  }

  async product(legacyId: string): Promise<ShopifyRead<ShopifyProduct> | null> {
    return this.#object(SHOPIFY_OPERATIONS.product, PRODUCT_QUERY, "Product", "product", legacyId, projectProduct);
  }

  async #object<T>(
    operation: ShopifyOperation,
    query: string,
    gidType: string,
    root: string,
    legacyId: string,
    project: (node: Json, operation: ShopifyOperation) => T,
  ): Promise<ShopifyRead<T> | null> {
    const { data } = await this.#query(operation, query, { id: `gid://shopify/${gidType}/${legacyId}` });
    const node = data[root];
    if (node === null) return null;
    if (typeof node !== "object" || node === undefined) throw new ShopifyResponseUnreadable(operation, `no ${root} and no null`);
    const currency = (data.shop as { currencyCode?: unknown } | null)?.currencyCode;
    if (typeof currency !== "string" || currency === "") throw new ShopifyResponseUnreadable(operation, "no shop currency");
    return { node: project(node as Json, operation), shopCurrency: currency };
  }

  /** Keeps the bucket a response reported, and what `operation` asked for, for the next call of this store. */
  #remember(operation: ShopifyOperation, cost: unknown): void {
    const bucket = throttleOf(cost);
    if (bucket === undefined) return;
    const maximum = ((cost as { throttleStatus?: { maximumAvailable?: unknown } }).throttleStatus ?? {}).maximumAvailable;
    const state = BUCKETS.get(this.#origin) ?? { available: 0, restoreRate: 0, maximum: undefined, at: 0, requested: new Map<string, number>() };
    state.requested.set(operation, bucket.requested);
    BUCKETS.set(this.#origin, {
      ...state,
      available: bucket.available,
      restoreRate: bucket.restoreRate,
      maximum: typeof maximum === "number" ? maximum : state.maximum,
      at: Date.now(),
    });
  }

  /**
   * One `POST`. `errors[]` is read first, with `data` or without [D18]: `THROTTLED` wins, then the first
   * entry that is not a tolerated PII refusal is thrown. `piiWithheld` says a refusal was tolerated.
   */
  async #query(
    operation: ShopifyOperation,
    query: string,
    variables: object,
  ): Promise<{ readonly data: Json; readonly piiWithheld: boolean }> {
    const response = await this.#session.http().send({
      method: "POST",
      url: `${this.#origin}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`,
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ query, variables, operationName: operation }),
    });
    let body: unknown;
    try {
      body = response.json();
    } catch {
      throw new ShopifyResponseUnreadable(operation, "the body is not JSON");
    }
    if (body === null || typeof body !== "object") throw new ShopifyResponseUnreadable(operation, "the body is not a JSON object");
    const { data, errors, extensions } = body as { data?: unknown; errors?: unknown; extensions?: { cost?: unknown } | null };
    if (errors !== undefined && errors !== null && !Array.isArray(errors)) {
      throw new ShopifyResponseUnreadable(operation, "`errors` is not a list");
    }
    const entries: readonly unknown[] = errors ?? [];
    const readable = data !== null && typeof data === "object" ? (data as Json) : undefined;
    const blocking = entries.find((entry) => codeOf(entry) === "THROTTLED") ?? entries.find((entry) => !isPiiRefusal(entry, readable));
    if (blocking !== undefined) {
      this.#remember(operation, extensions?.cost);
      throw new ShopifyGraphqlError(operation, blocking, extensions?.cost);
    }
    if (readable === undefined) throw new ShopifyResponseUnreadable(operation, "no `data` and no `errors`");
    this.#remember(operation, extensions?.cost);
    return { data: readable, piiWithheld: entries.length > 0 };
  }
}

function codeOf(entry: unknown): string | undefined {
  const code = (entry as { extensions?: { code?: unknown } } | null)?.extensions?.code;
  return typeof code === "string" ? code : undefined;
}

/**
 * `ACCESS_DENIED` on a PII field, below the root of the query [D18]. Shopify refuses by the leaf —
 * `path: [..., "defaultEmailAddress", "emailAddress"]` — and a `String!` leaf takes its nearest nullable
 * parent down with it, so the first `null` on the path may sit on the PII field or below it. The root
 * (`customer(id:)` itself) is the object, not a field: a `null` there is the object refused, and an
 * `ACCESS_DENIED` with no `null` on the path is not a refusal this Source can read round.
 */
function isPiiRefusal(entry: unknown, data: Json | undefined): boolean {
  const path = (entry as { path?: unknown } | null)?.path;
  if (codeOf(entry) !== "ACCESS_DENIED" || data === undefined || !Array.isArray(path) || path.length < 2) return false;
  let at: unknown = data;
  let firstNull = -1;
  for (let index = 0; index < path.length; index += 1) {
    if (at === null || typeof at !== "object") return false;
    at = (at as Json)[path[index] as string];
    if (at === null) {
      firstNull = index;
      break;
    }
  }
  if (firstNull < 1) return false;
  return path.slice(1, firstNull + 1).some((step) => typeof step === "string" && PII_FIELDS.has(step));
}

// ── Wire → the projections `raw.ts` freezes ──────────────────────────────────────────────────────

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
const strings = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

function required(operation: ShopifyOperation, node: Json, field: string): string {
  const value = node[field];
  if (typeof value !== "string") throw new ShopifyResponseUnreadable(operation, `no ${field}`);
  return value;
}

function money(bag: unknown): ShopifyMoney | null {
  const shop = (bag as { shopMoney?: { amount?: unknown; currencyCode?: unknown } } | null)?.shopMoney;
  return typeof shop?.amount === "string" && typeof shop.currencyCode === "string"
    ? { amount: shop.amount, currencyCode: shop.currencyCode }
    : null;
}

function address(value: unknown): ShopifyAddress | null {
  if (value === null || typeof value !== "object") return null;
  const node = value as Json;
  const found = {
    name: text(node.name),
    company: text(node.company),
    address1: text(node.address1),
    address2: text(node.address2),
    city: text(node.city),
    province: text(node.province),
    zip: text(node.zip),
    country: text(node.country),
    phone: text(node.phone),
  };
  return Object.values(found).every((field) => field === null) ? null : found;
}

function withoutEmpty<T>(list: ShopifyList<T | null>): ShopifyList<T> {
  return { items: list.items.filter((item): item is T => item !== null), truncated: list.truncated };
}

/** A connection with `pageInfo`: its nodes, and whether Shopify has more. */
function connection<T>(value: unknown, map: (node: Json) => T): ShopifyList<T> {
  const { nodes, pageInfo } = (value ?? {}) as { nodes?: unknown; pageInfo?: { hasNextPage?: unknown } | null };
  return {
    items: Array.isArray(nodes) ? nodes.filter((node): node is Json => node !== null && typeof node === "object").map(map) : [],
    truncated: pageInfo?.hasNextPage === true,
  };
}

/** A plain list asked for `cap + 1`: more than `cap` back means more exist. */
function capped<T>(value: unknown, cap: number, map: (node: Json) => T): ShopifyList<T> {
  const all = Array.isArray(value) ? value.filter((node): node is Json => node !== null && typeof node === "object") : [];
  return { items: all.slice(0, cap).map(map), truncated: all.length > cap };
}

function projectOrder(node: Json, operation: ShopifyOperation): ShopifyOrder {
  const createdAt = required(operation, node, "createdAt");
  return {
    name: required(operation, node, "name"),
    createdAt,
    processedAt: text(node.processedAt),
    updatedAt: required(operation, node, "updatedAt"),
    cancelledAt: text(node.cancelledAt),
    cancelReason: text(node.cancelReason),
    closedAt: text(node.closedAt),
    financialStatus: text(node.displayFinancialStatus),
    fulfillmentStatus: text(node.displayFulfillmentStatus),
    email: text(node.email),
    phone: text(node.phone),
    note: text(node.note),
    tags: strings(node.tags),
    customAttributes: Array.isArray(node.customAttributes)
      ? (node.customAttributes as Json[]).map((attribute) => ({ key: required(operation, attribute, "key"), value: text(attribute.value) }))
      : [],
    sourceName: text(node.sourceName),
    discountCodes: strings(node.discountCodes),
    total: money(node.totalPriceSet),
    subtotal: money(node.subtotalPriceSet),
    shipping: money(node.totalShippingPriceSet),
    tax: money(node.totalTaxSet),
    refunded: money(node.totalRefundedSet),
    customerLegacyId: text((node.customer as Json | null)?.legacyResourceId),
    billingAddress: address(node.billingAddress),
    shippingAddress: address(node.shippingAddress),
    lineItems: connection(node.lineItems, (item) => ({
      title: required(operation, item, "title"),
      variantTitle: text(item.variantTitle),
      sku: text(item.sku),
      quantity: typeof item.quantity === "number" ? item.quantity : 0,
      unitPrice: money(item.originalUnitPriceSet),
      lineTotal: money(item.discountedTotalSet),
    })),
    refunds: capped(node.refunds, REFUND_CAP, (refund) => ({
      createdAt: text(refund.createdAt) ?? createdAt,
      note: text(refund.note),
      total: money(refund.totalRefundedSet),
    })),
    fulfillments: capped(node.fulfillments, FULFILLMENT_CAP, (fulfillment) => ({
      createdAt: required(operation, fulfillment, "createdAt"),
      status: required(operation, fulfillment, "status"),
      tracking: Array.isArray(fulfillment.trackingInfo)
        ? (fulfillment.trackingInfo as Json[]).map((info) => ({ company: text(info.company), number: text(info.number), url: text(info.url) }))
        : [],
    })),
  };
}

function projectCustomer(node: Json, operation: ShopifyOperation): ShopifyCustomer {
  const email = text((node.defaultEmailAddress as Json | null)?.emailAddress);
  const phone = text((node.defaultPhoneNumber as Json | null)?.phoneNumber);
  // `Customer.displayName` is `String!`, so refusing it would take the whole customer with it; Shopify
  // documents it as the names, else the email, else the phone — the same, from fields that can be `null`.
  const names = [text(node.firstName), text(node.lastName)].filter((name) => name !== null && name !== "").join(" ");
  return {
    displayName: names || email || phone,
    email,
    phone,
    note: text(node.note),
    tags: strings(node.tags),
    state: text(node.state),
    createdAt: required(operation, node, "createdAt"),
    updatedAt: required(operation, node, "updatedAt"),
    taxExempt: node.taxExempt === true,
    defaultAddress: address(node.defaultAddress),
    addresses: withoutEmpty(connection(node.addressesV2, address)),
  };
}

function projectProduct(node: Json, operation: ShopifyOperation): ShopifyProduct {
  return {
    title: required(operation, node, "title"),
    handle: required(operation, node, "handle"),
    status: required(operation, node, "status"),
    vendor: text(node.vendor),
    productType: text(node.productType),
    tags: strings(node.tags),
    description: text(node.description),
    createdAt: required(operation, node, "createdAt"),
    updatedAt: required(operation, node, "updatedAt"),
    publishedAt: text(node.publishedAt),
    onlineStoreUrl: text(node.onlineStoreUrl),
    options: Array.isArray(node.options)
      ? (node.options as Json[]).map((option) => ({ name: required(operation, option, "name"), values: strings(option.values) }))
      : [],
    variants: connection(node.variants, (variant) => ({
      title: required(operation, variant, "title"),
      sku: text(variant.sku),
      price: text(variant.price),
      compareAtPrice: text(variant.compareAtPrice),
      barcode: text(variant.barcode),
    })),
  };
}
