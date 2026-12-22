import type { Entity } from "../../entity.js";
import { providerObjectId } from "../../provider-object-id.js";
import { ObjectReadFailure, SourceReadAborted } from "../../source-outcome.js";
import type { CensusEntry, CensusExtractor, ExtractorContext, ObjectRef } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { SHOPIFY_SOURCE_TYPE, type ShopifyConfig } from "./config.js";
import {
  ShopifyConnectionUnidentified,
  ShopifyObjectGone,
  ShopifyObjectRefused,
  ShopifyObjectUnaddressable,
} from "./errors.js";
import { SHOPIFY_KINDS, type ShopifyKind, parseShopifySourceObjectId, shopifyShopIdOf, shopifySourceObjectId } from "./ids.js";
import type { ShopifyRaw } from "./raw.js";
import {
  CENSUS_OPERATION,
  CENSUS_PAGE_SIZE,
  OBJECT_OPERATION,
  ShopifyApi,
  ShopifyGraphqlError,
  type ShopifyOperation,
  type ShopifyRead,
  throttleWaitMs,
} from "./shopify-api.js";

/**
 * **The Extractor: the census by id windows and the one-object fetch**. It never retries, never renews and never decides a Connection is broken. Census yields
 * `{ sourceObjectId, kind, version: "<updatedAt>|p<0|1>" }` for every order, customer and product, or
 * throws; `fetchObject` answers `Entity<ShopifyRaw>`.
 */

const ADMIN_SECTION: Record<ShopifyKind, string> = { order: "orders", customer: "customers", product: "products" };

/**
 * **A call that meets `THROTTLED` waits and asks again** — a census page, because the walk is one call and
 * buffered, so a throw would restart it from the first page, every time, for ever; an object, because a
 * throw there reaches the runtime as a pause and a new census. Before it asks, it waits for the points
 * the store's bucket is short of for *this* operation. The waits are bounded, so the requests stay finite
 * [D19]: past them the error goes up and the runtime pauses the lane.
 */
const MAX_THROTTLE_RETRIES = 5;
const MAX_THROTTLE_WAIT_MS = 30_000;
/** Shopify's own advice when a `THROTTLED` says nothing about the bucket. */
const DEFAULT_THROTTLE_WAIT_MS = 1_000;

/**
 * **One call at a time to a store's Admin API, wait and all.** The body pass runs four readers and the
 * transport lets one request through, but the wait for the bucket comes before the request: four readers
 * would all wait the same few milliseconds, then spend the same points one after another and throttle
 * each other for ever. Queued here, the next reader sees what the last one left in the bucket.
 * ponytail: one settled promise per origin, never evicted — as `BUCKETS` in `shopify-api.ts`.
 */
const LANES = new Map<string, Promise<unknown>>();

function inLane<T>(origin: string, run: () => Promise<T>): Promise<T> {
  const result = (LANES.get(origin) ?? Promise.resolve()).then(run, run);
  LANES.set(origin, result.catch(() => undefined));
  return result;
}

/** A date `toISOString` will not throw on and the path will print as four digits (trap 4). */
const isDate = (value: string): boolean => {
  const year = new Date(value).getUTCFullYear();
  return year >= 0 && year <= 9999;
};

class ShopifyReader {
  readonly #session: SourceSession;
  readonly #context: ExtractorContext<ShopifyConfig>;

  constructor(session: SourceSession, context: ExtractorContext<ShopifyConfig>) {
    this.#session = session;
    this.#context = context;
  }

