import { PROVIDER_CONCURRENCY, mapWithBoundedConcurrency } from "../../bounded-concurrency.js";
import type { Entity } from "../../entity.js";
import { providerObjectId } from "../../provider-object-id.js";
import { ObjectReadFailure, SourceReadAborted } from "../../source-outcome.js";
import type { CensusEntry, CensusExtractor, ExtractorContext, ObjectRef } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { HttpResponseError } from "../../transport.js";
import { GraphApi } from "../microsoft-graph/graph-api.js";
import { GraphIncompleteObject, GraphReadRefused, GraphResponseUnreadable } from "../microsoft-graph/graph-errors.js";
import { MEMO_TTL_MS, proven, subjectOf } from "../microsoft-graph/graph-read.js";
import { recheckStored } from "../microsoft-graph/recheck.js";
import { isObject } from "../microsoft-graph/wire.js";
import { OUTLOOK_MAIL_SOURCE_TYPE, type OutlookMailConfig } from "./config.js";
import { type MailFolder, type WireFolder, folderPaths, foldersToRead, hasDamagedFolder } from "./folders.js";
import { ATTACHMENT_SELECT, MESSAGE_SELECT, type WireAttachment, type WireMessage, projectOutlookMessage } from "./projection.js";
import { OUTLOOK_MESSAGE_KIND, type OutlookMessageRaw } from "./raw.js";
import { outlookMessageVersion } from "./version.js";

/**
 * **The Extractor: the census and the one-message fetch**.
 *
 * Only the census waits out a throttle (`{ waitOutThrottle: true }`); a fetch throws it at
 * once. The census never yields for a refusal: every guard throws, and a census that threw deletes nothing.
 * Every id placed in a path is `encodeURIComponent`-encoded. No body is logged (trap 9).
 */

const MESSAGES_PAGE_SIZE = 1_000;
const FOLDERS_PAGE_SIZE = 100;
/** Read by no pass, nor anything under them. */
const EXCLUDED_WELL_KNOWN = ["deleteditems", "junkemail", "drafts", "outbox", "syncissues", "recoverableitemsdeletions"] as const;
/** The excluded ones the folder listing names; the others are hidden and never in the tree it reads. */
const VISIBLE_EXCLUDED = ["deleteditems", "junkemail", "drafts", "outbox"] as const;
export const FOLDER_QUERY = `?$top=${FOLDERS_PAGE_SIZE}&$select=id,displayName,parentFolderId,childFolderCount`;

const DAMAGED_TREE = "a mail folder entry has no usable id, name or child count — this pass deletes nothing";
const DAMAGED_LISTING = "a mail folder listing named a message with no usable id or changeKey — it cannot be addressed";
const UNEXCLUDABLE = "a well-known folder's id is not in the folder tree — the exclusion cannot be applied";
const NO_DELETED_ITEMS = "the mailbox answered 404 for Deleted Items — the exclusion cannot be applied";

/** Every folder's path by id, built once when the tree is read. */
type TreeMemo = Map<string, { readonly at: number; readonly paths: ReadonlyMap<string, string> }>;

const enc = encodeURIComponent;

// ── The folder tree ──────────────────────────────────────────────────────────────────────────────

/** `GET /me/mailFolders`, then `childFolders` of every folder that says it has children, each paged to the end. */
async function readTree(api: GraphApi, waitOutThrottle: boolean): Promise<readonly WireFolder[]> {
  const wire: WireFolder[] = [];
  const listings = [`/me/mailFolders${FOLDER_QUERY}`];
  const walked = new Set<string>();
  for (let next = 0; next < listings.length; next += 1) {
    for await (const page of api.pages<WireFolder>(listings[next] as string, { waitOutThrottle })) {
      for (const folder of page) {
        wire.push(folder);
        // A count that is not a whole number cannot say whether children exist: `hasDamagedFolder` marks the pass.
        if (!isObject(folder) || typeof folder.id !== "string" || !Number.isInteger(folder.childFolderCount) || (folder.childFolderCount as number) <= 0) continue;
        if (walked.has(folder.id)) continue;
        walked.add(folder.id);
        listings.push(`/me/mailFolders/${enc(folder.id)}/childFolders${FOLDER_QUERY}`);
      }
    }
  }
  return wire;
}

/**
 * The ids of the six well-known folders the mailbox has, by name, asked four at a time. A `404` is a
 * name it lacks — but every mailbox has Deleted Items, so a `404` there fails the read instead of reading it.
 */
