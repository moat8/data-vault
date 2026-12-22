import type { Entity } from "../../entity.js";
import { providerObjectId } from "../../provider-object-id.js";
import { ObjectReadFailure, SourceReadAborted } from "../../source-outcome.js";
import type { CensusEntry, CensusExtractor, ExtractorContext, ObjectRef, ParentResult } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { HttpResponseError } from "../../transport.js";
import type { NotionConfig } from "./config.js";
import { readNotionBody, type NotionBody } from "./blocks.js";
import { classifyNotionError, NotionIncomplete, NotionRepairUnavailable, NotionTrashed, NotionUnsupported } from "./errors.js";
import { NotionApi, type NotionValue, record, text, values, requiredId, richText } from "./notion-api.js";
import { canonical, project, propertyText, notionVersion, versionChildren, notionParent, type NotionMetadata } from "./projection.js";
import type { NotionRaw } from "./raw.js";

const key = (ref: ObjectRef): string => `${ref.kind}:${ref.sourceObjectId}`;
const refOf = (meta: NotionMetadata): ObjectRef => ({ kind: meta.kind, sourceObjectId: meta.id });
const MAX_OBJECTS = 100_000;
// UUID equivalence is for addressing/selection only. A persisted file keeps its original spelling.
const addressId = (id: string): string => /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(id) ? id.replaceAll("-", "").toLowerCase() : id;
const addressKey = (ref: ObjectRef): string => `${ref.kind}:${addressId(ref.sourceObjectId)}`;

class NoAccessibleDataSources extends NotionIncomplete {
  constructor(readonly list: "missing" | "empty") {
    super(`a database returned ${list === "missing" ? "no data_sources field" : "an empty data_sources list"}`);
  }
}

function validateDatabaseSources(object: NotionValue): void {
  if (object.object !== "database") throw new NotionIncomplete("a database response had another object type");
  if (!Object.hasOwn(object, "data_sources")) throw new NoAccessibleDataSources("missing");
  if (!Array.isArray(object.data_sources)) throw new NotionIncomplete("a database returned malformed data_sources");
  if (!object.data_sources.length) throw new NoAccessibleDataSources("empty");
  const sources = object.data_sources.map((value) => requiredId(record(value).id));
  if (new Set(sources).size !== sources.length) throw new NotionIncomplete("a database repeated a data source ID");
}

class NotionRead {
  readonly api: NotionApi;
  readonly objects = new Map<string, NotionMetadata>();
  readonly sources = new Map<string, NotionValue>();
  readonly databases = new Map<string, NotionValue>();
  readonly blockParents = new Map<string, NotionMetadata["parent"]>();
  readonly stored = new Map<string, CensusEntry>();
  readonly existingIds = new Map<string, string>();
  readonly preserved = new Map<string, CensusEntry>();
  readonly owned = new Map<string, readonly ObjectRef[]>();
  readonly listed = new Set<string>();
  censusFinished = false;
  readonly roots: ReadonlySet<string>;
  readonly rootAddresses: ReadonlySet<string>;
  readonly now: number;

  constructor(readonly session: SourceSession, readonly context: ExtractorContext<NotionConfig>, origin: string | undefined, now: () => number) {
    this.api = new NotionApi(session, origin);
    this.now = context.nowMs ?? now();
    for (const root of context.config.selection) if (root !== "pages" && root !== "databases" && !/^(page|database):[a-zA-Z0-9_-]{1,200}$/.test(root)) throw new NotionIncomplete("the saved selection is invalid");
    this.roots = new Set(context.config.selection);
    this.rootAddresses = new Set(context.config.selection.filter((root) => root.includes(":")).map((root) => addressKey({ kind: root.slice(0, root.indexOf(":")), sourceObjectId: root.slice(root.indexOf(":") + 1) })));
    if (!context.providerAccountId?.trim() || !context.pathName?.trim()) throw new Error("Notion connection has no frozen workspace identity or path name");
  }

  remember(raw: NotionValue, kind: "page" | "database"): NotionMetadata {
    const observed = project(raw, kind);
    const meta = { ...observed, id: this.existingIds.get(addressKey(refOf(observed))) ?? observed.id };
    if (this.objects.size >= MAX_OBJECTS && !this.objects.has(key(refOf(meta)))) throw new NotionIncomplete("the object listing exceeded its safety bound");
    this.objects.set(key(refOf(meta)), meta);
    return meta;
  }

