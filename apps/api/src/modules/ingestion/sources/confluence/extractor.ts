import { Logger } from "@nestjs/common";
import type { Entity } from "../../entity.js";
import { providerObjectId } from "../../provider-object-id.js";
import { ObjectReadFailure, SourceReadAborted } from "../../source-outcome.js";
import type { CensusEntry, CensusExtractor, ExtractorContext, ObjectRef } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { HttpResponseError } from "../../transport.js";
import { jiraRetryAfterMs } from "../jira/errors.js";
import { CONFLUENCE_SOURCE_TYPE, type ConfluenceConfig } from "./config.js";
import {
  CONFLUENCE_BLOGPOST_KIND,
  CONFLUENCE_PAGE_KIND,
  ConfluenceApi,
  ConfluenceResponseUnreadable,
  type ConfluenceKind,
  type ConfluencePage,
  type ConfluenceSite,
  type ConfluenceSpace,
} from "./confluence-api.js";
import { ConfluenceReadRefused } from "./errors.js";
import {
  ConfluenceObjectUnaddressable,
  type ConfluenceRaw,
  confluenceObjectId,
  confluenceTitle,
  confluenceUrl,
  confluenceVersion,
  parseConfluenceObjectId,
} from "./normalizer.js";

/**
 * **The Extractor: the census and the one-object fetch**  — Jira's, without what Jira's
 * search index forces on it: Confluence's lists are walked per space with a cursor, so there is no
 * re-check of stored ids.
 *
 * `census` never answers a refusal with an empty iterator: every guard throws, and a census that threw
 * deletes nothing. A `429` inside it is waited out in place [native-source-plugin trap 11].
 * `fetchObject` wraps whatever one object does in `ObjectReadFailure`; the site lookup, a Connection
 * with no folder and a cancelled read are not about one object and stay unwrapped [trap 2].
 */

const logger = new Logger("ConfluenceExtractor");

const KINDS: readonly ConfluenceKind[] = [CONFLUENCE_PAGE_KIND, CONFLUENCE_BLOGPOST_KIND];
/** A `429` in the census: wait `Retry-After` (30 s if it says nothing, 5 min at most), five times a page. */
const DEFAULT_THROTTLE_WAIT_MS = 30_000;
const MAX_THROTTLE_WAIT_MS = 300_000;
const MAX_THROTTLE_WAITS = 5;

interface Picked {
  readonly whole: ReadonlySet<string>;
  readonly spaces: ReadonlyMap<string, ReadonlySet<string>>;
}

function pickOf(selection: readonly string[]): Picked {
  const whole = new Set<string>();
  const spaces = new Map<string, Set<string>>();
  for (const entry of selection) {
    const [cloudId = "", spaceId] = entry.split("/");
    if (spaceId === undefined) whole.add(cloudId);
    else spaces.set(cloudId, (spaces.get(cloudId) ?? new Set()).add(spaceId));
  }
  return { whole, spaces };
}

const isKind = (kind: string): kind is ConfluenceKind => (KINDS as readonly string[]).includes(kind);

/** One read pass: the census's sites and spaces serve that pass's fetches, and leave with the session. */
class ConfluenceRead {
  readonly #session: SourceSession;
  readonly #api: ConfluenceApi;
  readonly #pick: Picked;
  /** The grant's sites: the census's list, else asked once by the first fetch. */
  #sites: Promise<readonly ConfluenceSite[]> | undefined;
  /** By `<cloudId>|<spaceId>`: the census's spaces, and any a fetch had to ask for. */
  readonly #spaces = new Map<string, ConfluenceSpace>();

  constructor(session: SourceSession, context: ExtractorContext<ConfluenceConfig>, origin: string) {
    this.#session = session;
    this.#api = new ConfluenceApi(session, origin);
    this.#pick = pickOf(context.config.selection);
  }

  // ── The census ─────────────────────────────────────────────────────────────────────────────────

