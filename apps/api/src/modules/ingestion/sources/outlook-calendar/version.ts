import { createHash } from "node:crypto";
import { byCodeUnit } from "../microsoft-graph/render.js";

/** **Ids and versions of events**. */

/** `<calendarId>~<eventId>`. */
export function outlookEventId(calendarId: string, eventId: string): string {
  return `${calendarId}~${eventId}`;
}

/** By the last `~` (a Graph event id has none; a calendar id may); `undefined` for an id this Source could not have made. */
export function parseOutlookEventId(id: string): { readonly calendarId: string; readonly eventId: string } | undefined {
  const at = id.lastIndexOf("~");
  if (at <= 0 || at === id.length - 1) return undefined;
  return { calendarId: id.slice(0, at), eventId: id.slice(at + 1) };
}

export function outlookSingleVersion(changeKey: string, calendarName: string): string {
  return `${changeKey}|${calendarName}`;
}

/** `sha256` hex; the order of the input does not change the result. A JSON encoding of the sorted input keeps it unambiguous. */
export function outlookSeriesVersion(input: {
  readonly changeKey: string;
  readonly exceptions: readonly { readonly id: string; readonly changeKey: string }[];
  readonly cancelled: readonly string[];
  readonly calendarName: string;
}): string {
  const exceptions = input.exceptions.map((e) => [e.id, e.changeKey]).sort((a, b) => byCodeUnit(a[0]!, b[0]!) || byCodeUnit(a[1]!, b[1]!));
  const canonical = JSON.stringify([input.changeKey, exceptions, [...input.cancelled].sort(byCodeUnit), input.calendarName]);
  return createHash("sha256").update(canonical).digest("hex");
}