  async rememberPage(raw: NotionValue): Promise<NotionMetadata> {
    // The complete title determines both the file path and the version. Expanding it only during
    // rendering would compare a full-title version with a truncated listing forever.
    const properties = record(raw.properties);
    for (const [name, item] of Object.entries(properties)) {
      const property = record(item);
      if (property.type === "title" && values(property.title).length >= 25) properties[name] = await this.property(requiredId(raw.id), property);
    }
    return this.remember(raw, "page");
  }

  async metadata(ref: ObjectRef): Promise<NotionMetadata> {
    const cached = this.objects.get(key(ref)) ?? this.objects.get(`${ref.kind}:${this.existingIds.get(addressKey(ref)) ?? ""}`);
    if (cached) return cached;
    if (ref.kind === "page") {
      const object = await this.api.page(requiredId(ref.sourceObjectId));
      if (addressId(requiredId(object.id)) !== addressId(ref.sourceObjectId)) throw new NotionIncomplete("an addressed page returned a different ID");
      return this.rememberPage(object);
    }
    if (ref.kind === "database") return this.remember(await this.database(ref.sourceObjectId), "database");
    throw new NotionIncomplete("the saved object kind is not page or database");
  }

  async database(id: string): Promise<NotionValue> {
    let object = this.databases.get(id);
    if (!object) {
      object = await this.api.database(requiredId(id));
      if (addressId(requiredId(object.id)) !== addressId(id)) throw new NotionIncomplete("an addressed database returned a different ID");
      validateDatabaseSources(object);
      this.databases.set(id, object);
      this.remember(object, "database");
    }
    return object;
  }

  async source(id: string): Promise<NotionValue> {
    let object = this.sources.get(id);
    if (!object) {
      object = await this.api.dataSource(requiredId(id));
      if (addressId(requiredId(object.id)) !== addressId(id)) throw new NotionIncomplete("an addressed data source returned a different ID");
      if (object.object !== "data_source" || !object.properties) throw new NotionIncomplete("a data source had no schema");
      this.sources.set(id, object);
    }
    return object;
  }

  async parent(meta: NotionMetadata): Promise<NotionMetadata | undefined> {
    let parent = meta.parent;
    const seen = new Set<string>();
    while (parent?.kind === "block") {
      const id = addressId(parent.id);
      if (seen.has(id) || seen.size >= 60) throw new NotionIncomplete("a document's block ancestry did not terminate");
      seen.add(id);
      if (!this.blockParents.has(id)) {
        const block = await this.api.block(requiredId(parent.id));
        if (block.object !== "block" || addressId(requiredId(block.id)) !== id || !block.parent) throw new NotionIncomplete("an ancestor block could not be identified");
        if (block.in_trash === true || block.archived === true) throw new NotionIncomplete("an ancestor block is trashed; the document's scope cannot be proved");
        this.blockParents.set(id, notionParent(block.parent));
      }
      parent = this.blockParents.get(id);
    }
    if (!parent) return undefined;
    if (parent.kind === "data_source") {
      const source = await this.source(parent.id);
      const sourceParent = record(source.parent);
      return this.metadata({ kind: "database", sourceObjectId: requiredId(sourceParent.database_id) });
    }
    return this.metadata({ kind: parent.kind, sourceObjectId: parent.id });
  }

  async ancestry(meta: NotionMetadata): Promise<NotionMetadata[]> {
    const chain: NotionMetadata[] = [];
    const seen = new Set([key(refOf(meta))]);
    for (let parent = await this.parent(meta); parent; parent = await this.parent(parent)) {
      if (seen.has(key(refOf(parent))) || chain.length >= 60) throw new NotionIncomplete("a document's ancestry did not terminate");
      seen.add(key(refOf(parent))); chain.unshift(parent);
    }
    return chain;
  }

  async inScope(meta: NotionMetadata): Promise<boolean> {
    const chain = [...await this.ancestry(meta), meta];
    if (chain.some((item) => item.trashed)) return false;
    if (!this.roots.size) return true;
    return chain.some((item) => this.rootAddresses.has(addressKey(refOf(item))) || (this.roots.has("databases") && item.kind === "database") ||
      (this.roots.has("pages") && item.kind === "page" && item.parent?.kind !== "data_source" && item.parent?.kind !== "database"));
  }

