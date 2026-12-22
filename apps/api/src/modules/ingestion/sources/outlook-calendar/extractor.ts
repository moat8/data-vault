import { PROVIDER_CONCURRENCY, mapWithBoundedConcurrency } from "../../bounded-concurrency.js";
import type { Entity } from "../../entity.js";
import { providerObjectId } from "../../provider-object-id.js";
import { ObjectReadFailure, SourceReadAborted } from "../../source-outcome.js";
import type { CensusEntry, CensusExtractor, ExtractorContext, ObjectRef } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { HttpResponseError } from "../../transport.js";
import { GraphApi } from "../microsoft-graph/graph-api.js";
import { GraphIncompleteObject, GraphObjectGone, GraphReadRefused } from "../microsoft-graph/graph-errors.js";
import { MEMO_TTL_MS, proven, subjectOf } from "../microsoft-graph/graph-read.js";
import { recheckStored, storedFiles } from "../microsoft-graph/recheck.js";
import { isObject } from "../microsoft-graph/wire.js";
import { OUTLOOK_CALENDAR_SOURCE_TYPE, type OutlookCalendarConfig } from "./config.js";
import { EVENT_SELECT, MASTER_VERSION_QUERY, type WireEvent, projectOutlookSeries } from "./projection.js";
import { OUTLOOK_EVENT_KIND, type OutlookSeriesRaw } from "./raw.js";
import { outlookEventId, outlookSeriesVersion, outlookSingleVersion, parseOutlookEventId } from "./version.js";

/**
 * **The Extractor: the census and the one-event fetch**.
 *
 * Only the census waits out a throttle (`{ waitOutThrottle: true }`); a fetch throws it at
 * once. A calendar is read only with its name (the version and the path carry it); the census reads what it can and
 * throws when no calendar could be read. Every id placed in a path is `encodeURIComponent`-encoded. No body is logged.
 */

const EVENTS_PAGE_SIZE = 100;
/** One page for practically everyone: a calendar that shifts between pages during a pass would drop out of the listing. */
const CALENDARS_PAGE_SIZE = 100;
export const CALENDAR_QUERY = `?$top=${CALENDARS_PAGE_SIZE}&$select=id,name,owner,isDefaultCalendar`;
/** Present on a master whose exceptions did not all fit (undocumented, but possible): the array is not all of them. */
const TRUNCATED_EXCEPTIONS = "exceptionOccurrences@odata.nextLink";
const EVENT_TYPES = ["singleInstance", "occurrence", "exception", "seriesMaster"] as const;

const DAMAGED_CALENDAR = "a calendar has no usable id or name — this pass deletes nothing";
const DAMAGED_LISTING = "a calendar listing named an event with no usable id, changeKey or type — it cannot be addressed";
const UNVERSIONED_SERIES = "a series master answered without usable exceptions or cancellations — it cannot be versioned";

type Calendar = { readonly id: string; readonly name: string };
type Listed = { readonly calendar: Calendar; readonly id: string; readonly changeKey: string; readonly type: (typeof EVENT_TYPES)[number] };
/** By `<connection id>/<calendar id>`: a connection id is a UUID, so the first `/` splits them. */
type NameMemo = Map<string, { readonly at: number; readonly name: string }>;
type StoredFilePage = NonNullable<ExtractorContext<OutlookCalendarConfig>["storedFilePage"]>;

const enc = encodeURIComponent;
const isEventType = (value: unknown): value is Listed["type"] => EVENT_TYPES.some((type) => type === value);
const isPair = (value: unknown): value is { readonly id: string; readonly changeKey: string } => isObject(value) && typeof value.id === "string" && typeof value.changeKey === "string";
const isRefusal = (error: unknown): boolean => error instanceof HttpResponseError && (error.response.status === 403 || error.response.status === 404);
const eventPath = (calendarId: string, eventId: string): string => `/me/calendars/${enc(calendarId)}/events/${enc(eventId)}`;
const memoKey = (connectionId: string, calendarId: string): string => `${connectionId}/${calendarId}`;
const entryOf = (calendarId: string, eventId: string, version: string): CensusEntry => ({ sourceObjectId: outlookEventId(calendarId, eventId), kind: OUTLOOK_EVENT_KIND, version });

// ── The census ───────────────────────────────────────────────────────────────────────────────────

