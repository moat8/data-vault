import { stableIdToken } from "../../../export/path-rules.js";
import { subjectOf } from "../microsoft-graph/graph-read.js";
import type { OutlookMessageRaw } from "./raw.js";

/**
 * **Where a message lands** `outlook_mail/<name>__<account>/YYYY/MM/<subject>__<id>.md`. Segments are raw:
 * sanitising and byte caps are the Exporter's; only the id token is built here, with the function it validates by.
 */
const OUTLOOK_MAIL_CORPUS_SEGMENT = "outlook_mail";

export function outlookMessagePath(raw: OutlookMessageRaw): readonly string[] {
  const instant = raw.receivedAt ?? raw.sentAt;
  if (instant === null) throw new Error("an Outlook message with neither receivedAt nor sentAt cannot be placed");
  const at = new Date(instant);
    return [
    OUTLOOK_MAIL_CORPUS_SEGMENT,
    `${raw.connectionName}__${raw.account}`,
    String(at.getUTCFullYear()).padStart(4, "0"),
    String(at.getUTCMonth() + 1).padStart(2, "0"),
    `${subjectOf(raw.subject)}__${stableIdToken(raw.id)}.md`,
  ];
}