  async schemas(meta: NotionMetadata): Promise<unknown> {
    if (meta.kind === "database") {
      const db = await this.database(meta.id);
      const schemas = [];
      for (const entry of values(db.data_sources)) {
        const id = requiredId(record(entry).id);
        const source = await this.source(id);
        schemas.push({ id, title: source.title ?? [], description: source.description ?? [], properties: source.properties });
      }
      return schemas.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    }
    if (meta.parent?.kind === "data_source") {
      const source = await this.source(meta.parent.id);
      return { id: source.id, title: source.title, properties: source.properties };
    }
    return null;
  }

  async version(meta: NotionMetadata, children: readonly ObjectRef[] = [], owned: readonly ObjectRef[] = this.owned.get(key(refOf(meta))) ?? []): Promise<string> {
    const ancestors = (await this.ancestry(meta)).map((item) => [item.id, item.title]);
    const labels = [];
    for (const child of children) { const target = await this.metadata(child); labels.push([target.kind, target.id, target.title]); }
    // A temporary discovery owner must become dirty if a previously unknown descendant moves
    // or is trashed. Otherwise an unchanged owner's retained memberships could keep it forever.
    const ownership = [];
    for (const child of owned) {
      const target = await this.metadata(child);
      ownership.push([target.kind, target.id, target.parent, target.trashed, await this.inScope(target)]);
    }
    ownership.sort((a, b) => canonical(a).localeCompare(canonical(b), "en"));
    return notionVersion(meta, [ancestors, await this.schemas(meta), labels, ownership], this.now, children);
  }

  async isolated(ref: ObjectRef, operation: () => Promise<void>): Promise<void> {
    try { await operation(); }
    catch (error) {
      const outcome = classifyNotionError(error);
      if (["needsReconnect", "credentialStale", "throttled"].includes(outcome.kind) || error instanceof SourceReadAborted) throw error;
      // A refused object may be a missing permission. A key recheck failure takes precedence.
      if (error instanceof HttpResponseError && (error.response.status === 403 || error.response.status === 404)) await this.api.call("/v1/users/me");
      this.session.markIncomplete(outcome.reason);
      this.session.raiseNotice(error instanceof HttpResponseError && [403, 404].includes(error.response.status) ? "access_unavailable" : "read_incomplete");
      const stored = this.stored.get(key(ref));
      if (stored) this.preserved.set(key(ref), stored);
    }
  }

  async loadStored(): Promise<void> {
    if (this.context.storedFilePage) {
      let after: string | undefined;
      const cursors = new Set<string>();
      do {
        const page = await this.context.storedFilePage({ kinds: ["page", "database"], limit: 512, ...(after ? { after } : {}) });
        for (const row of page.files) this.stored.set(key(row), { kind: row.kind, sourceObjectId: row.sourceObjectId, version: row.sourceVersion ?? "notion-legacy-null" });
        after = page.next;
        if (after && cursors.has(after)) throw new NotionIncomplete("stored file pagination did not advance");
        if (after) cursors.add(after);
      } while (after);
    } else {
      for (const entry of await this.context.storedVersions?.() ?? []) this.stored.set(key(entry), entry);
    }
    for (const ref of this.stored.values()) {
      const known = this.existingIds.get(addressKey(ref));
      if (known && known !== ref.sourceObjectId) throw new NotionIncomplete("two existing file identities address the same Notion UUID; an explicit migration is required");
      this.existingIds.set(addressKey(ref), ref.sourceObjectId);
    }
    const refs = [...this.stored.values()];
    for (let from = 0; from < refs.length; from += 128) {
      for (const fact of await this.context.storedFiles?.(refs.slice(from, from + 128)) ?? []) {
        this.owned.set(key(fact), fact.children.map((child) => ({ kind: child.kind, sourceObjectId: child.sourceObjectId })));
      }
    }
  }

