import { stableIdToken } from "../../../export/path-rules.js";
import { subjectOf } from "../microsoft-graph/graph-read.js";
import type { OutlookSeriesRaw } from "./raw.js";

/**
 * **Where an event lands** `outlook_calendar/<name>__<account>/<calendar>__<calendar id>/YYYY/MM/<subject>__<id>.md`. Segments are raw: sanitising and byte caps are the Exporter's; only the id tokens are built here.
 */
const OUTLOOK_CALENDAR_CORPUS_SEGMENT = "outlook_calendar";

export function outlookEventPath(raw: OutlookSeriesRaw): readonly string[] {
  const at = new Date(raw.event.start);
    return [
    OUTLOOK_CALENDAR_CORPUS_SEGMENT,
    `${raw.connectionName}__${raw.account}`,
    `${raw.calendar.name}__${stableIdToken(raw.calendar.id)}`,
    String(at.getUTCFullYear()).padStart(4, "0"),
    String(at.getUTCMonth() + 1).padStart(2, "0"),
    `${subjectOf(raw.event.subject)}__${stableIdToken(raw.id)}.md`,
  ];
}