async function census(session: SourceSession, context: ExtractorContext<OutlookCalendarConfig>, memo: NameMemo): Promise<AsyncIterable<CensusEntry>> {
  // Without the stored ids the re-check cannot run, and a census without it may delete a live event.
  const { storedFilePage } = context;
  if (storedFilePage === undefined) throw new GraphReadRefused("the Manifest's stored ids are not available to the census");
  const api = new GraphApi(session);
  const calendars = await calendarsToRead(session, api, context.config.selection, storedFilePage);
  for (const calendar of calendars) memo.set(memoKey(session.connectionId, calendar.id), { at: Date.now(), name: calendar.name });

  // Read in this pass: a calendar whose events listing came to its end. A refused one is left out.
  const read = new Map<string, Calendar>();
  const listed: Listed[] = [];
  for (const calendar of calendars) {
    const events = await listEvents(session, api, calendar);
    if (events === "refused") continue;
    read.set(calendar.id, calendar);
    listed.push(...events);
  }
  if (read.size === 0) throw new GraphReadRefused("no calendar of this account can be read");

  const singles = listed.filter((e) => e.type === "singleInstance").map((e) => entryOf(e.calendar.id, e.id, outlookSingleVersion(e.changeKey, e.calendar.name)));
  const masters = await versionMasters(session, api, listed.filter((e) => e.type === "seriesMaster"));
  const entries = new Map([...singles, ...masters].map((entry) => [entry.sourceObjectId, entry]));

  // A stored event of a calendar not read in this pass — deselected, gone from the listing, refused — is neither asked
  // nor named, so it leaves: asked, a deselected one would answer and a refused one would answer `403`.
  // So does one a listing named under another calendar: an immutable id survives a move, and Graph may answer it under
  // the old calendar too, which would keep a stale duplicate forever.
  const listedUnder = new Map<string, Set<string>>();
  for (const event of listed) listedUnder.set(event.id, (listedUnder.get(event.id) ?? new Set()).add(event.calendar.id));
  const outside = (id: string): boolean => {
    const address = parseOutlookEventId(id);
    if (address === undefined || !read.has(address.calendarId)) return true;
    return [...(listedUnder.get(address.eventId) ?? [])].some((calendarId) => calendarId !== address.calendarId);
  };
  const rechecked = await recheckStored({ session, storedFilePage, kind: OUTLOOK_EVENT_KIND, named: new Set(entries.keys()), outside, ask: askById(session, api, read) });
  for (const entry of rechecked) entries.set(entry.sourceObjectId, entry);
  return (async function* (): AsyncGenerator<CensusEntry, void> {
    yield* entries.values();
  })();
}

/**
 * The pick, or every listed calendar and every calendar with stored events when nothing is picked.
 * An id the listing does not show is asked by id for its name — absence from the listing (a short one, a page shift)
 * never suppresses a read; a `403` or `404` there leaves it out. A calendar without a string `name`, or whose `id` is
 * not the asked one, is not read and the pass is marked.
 */
async function calendarsToRead(session: SourceSession, api: GraphApi, selection: readonly string[], storedFilePage: StoredFilePage): Promise<readonly Calendar[]> {
  const listed = new Map<string, Record<string, unknown>>();
  let idless = false;
  for await (const page of api.pages<unknown>(`/me/calendars${CALENDAR_QUERY}`, { waitOutThrottle: true })) {
    for (const entry of page) {
      if (isObject(entry) && typeof entry.id === "string") listed.set(entry.id, entry);
      else idless = true;
    }
  }
  // With a pick, an entry without an id cannot be a picked calendar: every picked id absent from the listing is asked.
  if (selection.length === 0 && idless) session.markIncomplete(DAMAGED_CALENDAR);
  const calendars: Calendar[] = [];
  const wanted = selection.length > 0 ? new Set(selection) : new Set([...listed.keys(), ...(await storedCalendarIds(storedFilePage))]);
  for (const id of wanted) {
    const entry = listed.get(id) ?? (await askCalendar(api, id));
    if (entry === undefined) continue;
    if (entry.id !== id || typeof entry.name !== "string") {
      session.markIncomplete(DAMAGED_CALENDAR);
      continue;
    }
    calendars.push({ id, name: entry.name });
  }
  return calendars;
}

/** The calendar of every stored event, once each. */
async function storedCalendarIds(storedFilePage: StoredFilePage): Promise<ReadonlySet<string>> {
  const ids = new Set<string>();
  for await (const file of storedFiles(storedFilePage, OUTLOOK_EVENT_KIND)) {
    const address = parseOutlookEventId(file.sourceObjectId);
    if (address !== undefined) ids.add(address.calendarId);
  }
  return ids;
}

/** `undefined` for a `403` or `404`: the calendar is left out like a refused listing. */
async function askCalendar(api: GraphApi, id: string): Promise<Record<string, unknown> | undefined> {
  try {
    return await api.get<Record<string, unknown>>(`/me/calendars/${enc(id)}?$select=id,name`, { waitOutThrottle: true });
  } catch (error) {
    if (isRefusal(error)) return undefined;
    throw error;
  }
}