  async census(): Promise<AsyncIterable<CensusEntry>> {
    await this.loadStored();
    for await (const object of this.api.search("page")) {
      const ref = { kind: "page", sourceObjectId: this.existingIds.get(addressKey({ kind: "page", sourceObjectId: requiredId(object.id) })) ?? requiredId(object.id) };
      await this.isolated(ref, async () => { await this.rememberPage(object); });
    }
    const dbIds = new Set<string>();
    for await (const source of this.api.search("data_source")) {
      // Search data-source IDs must never become old database selection/export IDs.
      const parent = record(source.parent);
      dbIds.add(requiredId(parent.database_id));
    }
    for (const root of this.roots) if (root.startsWith("database:")) dbIds.add(root.slice(9));
    for (const entry of this.stored.values()) if (entry.kind === "database") dbIds.add(entry.sourceObjectId);
    for (const id of dbIds) await this.isolated({ kind: "database", sourceObjectId: id }, async () => { await this.database(id); });
    for (const root of this.roots) if (root.startsWith("page:")) {
      const ref = { kind: "page", sourceObjectId: root.slice(5) };
      await this.isolated(ref, async () => { await this.metadata(ref); });
    }
    // Search is advisory. Recheck every known ID, including pre-native null-version rows.
    for (const ref of this.stored.values()) await this.isolated(ref, async () => { await this.metadata(ref); });
    if (!this.objects.size && !this.stored.size && !this.roots.size) {
      this.session.markIncomplete("Notion Search returned no documents; it cannot prove an authoritative empty workspace");
      this.session.raiseNotice("read_incomplete");
    }

    const queried = new Set<string>();
    const entries = new Map<string, CensusEntry>();
    // Metadata only: the map may grow through ancestors, rows and wiki data sources. Child
    // documents omitted by Search are discovered later while their parent's bytes are stored.
    for (const meta of this.objects.values()) {
      const ref = refOf(meta);
      await this.isolated(ref, async () => {
        if (meta.trashed || !(await this.inScope(meta))) return;
        if (meta.kind === "database") {
          const db = await this.database(meta.id);
          for (const raw of values(db.data_sources)) await this.querySource(requiredId(record(raw).id), queried);
        }
        const childRefs = versionChildren(this.stored.get(key(ref))?.version) ?? [];
        const version = await this.version(meta, childRefs);
        entries.set(key(ref), { ...ref, version });
      });
    }
    for (const [id, entry] of this.preserved) if (!entries.has(id)) entries.set(id, entry);
    for (const id of entries.keys()) this.listed.add(id);
    this.censusFinished = true;
    return (async function* () { yield* entries.values(); })();
  }

  async querySource(id: string, seen: Set<string>, strict = false): Promise<void> {
    if (seen.has(id)) return;
    if (seen.size >= MAX_OBJECTS) throw new NotionIncomplete("data-source recursion exceeded its safety bound");
    seen.add(id);
    await this.source(id);
    for await (const object of this.api.rows(id)) {
      if (object.object === "page") {
        const ref = { kind: "page", sourceObjectId: this.existingIds.get(addressKey({ kind: "page", sourceObjectId: requiredId(object.id) })) ?? requiredId(object.id) };
        if (strict) await this.rememberPage(object);
        else await this.isolated(ref, async () => { await this.rememberPage(object); });
      }
      else if (object.object === "data_source") await this.querySource(requiredId(object.id), seen, strict);
      else throw new NotionIncomplete("a data-source query returned an unknown object type");
    }
  }

  async body(id: string): Promise<NotionBody> {
    return readNotionBody(this.api, id, async (ref) => (await this.child(ref))?.title);
  }

  /**
   * ⚠ Notion answers a linked database view's `child_database` block with `400` on every retrieve
   * (*"does not contain any data sources accessible by this API bot"*). It is no document of its own,
   * so it must not cost its parent page the page's file: the worker reader skipped it the same way
   *. As a failure it was `retry` forever, and Prepare `queued` forever
   * once the page's last render left the Buffer. Any other refusal still fails the page.
   */
  async child(ref: ObjectRef): Promise<NotionMetadata | undefined> {
    try { return await this.metadata(ref); }
    catch (error) {
      if (ref.kind === "database" && error instanceof HttpResponseError && error.response.status === 400) return undefined;
      // Only an explicit empty list lets Prepare use the block's link. Discovery must prove its children.
      if (!this.censusFinished && ref.kind === "database" && error instanceof NoAccessibleDataSources && error.list === "empty") return undefined;
      throw error;
    }
  }

