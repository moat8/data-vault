import type { SourceSession } from "../../source-session.js";
import type { HttpResponse } from "../../transport.js";

/**
 * **Every call this Source makes to Atlassian**, over `session.http()` and nothing else: no
 * retry (the runtime's), no budget (the transport's), no credential (the platform's). Confluence Cloud
 * REST v2 behind the OAuth gateway: `<origin>/ex/confluence/<cloudId>/wiki/api/v2/…`.
 *
 * Lists are cursor-paged; `_links.next` is a relative URL, so only its `cursor` is kept and the next
 * URL is built here — a foreign origin in a provider body is never followed. A body is never logged,
 * quoted or put in an error.
 */

export const CONFLUENCE_API_ORIGIN = "https://api.atlassian.com";
/** The v2 maximum for every list this Source walks. */
const CONFLUENCE_PAGE_SIZE = 250;

export const CONFLUENCE_PAGE_KIND = "page";
export const CONFLUENCE_BLOGPOST_KIND = "blogpost";
export type ConfluenceKind = typeof CONFLUENCE_PAGE_KIND | typeof CONFLUENCE_BLOGPOST_KIND;
const COLLECTION: Record<ConfluenceKind, string> = { page: "pages", blogpost: "blogposts" };

export interface ConfluenceSite {
  readonly cloudId: string;
  readonly name: string;
  /** `https://<name>.atlassian.net` — permalinks are built from it. */
  readonly url: string;
}

export interface ConfluenceSpace {
  readonly id: string;
  readonly key: string;
  readonly name: string;
}

/** A page or blog post as a listing names it: enough for the census version, no body. */
export interface ConfluenceListed {
  readonly id: string;
  readonly title: string;
  readonly parentId: string | null;
  readonly version: number;
}

/** One page or blog post, whole. `adf` is the body as Atlassian Document Format, parsed. */
export interface ConfluenceContent extends ConfluenceListed {
  readonly spaceId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Relative to `<site>/wiki`, as Confluence gives it; `null` when absent. */
  readonly webui: string | null;
  readonly adf: unknown;
}

export interface ConfluencePage<T> {
  readonly items: readonly T[];
  /** Items the listing named that this Source cannot address — skipped, and the walk marked incomplete. */
  readonly unusable: number;
  readonly cursor: string | undefined;
}

/** A body that is not JSON, or not the shape the call expects. */
export class ConfluenceResponseUnreadable extends Error {
  constructor(what: string) {
    super(`Confluence answered ${what} with a body this Source cannot read`);
    this.name = "ConfluenceResponseUnreadable";
  }
}

/** A timestamp that does not parse, or whose year is outside 0–9999 [native-source-plugin trap 4]. */
export class ConfluenceBadDate extends Error {
  constructor(field: string) {
    super(`a Confluence page carries an unusable date in ${field}`);
    this.name = "ConfluenceBadDate";
  }
}

export const NUMERIC_ID = /^\d{1,20}$/;

export class ConfluenceApi {
  readonly #session: SourceSession;
  readonly #origin: string;

  constructor(session: SourceSession, origin: string) {
    this.#session = session;
    this.#origin = origin;
  }

  /** Counts only, never the entries: what the last `sites()` was given, for a "no site" error. */
  siteTally = "";

  /**
   * The Confluence sites this grant reaches. `accessible-resources` may name one site per product, so
   * an entry is kept only when a scope names Confluence — granular (`read:page:confluence`) or classic
   * (`read:confluence-content.all`), whichever Atlassian lists — and a site only once.
   */
  async sites(): Promise<readonly ConfluenceSite[]> {
    const body = this.#json("the site list", await this.#get(`${this.#origin}/oauth/token/accessible-resources`));
    if (!Array.isArray(body)) throw new ConfluenceResponseUnreadable("the site list");
    const sites = new Map<string, ConfluenceSite>();
    let unnamed = 0;
    let unscoped = 0;
    for (const entry of body as readonly Record<string, unknown>[]) {
      const { id, name, url, scopes } = entry ?? {};
      const named = typeof id === "string" && typeof name === "string" && typeof url === "string";
      const scopeList = Array.isArray(scopes) ? scopes.filter((scope): scope is string => typeof scope === "string") : [];
      if (!named) unnamed += 1;
      if (scopeList.length === 0) unscoped += 1;
      if (named && scopeList.some((scope) => scope.includes("confluence")) && !sites.has(id)) {
        sites.set(id, { cloudId: id, name, url: url.replace(/\/+$/, "") });
      }
    }
    this.siteTally = `${body.length} listed, ${unnamed} without id, name or url, ${unscoped} with no scope`;
    return [...sites.values()];
  }

  async spacesPage(cloudId: string, cursor?: string): Promise<ConfluencePage<ConfluenceSpace>> {
    return this.#list("the space list", cloudId, "spaces", cursor, space);
  }

  /** One page of a space's current pages or blog posts, without bodies. */
  async contentPage(cloudId: string, spaceId: string, kind: ConfluenceKind, cursor?: string): Promise<ConfluencePage<ConfluenceListed>> {
    return this.#list(`the ${kind} list`, cloudId, `spaces/${encodeURIComponent(spaceId)}/${COLLECTION[kind]}`, cursor, listed);
  }

