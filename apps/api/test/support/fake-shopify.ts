import { type Server, type ServerResponse, createServer } from "node:http";
import type { Socket } from "node:net";
import { SHOPIFY_API_VERSION, SHOPIFY_OPERATIONS, type ShopifyOperation } from "../../src/modules/ingestion/sources/shopify/shopify-api.js";
import { listenOnEphemeralPort } from "./ephemeral-server.js";

/**
 * **A Shopify store, in memory, that answers the way Shopify documents it** — what the read path and the
 * connect path are exercised through with synthetic values.
 *
 * - **The token endpoint** `POST /admin/oauth/access_token`: `grant_type=client_credentials` with the
 *   seeded Client ID and secret mints `{access_token, scope, expires_in: 86399}`; anything else is
 *   `400 {error: "invalid_client"}`. {@link FakeShopify.rotateSecret} changes the secret and kills every
 *   token already minted: the API then answers `401`.
 * - **The Admin API** `POST /admin/api/2026-10/graphql.json`, routed on `operationName`, signed by
 *   `x-shopify-access-token`. Errors ride inside a `200`; every error `message` names
 *   {@link FAKE_SHOPIFY_LEAKED_EMAIL}, so a log or a `reason` that prints one fails a test.
 * - **The census** answers `id:>N` windows of at most 250, ids ascending, as Shopify's `sortKey: ID` does.
 * - **PII** {@link FakeShopify.withholdPii}: HTTP 200, the field `null`, an `ACCESS_DENIED` entry whose
 *   `path` names it (§5.3).
 *
 * It cannot prove: the real bucket, the real wording of any error, which edits move `updatedAt` (§17).
 */

export const FAKE_SHOPIFY_CLIENT_ID = "fake-client-id";
export const FAKE_SHOPIFY_CLIENT_SECRET = "fake-client-secret";
/** The email every error `message` carries — the one a log or a `reason` must never hold [D25]. */
export const FAKE_SHOPIFY_LEAKED_EMAIL = "merchant.owner@shop.example";

export const FAKE_SHOPIFY_SHOP = {
  id: "gid://shopify/Shop/6001",
  name: "Acme Goods",
  currencyCode: "USD",
  myshopifyDomain: "acme-goods.myshopify.com",
} as const;

const GRAPHQL_PATH = `/admin/api/${SHOPIFY_API_VERSION}/graphql.json`;
const TOKEN_PATH = "/admin/oauth/access_token";
const WINDOW = 250;
const FULL_SCOPES = ["read_orders", "read_customers", "read_products"];

export type FakeShopifyKind = "order" | "customer" | "product";
type Json = Record<string, unknown>;

export interface FakeShopifySeed {
  readonly shop?: Partial<typeof FAKE_SHOPIFY_SHOP>;
  /** What `currentAppInstallation.accessScopes` lists. Default: the three the Source reads. */
  readonly scopes?: readonly string[];
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly orders?: readonly Json[];
  readonly customers?: readonly Json[];
  readonly products?: readonly Json[];
  /**
   * A bucket by points, as Shopify's [§9]: a request is `THROTTLED` — with `extensions.cost`, no `data` —
   * when it asks for more than is left, and pays its actual cost when it is answered. `timeScale` runs the
   * clock that many times faster and reports the restore rate scaled with it, so a test waits milliseconds
   * for what a store waits seconds.
   */
  readonly bucket?: { readonly maximum: number; readonly restoreRate: number; readonly timeScale?: number };
}

export interface FakeShopifyRequest {
  readonly operation: ShopifyOperation | "token" | "unknown";
  readonly variables: Readonly<Record<string, unknown>>;
  readonly headers: Readonly<Record<string, string | undefined>>;
  /** The `x-shopify-access-token` the request carried, or the Client ID on a token request. */
  readonly credential: string | undefined;
  status: number;
}

export interface FakeShopifyAnswer {
  readonly status: number;
  readonly contentType?: string;
  readonly body: string;
}

export interface FakeShopify {
  /** `http://127.0.0.1:<port>` — the sealed origin of a Connection made against this fake. */
  readonly origin: string;
  readonly host: string;
  readonly requests: FakeShopifyRequest[];

  put(kind: FakeShopifyKind, node: Json): void;
  /** Merges `change` into the stored node; the node's `updatedAt` moves only if `change` says so. */
  update(kind: FakeShopifyKind, legacyId: string, change: Json): void;
  remove(kind: FakeShopifyKind, legacyId: string): void;

