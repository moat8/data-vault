import { ObjectReadFailure, SourceReadAborted, type SourceOutcome } from "../../source-outcome.js";
import { HttpResponseError, ResponseTooLarge, isTransientTransportFailure } from "../../transport.js";
import { jiraRetryAfterMs } from "../jira/errors.js";
import { ConfluenceBadDate, ConfluenceResponseUnreadable } from "./confluence-api.js";
import { ConfluenceObjectUnaddressable } from "./normalizer.js";

/**
 * **The classifier**  — Jira's table, for Confluence's paths. It reads a status, a header
 * token and the *shape* of a path, never a body.
 *
 * | Confluence answers | Outcome |
 * |---|---|
 * | 401 | `credentialStale` |
 * | 403 | `forbidden` — on a fetch the Extractor first proves it with a one-space listing; from the census it is the read's |
 * | 404 on a page or a blog post | `itemGone` (v2 answers 404 for a page the person may not view) |
 * | 404 on a listing | `fatal` — the person's pick is stale |
 * | 404 on a space | `fatal` — asked only while loading a page, so it must not call that page gone; the next census drops the space |
 * | 429 | `throttled`, `Retry-After` honoured |
 * | 5xx, 408, transport, an unreadable body | `retry` |
 * | `ResponseTooLarge` | `unretrievable` (`too_large`) |
 * | a date no one can place | `unretrievable` (`refused_by_source`) |
 * | anything else | `fatal`, with the status |
 */

/**
 * A read that cannot go on: no site, a picked site the grant lost, a Connection with no folder. Thrown
 * unwrapped it is `fatal` — read-wide on purpose, so nothing is deleted on a guess.
 */
export class ConfluenceReadRefused extends Error {
  constructor(why: string) {
    super(`this Confluence read cannot go on: ${why}`);
    this.name = "ConfluenceReadRefused";
  }
}

/** `…/pages/123`, `…/blogposts/123` — an object, not a listing. */
const OBJECT_PATH = /\/wiki\/api\/v2\/(?:pages|blogposts)\/[^/]+$/;

function pathnameOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
}

/** ⚠ It may not throw — it runs inside the runtime's own `catch`. */
export function classifyConfluenceError(error: unknown): SourceOutcome {
  if (error instanceof ObjectReadFailure) return classifyConfluenceError(error.failure);
  if (error instanceof SourceReadAborted) return error.outcome;
  if (error instanceof ConfluenceObjectUnaddressable) return { kind: "itemGone", reason: error.message };
  if (error instanceof ConfluenceBadDate) return { kind: "unretrievable", reason: error.message, code: "refused_by_source" };
  if (error instanceof ResponseTooLarge) return { kind: "unretrievable", reason: error.message, code: "too_large" };
  if (error instanceof ConfluenceResponseUnreadable) return { kind: "retry", reason: error.message };
  if (isTransientTransportFailure(error)) return { kind: "retry", reason: "the Confluence transport could not complete" };
  if (error instanceof HttpResponseError) return classifyStatus(error);
  return { kind: "fatal", reason: error instanceof Error ? error.message : String(error) };
}

function classifyStatus(error: HttpResponseError): SourceOutcome {
  const { status, headers } = error.response;
  if (status === 401) return { kind: "credentialStale", reason: "Confluence refused the token (401)" };
  if (status === 403) return { kind: "forbidden", reason: "Confluence refused access (403)" };
  if (status === 404) {
    return OBJECT_PATH.test(pathnameOf(error.request.url))
      ? { kind: "itemGone", reason: "Confluence no longer has this object (404)" }
      : { kind: "fatal", reason: "Confluence has no such site or space listing (404) — the pick may be stale" };
  }
  const retryAfterMs = jiraRetryAfterMs(headers);
  const wait = retryAfterMs === undefined ? {} : { retryAfterMs };
  if (status === 429) return { kind: "throttled", reason: "Confluence is rate limiting this app (429)", ...wait };
  if (status >= 500 || status === 408) return { kind: "retry", reason: `Confluence answered ${status}`, ...wait };
  return { kind: "fatal", reason: `Confluence answered ${status}` };
}