  /**
   * **The census: every kind, by windows of ids** [D19]. `id:>N`, ascending, no cursor, so Shopify's
   * 25 000-object paging ceiling never applies. A boundary that did not move, a repeated or falling id,
   * an id or a date nobody can use: `markIncomplete`, so the walk deletes nothing; the first two also
   * end the kind, so the number of requests is finite. A page that fails is thrown — no census.
   */
  async census(): Promise<AsyncIterable<CensusEntry>> {
    const api = this.#api();
    // The epoch of what Shopify shows us: a change re-reads every object once [D17].
    const epoch = (await this.#call("probing the Shopify PII epoch", () => api.piiVisible())) ? "p1" : "p0";
    const entries: CensusEntry[] = [];

    for (const kind of SHOPIFY_KINDS) {
      let boundary: bigint | undefined;
      for (;;) {
        const page = await this.#censusPage(api, kind, boundary);
        let next = boundary;
        for (const listed of page) {
          const address = addressOf(kind, listed.legacyId);
          if (address !== undefined && next !== undefined && address.id <= next) {
            this.#session.markIncomplete(`the Shopify ${kind} census repeated or reordered an id — it cannot prove what is absent`);
            continue;
          }
          if (address === undefined || !isDate(listed.updatedAt)) {
            this.#session.markIncomplete(`the Shopify ${kind} census carried an object with no usable id or date — it cannot be addressed`);
            continue;
          }
          next = address.id;
          entries.push({ sourceObjectId: address.sourceObjectId, kind, version: `${listed.updatedAt}|${epoch}` });
        }
        if (page.length < CENSUS_PAGE_SIZE) break;
        if (next === boundary) {
          this.#session.markIncomplete(`the Shopify ${kind} census did not move past a full page — it stops here`);
          break;
        }
        boundary = next;
      }
    }
    return (async function* (): AsyncGenerator<CensusEntry, void> {
      yield* entries;
    })();
  }

  /** One window of a kind's census. */
  #censusPage(api: ShopifyApi, kind: ShopifyKind, boundary: bigint | undefined) {
    return this.#paced(api, CENSUS_OPERATION[kind], `walking the Shopify ${kind} census`, () => api.censusPage(kind, boundary?.toString()));
  }