/** Singles and masters, paged to the end; `"refused"` for a `403`/`404` on any page — any other failure fails the read. */
async function listEvents(session: SourceSession, api: GraphApi, calendar: Calendar): Promise<readonly Listed[] | "refused"> {
  const events: Listed[] = [];
  const listing = `/me/calendars/${enc(calendar.id)}/events?$select=id,changeKey,type&$top=${EVENTS_PAGE_SIZE}`;
  try {
    for await (const page of api.pages<unknown>(listing, { waitOutThrottle: true })) {
      for (const event of page) {
        if (!isObject(event) || typeof event.id !== "string" || typeof event.changeKey !== "string" || !isEventType(event.type)) {
          session.markIncomplete(DAMAGED_LISTING);
          continue;
        }
        // The listing holds singles and masters; an occurrence or exception, if one appears, is not a file of its own.
        if (event.type === "singleInstance" || event.type === "seriesMaster") events.push({ calendar, id: event.id, changeKey: event.changeKey, type: event.type });
      }
    }
  } catch (error) {
    if (isRefusal(error)) return "refused";
    throw error;
  }
  return events;
}

/** Each master asked once a pass, four at a time; the first failure stops the rest and is thrown. */
async function versionMasters(session: SourceSession, api: GraphApi, masters: readonly Listed[]): Promise<readonly CensusEntry[]> {
  let failed = false;
  const settled = await mapWithBoundedConcurrency(
    masters,
    PROVIDER_CONCURRENCY,
    (master) =>
      seriesEntry(session, api, master.calendar, master.id, master.changeKey).catch((error: unknown) => {
        failed = true;
        throw error;
      }),
    () => failed,
  );
  const entries: CensusEntry[] = [];
  for (const { value, error } of settled) {
    if (error !== undefined) throw error;
    if (value !== undefined && value !== "keep") entries.push(value);
  }
  return entries;
}

/**
 * A master's version: its `changeKey`, every exception's `(id, changeKey)`, the cancelled ids and the calendar name.
 * `undefined` for a `404` (gone since it was listed); `"keep"` — and the pass marked — for an answer no version can be
 * built from: another event's `id`, no `exceptionOccurrences` array or a truncated one, an exception without a string
 * `id` or `changeKey`, cancellations that are not strings. Absent cancellations are none, as in the projection.
 */
async function seriesEntry(session: SourceSession, api: GraphApi, calendar: Calendar, eventId: string, changeKey: string): Promise<CensusEntry | "keep" | undefined> {
  const answer = await api.getOrGone<{ id?: unknown; exceptionOccurrences?: unknown; cancelledOccurrences?: unknown }>(`${eventPath(calendar.id, eventId)}?${MASTER_VERSION_QUERY}`, { waitOutThrottle: true });
  if (answer === undefined) return undefined;
  const exceptions = answer.exceptionOccurrences;
  const cancelled = answer.cancelledOccurrences ?? [];
  const usable = answer.id === eventId && !(TRUNCATED_EXCEPTIONS in answer) && Array.isArray(exceptions) && exceptions.every(isPair);
  if (!usable || !Array.isArray(cancelled) || !cancelled.every((id) => typeof id === "string")) {
    session.markIncomplete(UNVERSIONED_SERIES);
    return "keep";
  }
  const pairs = exceptions.map((x) => ({ id: x.id, changeKey: x.changeKey }));
  return entryOf(calendar.id, eventId, outlookSeriesVersion({ changeKey, exceptions: pairs, cancelled, calendarName: calendar.name }));
}

/**
 * **A stored event the listings did not name, asked by id**  — only for a calendar this pass read
 * and an event no listing named under another calendar (`outside` keeps the rest away). `404` → gone; no string `id` (or not the asked one), `changeKey`, or a `type` none
 * of the four → `"keep"`; a single → named; a master → the version request; an occurrence or exception is not a
 * file of this census, as the listing ignores one.
 */
function askById(session: SourceSession, api: GraphApi, read: ReadonlyMap<string, Calendar>): (id: string) => Promise<CensusEntry | "keep" | undefined> {
  return async (id) => {
    const { calendarId, eventId } = parseOutlookEventId(id)!;
    const calendar = read.get(calendarId)!;
    const head = await api.getOrGone<{ id?: unknown; changeKey?: unknown; type?: unknown }>(`${eventPath(calendarId, eventId)}?$select=id,changeKey,type`, { waitOutThrottle: true });
    if (head === undefined) return undefined;
    if (head.id !== eventId || typeof head.changeKey !== "string" || !isEventType(head.type)) return "keep";
    if (head.type === "singleInstance") return entryOf(calendarId, eventId, outlookSingleVersion(head.changeKey, calendar.name));
    if (head.type === "seriesMaster") return seriesEntry(session, api, calendar, eventId, head.changeKey);
    return undefined;
  };
}

