import type { VaultFile } from "../../../export/vault-file.js";
import type { Entity } from "../../entity.js";
import { subjectOf } from "../microsoft-graph/graph-read.js";
import { byCodeUnit, fenced, oneLine, printedAddress, quoted } from "../microsoft-graph/render.js";
import { outlookEventPath } from "./paths.js";
import { OUTLOOK_EVENT_KIND, type OutlookEventRecord, type OutlookSeriesRaw } from "./raw.js";

/** **The file**: one file per series, or per single event. */
export function normalizeOutlookEventEntity(entity: Entity<OutlookSeriesRaw>): readonly VaultFile[] {
  const { raw } = entity;
  return [{ segments: outlookEventPath(raw), content: new TextEncoder().encode(renderOutlookSeries(raw)), kind: OUTLOOK_EVENT_KIND }];
}

/**
 * No clock, no locale: the same raw gives the same
 * bytes. Every line and section is printed only when Graph gave the field; dial-in codes are not in the raw at all.
 */
export function renderOutlookSeries(raw: OutlookSeriesRaw): string {
  const { event } = raw;
  const blocks = [
    frontMatter(raw),
    `# ${oneLine(subjectOf(event.subject))}`,
    factList(raw),
    section("##", "Description", description(event)),
    section("##", "Attendees", attendees(event)),
    section("##", "Recurrence", recurrence(raw)),
    attachments(event),
    section("##", "Changed occurrences", raw.exceptions.map(changedOccurrence).join("\n\n")),
    section("##", "Cancelled occurrences", raw.cancelled.map((id) => `- ${cancelledDate(id)}`).join("\n")),
  ];
  return `${blocks.filter((block) => block !== "").join("\n\n")}\n`;
}

const section = (level: string, name: string, body: string): string => (body === "" ? "" : `${level} ${name}\n\n${body}`);

/** An all-day event's start is a date, not an instant: Graph gives midnight in its zone, which the projection read as UTC. */
const when = (event: OutlookEventRecord, instant: string): string => (event.isAllDay ? instant.slice(0, 10) : instant);

function frontMatter(raw: OutlookSeriesRaw): string {
  const { event } = raw;
  const lines = [
    "---",
    `moat8_kind: event_series`,
    "moat8_source_type: outlook_calendar",
    `moat8_source_object_id: ${quoted(raw.id)}`,
    `moat8_account: ${quoted(raw.connectionName)}`,
    `moat8_calendar_id: ${quoted(raw.calendar.id)}`,
    `moat8_calendar: ${quoted(raw.calendar.name)}`,
    `moat8_title: ${quoted(subjectOf(event.subject))}`,
    ...(event.webLink === "" ? [] : [`moat8_source_url: ${quoted(event.webLink)}`]),
    ...(event.iCalUId === "" ? [] : [`moat8_ical_uid: ${quoted(event.iCalUId)}`]),
    `moat8_recurring: ${raw.recurring}`,
    `moat8_all_day: ${event.isAllDay}`,
    `moat8_starts_at: ${quoted(when(event, event.start))}`,
    `moat8_ends_at: ${quoted(when(event, event.end))}`,
    // The event's own zone; the projection leaves none beside a bare date, as Google prints none.
    ...(event.timeZone === null ? [] : [`moat8_time_zone: ${quoted(event.timeZone)}`]),
    "---",
  ];
  return lines.join("\n");
}

/** The master's facts: the calendar first, then the same lines a changed occurrence carries. */
function factList(raw: OutlookSeriesRaw): string {
  const calendar = `- **Calendar:** ${oneLine(raw.calendar.name)} (\`${raw.calendar.id}\`)`;
  return [calendar, ...eventFacts(raw.event, false)].join("\n");
}