  /** `call`, after the bucket's shortfall for `operation`, and again after every `THROTTLED` it is told to wait out. */
  #paced<T>(api: ShopifyApi, operation: ShopifyOperation, what: string, call: () => Promise<T>): Promise<T> {
    return inLane(api.origin, async () => {
      for (let retries = 0; ; retries += 1) {
        await this.#pause(api.shortfallMs(operation), `waiting for the Shopify bucket while ${what}`);
        try {
          return await this.#call(what, call);
        } catch (error) {
          if (!(error instanceof ShopifyGraphqlError) || error.code !== "THROTTLED" || retries >= MAX_THROTTLE_RETRIES) throw error;
          const wait = throttleWaitMs(error.throttle) ?? DEFAULT_THROTTLE_WAIT_MS;
          if (wait > MAX_THROTTLE_WAIT_MS) throw error;
          await this.#pause(wait, `waiting out THROTTLED while ${what}`);
        }
      }
    });
  }

  /** A pause that a cancelled read cuts short — and then stops. */
  async #pause(ms: number, what: string): Promise<void> {
    if (ms <= 0) return;
    const { signal } = this.#session;
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    });
    this.#stopIfCancelled(what);
  }

  /**
   * **One object, by its address.** Everything thrown inside is wrapped in `ObjectReadFailure`; a
   * missing identity and a cancelled read are not about one object and stay unwrapped.
   */
  async one(ref: ObjectRef): Promise<Entity<ShopifyRaw>> {
    const api = this.#api();
    const { connectionName, shopId } = this.#requireIdentity();
    try {
      const parsed = parseShopifySourceObjectId(ref.sourceObjectId);
      if (parsed === undefined) throw new ShopifyObjectGone(ref.sourceObjectId);
      const { kind, legacyId } = parsed;

      // A member call, so `api` stays `this`; the cast is the three reads' common shape.
      const reads = api as Record<ShopifyKind, (id: string) => Promise<ShopifyRead<ShopifyRaw["node"]> | null>>;
      const read = await this.#paced(api, OBJECT_OPERATION[kind], `reading the Shopify object ${ref.sourceObjectId}`, () => reads[kind](legacyId));
      if (read === null) throw new ShopifyObjectGone(ref.sourceObjectId);
      const { node, shopCurrency } = read;
      if (!isDate(node.createdAt) || !isDate(node.updatedAt)) {
        throw new ShopifyObjectUnaddressable(`${ref.sourceObjectId} has no usable date`);
      }

      const base = {
        connectionName,
        shopId,
        legacyId,
        shopCurrency,
        adminUrl: `https://admin.shopify.com/store/${storeHandle(api.origin)}/${ADMIN_SECTION[kind]}/${legacyId}`,
      };
      // The union is discriminated by `kind`, which TypeScript cannot follow through `api[kind]`.
      const raw = { ...base, kind, node } as ShopifyRaw;
      return {
        stableId: providerObjectId(ref.sourceObjectId),
        sourceType: SHOPIFY_SOURCE_TYPE,
        title: titleOf(raw),
        kind,
        contentAt: new Date(node.updatedAt),
        breadcrumbs: [],
        sourceUrl: base.adminUrl,
        body: undefined,
        raw,
      };
    } catch (error) {
      if (error instanceof SourceReadAborted) throw error;
      throw new ObjectReadFailure(await this.#provenOurs(api, error, ref.sourceObjectId), `the Shopify object ${ref.sourceObjectId}`);
    }
  }

  /**
   * **An `ACCESS_DENIED` on one object is proved to be that object's before it stands** (traps 1, 2): the
   * same token is asked something cheap. It answers — Shopify refused this object to this app, and the
   * object is skipped. It does not — that error is thrown instead, so a dead token is still
   * `credentialStale` and a frozen store still `fatal`. Every other error is left as it is: a code or a
   * status no classifier knows is the query's or the platform's, the same for every object of the kind, and
   * stays `fatal` rather than become a quiet skip of each.
   */
  async #provenOurs(api: ShopifyApi, error: unknown, sourceObjectId: string): Promise<unknown> {
    if (!(error instanceof ShopifyGraphqlError) || error.code !== "ACCESS_DENIED") return error;
    try {
      await this.#call("re-checking the Shopify store after a refused object", () => api.identity());
    } catch (second) {
      if (second instanceof SourceReadAborted) throw second;
      return second;
    }
    return new ShopifyObjectRefused(sourceObjectId, error.code);
  }

  #api(): ShopifyApi {
    if (this.#session.origin === undefined) throw new ShopifyConnectionUnidentified(this.#context.connectionId, "origin");
    return new ShopifyApi(this.#session);
  }

  /** The folder name and the store id, or a read that fails before any call. */
  #requireIdentity(): { readonly connectionName: string; readonly shopId: string } {
    const { connectionId, pathName, providerAccountId } = this.#context;
    if (pathName === null || pathName === "") throw new ShopifyConnectionUnidentified(connectionId, "path name");
    const shopId = shopifyShopIdOf(providerAccountId);
    if (shopId === undefined) throw new ShopifyConnectionUnidentified(connectionId, "store id");
    return { connectionName: pathName, shopId };
  }

  /** One provider call inside a read that may be cancelled. */
  async #call<T>(what: string, call: () => Promise<T>): Promise<T> {
    this.#stopIfCancelled(what);
    try {
      return await call();
    } catch (error) {
      this.#stopIfCancelled(what);
      throw error;
    }
  }

  #stopIfCancelled(what: string): void {
    if (this.#session.signal.aborted) {
      throw new SourceReadAborted({ kind: "fatal", reason: `the read was cancelled while ${what}` });
    }
  }
}

/** The source object id and the numeric id to order by, or `undefined` for an id nobody can address. */
function addressOf(kind: ShopifyKind, legacyId: string): { readonly sourceObjectId: string; readonly id: bigint } | undefined {
  try {
    return { sourceObjectId: shopifySourceObjectId(kind, legacyId), id: BigInt(legacyId) };
  } catch {
    return undefined;
  }
}

/** `acme` for `https://acme.myshopify.com`; the host itself for anything else. */
function storeHandle(origin: string): string {
  return new URL(origin).hostname.replace(/\.myshopify\.com$/, "");
}

function titleOf(raw: ShopifyRaw): string {
  switch (raw.kind) {
    case "order":
      return `Order ${raw.node.name}`;
    case "customer":
      return raw.node.displayName ?? "Customer";
    case "product":
      return raw.node.title;
  }
}

export function shopifyExtractor(): CensusExtractor<ShopifyConfig, ShopifyRaw> {
  return {
    census: (session, context) => new ShopifyReader(session, context).census(),
    fetchObject: (session, context, ref) => new ShopifyReader(session, context).one(ref),
  };
}