// ── One event ────────────────────────────────────────────────────────────────────────────────────

async function fetchEvent(session: SourceSession, context: ExtractorContext<OutlookCalendarConfig>, ref: ObjectRef, memo: NameMemo): Promise<Entity<OutlookSeriesRaw>> {
  // The only reader of the frozen folder name here (path-name-is-only-a-path.test.ts counts this file).
  // A made-up path segment costs a person's folder layout permanently; a refused read costs a pulse.
  const { pathName, providerAccountId } = context;
  if (pathName === null || pathName === "") throw new GraphReadRefused(`connection ${context.connectionId} has no folder name`);
  if (providerAccountId === undefined || providerAccountId === "") throw new GraphReadRefused(`connection ${context.connectionId} has no provider account`);
  const api = new GraphApi(session);
  try {
    const raw = await proven(api, () => readEvent(session, api, ref.sourceObjectId, memo, { account: providerAccountId, connectionName: pathName }));
    return entityOf(ref.sourceObjectId, raw);
  } catch (error) {
    if (error instanceof SourceReadAborted) throw error;
    throw new ObjectReadFailure(error, `the Outlook event ${ref.sourceObjectId}`);
  }
}

/**
 * The event; for a master a second request in the documented form, which the projection is built from (the type is
 * not known before the first answer); the calendar's name from the census's memo, else asked.
 */
async function readEvent(session: SourceSession, api: GraphApi, id: string, memo: NameMemo, owner: { account: string; connectionName: string }): Promise<OutlookSeriesRaw> {
  const address = parseOutlookEventId(id);
  // No request reaches an address this Source could not have made: the event is gone, not retried.
  if (address === undefined) throw new GraphObjectGone("an event at an address this Source could not have made");
  const { calendarId, eventId } = address;
  const ask = async (select: string): Promise<WireEvent> => {
    const wire = await api.get<WireEvent>(`${eventPath(calendarId, eventId)}?${select}`, { textBody: true });
    // Another event's answer would land under this id's path and the Exporter would refuse it, failing the whole read.
    if (wire.id !== eventId) throw new GraphIncompleteObject("id");
    return wire;
  };
  const first = await ask(`$select=${EVENT_SELECT}`);
  const wire = first.type === "seriesMaster" ? await ask(`$select=${EVENT_SELECT},exceptionOccurrences,cancelledOccurrences&$expand=exceptionOccurrences`) : first;
  if (TRUNCATED_EXCEPTIONS in wire) throw new GraphIncompleteObject("exceptionOccurrences");
  const name = await calendarName(session, api, calendarId, memo);
  return projectOutlookSeries(wire, { id: calendarId, name }, owner);
}

/**
 * From the memo, else `GET /me/calendars/{id}` without waiting; a `404` is the event gone with its calendar. An answer
 * for another calendar (or none) is that event's retry: its name would land in this calendar's path and version.
 */
async function calendarName(session: SourceSession, api: GraphApi, calendarId: string, memo: NameMemo): Promise<string> {
  const key = memoKey(session.connectionId, calendarId);
  const remembered = memo.get(key);
  if (remembered !== undefined && Date.now() - remembered.at < MEMO_TTL_MS) return remembered.name;
  memo.delete(key);
  const calendar = await api.getOrGone<{ id?: unknown; name?: unknown }>(`/me/calendars/${enc(calendarId)}?$select=id,name`);
  if (calendar === undefined) throw new GraphObjectGone("the calendar of this event (404)");
  if (calendar.id !== calendarId) throw new GraphIncompleteObject("calendar.id");
  if (typeof calendar.name !== "string") throw new GraphIncompleteObject("calendar.name");
  memo.set(key, { at: Date.now(), name: calendar.name });
  return calendar.name;
}

function entityOf(id: string, raw: OutlookSeriesRaw): Entity<OutlookSeriesRaw> {
  return {
    stableId: providerObjectId(id),
    sourceType: OUTLOOK_CALENDAR_SOURCE_TYPE,
    title: subjectOf(raw.event.subject),
    kind: OUTLOOK_EVENT_KIND,
    contentAt: new Date(raw.event.start),
    breadcrumbs: [],
    sourceUrl: raw.event.webLink === "" ? undefined : raw.event.webLink,
    body: undefined,
    raw,
  };
}

export function outlookCalendarExtractor(): CensusExtractor<OutlookCalendarConfig, OutlookSeriesRaw> {
  const memo: NameMemo = new Map();
  return {
    census: (session, context) => census(session, context, memo),
    fetchObject: (session, context, ref) => fetchEvent(session, context, ref, memo),
  };
}
