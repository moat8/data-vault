import { ObjectReadFailure, SourceReadAborted, type SourceOutcome } from "../../source-outcome.js";
import { HttpResponseError, ResponseTooLarge, isTransientTransportFailure } from "../../transport.js";

/**
 * **The classifier and the read's own failures**  — block G owns this file.
 * Every constructor takes the name of a field or a block, never a provider body (trap 9).
 */

/** A body that is not JSON, or not the shape the call expects. */
export class GraphResponseUnreadable extends Error {
  constructor(what: string) {
    super(`Microsoft Graph answered ${what} with a body this Source cannot read`);
    this.name = "GraphResponseUnreadable";
  }
}

/** A read the Source refuses to complete, with the reason a person can act on. */
export class GraphReadRefused extends Error {
  constructor(why: string) {
    super(`the Outlook read was refused: ${why}`);
    this.name = "GraphReadRefused";
  }
}

/** A timestamp that does not parse, or whose year is outside 0–9999. */
export class GraphBadDate extends Error {
  constructor(field: string) {
    super(`a Microsoft Graph object carries an unusable date in ${field}`);
    this.name = "GraphBadDate";
  }
}

/** A part the file is built from, absent from a `200` (absent is not empty). */
export class GraphIncompleteObject extends Error {
  constructor(part: string) {
    super(`a Microsoft Graph object arrived without its ${part}`);
    this.name = "GraphIncompleteObject";
  }
}

/** The object of a fetch is gone: no request can reach it. */
export class GraphObjectGone extends Error {
  constructor(what: string) {
    super(`Microsoft Graph no longer has ${what}`);
    this.name = "GraphObjectGone";
  }
}

/** `Retry-After` in seconds as a positive finite number, else nothing (`Number("") === 0` is a hot retry). */
export function graphRetryAfterMs(headers: Readonly<Record<string, string>>): number | undefined {
  const seconds = Number(headers["retry-after"]?.trim() || Number.NaN);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : undefined;
}

/** An object, not a listing: a message, its attachments, an event of a calendar, a mail folder. */
const OBJECT_PATH = /\/v1\.0\/me\/(?:messages\/[^/]+(?:\/attachments)?|calendars\/[^/]+\/events\/[^/]+|mailFolders\/[^/]+)$/;

export function pathnameOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
}

/** ⚠ It may not throw — it runs inside the runtime's own `catch`. By status and path shape, never by a body. */
export function classifyGraphError(error: unknown): SourceOutcome {
  if (error instanceof ObjectReadFailure) return classifyGraphError(error.failure);
  if (error instanceof SourceReadAborted) return error.outcome;
  if (error instanceof GraphBadDate) return { kind: "unretrievable", reason: error.message, code: "refused_by_source" };
  if (error instanceof GraphObjectGone) return { kind: "itemGone", reason: error.message };
  // The mandatory arm of the registry's probes: the object exists, its bytes will not fit through here.
  if (error instanceof ResponseTooLarge) return { kind: "unretrievable", reason: error.message, code: "too_large" };
  if (error instanceof GraphIncompleteObject || error instanceof GraphResponseUnreadable) {
    return { kind: "retry", reason: error.message };
  }
  if (error instanceof GraphReadRefused) return { kind: "fatal", reason: error.message };
  if (isTransientTransportFailure(error)) return { kind: "retry", reason: "the Microsoft Graph transport could not complete" };
  if (error instanceof HttpResponseError) return classifyStatus(error);
  return { kind: "fatal", reason: `the Outlook read failed unexpectedly (${error instanceof Error ? error.name : typeof error})` };
}

function classifyStatus(error: HttpResponseError): SourceOutcome {
  const { status, headers } = error.response;
  if (status === 401) return { kind: "credentialStale", reason: "Microsoft Graph refused the token (401)" };
  if (status === 403) return { kind: "forbidden", reason: "Microsoft Graph refused access (403)" };
  if (status === 404) {
    return OBJECT_PATH.test(pathnameOf(error.request.url))
      ? { kind: "itemGone", reason: "Microsoft Graph no longer has this object (404)" }
      : { kind: "fatal", reason: "Microsoft Graph has no such listing (404) — the pick may be stale, or the account has no mailbox" };
  }
  const retryAfterMs = graphRetryAfterMs(headers);
  const wait = retryAfterMs === undefined ? {} : { retryAfterMs };
  if (status === 429) return { kind: "throttled", reason: "Microsoft Graph is rate limiting this app (429)", ...wait };
  if (status >= 500 || status === 408) return { kind: "retry", reason: `Microsoft Graph answered ${status}`, ...wait };
  return { kind: "fatal", reason: `Microsoft Graph answered ${status}` };
}