function eventFacts(event: OutlookEventRecord, withTitle: boolean): readonly string[] {
  const lines = [`- **Starts:** ${event.isAllDay ? when(event, event.start) : `${event.start} (UTC)`}`];
  // An all-day end is exclusive (midnight of the day after the last), and the line says so, as Google's does.
  lines.push(`- **Ends:** ${event.isAllDay ? `${when(event, event.end)} (exclusive — the last day is ${lastDay(event.end)})` : `${event.end} (UTC)`}`);
  if (event.timeZone !== null) lines.push(`- **Time zone:** ${oneLine(event.timeZone)}`);
  if (withTitle) lines.push(`- **Title:** ${oneLine(subjectOf(event.subject))}`);
  if (event.showAs !== "") lines.push(`- **Shows as:** ${oneLine(event.showAs)}`);
  lines.push(`- **Status:** ${event.isCancelled ? "cancelled" : "confirmed"}`);
  if (event.sensitivity !== "") lines.push(`- **Sensitivity:** ${oneLine(event.sensitivity)}`);
  if (event.location !== "") lines.push(`- **Location:** ${oneLine(event.location)}`);
  if (event.organizer !== null && printedAddress(event.organizer) !== "") lines.push(`- **Organiser:** ${printedAddress(event.organizer)}`);
  if (event.joinUrl !== "") lines.push(`- **Join link:** ${oneLine(event.joinUrl)}`);
  if (event.createdAt !== null) lines.push(`- **Created:** ${event.createdAt}`);
  return lines;
}

/** The day before the exclusive end, by UTC arithmetic on the instant: no clock, no zone. */
const lastDay = (end: string): string => new Date(Date.parse(end) - 86_400_000).toISOString().slice(0, 10);

function description({ body }: OutlookEventRecord): string {
  if (body.kind === "none") return "";
  return fenced(body.content, body.kind);
}

/** By address, then by the printed line: arrival order never reaches the file. */
function attendees({ attendees: list }: OutlookEventRecord): string {
  const lines = list.map((a) => ({ address: a.address, line: attendeeLine(a) }));
  lines.sort((a, b) => byCodeUnit(a.address, b.address) || byCodeUnit(a.line, b.line));
  return lines.map((a) => a.line).join("\n");
}

function attendeeLine(a: OutlookEventRecord["attendees"][number]): string {
  const parts = [printedAddress(a)];
  if (a.response !== "") parts.push(`— ${a.response}`);
  if (a.type !== "") parts.push(`(${a.type})`);
  return `- ${oneLine(parts.filter((part) => part !== "").join(" "))}`;
}

const PATTERN_KEYS = ["type", "interval", "daysOfWeek", "dayOfMonth", "month", "index", "firstDayOfWeek"];
const RANGE_KEYS = ["type", "startDate", "endDate", "numberOfOccurrences", "recurrenceTimeZone"];

/** The rule as Graph states it, in a fixed key order (known keys first, then the rest by code unit), so object key order never moves the bytes. */
function recurrence({ recurrence: rule }: OutlookSeriesRaw): string {
  if (rule === null) return "";
  return fenced([ruleLine("pattern", rule.pattern, PATTERN_KEYS), ruleLine("range", rule.range, RANGE_KEYS)].join("\n"), "");
}

function ruleLine(label: string, part: Readonly<Record<string, unknown>>, known: readonly string[]): string {
  const keys = [...known.filter((key) => key in part), ...Object.keys(part).filter((key) => !known.includes(key)).sort(byCodeUnit)];
  return [`${label}:`, ...keys.map((key) => `${key}=${ruleValue(part[key])}`)].join(" ");
}

const ruleValue = (value: unknown): string => (Array.isArray(value) ? value.map(String).join(",") : typeof value === "string" ? value : JSON.stringify(value));

/** Names and content are out of scope: one line that attachments exist. */
function attachments({ hasAttachments }: OutlookEventRecord): string {
  return hasAttachments ? "Attachments: this event has attachments; their names and content are not saved" : "";
}

/** An exception in full, not as a diff: the same facts, then its own description, attendees and attachments line. */
function changedOccurrence(event: OutlookEventRecord): string {
  const blocks = [
    `### Changed — originally ${event.originalStart ?? "unknown"}`,
    eventFacts(event, true).join("\n"),
    section("####", "Description", description(event)),
    section("####", "Attendees", attendees(event)),
    attachments(event),
  ];
  return blocks.filter((block) => block !== "").join("\n\n");
}

/** Graph names a cancelled occurrence `OID.<master id>.<date>`: print the date, or the id itself if it has none. */
function cancelledDate(id: string): string {
  const tail = id.slice(id.lastIndexOf(".") + 1);
  return /^\d{4}-\d\d-\d\d/.test(tail) ? tail : `\`${id}\``;
}