  async census(): Promise<AsyncIterable<CensusEntry>> {
    const granted = await this.#waiting(() => this.#api.sites());
    // A grant that lost every site is a reconnect, not an instruction to empty the Connection.
    if (granted.length === 0) throw new ConfluenceReadRefused(`Atlassian lists no Confluence site for this grant (${this.#api.siteTally}) — reconnect Confluence`);
    this.#sites = Promise.resolve(granted);

    const entries = new Map<string, CensusEntry>();
    for (const site of this.#sitesOfThePass(granted)) {
      const spaces = await this.#walk("space", (cursor) => this.#api.spacesPage(site.cloudId, cursor));
      if (spaces.length === 0) this.#session.markIncomplete("Confluence listed no space on a site — this pass deletes nothing");
      for (const space of this.#spacesOfThePass(site, spaces)) {
        this.#spaces.set(`${site.cloudId}|${space.id}`, space);
        for (const kind of KINDS) {
          const items = await this.#walk(kind, (cursor) => this.#api.contentPage(site.cloudId, space.id, kind, cursor));
          for (const item of items) {
            const sourceObjectId = confluenceObjectId(site.cloudId, item.id);
            entries.set(`${kind}:${sourceObjectId}`, { sourceObjectId, kind, version: confluenceVersion(item, space, site) });
          }
        }
      }
    }
    if (entries.size === 0) this.#session.markIncomplete("Confluence listed no page or blog post — an empty answer must not delete anything");
    return (async function* (): AsyncGenerator<CensusEntry, void> {
      yield* entries.values();
    })();
  }

  /** The grant's sites, narrowed to the pick; a picked site the grant no longer names fails the read. */
  #sitesOfThePass(granted: readonly ConfluenceSite[]): readonly ConfluenceSite[] {
    const picked = new Set([...this.#pick.whole, ...this.#pick.spaces.keys()]);
    if (picked.size === 0) return granted;
    const reachable = new Set(granted.map((site) => site.cloudId));
    if ([...picked].some((cloudId) => !reachable.has(cloudId))) {
      throw new ConfluenceReadRefused("a Confluence site you picked is no longer reachable with this grant — reconnect Confluence or change what you picked");
    }
    return granted.filter((site) => picked.has(site.cloudId));
  }

  /** A site's spaces the pick keeps; a picked space that is gone or archived is logged and leaves. */
  #spacesOfThePass(site: ConfluenceSite, spaces: readonly ConfluenceSpace[]): readonly ConfluenceSpace[] {
    const wanted = this.#pick.whole.has(site.cloudId) ? undefined : this.#pick.spaces.get(site.cloudId);
    if (wanted === undefined) return spaces;
    const present = new Set(spaces.map((space) => space.id));
    for (const spaceId of wanted) {
      if (!present.has(spaceId)) logger.warn(`connection ${this.#session.connectionId}: a picked Confluence space is gone or archived; its pages leave`);
    }
    return spaces.filter((space) => wanted.has(space.id));
  }