async function excludedFolders(api: GraphApi, waitOutThrottle: boolean): Promise<ReadonlyMap<string, string>> {
  const settled = await mapWithBoundedConcurrency(EXCLUDED_WELL_KNOWN, PROVIDER_CONCURRENCY, async (name) => {
    const folder = await api.getOrGone<{ id?: unknown }>(`/me/mailFolders/${enc(name)}?$select=id`, { waitOutThrottle });
    if (folder === undefined && name === "deleteditems") throw new GraphReadRefused(NO_DELETED_ITEMS);
    if (folder === undefined) return undefined;
    // Unexcluded, Deleted Items would be read as any folder: a body without the id fails the read instead.
    if (typeof folder.id !== "string") throw new GraphResponseUnreadable(`/me/mailFolders/${name}`);
    return [name, folder.id] as const;
  });
  const failed = settled.find((probe) => probe.error !== undefined);
  if (failed !== undefined) throw failed.error;
  return new Map(settled.flatMap((probe) => (probe.value === undefined ? [] : [probe.value])));
}

/** The picker's view: the ids alone. It does not check them against the tree — a picker page shows one level. */
export async function excludedFolderIds(api: GraphApi, waitOutThrottle: boolean): Promise<ReadonlySet<string>> {
  return new Set((await excludedFolders(api, waitOutThrottle)).values());
}

// ── The census ───────────────────────────────────────────────────────────────────────────────────

async function census(session: SourceSession, context: ExtractorContext<OutlookMailConfig>, memo: TreeMemo): Promise<AsyncIterable<CensusEntry>> {
  // Without the stored ids the re-check cannot run, and a census without it may delete a live message.
  const { storedFilePage } = context;
  if (storedFilePage === undefined) throw new GraphReadRefused("the Manifest's stored ids are not available to the census");
  const api = new GraphApi(session);
  const wire = await readTree(api, true);
  memo.set(session.connectionId, { at: Date.now(), paths: folderPaths(wire) });
  const excludedByName = await excludedFolders(api, true);
  // An entry with a string id, damaged or not. Exclusion works by ancestry in this tree: a visible well-known folder
  // whose resolved id the tree lacks would be read, with everything under it, as any folder.
  const inTree = new Set(wire.flatMap((folder) => (isObject(folder) && typeof folder.id === "string" ? [folder.id] : [])));
  if (VISIBLE_EXCLUDED.map((name) => excludedByName.get(name)).some((id) => id !== undefined && !inTree.has(id))) throw new GraphReadRefused(UNEXCLUDABLE);
  const excluded = new Set(excludedByName.values());
  const folders = foldersToRead(wire, excluded, context.config.selection);
  if (hasDamagedFolder(wire)) session.markIncomplete(DAMAGED_TREE);

  const entries = await listMessages(session, api, folders);
  // Every folder the pass knows: the tree's, and the excluded ones by name.
  const known = new Set([...excluded, ...inTree]);
  const ask = askById(api, new Map(folders.map((folder) => [folder.id, folder.path])), known);
  const rechecked = await recheckStored({ session, storedFilePage, kind: OUTLOOK_MESSAGE_KIND, named: new Set(entries.keys()), ask });
  for (const entry of rechecked) entries.set(entry.sourceObjectId, entry);
  return (async function* (): AsyncGenerator<CensusEntry, void> {
    yield* entries.values();
  })();
}

/** One entry per message, version `<changeKey>|<folder path>`; an id seen twice (moved mid-walk) is the later folder's. */
async function listMessages(session: SourceSession, api: GraphApi, folders: readonly MailFolder[]): Promise<Map<string, CensusEntry>> {
  const entries = new Map<string, CensusEntry>();
  for (const folder of folders) {
    const listing = `/me/mailFolders/${enc(folder.id)}/messages?$select=id,changeKey&$top=${MESSAGES_PAGE_SIZE}`;
    for await (const page of api.pages<{ id?: unknown; changeKey?: unknown }>(listing, { waitOutThrottle: true })) {
      for (const message of page) {
        if (!isObject(message) || typeof message.id !== "string" || typeof message.changeKey !== "string") {
          session.markIncomplete(DAMAGED_LISTING);
          continue;
        }
        entries.set(message.id, { sourceObjectId: message.id, kind: OUTLOOK_MESSAGE_KIND, version: outlookMessageVersion(message.changeKey, folder.path) });
      }
    }
  }
  return entries;
}

/**
 * **A stored message the listings did not name, asked by id**. One rule, in order: `404` → gone;
 * no string `id` (or not the asked one), `changeKey` or `parentFolderId` → `"keep"`; in a folder this pass reads →
 * named with its path; in a folder the pass knows and does not read → gone; in a folder the tree does not hold →
 * `"keep"`. A wrong "gone" deletes; a wrong "keep" costs one pass.
 */