  async space(cloudId: string, spaceId: string): Promise<ConfluenceSpace> {
    const found = space(this.#object("a space", await this.#get(this.#url(cloudId, `spaces/${encodeURIComponent(spaceId)}`, {}))));
    if (found === undefined) throw new ConfluenceResponseUnreadable("a space");
    return found;
  }

  /** The whole page or blog post, its body as ADF. A `404` is the classifier's: the object is gone. */
  async content(cloudId: string, kind: ConfluenceKind, id: string): Promise<ConfluenceContent> {
    const body = this.#object(`a ${kind}`, await this.#get(this.#url(cloudId, `${COLLECTION[kind]}/${encodeURIComponent(id)}`, { "body-format": "atlas_doc_format" })));
    return content(body, kind);
  }

  /** The cheap call a refused object is re-checked with [native-source-plugin trap 2]. */
  async probe(cloudId: string): Promise<void> {
    await this.#get(this.#url(cloudId, "spaces", { limit: "1" }));
  }

  /** One page of a current-only list; the cursor is the one `_links.next` carried, or none at the end. */
  async #list<T>(what: string, cloudId: string, rest: string, cursor: string | undefined, parse: (value: Record<string, unknown>) => T | undefined): Promise<ConfluencePage<T>> {
    const query = { status: "current", limit: String(CONFLUENCE_PAGE_SIZE), ...(cursor === undefined ? {} : { cursor }) };
    const body = this.#object(what, await this.#get(this.#url(cloudId, rest, query)));
    if (!Array.isArray(body.results)) throw new ConfluenceResponseUnreadable(what);
    const next = (body._links as { next?: unknown } | null | undefined)?.next;
    if (next === undefined || next === null) return { ...partition(body.results, parse), cursor: undefined };
    const following = typeof next === "string" ? new URL(next, "https://next.invalid").searchParams.get("cursor") : null;
    if (following === null || following === "") throw new ConfluenceResponseUnreadable(what);
    return { ...partition(body.results, parse), cursor: following };
  }

  #url(cloudId: string, rest: string, query: Readonly<Record<string, string>>): string {
    const url = new URL(`${this.#origin}/ex/confluence/${encodeURIComponent(cloudId)}/wiki/api/v2/${rest}`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    return url.toString();
  }

  #get(url: string): Promise<HttpResponse> {
    return this.#session.http().send({ method: "GET", url, headers: { accept: "application/json" } });
  }

  #json(what: string, response: HttpResponse): unknown {
    try {
      return response.json();
    } catch {
      throw new ConfluenceResponseUnreadable(what);
    }
  }

  #object(what: string, response: HttpResponse): Record<string, unknown> {
    const body = this.#json(what, response);
    if (body === null || typeof body !== "object" || Array.isArray(body)) throw new ConfluenceResponseUnreadable(what);
    return body as Record<string, unknown>;
  }
}

function partition<T>(results: readonly unknown[], parse: (value: Record<string, unknown>) => T | undefined): { readonly items: readonly T[]; readonly unusable: number } {
  const items: T[] = [];
  let unusable = 0;
  for (const result of results) {
    const parsed = result !== null && typeof result === "object" ? parse(result as Record<string, unknown>) : undefined;
    if (parsed === undefined) unusable += 1;
    else items.push(parsed);
  }
  return { items, unusable };
}

function space(value: Record<string, unknown>): ConfluenceSpace | undefined {
  const { id, key, name } = value;
  return typeof id === "string" && NUMERIC_ID.test(id) && typeof key === "string" && key !== "" && typeof name === "string" ? { id, key, name } : undefined;
}

function listed(value: Record<string, unknown>): ConfluenceListed | undefined {
  const { id, title, parentId } = value;
  const version = (value.version as { number?: unknown } | null | undefined)?.number;
  if (typeof id !== "string" || !NUMERIC_ID.test(id) || typeof title !== "string" || !Number.isInteger(version)) return undefined;
  return { id, title, parentId: typeof parentId === "string" && parentId !== "" ? parentId : null, version: version as number };
}

/** Required parts are checked, never defaulted: an absent body is not an empty page [trap 14]. */
function content(value: Record<string, unknown>, kind: ConfluenceKind): ConfluenceContent {
  const head = listed(value);
  const { spaceId, createdAt } = value;
  const updatedAt = (value.version as { createdAt?: unknown } | null | undefined)?.createdAt;
  if (head === undefined || typeof spaceId !== "string" || !NUMERIC_ID.test(spaceId)) throw new ConfluenceResponseUnreadable(`a ${kind}`);
  if (typeof createdAt !== "string" || typeof updatedAt !== "string") throw new ConfluenceResponseUnreadable(`a ${kind}`);
  const raw = ((value.body as { atlas_doc_format?: { value?: unknown } } | null | undefined)?.atlas_doc_format)?.value;
  if (typeof raw !== "string") throw new ConfluenceResponseUnreadable(`a ${kind}'s body`);
  let adf: unknown;
  try {
    adf = JSON.parse(raw);
  } catch {
    throw new ConfluenceResponseUnreadable(`a ${kind}'s body`);
  }
  const webui = (value._links as { webui?: unknown } | null | undefined)?.webui;
  return {
    ...head,
    spaceId,
    createdAt: instant(createdAt, "createdAt"),
    updatedAt: instant(updatedAt, "version.createdAt"),
    webui: typeof webui === "string" && webui.startsWith("/") ? webui : null,
    adf,
  };
}

/** An ISO-8601 instant, normalised to UTC; a year outside 0–9999 would throw later in the Exporter. */
function instant(value: string, field: string): string {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new ConfluenceBadDate(field);
  const year = new Date(ms).getUTCFullYear();
  if (year < 0 || year > 9999) throw new ConfluenceBadDate(field);
  return new Date(ms).toISOString();
}