  /** Every page of one list. A repeated cursor can prove nothing absent, so it fails the census. */
  async #walk<T>(what: string, page: (cursor: string | undefined) => Promise<ConfluencePage<T>>): Promise<readonly T[]> {
    const items: T[] = [];
    const used = new Set<string>();
    for (let cursor: string | undefined; ; ) {
      const read = await this.#waiting(() => page(cursor));
      items.push(...read.items);
      if (read.unusable > 0) this.#session.markIncomplete(`Confluence listed a ${what} with no usable id, title or version — it is left out`);
      if (read.cursor === undefined) return items;
      if (used.has(read.cursor)) throw new ConfluenceReadRefused(`a Confluence ${what} list repeated its cursor — it cannot prove what is absent`);
      used.add(read.cursor);
      cursor = read.cursor;
    }
  }

  // ── One object ─────────────────────────────────────────────────────────────────────────────────

  async one(ref: ObjectRef, context: ExtractorContext<ConfluenceConfig>): Promise<Entity<ConfluenceRaw>> {
    const { pathName, providerAccountId, connectionId } = context;
    // A made-up path segment costs a person's folder layout permanently; a refused read costs a pulse.
    if (pathName === null || pathName === "") throw new ConfluenceReadRefused(`connection ${connectionId} has no folder name`);
    if (providerAccountId === undefined || providerAccountId === "") throw new ConfluenceReadRefused(`connection ${connectionId} has no provider account`);
    const subject = `the Confluence ${ref.kind} ${ref.sourceObjectId}`;
    const address = parseConfluenceObjectId(ref.sourceObjectId);
    const kind = ref.kind;
    if (address === undefined || !isKind(kind)) throw new ObjectReadFailure(new ConfluenceObjectUnaddressable(`${ref.kind} ${ref.sourceObjectId}`), subject);
    // The grant's site list is not this object's: wrapped, its 403 or 5xx would become one skip per object.
    const site = await this.#site(address.cloudId);
    try {
      const content = await this.#proven(site.cloudId, () => this.#api.content(site.cloudId, kind, address.id));
      if (content.id !== address.id) throw new ConfluenceResponseUnreadable(`a ${kind}`);
      const space = await this.#space(site, content.spaceId);
      const raw: ConfluenceRaw = { account: providerAccountId, connectionName: pathName, site, space, kind, content };
      return {
        stableId: providerObjectId(ref.sourceObjectId),
        sourceType: CONFLUENCE_SOURCE_TYPE,
        title: confluenceTitle(content),
        kind,
        contentAt: new Date(content.updatedAt),
        breadcrumbs: [],
        sourceUrl: confluenceUrl(raw),
        body: undefined,
        raw,
      };
    } catch (error) {
      if (error instanceof SourceReadAborted) throw error;
      throw new ObjectReadFailure(error, subject);
    }
  }

  /**
   * **A `403` on one object is proved to be that object's** [trap 2]: a one-space listing on the site.
   * It answers — the `403` stands (`forbidden`, skip). It does not — that error is thrown instead, so a
   * dead token is still `credentialStale`; a `403` on the listing itself is the site's, and `fatal`.
   */
  async #proven<T>(cloudId: string, call: () => Promise<T>): Promise<T> {
    try {
      return await this.#cancellable(call);
    } catch (first) {
      if (!(first instanceof HttpResponseError) || first.response.status !== 403) throw first;
      try {
        await this.#cancellable(() => this.#api.probe(cloudId));
      } catch (second) {
        if (second instanceof HttpResponseError && second.response.status === 403) {
          throw new ConfluenceReadRefused("Confluence refuses this grant on the site (403 on the space list)");
        }
        throw second;
      }
      throw first;
    }
  }

  /** The site named by a ref, from this pass's site list. */
  async #site(cloudId: string): Promise<ConfluenceSite> {
    this.#sites ??= this.#grantedSites();
    const site = (await this.#sites).find((one) => one.cloudId === cloudId);
    // Read-wide on purpose: a site that vanished mid-pass deletes nothing; the next census decides.
    if (site === undefined) throw new ConfluenceReadRefused(`the Confluence site ${cloudId} is no longer reachable with this grant`);
    return site;
  }

  /** `accessible-resources` for a fetch with no census before it; a failed ask is asked again. */
  async #grantedSites(): Promise<readonly ConfluenceSite[]> {
    try {
      return await this.#cancellable(() => this.#api.sites());
    } catch (error) {
      this.#sites = undefined;
      // `forbidden` skips one object in the runtime; a grant refused outright is the read's.
      if (error instanceof HttpResponseError && error.response.status === 403) throw new ConfluenceReadRefused("Confluence refuses this grant (403 on accessible-resources)");
      throw error;
    }
  }

  /** The space a page is in: the census's, else asked once. */
  async #space(site: ConfluenceSite, spaceId: string): Promise<ConfluenceSpace> {
    const key = `${site.cloudId}|${spaceId}`;
    const known = this.#spaces.get(key);
    if (known !== undefined) return known;
    const space = await this.#cancellable(() => this.#api.space(site.cloudId, spaceId));
    this.#spaces.set(key, space);
    return space;
  }

  // ── Waiting and cancelling ─────────────────────────────────────────────────────────────────────

  /** A census call: a `429` is waited out and the same page asked again, up to five times [trap 11]. */
  async #waiting<T>(call: () => Promise<T>): Promise<T> {
    for (let waits = 0; ; waits += 1) {
      try {
        return await this.#cancellable(call);
      } catch (error) {
        if (!(error instanceof HttpResponseError) || error.response.status !== 429 || waits >= MAX_THROTTLE_WAITS) throw error;
        await this.#pause(Math.min(jiraRetryAfterMs(error.response.headers) ?? DEFAULT_THROTTLE_WAIT_MS, MAX_THROTTLE_WAIT_MS));
      }
    }
  }

  async #cancellable<T>(call: () => Promise<T>): Promise<T> {
    this.#stopIfCancelled();
    try {
      return await call();
    } catch (error) {
      this.#stopIfCancelled();
      throw error;
    }
  }

  async #pause(ms: number): Promise<void> {
    this.#stopIfCancelled();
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
    this.#stopIfCancelled();
  }

  #stopIfCancelled(): void {
    if (this.#session.signal.aborted) throw new SourceReadAborted({ kind: "fatal", reason: "the read was cancelled while reading Confluence" });
  }
}

export function confluenceExtractor(origin: string): CensusExtractor<ConfluenceConfig, ConfluenceRaw> {
  /** One read per session — the runtime hands a pass's census and fetches the same one (Notion's pattern). */
  const reads = new WeakMap<SourceSession, ConfluenceRead>();
  return {
    census: (session, context) => {
      const read = new ConfluenceRead(session, context, origin);
      reads.set(session, read);
      return read.census();
    },
    fetchObject: (session, context, ref) => {
      let read = reads.get(session);
      if (read === undefined) {
        read = new ConfluenceRead(session, context, origin);
        reads.set(session, read);
      }
      return read.one(ref, context);
    },
  };
}
