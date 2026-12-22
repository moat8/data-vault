import { HttpResponseError } from "../../transport.js";
import type { GraphApi } from "./graph-api.js";

/** **What the two Outlook reads share**: the proof of a `403`, the memo's life, the empty subject. */

/** ponytail: a census's names (folder tree, calendar names) by Connection for ten minutes in-process, as Jira's `SITES_TTL_MS`; a per-pass handoff from the census if the port grows one. */
export const MEMO_TTL_MS = 600_000;

/** A fixed English constant, never localised: a locale change would otherwise move every such file. */
export const OUTLOOK_NO_SUBJECT = "(no subject)";

/** The subject as given, or `OUTLOOK_NO_SUBJECT` for a blank one: the title, the heading and the file name agree. */
export const subjectOf = (subject: string): string => (subject.trim() === "" ? OUTLOOK_NO_SUBJECT : subject);

/** A `403` is proved with `GET /me` (trap 2): `/me` answers — the `403` stands; it fails — its own error is thrown. */
export async function proven<T>(api: GraphApi, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (first) {
    if (!(first instanceof HttpResponseError) || first.response.status !== 403) throw first;
    await api.get("/me");
    throw first;
  }
}
