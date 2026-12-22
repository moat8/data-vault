import type { SourceSession } from "../../source-session.js";

export interface MetabaseCollection {
  readonly id: number;
  readonly name: string;
  readonly location?: string;
  readonly parent_id?: number | null;
}

export interface MetabaseItem {
  readonly id: number;
  readonly name: string;
  readonly model: string;
  readonly collection_id?: number | null;
  readonly archived?: boolean;
}

export interface MetabaseCard {
  readonly id: number;
  readonly name: string;
  readonly description?: string | null;
  readonly collection_id?: number | null;
  readonly display?: string;
  readonly dataset_query?: unknown;
  readonly parameters?: readonly unknown[];
  readonly updated_at?: string;
  readonly archived?: boolean;
}

export interface MetabaseDashboard {
  readonly id: number;
  readonly name: string;
  readonly description?: string | null;
  readonly collection_id?: number | null;
  readonly dashcards?: readonly unknown[];
  readonly tabs?: readonly unknown[];
  readonly parameters?: readonly unknown[];
  readonly updated_at?: string;
  readonly archived?: boolean;
}

/** A listing failed before the corpus was known; it must never be treated as one skipped object. */
export class MetabaseListingFailure extends Error {
  constructor(cause: unknown) {
    super("Metabase did not provide a complete collection listing", { cause });
    this.name = "MetabaseListingFailure";
  }
}

export class MetabaseResponseInvalid extends Error {
  constructor(what: string) {
    super(`Metabase returned an invalid ${what} response`);
    this.name = "MetabaseResponseInvalid";
  }
}

/** A read addressed an object that is gone, archived, or never was one of ours. */
export class MetabaseObjectGone extends Error {
  constructor() {
    super("the Metabase object no longer exists at this address");
    this.name = "MetabaseObjectGone";
  }
}

const PAGE_SIZE = 100;

/** A heavy question runs synchronously before the first byte; the 32 MiB cap is the transport's. */
const CSV_TIMEOUT_MS = 120_000;

/** The provider-specific HTTP adapter. It never holds a key or owns a socket. */
export class MetabaseApi {
  readonly #session: SourceSession;
  readonly #origin: string;

  constructor(session: SourceSession) {
    // The origin sealed with the key, validated at connect; the transport admits it and no other.
    if (session.origin === undefined) throw new Error("a Metabase session carries the origin sealed with its key");
    this.#session = session;
    this.#origin = session.origin;
  }

  get origin(): string {
    return this.#origin;
  }

  async collections(): Promise<readonly MetabaseCollection[]> {
    try {
      const response = await this.#json("/api/collection");
      if (!Array.isArray(response)) throw new MetabaseResponseInvalid("collections");
      // Metabase includes the root as a pseudo-collection with id "root". It is
      // enumerated separately via /api/collection/root/items, not a numeric parent.
      return response
        .filter((value) => objectOf(value, "collection").id !== "root")
        .map((value) => collectionOf(value));
    } catch (error) {
      throw new MetabaseListingFailure(error);
    }
  }

  /** Paged by `limit`/`offset` to `total`; `show_dashboard_questions` lists the questions saved inside a dashboard. */
  async items(collectionId: number | "root"): Promise<readonly MetabaseItem[]> {
    const items: MetabaseItem[] = [];
    try {
      for (let offset = 0; ; ) {
        const url = new URL(`${this.#origin}/api/collection/${collectionId}/items`);
        url.searchParams.set("limit", String(PAGE_SIZE));
        url.searchParams.set("offset", String(offset));
        for (const model of ["card", "dashboard"]) url.searchParams.append("models", model);
        url.searchParams.set("show_dashboard_questions", "true");
        const envelope = objectOf(await this.#json(url.href), "collection items");
        const { data: page, total, limit } = envelope;
        if (!Array.isArray(page) || !(typeof total === "number" || total == null)) {
          throw new MetabaseResponseInvalid("collection items");
        }
        items.push(...page.map((value) => itemOf(value)).filter((item) => !item.archived));
        offset += page.length;
        if (typeof total === "number") {
          if (offset >= total) return items;
          // A counted walk that runs dry short of its total must never look complete: it would retire files.
          if (page.length === 0) throw new MetabaseResponseInvalid("collection items");
        } else {
          // Metabase v0.63 answers an empty collection (seen on root) with `total: null`. Without a total,
          // a page shorter than the page size it answered with — else the one asked for — is the last one.
          const pageSize = typeof limit === "number" && limit > 0 ? limit : PAGE_SIZE;
          if (page.length < pageSize) return items;
        }
      }
    } catch (error) {
      throw new MetabaseListingFailure(error);
    }
  }

  async card(id: number): Promise<MetabaseCard> {
    const card = objectOf(await this.#json(`/api/card/${id}`), "card");
    return { ...card, id: numericId(card.id), name: nameOf(card.name) } as MetabaseCard;
  }

  async dashboard(id: number): Promise<MetabaseDashboard> {
    const dashboard = objectOf(await this.#json(`/api/dashboard/${id}`), "dashboard");
    return { ...dashboard, id: numericId(dashboard.id), name: nameOf(dashboard.name) } as MetabaseDashboard;
  }

  async cardCsv(id: number): Promise<Uint8Array> {
    const body = new URLSearchParams({ parameters: "[]", format_rows: "false", pivot_results: "false" });
    const response = await this.#session.http().send({
      method: "POST",
      url: `${this.#origin}/api/card/${id}/query/csv`,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      timeoutMs: CSV_TIMEOUT_MS,
    });
    const contentType = response.headers["content-type"] ?? "";
    // Metabase sets `text/csv` on every successful export [its `streaming/csv.clj`, v0.46 to master].
    if (!contentType.toLowerCase().includes("csv")) {
      throw new MetabaseResponseInvalid("CSV export");
    }
    return response.body;
  }

  async #json(pathOrUrl: string): Promise<unknown> {
    const url = new URL(pathOrUrl, this.#origin).href;
    const response = await this.#session.http().send({ method: "GET", url });
    try {
      return response.json();
    } catch {
      throw new MetabaseResponseInvalid("JSON");
    }
  }

  /** The key's own Metabase user: one per key, kept by *Regenerate*. Only `id` is identity. */
  async currentUserId(): Promise<number> {
    return numericId(objectOf(await this.#json("/api/user/current"), "current user").id);
  }
}

function objectOf(value: unknown, what: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new MetabaseResponseInvalid(what);
  return value as Record<string, unknown>;
}

function numericId(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new MetabaseResponseInvalid("id");
  return value;
}

function nameOf(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new MetabaseResponseInvalid("name");
  return value;
}

function collectionOf(value: unknown): MetabaseCollection {
  const data = objectOf(value, "collection");
  return { ...data, id: numericId(data.id), name: nameOf(data.name) } as MetabaseCollection;
}

function itemOf(value: unknown): MetabaseItem {
  const data = objectOf(value, "collection item");
  if (typeof data.model !== "string") throw new MetabaseResponseInvalid("collection item model");
  return { ...data, id: numericId(data.id), name: nameOf(data.name), model: data.model } as MetabaseItem;
}
