import { GraphBadDate, GraphIncompleteObject } from "../microsoft-graph/graph-errors.js";
import { byCodeUnit } from "../microsoft-graph/render.js";
import { type WireAddress, isObject, person, stringOrBlank } from "../microsoft-graph/wire.js";
import type { OutlookEventRecord, OutlookSeriesRaw } from "./raw.js";
import { outlookEventId } from "./version.js";

/** **A series or an event from the wire** */

interface WireDateTime {
  dateTime?: string | null;
  timeZone?: string | null;
}

export interface WireEvent {
  id?: string | null;
  changeKey?: string | null;
  type?: string | null;
  subject?: string | null;
  body?: { contentType?: string | null; content?: string | null } | null;
  start?: WireDateTime | null;
  end?: WireDateTime | null;
  isAllDay?: boolean | null;
  originalStart?: string | null;
  originalStartTimeZone?: string | null;
  recurrence?: { pattern?: Record<string, unknown> | null; range?: Record<string, unknown> | null } | null;
  organizer?: WireAddress | null;
  attendees?: readonly (WireAddress & { type?: string | null; status?: { response?: string | null } | null })[] | null;
  location?: { displayName?: string | null } | null;
  locations?: readonly { displayName?: string | null }[] | null;
  onlineMeeting?: { joinUrl?: string | null } | null;
  webLink?: string | null;
  iCalUId?: string | null;
  isCancelled?: boolean | null;
  showAs?: string | null;
  sensitivity?: string | null;
  hasAttachments?: boolean | null;
  createdDateTime?: string | null;
  exceptionOccurrences?: readonly WireEvent[] | null;
  cancelledOccurrences?: readonly string[] | null;
}

export interface WireCalendar {
  id?: string | null;
  name?: string | null;
  owner?: { name?: string | null; address?: string | null } | null;
  isDefaultCalendar?: boolean | null;
}

/** For a master, `exceptionOccurrences,cancelledOccurrences` are added by the fetch (Task 12). */
export const EVENT_SELECT =
  "id,changeKey,type,subject,body,start,end,isAllDay,originalStart,originalStartTimeZone,recurrence,organizer,attendees,location,locations,onlineMeeting,webLink,iCalUId,isCancelled,showAs,sensitivity,hasAttachments,createdDateTime";

/** The documented form (Get event, example 3): the exceptions in `$select` **and** `$expand`, no nested `$select`. */
export const MASTER_VERSION_QUERY = "$select=id,changeKey,exceptionOccurrences,cancelledOccurrences&$expand=exceptionOccurrences";

type Owner = { readonly account: string; readonly connectionName: string };

const boolOrFalse = (value: unknown, field: string): boolean => {
  if (value === null || value === undefined) return false;
  if (typeof value !== "boolean") throw new GraphIncompleteObject(field);
  return value;
};

const ISO = /^[+-]?\d{4,6}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.(\d+))?)?(Z|[+-]\d\d:\d\d)?$/;

/**
 * Graph's calendar `dateTime` has no offset and up to 7 fractional digits: read as UTC explicitly (never local time), the
 * fraction cut to milliseconds. Year 0–9999 as ISO UTC, else `null`.
 */
function utcIso(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = ISO.exec(value);
  if (match === null) return null;
  const withZone = match[2] === undefined ? `${value}Z` : value;
  const date = new Date(match[1] === undefined ? withZone : withZone.replace(`.${match[1]}`, `.${match[1].slice(0, 3).padEnd(3, "0")}`));
  const year = date.getUTCFullYear();
  return Number.isNaN(year) || year < 0 || year > 9999 ? null : date.toISOString();
}

/** ⚠ We send no `Prefer: outlook.timezone`, so Graph states every time in UTC: a wall time in any other zone (or none) is never read as UTC. */
function instant(part: unknown, field: string): string {
  if (!isObject(part)) throw new GraphIncompleteObject(`${field}.dateTime`);
  if (part.dateTime === null || part.dateTime === undefined) throw new GraphIncompleteObject(`${field}.dateTime`);
  if (part.timeZone !== "UTC") throw new GraphIncompleteObject(`${field}.timeZone`);
  const iso = utcIso(part.dateTime);
  if (iso === null) throw new GraphBadDate(`${field}.dateTime`);
  return iso;
}