  /** New secret, and every token minted so far is dead — the API answers `401` to it. */
  rotateSecret(secret: string): void;
  /** Every token minted so far is dead; the secret still works — a 24-hour token that ran out. */
  expireTokens(): void;
  /** Level 2 PII is `null` with an `ACCESS_DENIED` entry; `false` gives it back. */
  withholdPii(on?: boolean): void;
  /** The next request to `operation` is answered with a `THROTTLED` error and `extensions.cost`, no `data`. */
  throttleNext(operation: ShopifyOperation): void;
  /** The next request to `operation` is answered with this HTTP status and an HTML body. */
  failNext(operation: ShopifyOperation, status: number, letThrough?: number): void;
  /** The next request to `operation` is answered with exactly this — after `letThrough` honest ones. */
  answerNext(operation: ShopifyOperation, answer: FakeShopifyAnswer, letThrough?: number): void;

  /** Every answer carries `extensions.cost` saying `available` points are left, as Shopify's do [§9]. `undefined` stops it. */
  reportCost(bucket: { readonly available: number; readonly restoreRate: number } | undefined): void;
  /** Forgets every answer queued by `failNext`, `throttleNext` and `answerNext`. */
  clearForced(): void;

  callsOf(operation: ShopifyOperation | "token"): number;
  /** The `query` variable of each census request of `kind`, in order — `undefined` for the first window. */
  censusWindows(kind: FakeShopifyKind): (string | undefined)[];
  reset(): void;
  close(): Promise<void>;
}

const CENSUS_OPERATION: Record<ShopifyOperation, FakeShopifyKind | undefined> = {
  [SHOPIFY_OPERATIONS.censusOrders]: "order",
  [SHOPIFY_OPERATIONS.censusCustomers]: "customer",
  [SHOPIFY_OPERATIONS.censusProducts]: "product",
  [SHOPIFY_OPERATIONS.identity]: undefined,
  [SHOPIFY_OPERATIONS.pii]: undefined,
  [SHOPIFY_OPERATIONS.order]: undefined,
  [SHOPIFY_OPERATIONS.customer]: undefined,
  [SHOPIFY_OPERATIONS.product]: undefined,
};

const OPERATIONS = new Set<string>(Object.values(SHOPIFY_OPERATIONS));

const ADDRESS_FIELDS = ["name", "company", "address1", "address2", "city", "province", "zip", "country", "phone"] as const;

/**
 * **What Shopify withholds without level 2, refused by the leaf** as the real one does: `ACCESS_DENIED`
 * with the `path` on the field, the value `null`; and where the leaf is `String!`
 * (`CustomerEmailAddress.emailAddress`) the `null` rises to its nullable parent, `path` still on the leaf.
 */
function withhold(kind: FakeShopifyKind, node: Json, errors: Json[]): void {
  const leaf = (at: Json, field: string, path: readonly (string | number)[]): void => {
    at[field] = null;
    errors.push(denied([...path, field]));
  };
  const address = (field: string, path: readonly (string | number)[]): void => {
    const value = node[field];
    if (value === null || typeof value !== "object") return;
    const copy = { ...(value as Json) };
    node[field] = copy;
    for (const part of ADDRESS_FIELDS) leaf(copy, part, [...path, field]);
  };
  if (kind === "order") {
    leaf(node, "email", [kind]);
    leaf(node, "phone", [kind]);
    address("billingAddress", [kind]);
    address("shippingAddress", [kind]);
  }
  if (kind === "customer") {
    leaf(node, "firstName", [kind]);
    leaf(node, "lastName", [kind]);
    for (const [field, inner] of [["defaultEmailAddress", "emailAddress"], ["defaultPhoneNumber", "phoneNumber"]] as const) {
      node[field] = null;
      errors.push(denied([kind, field, inner]));
    }
    address("defaultAddress", [kind]);
    const addresses = node.addressesV2 as { nodes?: Json[] } | undefined;
    if (addresses?.nodes !== undefined) {
      node.addressesV2 = {
        ...addresses,
        nodes: addresses.nodes.map((item, index) => {
          const copy = { ...item };
          for (const part of ADDRESS_FIELDS) leaf(copy, part, [kind, "addressesV2", "nodes", index]);
          return copy;
        }),
      };
    }
  }
}