  async *stream(ref: CensusEntry): AsyncIterable<ParentResult<NotionRaw>> {
    if (!this.censusFinished) throw new NotionIncomplete("a parent read has no completed metadata census");
    const root = await this.document(ref);
    const visited = new Set([key(ref)]), owned: ObjectRef[] = [];
    const queue: ObjectRef[] = [...root.children];
    // Publish a pending owner before streaming unknown descendants. A leaf uses just the final
    // atomic document event, so a byte-limited read can finish one document before stopping.
    if (queue.some((child) => !this.listed.has(key(child)))) yield { kind: "entity", entity: root.entity, version: null };
    for (let index = 0; index < queue.length; index += 1) {
      const child = queue[index]!;
      if (visited.has(key(child)) || this.listed.has(key(child))) continue;
      visited.add(key(child));
      if (visited.size > MAX_OBJECTS) throw new NotionIncomplete("document discovery exceeded its safety bound");
      const meta = await this.metadata(child);
      if (!(await this.inScope(meta))) continue;
      const document = await this.document(refOf(meta));
      // Flat ownership only for documents absent from this census; known documents have their
      // own workers. Every child is a complete independent artifact with its own durable version.
      yield { kind: "entity", entity: document.entity, version: await this.version(document.meta, document.children, []) };
      owned.push(refOf(document.meta));
      queue.push(...document.children);
      if (document.meta.kind === "database") queue.push(...await this.databaseChildren(document.meta));
    }
    yield { kind: "complete", parent: ref, entity: root.entity, settlement: { version: await this.version(root.meta, root.children, owned) }, checkpoint: true };
  }

  async databaseChildren(meta: NotionMetadata): Promise<ObjectRef[]> {
    const before = new Set(this.objects.keys()), queried = new Set<string>();
    // A metadata census may isolate an unreadable row. A body stream cannot certify its
    // parent's complete discovery that way: leave the parent pending and preserve old edges.
    for (const raw of values((await this.database(meta.id)).data_sources)) await this.querySource(requiredId(record(raw).id), queried, true);
    // Include rows already observed through another route as well as newly discovered rows.
    const rows: ObjectRef[] = [];
    for (const item of this.objects.values()) {
      if (item.kind === "page" && (!before.has(key(refOf(item))) || (await this.parent(item))?.id === meta.id)) rows.push(refOf(item));
    }
    return rows;
  }

  async one(ref: ObjectRef): Promise<Entity<NotionRaw>> {
    return (await this.document(ref)).entity;
  }