function askById(api: GraphApi, readable: ReadonlyMap<string, string>, known: ReadonlySet<string>): (id: string) => Promise<CensusEntry | "keep" | undefined> {
  return async (id) => {
    const head = await api.getOrGone<{ id?: unknown; changeKey?: unknown; parentFolderId?: unknown }>(`/me/messages/${enc(id)}?$select=id,changeKey,parentFolderId`, { waitOutThrottle: true });
    if (head === undefined) return undefined;
    if (head.id !== id || typeof head.changeKey !== "string" || typeof head.parentFolderId !== "string") return "keep";
    const path = readable.get(head.parentFolderId);
    if (path !== undefined) return { sourceObjectId: id, kind: OUTLOOK_MESSAGE_KIND, version: outlookMessageVersion(head.changeKey, path) };
    return known.has(head.parentFolderId) ? undefined : "keep";
  };
}

// ── One message ──────────────────────────────────────────────────────────────────────────────────

async function fetchMessage(session: SourceSession, context: ExtractorContext<OutlookMailConfig>, ref: ObjectRef, memo: TreeMemo): Promise<Entity<OutlookMessageRaw>> {
  const { pathName, providerAccountId } = context;
  // A made-up path segment costs a person's folder layout permanently; a refused read costs a pulse.
  if (pathName === null || pathName === "") throw new GraphReadRefused(`connection ${context.connectionId} has no folder name`);
  if (providerAccountId === undefined || providerAccountId === "") throw new GraphReadRefused(`connection ${context.connectionId} has no provider account`);
  const api = new GraphApi(session);
  try {
    const raw = await proven(api, () => readMessage(session, api, ref.sourceObjectId, memo, { account: providerAccountId, connectionName: pathName }));
    return entityOf(ref.sourceObjectId, raw);
  } catch (error) {
    if (error instanceof SourceReadAborted) throw error;
    throw new ObjectReadFailure(error, `the Outlook message ${ref.sourceObjectId}`);
  }
}

/** The message, its attachments' names when it has any, and its folder's path: checked whole or not at all. */
async function readMessage(session: SourceSession, api: GraphApi, id: string, memo: TreeMemo, owner: { account: string; connectionName: string }): Promise<OutlookMessageRaw> {
  const at = `/me/messages/${enc(id)}`;
  const wire = await api.get<WireMessage>(`${at}?$select=${MESSAGE_SELECT}`, { textBody: true });
  // Another message's answer would land under this id's path and the Exporter would refuse it, failing the whole read.
  if (wire.id !== id) throw new GraphIncompleteObject("id");
  const attachments = wire.hasAttachments === true ? await listAttachments(api, at) : undefined;
  const folderId = wire.parentFolderId;
  const path = typeof folderId === "string" ? (await pathsOf(session, api, memo)).get(folderId) : undefined;
  if (path === undefined) throw new GraphIncompleteObject("parentFolderId");
  return projectOutlookMessage(wire, attachments, path, owner);
}

/** Metadata only; a fetch does not wait, so a `429` on any page ends it. A `400` (`$select` refused) is `"unlisted"`. */
async function listAttachments(api: GraphApi, at: string): Promise<readonly WireAttachment[] | "unlisted"> {
  const items: WireAttachment[] = [];
  try {
    for await (const page of api.pages<WireAttachment>(`${at}/attachments?$select=${ATTACHMENT_SELECT}`, { waitOutThrottle: false })) items.push(...page);
  } catch (error) {
    if (error instanceof HttpResponseError && error.response.status === 400) return "unlisted";
    throw error;
  }
  return items;
}

/** The census's folder paths from the memo, else the same walk again — as a fetch, without waiting. */
async function pathsOf(session: SourceSession, api: GraphApi, memo: TreeMemo): Promise<ReadonlyMap<string, string>> {
  const remembered = memo.get(session.connectionId);
  if (remembered !== undefined && Date.now() - remembered.at < MEMO_TTL_MS) return remembered.paths;
  memo.delete(session.connectionId);
  const paths = folderPaths(await readTree(api, false));
  memo.set(session.connectionId, { at: Date.now(), paths });
  return paths;
}

function entityOf(id: string, raw: OutlookMessageRaw): Entity<OutlookMessageRaw> {
  return {
    stableId: providerObjectId(id),
    sourceType: OUTLOOK_MAIL_SOURCE_TYPE,
    title: subjectOf(raw.subject),
    kind: OUTLOOK_MESSAGE_KIND,
    // The projection holds one of the two dates or throws.
    contentAt: new Date((raw.receivedAt ?? raw.sentAt)!),
    breadcrumbs: [],
    sourceUrl: raw.webLink === "" ? undefined : raw.webLink,
    body: undefined,
    raw,
  };
}

export function outlookMailExtractor(): CensusExtractor<OutlookMailConfig, OutlookMessageRaw> {
  const memo: TreeMemo = new Map();
  return {
    census: (session, context) => census(session, context, memo),
    fetchObject: (session, context, ref) => fetchMessage(session, context, ref, memo),
  };
}
