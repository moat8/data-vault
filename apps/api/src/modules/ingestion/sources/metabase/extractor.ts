import type { Unretrievable } from "../../../vault/enumeration.js";
import type { Entity } from "../../entity.js";
import { type Step, resumable } from "../../resumable.js";
import { ObjectReadFailure } from "../../source-outcome.js";
import type { AddressableExtractor, ObjectRef } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import type { MetabaseConfig } from "./config.js";
import { classifyMetabaseError } from "./errors.js";
import { MetabaseApi, type MetabaseCard, type MetabaseCollection, MetabaseObjectGone } from "./metabase-api.js";
import { type MetabaseRaw, metabaseEntity, requiredParameters } from "./raw.js";

type CollectionsById = ReadonlyMap<number, MetabaseCollection>;

/**
 * **The collection list of *this* read, fetched once**. Keyed on the `SourceSession`,
 * which is exactly one read's scope (Google Calendar's and Drive's precedent): the entry dies with the
 * session, a retried read gets a fresh one, and a `prepare` batch on one session lists once rather
 * than once per object.
 */
const collectionsOfRead = new WeakMap<SourceSession, Promise<CollectionsById>>();

function collectionsOf(session: SourceSession, api: MetabaseApi): Promise<CollectionsById> {
  let listed = collectionsOfRead.get(session);
  if (listed === undefined) {
    listed = api.collections().then((collections) => new Map(collections.map((collection) => [collection.id, collection])));
    // A failed listing is not remembered: the next object on this session asks again.
    listed.catch(() => collectionsOfRead.delete(session));
    collectionsOfRead.set(session, listed);
  }
  return listed;
}

/** The listing is completed before the first Entity is emitted: a failed page cannot delete files. */
export const metabaseExtractor: AddressableExtractor<MetabaseConfig, MetabaseRaw> = {
  enumerate: (session) => resumable(walk(session)),
  fetchObject: async (session, _context, ref) => {
    const api = new MetabaseApi(session);
    const byId = await collectionsOf(session, api);
    try {
      return await one(api, byId, ref);
    } catch (error) {
      throw new ObjectReadFailure(error, `Metabase ${ref.kind} ${ref.sourceObjectId}`);
    }
  },
};

async function one(api: MetabaseApi, byId: CollectionsById, ref: ObjectRef): Promise<Entity<MetabaseRaw>> {
  const id = Number(ref.sourceObjectId);
  if (!Number.isSafeInteger(id) || id < 1) throw new MetabaseObjectGone();
  if (ref.kind === "dashboard") {
    const dashboard = await api.dashboard(id);
    if (dashboard.archived) throw new MetabaseObjectGone();
    return metabaseEntity({ kind: "dashboard", origin: api.origin, dashboard, collections: collectionPath(dashboard.collection_id, byId) });
  }
  if (ref.kind === "question" || ref.kind === "question_result") {
    const card = await liveCard(api, id);
    if (ref.kind === "question") return questionOf(api, byId, card);
    // A question that needs parameters has no result object; it was never listed as one.
    if (requiredParameters(card).length > 0) throw new MetabaseObjectGone();
    return resultOf(api, byId, card);
  }
  throw new MetabaseObjectGone();
}

/**
 * One collection walk: the collection list once, every collection's items page by page, then one call
 * per object — a question's card is fetched once for both its Markdown and its CSV.
 */
async function* walk(session: SourceSession): AsyncGenerator<Step<Entity<MetabaseRaw>>, void> {
  const api = new MetabaseApi(session);
  const byId = await collectionsOf(session, api);
  const refs = new Map<string, ObjectRef>();
  for (const collectionId of ["root" as const, ...byId.keys()]) {
    for (const item of await api.items(collectionId)) {
      const kind = item.model === "dashboard" ? "dashboard" : item.model === "card" ? "question" : undefined;
      if (kind !== undefined) refs.set(`${kind}:${item.id}`, { sourceObjectId: String(item.id), kind });
    }
  }
  for (const ref of refs.values()) {
    const subject = `Metabase ${ref.kind} ${ref.sourceObjectId}`;
    if (ref.kind === "dashboard") {
      yield await step(subject, () => one(api, byId, ref));
      continue;
    }
    let card: MetabaseCard;
    try {
      card = await liveCard(api, Number(ref.sourceObjectId));
    } catch (error) {
      yield { kind: "skip", error: new ObjectReadFailure(error, subject) };
      continue;
    }
    yield { kind: "entity", entity: questionOf(api, byId, card) };
    if (requiredParameters(card).length === 0) {
      yield await step(`Metabase question_result ${card.id}`, () => resultOf(api, byId, card));
    }
  }
}

async function step(subject: string, read: () => Promise<Entity<MetabaseRaw>>): Promise<Step<Entity<MetabaseRaw>>> {
  try {
    return { kind: "entity", entity: await read() };
  } catch (error) {
    return { kind: "skip", error: new ObjectReadFailure(error, subject) };
  }
}

async function liveCard(api: MetabaseApi, id: number): Promise<MetabaseCard> {
  const card = await api.card(id);
  if (card.archived) throw new MetabaseObjectGone();
  return card;
}

/**
 * A question saved inside a dashboard carries `dashboard_id`, and Metabase keeps its `collection_id`
 * equal to that dashboard's — so it lands in the dashboard's collection folder like any question.
 */
function placementOf(api: MetabaseApi, byId: CollectionsById, card: MetabaseCard) {
  return { origin: api.origin, card, collections: collectionPath(card.collection_id, byId) };
}

function questionOf(api: MetabaseApi, byId: CollectionsById, card: MetabaseCard): Entity<MetabaseRaw> {
  return metabaseEntity({ kind: "question", ...placementOf(api, byId, card) });
}

async function resultOf(api: MetabaseApi, byId: CollectionsById, card: MetabaseCard): Promise<Entity<MetabaseRaw>> {
  return metabaseEntity({ kind: "question_result", ...placementOf(api, byId, card), csv: await withheldOnRefusal(api, card.id) });
}

/**
 * A CSV Metabase will not hand over — a query that cannot run, a key that may view but not download,
 * an answer that is not CSV, a result over the cap — stays listed without a body. Every other failure is rethrown untouched: what it costs is the
 * Runtime's call.
 */
async function withheldOnRefusal(api: MetabaseApi, id: number): Promise<Uint8Array | Unretrievable> {
  try {
    return await api.cardCsv(id);
  } catch (error) {
    const outcome = classifyMetabaseError(error);
    if (outcome.kind !== "unretrievable") throw error;
    return { code: outcome.code, detail: outcome.reason };
  }
}

function collectionPath(collectionId: number | null | undefined, byId: ReadonlyMap<number, MetabaseCollection>): readonly string[] {
  if (collectionId === null || collectionId === undefined) return [];
  const names: string[] = [];
  const seen = new Set<number>();
  let current: number | null | undefined = collectionId;
  while (typeof current === "number" && !seen.has(current)) {
    seen.add(current);
    const collection = byId.get(current);
    if (!collection) break;
    names.unshift(collection.name);
    if (typeof collection.parent_id === "number") {
      current = collection.parent_id;
    } else {
      const ancestors = (collection.location ?? "").split("/").filter(Boolean).map(Number);
      current = ancestors.at(-1);
    }
  }
  return names;
}
