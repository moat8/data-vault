import type { OutlookAddress } from "../microsoft-graph/wire.js";

/**
 * **The `Entity.raw` seam of Outlook Calendar: one file per series, or per single event**. Frozen by the scaffold; since changed once, by `e3c461f9` (`timeZone`).
 *
 * Every timestamp is an ISO-8601 UTC string the projection has checked (`createdAt` and `originalStart`
 * are `null` where the service returned none); `exceptions` are ordered by `originalStart`, then `id`;
 * `cancelled` by string. `timeZone` is the event's own zone (`originalStartTimeZone`), `null` when Graph names none
 * and for an all-day event; it never moves `start`/`end`, which are UTC.
 */

export const OUTLOOK_EVENT_KIND = "event";

export interface OutlookEventRecord {
  readonly subject: string;
  readonly body: { readonly kind: "text" | "html" | "none"; readonly content: string };
  readonly start: string;
  readonly end: string;
  readonly timeZone: string | null;
  readonly isAllDay: boolean;
  readonly organizer: OutlookAddress | null;
  readonly attendees: readonly { readonly name: string; readonly address: string; readonly type: string; readonly response: string }[];
  readonly location: string;
  readonly joinUrl: string;
  readonly webLink: string;
  readonly iCalUId: string;
  readonly isCancelled: boolean;
  readonly showAs: string;
  readonly sensitivity: string;
  readonly hasAttachments: boolean;
  readonly createdAt: string | null;
  readonly originalStart: string | null;
}

export interface OutlookSeriesRaw {
  readonly account: string;
  readonly connectionName: string;
  readonly calendar: { readonly id: string; readonly name: string };
  readonly id: string;
  readonly recurring: boolean;
  readonly recurrence: {
    readonly pattern: Readonly<Record<string, unknown>>;
    readonly range: Readonly<Record<string, unknown>>;
  } | null;
  readonly event: OutlookEventRecord;
  readonly exceptions: readonly OutlookEventRecord[];
  readonly cancelled: readonly string[];
}