  async document(ref: ObjectRef): Promise<{ entity: Entity<NotionRaw>; meta: NotionMetadata; children: readonly ObjectRef[] }> {
    try {
      if (ref.kind !== "page" && ref.kind !== "database") throw new NotionUnsupported();
      if (!this.existingIds.has(addressKey(ref))) this.existingIds.set(addressKey(ref), ref.sourceObjectId);
      // Refresh addressed metadata; Prepare does not search, query rows or fetch sibling bodies.
      const object = ref.kind === "page" ? await this.api.page(requiredId(ref.sourceObjectId)) : await this.api.database(requiredId(ref.sourceObjectId));
      if (addressId(requiredId(object.id)) !== addressId(ref.sourceObjectId)) throw new NotionIncomplete("an addressed document returned a different ID");
      const meta = ref.kind === "page" ? await this.rememberPage(object) : this.remember(object, ref.kind);
      if (meta.trashed) throw new NotionTrashed();
      const ancestors = await this.ancestry(meta);
      if (!(await this.inScope(meta))) throw new NotionIncomplete("the addressed object is outside the current selection");
      let body: string | undefined, schema: string | undefined;
      let children: readonly ObjectRef[] = [];
      const properties: { name: string; value: string }[] = [];
      if (ref.kind === "page") {
        const rendered = await this.body(meta.id);
        body = rendered.markdown;
        children = await Promise.all(rendered.children.map(async (child) => refOf(await this.metadata(child))));
        if (children.length > 2000) throw new NotionIncomplete("one page exceeded the child-document safety bound");
        for (const [name, raw] of Object.entries(record(object.properties)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
          let property = record(raw);
          if (property.type === "title") continue;
          if (["relation", "people", "rollup"].includes(text(property.type)) || property.has_more === true || values(property.rich_text).length >= 25) property = await this.property(meta.id, property);
          properties.push({ name, value: propertyText(property) });
        }
      } else {
        validateDatabaseSources(object);
        this.databases.set(meta.id, object);
        schema = JSON.stringify(JSON.parse(canonical(await this.schemas(meta))), null, 2);
        body = richText(object.description) || undefined;
      }
      return { meta, children, entity: { stableId: providerObjectId(meta.id), sourceType: "notion", kind: meta.kind, title: meta.title, sourceUrl: meta.url, contentAt: new Date(meta.updated), breadcrumbs: [...ancestors.map((item) => item.title), meta.title], body,
        raw: { connectionName: this.context.pathName!, providerAccountId: this.context.providerAccountId!, properties, ...(schema ? { schema } : {}) } } };
    } catch (error) {
      if (error instanceof SourceReadAborted) throw error;
      const refused = error instanceof HttpResponseError && (error.response.status === 403 || error.response.status === 404);
      if (refused) await this.api.call("/v1/users/me");
      const outcome = classifyNotionError(error);
      if (outcome.kind === "retry") this.session.raiseNotice(refused ? "access_unavailable" : "read_incomplete");
      const skipRepair = !this.censusFinished && (refused || error instanceof NoAccessibleDataSources);
      throw new ObjectReadFailure(skipRepair ? new NotionRepairUnavailable(outcome.reason) : error, `Notion ${ref.kind} ${ref.sourceObjectId}`);
    }
  }

  async property(page: string, property: NotionValue): Promise<NotionValue> {
    const rawId = text(property.id), type = text(property.type);
    if (!rawId || rawId.length > 200) throw new NotionIncomplete("a property had no usable ID");
    let id: string;
    try { id = decodeURIComponent(rawId); } catch { throw new NotionIncomplete("a property ID was not correctly encoded"); }
    const items: unknown[] = [], cursors = new Set<string>();
    let cursor: string | undefined;
    for (let count = 0; count < 1000; count += 1) {
      const query = new URLSearchParams({ page_size: "100", ...(cursor ? { start_cursor: cursor } : {}) });
      const response = await this.api.call(`/v1/pages/${encodeURIComponent(page)}/properties/${encodeURIComponent(id)}?${query}`);
      if (response.object === "property_item") return response;
      if (response.object !== "list" || !Array.isArray(response.results) || typeof response.has_more !== "boolean") throw new NotionIncomplete("a property was not fully returned");
      for (const raw of response.results) {
        const item = record(raw);
        if (item.type !== type && type !== "rollup") throw new NotionIncomplete("a property changed type during pagination");
        if (type !== "rollup") items.push(item[type]);
        else {
          const itemType = text(item.type);
          const value = item[itemType];
          if (!itemType || value === undefined) throw new NotionIncomplete("a rollup item had no typed value");
          items.push({ type: itemType, [itemType]: ["title", "rich_text", "people", "relation"].includes(itemType) && !Array.isArray(value) ? [value] : value });
        }
      }
      if (!response.has_more) {
        if (type === "rollup") {
          const final = record(response.property_item);
          const rollup = record(final.rollup);
          if (rollup.type === "incomplete") throw new NotionIncomplete("a rollup was not fully calculated");
          return { type, rollup: rollup.type === "array" ? { ...rollup, array: items } : rollup.type === "unsupported" ? { ...rollup, underlying_items: items } : rollup };
        }
        return { type, [type]: items };
      }
      cursor = text(response.next_cursor);
      if (!cursor || cursors.has(cursor)) throw new NotionIncomplete("property pagination did not advance");
      cursors.add(cursor);
    }
    throw new NotionIncomplete("a property exceeded its pagination bound");
  }
}

export function notionExtractor(options: { readonly origin?: string; readonly now?: () => number } = {}): CensusExtractor<NotionConfig, NotionRaw> {
  const reads = new WeakMap<SourceSession, NotionRead>();
  const read = (session: SourceSession, context: ExtractorContext<NotionConfig>): NotionRead => {
    let current = reads.get(session);
    if (!current) { current = new NotionRead(session, context, options.origin, options.now ?? Date.now); reads.set(session, current); }
    return current;
  };
  return {
    census: (session, context) => {
      const current = new NotionRead(session, context, options.origin, options.now ?? Date.now);
      reads.set(session, current);
      return current.census();
    },
    fetchObject: (session, context, ref) => read(session, context).one(ref),
    fetchParent: (session, context, ref) => read(session, context).stream(ref),
  };
}