/** Absent is not empty: `attendees` is an array (`[]` = none), `body` an object whose `content` is a string or `null` (= empty), `isAllDay` a boolean. */
function record(wire: WireEvent, prefix: string): OutlookEventRecord {
  const w = wire as Record<string, unknown>;
  const start = instant(w.start, `${prefix}start`);
  const end = instant(w.end, `${prefix}end`);
  const b = w.body;
  if (!isObject(b) || (b.contentType !== "text" && b.contentType !== "html")) throw new GraphIncompleteObject(`${prefix}body`);
  if (b.content !== null && typeof b.content !== "string") throw new GraphIncompleteObject(`${prefix}body.content`);
  const content = b.content ?? "";
  const body: OutlookEventRecord["body"] = { kind: content === "" ? "none" : b.contentType, content };
  if (typeof w.isAllDay !== "boolean") throw new GraphIncompleteObject(`${prefix}isAllDay`);
  const isAllDay = w.isAllDay;
  // The event's own zone, verbatim; none beside a bare date (Google's rule).
  const zone = stringOrBlank(w.originalStartTimeZone, `${prefix}originalStartTimeZone`);
  if (!Array.isArray(w.attendees)) throw new GraphIncompleteObject(`${prefix}attendees`);
  const attendees = (w.attendees as readonly unknown[]).map((entry) => {
    const { name, address } = person(entry, "attendees");
    const e = entry as Record<string, unknown>;
    if (e.status !== null && e.status !== undefined && !isObject(e.status)) throw new GraphIncompleteObject("attendees");
    return { name, address, type: stringOrBlank(e.type, "attendees"), response: stringOrBlank((e.status as Record<string, unknown> | null | undefined)?.response, "attendees") };
  });
  const location = w.location;
  if (location !== null && location !== undefined && !isObject(location)) throw new GraphIncompleteObject("location");
  const online = w.onlineMeeting;
  if (online !== null && online !== undefined && !isObject(online)) throw new GraphIncompleteObject("onlineMeeting");
  const createdAt = w.createdDateTime === null || w.createdDateTime === undefined ? null : utcIso(w.createdDateTime);
  if (createdAt === null && w.createdDateTime !== null && w.createdDateTime !== undefined) throw new GraphIncompleteObject("createdDateTime");
  const originalStart = w.originalStart === null || w.originalStart === undefined ? null : utcIso(w.originalStart);
  if (originalStart === null && w.originalStart !== null && w.originalStart !== undefined) throw new GraphIncompleteObject(`${prefix}originalStart`);
  return {
    subject: stringOrBlank(w.subject, "subject"),
    body,
    start,
    end,
    timeZone: isAllDay || zone.trim() === "" ? null : zone,
    isAllDay,
    organizer: w.organizer === null || w.organizer === undefined ? null : person(w.organizer, "organizer"),
    attendees,
    location: stringOrBlank((location as Record<string, unknown> | null | undefined)?.displayName, "location"),
    joinUrl: stringOrBlank((online as Record<string, unknown> | null | undefined)?.joinUrl, "onlineMeeting"),
    webLink: stringOrBlank(w.webLink, "webLink"),
    iCalUId: stringOrBlank(w.iCalUId, "iCalUId"),
    isCancelled: boolOrFalse(w.isCancelled, "isCancelled"),
    showAs: stringOrBlank(w.showAs, "showAs"),
    sensitivity: stringOrBlank(w.sensitivity, "sensitivity"),
    hasAttachments: boolOrFalse(w.hasAttachments, "hasAttachments"),
    createdAt,
    originalStart,
  };
}

/** ⚠ The whole response is checked before anything is built: one bad part is `GraphIncompleteObject`/`GraphBadDate`, never a partial raw (trap 14). */
export function projectOutlookSeries(wire: WireEvent, calendar: { readonly id: string; readonly name: string }, owner: Owner): OutlookSeriesRaw {
  if (typeof wire.id !== "string" || wire.id.trim() === "") throw new GraphIncompleteObject("id");
  if (typeof wire.type !== "string") throw new GraphIncompleteObject("type");
  const event = record(wire, "");
  const recurring = wire.type === "seriesMaster";
  let recurrence: OutlookSeriesRaw["recurrence"] = null;
  let exceptions: OutlookEventRecord[] = [];
  let cancelled: string[] = [];
  if (recurring) {
    if (!isObject(wire.recurrence) || !isObject(wire.recurrence.pattern) || !isObject(wire.recurrence.range)) throw new GraphIncompleteObject("recurrence");
    recurrence = { pattern: wire.recurrence.pattern, range: wire.recurrence.range };
    if (!Array.isArray(wire.exceptionOccurrences)) throw new GraphIncompleteObject("exceptionOccurrences");
    const withIds = (wire.exceptionOccurrences as readonly WireEvent[]).map((entry) => {
      if (!isObject(entry) || typeof entry.id !== "string" || entry.id === "") throw new GraphIncompleteObject("exceptionOccurrences.id");
      if (entry.originalStart === null || entry.originalStart === undefined) throw new GraphIncompleteObject("exceptionOccurrences.originalStart");
      return { id: entry.id, record: record(entry, "exceptionOccurrences.") };
    });
    exceptions = withIds
      .sort((a, b) => byCodeUnit(a.record.originalStart!, b.record.originalStart!) || byCodeUnit(a.id, b.id))
      .map((x) => x.record);
    const c = wire.cancelledOccurrences;
    if (c !== null && c !== undefined) {
      if (!Array.isArray(c) || c.some((x) => typeof x !== "string")) throw new GraphIncompleteObject("cancelledOccurrences");
      cancelled = [...(c as readonly string[])].sort(byCodeUnit);
    }
  }
  return {
    account: owner.account,
    connectionName: owner.connectionName,
    calendar: { id: calendar.id, name: calendar.name },
    id: outlookEventId(calendar.id, wire.id),
    recurring,
    recurrence,
    event,
    exceptions,
    cancelled,
  };
}