const denied = (path: readonly (string | number)[]): Json => ({
  message: `This app is not approved to access the field for ${FAKE_SHOPIFY_LEAKED_EMAIL}`,
  path,
  extensions: { code: "ACCESS_DENIED" },
});

const json = (body: unknown, status = 200): FakeShopifyAnswer => ({
  status,
  contentType: "application/json",
  body: JSON.stringify(body),
});

export function throttledAnswer(requested = 252, available = 100, restoreRate = 50): FakeShopifyAnswer {
  return json({
    errors: [{ message: `Throttled for ${FAKE_SHOPIFY_LEAKED_EMAIL}`, extensions: { code: "THROTTLED" } }],
    extensions: {
      cost: {
        requestedQueryCost: requested,
        actualQueryCost: null,
        throttleStatus: { maximumAvailable: 1000, currentlyAvailable: available, restoreRate },
      },
    },
  });
}

export function graphqlErrorAnswer(code: string): FakeShopifyAnswer {
  return json({ errors: [{ message: `Refused for ${FAKE_SHOPIFY_LEAKED_EMAIL}`, extensions: { code } }] });
}

export async function startFakeShopify(seed: FakeShopifySeed = {}): Promise<FakeShopify> {
  const shop = { ...FAKE_SHOPIFY_SHOP, ...seed.shop };
  const store: Record<FakeShopifyKind, Map<string, Json>> = { order: new Map(), customer: new Map(), product: new Map() };
  const state = { clientId: seed.clientId ?? FAKE_SHOPIFY_CLIENT_ID, secret: seed.clientSecret ?? FAKE_SHOPIFY_CLIENT_SECRET };
  const live = new Set<string>();
  const forced = new Map<string, { answer: FakeShopifyAnswer; letThrough: number }[]>();
  const requests: FakeShopifyRequest[] = [];
  let withheld = false;
  let minted = 0;
  let reported: { readonly available: number; readonly restoreRate: number } | undefined;
  const pool = seed.bucket === undefined ? undefined : { ...seed.bucket, rate: seed.bucket.restoreRate * (seed.bucket.timeScale ?? 1), available: seed.bucket.maximum, at: Date.now() };

  const load = (): void => {
    for (const [kind, nodes] of [["order", seed.orders], ["customer", seed.customers], ["product", seed.products]] as const) {
      store[kind].clear();
      for (const node of nodes ?? []) store[kind].set(String(node.legacyResourceId), node);
    }
  };
  load();

  const queue = (operation: string, answer: FakeShopifyAnswer, letThrough = 0): void => {
    forced.set(operation, [...(forced.get(operation) ?? []), { answer, letThrough }]);
  };

  /** The head of the queue, once its honest requests have been let through. */
  const forcedFor = (operation: string): FakeShopifyAnswer | undefined => {
    const head = forced.get(operation)?.[0];
    if (head === undefined) return undefined;
    if (head.letThrough > 0) {
      head.letThrough -= 1;
      return undefined;
    }
    forced.get(operation)?.shift();
    return head.answer;
  };

  const census = (kind: FakeShopifyKind, variables: Readonly<Record<string, unknown>>): FakeShopifyAnswer => {
    const after = typeof variables.query === "string" ? /^id:>(\d+)$/.exec(variables.query)?.[1] : undefined;
    const nodes = [...store[kind].values()]
      .filter((node) => after === undefined || BigInt(String(node.legacyResourceId)) > BigInt(after))
      .sort((left, right) => (BigInt(String(left.legacyResourceId)) < BigInt(String(right.legacyResourceId)) ? -1 : 1))
      .slice(0, WINDOW)
      .map(({ legacyResourceId, updatedAt }) => ({ legacyResourceId, updatedAt }));
    return json({ data: { [`${kind}s`]: { nodes } } });
  };

  const one = (kind: FakeShopifyKind, variables: Readonly<Record<string, unknown>>): FakeShopifyAnswer => {
    const legacyId = /(\d+)$/.exec(String(variables.id))?.[1] ?? "";
    const stored = store[kind].get(legacyId);
    const node = stored === undefined ? null : { ...stored };
    const errors: Json[] = [];
    if (node !== null && withheld) withhold(kind, node, errors);
    const data = { shop: { currencyCode: shop.currencyCode }, [kind]: node };
    return json(errors.length === 0 ? { data } : { data, errors });
  };

  const pii = (): FakeShopifyAnswer => {
    const data = {
      orders: { nodes: [{ email: withheld ? null : "ada@buyer.example" }] },
      customers: { nodes: [{ defaultEmailAddress: withheld ? null : { emailAddress: "ada@buyer.example" } }] },
    };
    return json(
      withheld
        ? { data, errors: [denied(["orders", "nodes", 0, "email"]), denied(["customers", "nodes", 0, "defaultEmailAddress", "emailAddress"])] }
        : { data },
    );
  };

  const identity = (): FakeShopifyAnswer =>
    json({
      data: {
        shop,
        currentAppInstallation: {
          app: { id: "gid://shopify/App/9001" },
          accessScopes: (seed.scopes ?? FULL_SCOPES).map((handle) => ({ handle })),
        },
      },
    });

  const token = (form: URLSearchParams): FakeShopifyAnswer => {
    const valid =
      form.get("grant_type") === "client_credentials" && form.get("client_id") === state.clientId && form.get("client_secret") === state.secret;
    if (!valid) return json({ error: "invalid_client", error_description: "Client authentication failed" }, 400);
    minted += 1;
    const accessToken = `shpat_fake_${minted}`;
    live.add(accessToken);
    return json({ access_token: accessToken, scope: (seed.scopes ?? FULL_SCOPES).join(","), expires_in: 86399 });
  };

  /** What each operation asks for and what it pays [Shopify: connection = 2 + objects returned]. */
  const PRICE: Record<ShopifyOperation, { requested: number; actual: (answer: FakeShopifyAnswer) => number }> = {
    [SHOPIFY_OPERATIONS.censusOrders]: { requested: 252, actual: (answer) => 2 + nodesIn(answer) },
    [SHOPIFY_OPERATIONS.censusCustomers]: { requested: 252, actual: (answer) => 2 + nodesIn(answer) },
    [SHOPIFY_OPERATIONS.censusProducts]: { requested: 252, actual: (answer) => 2 + nodesIn(answer) },
    [SHOPIFY_OPERATIONS.order]: { requested: 774, actual: () => 30 },
    [SHOPIFY_OPERATIONS.customer]: { requested: 300, actual: () => 12 },
    [SHOPIFY_OPERATIONS.product]: { requested: 300, actual: () => 20 },
    [SHOPIFY_OPERATIONS.identity]: { requested: 2, actual: () => 2 },
    [SHOPIFY_OPERATIONS.pii]: { requested: 8, actual: () => 6 },
  };
  const nodesIn = (answer: FakeShopifyAnswer): number => {
    const data = (JSON.parse(answer.body) as { data?: Record<string, { nodes?: unknown[] }> }).data ?? {};
    return Object.values(data)[0]?.nodes?.length ?? 0;
  };
  const costOf = (requested: number, actual: number | null): Json => ({
    requestedQueryCost: requested,
    actualQueryCost: actual,
    throttleStatus: { maximumAvailable: pool!.maximum, currentlyAvailable: Math.floor(pool!.available), restoreRate: pool!.rate },
  });
  /** Refills the pool, and answers `THROTTLED` when `operation` asks for more than it holds. */
  const throttledByPool = (operation: ShopifyOperation): FakeShopifyAnswer | undefined => {
    if (pool === undefined) return undefined;
    const now = Date.now();
    pool.available = Math.min(pool.maximum, pool.available + ((now - pool.at) / 1000) * pool.rate);
    pool.at = now;
    const { requested } = PRICE[operation];
    if (requested <= pool.available) return undefined;
    return json({
      errors: [{ message: `Throttled for ${FAKE_SHOPIFY_LEAKED_EMAIL}`, extensions: { code: "THROTTLED" } }],
      extensions: { cost: costOf(requested, null) },
    });
  };
  /** The answer, paid for out of the pool and carrying the cost. */
  const paidFor = (operation: ShopifyOperation, answer: FakeShopifyAnswer): FakeShopifyAnswer => {
    if (pool === undefined || answer.status !== 200) return answer;
    const { requested, actual } = PRICE[operation];
    const paid = actual(answer);
    pool.available -= paid;
    return { ...answer, body: JSON.stringify({ ...(JSON.parse(answer.body) as Json), extensions: { cost: costOf(requested, paid) } }) };
  };

  /** A `200` GraphQL answer that carries no cost yet gets the reported bucket's. */
  const withCost = (answer: FakeShopifyAnswer): FakeShopifyAnswer => {
    if (reported === undefined || answer.status !== 200) return answer;
    let body: Json;
    try {
      body = JSON.parse(answer.body) as Json;
    } catch {
      return answer;
    }
    if (body.extensions !== undefined) return answer;
    const { available, restoreRate } = reported;
    const cost = { requestedQueryCost: 252, actualQueryCost: 10, throttleStatus: { maximumAvailable: 1000, currentlyAvailable: available, restoreRate } };
    return { ...answer, body: JSON.stringify({ ...body, extensions: { cost } }) };
  };

  const send = (response: ServerResponse, record: FakeShopifyRequest, answer: FakeShopifyAnswer): void => {
    if (record.operation !== "token" && record.operation !== "unknown") answer = withCost(answer);
    record.status = answer.status;
    response.writeHead(answer.status, answer.contentType === undefined ? {} : { "content-type": answer.contentType });
    response.end(answer.body);
  };

  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const headers = { "content-type": request.headers["content-type"], accept: request.headers.accept };

      if (request.method === "POST" && request.url === TOKEN_PATH) {
        const form = new URLSearchParams(raw);
        const record: FakeShopifyRequest = { operation: "token", variables: Object.fromEntries(form), headers, credential: form.get("client_id") ?? undefined, status: 0 };
        requests.push(record);
        send(response, record, forcedFor("token") ?? token(form));
        return;
      }

      let parsed: { variables?: unknown; operationName?: unknown } = {};
      try {
        parsed = JSON.parse(raw) as typeof parsed;
      } catch {
        parsed = {};
      }
      const name = typeof parsed.operationName === "string" && OPERATIONS.has(parsed.operationName) ? parsed.operationName : undefined;
      const credential = request.headers["x-shopify-access-token"];
      const record: FakeShopifyRequest = {
        operation: (name ?? "unknown") as FakeShopifyRequest["operation"],
        variables: (parsed.variables ?? {}) as Record<string, unknown>,
        headers,
        credential: typeof credential === "string" ? credential : undefined,
        status: 0,
      };
      requests.push(record);

      const force = name === undefined ? undefined : forcedFor(name);
      if (force !== undefined) return send(response, record, force);
      if (request.method !== "POST" || request.url !== GRAPHQL_PATH || name === undefined) {
        return send(response, record, { status: 404, contentType: "text/html", body: "<html>Not found</html>" });
      }
      if (record.credential === undefined || !live.has(record.credential)) {
        return send(response, record, { status: 401, contentType: "text/html", body: "<html>Unauthorized</html>" });
      }
      const operation = name as ShopifyOperation;
      const throttled = throttledByPool(operation);
      if (throttled !== undefined) return send(response, record, throttled);
      const kind = CENSUS_OPERATION[operation];
      const answer =
        kind !== undefined
          ? census(kind, record.variables)
          : name === SHOPIFY_OPERATIONS.identity
            ? identity()
            : name === SHOPIFY_OPERATIONS.pii
              ? pii()
              : one(name.replace("Shopify", "").toLowerCase() as FakeShopifyKind, record.variables);
      return send(response, record, paidFor(operation, answer));
    });
  });

  const sockets = new Set<Socket>();
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  const listener = await listenOnEphemeralPort(server, "fake-shopify");

  return {
    origin: listener.url,
    host: `127.0.0.1:${listener.port}`,
    requests,

    put: (kind, node) => void store[kind].set(String(node.legacyResourceId), node),
    update: (kind, legacyId, change) => {
      const node = store[kind].get(legacyId);
      if (node === undefined) throw new Error(`the fake Shopify has no ${kind} ${legacyId}`);
      store[kind].set(legacyId, { ...node, ...change });
    },
    remove: (kind, legacyId) => void store[kind].delete(legacyId),

    rotateSecret: (secret) => {
      state.secret = secret;
      live.clear();
    },
    expireTokens: () => live.clear(),
    withholdPii: (on = true) => {
      withheld = on;
    },
    throttleNext: (operation) => queue(operation, throttledAnswer()),
    failNext: (operation, status, letThrough) =>
      queue(operation, { status, contentType: "text/html", body: "<html>Unavailable</html>" }, letThrough),
    answerNext: (operation, answer, letThrough) => queue(operation, answer, letThrough),

    reportCost: (bucket) => {
      reported = bucket;
    },
    clearForced: () => forced.clear(),
    callsOf: (operation) => requests.filter((request) => request.operation === operation).length,
    censusWindows: (kind) =>
      requests
        .filter((request) => CENSUS_OPERATION[request.operation as ShopifyOperation] === kind)
        .map((request) => (typeof request.variables.query === "string" ? request.variables.query : undefined)),
    reset: () => {
      load();
      forced.clear();
      requests.length = 0;
      live.clear();
      withheld = false;
      reported = undefined;
      if (pool !== undefined) Object.assign(pool, { available: pool.maximum, at: Date.now() });
      state.clientId = seed.clientId ?? FAKE_SHOPIFY_CLIENT_ID;
      state.secret = seed.clientSecret ?? FAKE_SHOPIFY_CLIENT_SECRET;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        for (const socket of sockets) socket.destroy();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

/** A token minted over the token endpoint, as a connect or a renewal does it. */
export async function mintShopifyToken(
  origin: string,
  clientId = FAKE_SHOPIFY_CLIENT_ID,
  clientSecret = FAKE_SHOPIFY_CLIENT_SECRET,
): Promise<string> {
  const response = await fetch(`${origin}${TOKEN_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret }),
  });
  return ((await response.json()) as { access_token: string }).access_token;
}

// ── Seeds: wire nodes with every field the Source asks for ───────────────────────────────────────

const usd = (amount: string): Json => ({ shopMoney: { amount, currencyCode: "USD" } });

export const anAddress = (extra: Json = {}): Json => ({
  name: "Ada Buyer",
  company: null,
  address1: "1 Main Street",
  address2: null,
  city: "Springfield",
  province: "Illinois",
  zip: "62701",
  country: "United States",
  phone: null,
  ...extra,
});

/** An order as Shopify answers `ShopifyOrder`; `updatedAt` is the version, so a test moves it on purpose. */
export const anOrder = (legacyResourceId: string, extra: Json = {}): Json => ({
  legacyResourceId,
  name: `#${Number(legacyResourceId) - 4000}`,
  createdAt: "2026-10-05T10:00:00Z",
  processedAt: "2026-10-05T10:00:00Z",
  updatedAt: "2026-10-05T10:05:00Z",
  cancelledAt: null,
  cancelReason: null,
  closedAt: null,
  displayFinancialStatus: "PAID",
  displayFulfillmentStatus: "UNFULFILLED",
  email: "ada@buyer.example",
  phone: "+15550100",
  note: "Leave at the door",
  tags: ["gift"],
  customAttributes: [{ key: "wrap", value: "yes" }],
  sourceName: "web",
  discountCodes: ["WELCOME10"],
  totalPriceSet: usd("42.00"),
  subtotalPriceSet: usd("37.00"),
  totalShippingPriceSet: usd("5.00"),
  totalTaxSet: usd("0.00"),
  totalRefundedSet: usd("0.00"),
  customer: { legacyResourceId: "7001" },
  billingAddress: anAddress(),
  shippingAddress: anAddress(),
  lineItems: {
    nodes: [
      { title: "Linen shirt", variantTitle: "M / Blue", sku: "LS-M-BL", quantity: 1, originalUnitPriceSet: usd("37.00"), discountedTotalSet: usd("37.00") },
    ],
    pageInfo: { hasNextPage: false },
  },
  refunds: [],
  fulfillments: [],
  ...extra,
});

export const aCustomer = (legacyResourceId: string, extra: Json = {}): Json => ({
  legacyResourceId,
  firstName: "Ada",
  lastName: "Buyer",
  defaultEmailAddress: { emailAddress: "ada@buyer.example" },
  defaultPhoneNumber: { phoneNumber: "+15550100" },
  note: null,
  tags: ["vip"],
  state: "ENABLED",
  createdAt: "2026-09-01T08:00:00Z",
  updatedAt: "2026-10-01T08:00:00Z",
  taxExempt: false,
  defaultAddress: anAddress(),
  addressesV2: { nodes: [anAddress()], pageInfo: { hasNextPage: false } },
  ...extra,
});

export const aProduct = (legacyResourceId: string, extra: Json = {}): Json => ({
  legacyResourceId,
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
  variants: {
    nodes: [{ title: "M", sku: "LS-M", price: "37.00", compareAtPrice: null, barcode: null }],
    pageInfo: { hasNextPage: false },
  },
  ...extra,
});
