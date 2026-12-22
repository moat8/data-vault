import { ObjectReadFailure, SourceReadAborted, type SourceOutcome } from "../../source-outcome.js";
import { HttpResponseError, ResponseTooLarge, isTransientTransportFailure } from "../../transport.js";
import { JiraObjectUnaddressable } from "./paths.js";

/**
 * **The classifier and the read's own failures**  — block B owns this file.
 * Every constructor takes the name of a field or a block, never a provider body (trap 9); the
 * classifier reads a status, a header token and the *shape* of a path, and no body, ever.
 *
 * | Jira answers | Outcome |
 * |---|---|
 * | 401 | `credentialStale` |
 * | 403 | `forbidden` — on a fetch the Extractor first proves it with `/myself` (trap 2); thrown from the census it is the read's |
 * | 404 on an issue or a project | `itemGone` |
 * | 404 on a listing (`project/search`, `search/jql`, `accessible-resources`) | `fatal` — the person's pick is stale |
 * | 429 | `throttled`, `Retry-After` and `RateLimit-Reason` honoured |
 * | 5xx, 408, transport, an unreadable body, an incomplete issue | `retry` |
 * | `ResponseTooLarge`, an overflow list past the ceiling | `unretrievable` (`too_large`) |
 * | a date no one can place | `unretrievable` (`refused_by_source`) |
 * | anything else | `fatal`, with the status |
 */

/** A body that is not JSON, or not the shape the call expects. */
export class JiraResponseUnreadable extends Error {
  constructor(what: string) {
    super(`Jira answered ${what} with a body this Source cannot read`);
    this.name = "JiraResponseUnreadable";
  }
}

/** A timestamp that does not parse, or whose year is outside 0–9999 (trap 4). */
export class JiraBadDate extends Error {
  constructor(field: string) {
    super(`a Jira issue carries an unusable date in ${field}`);
    this.name = "JiraBadDate";
  }
}

/** A required block absent from a `200` — `failFast` notwithstanding. */
export class JiraIncompleteIssue extends Error {
  constructor(block: string) {
    super(`a Jira issue arrived without its ${block}`);
    this.name = "JiraIncompleteIssue";
  }
}

/** A list past the overflow ceiling. */
export class JiraIssueTooLarge extends Error {
  constructor(list: string) {
    super(`a Jira issue's ${list} is longer than this Source pages through`);
    this.name = "JiraIssueTooLarge";
  }
}

/**
 * A read that needs a fact only the Connection row holds, or a site only the grant can name, and has
 * none. **Read-wide on purpose**: thrown unwrapped it classifies `fatal`, and a refused read costs a
 * pulse where an invented path segment costs a person's folder layout.
 */
export class JiraReadRefused extends Error {
  constructor(why: string) {
    super(`this Jira read cannot go on: ${why}`);
    this.name = "JiraReadRefused";
  }
}

/** `Retry-After` in seconds as a positive finite number, else nothing (`Number("") === 0` is a hot retry). */
export function jiraRetryAfterMs(headers: Readonly<Record<string, string>>): number | undefined {
  const seconds = Number(headers["retry-after"]?.trim() || Number.NaN);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : undefined;
}

/** Atlassian's `RateLimit-Reason` is a kebab-case token (`jira-quota-global-based`); anything else is not echoed. */
function rateLimitReason(headers: Readonly<Record<string, string>>): string {
  const reason = headers["ratelimit-reason"]?.trim() ?? "";
  return /^[a-z0-9-]{1,64}$/.test(reason) ? ` [${reason}]` : "";
}

/** `…/issue/10234`, `…/issue/10234/comment`, `…/project/10001` — an object, not a listing. */
const OBJECT_PATH = /\/rest\/api\/3\/(?:issue\/[^/]+(?:\/(?:comment|worklog|changelog))?|project\/(?!search$)[^/]+)$/;

function pathnameOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
}

/** ⚠ It may not throw — it runs inside the runtime's own `catch`. */
export function classifyJiraError(error: unknown): SourceOutcome {
  if (error instanceof ObjectReadFailure) return classifyJiraError(error.failure);
  if (error instanceof SourceReadAborted) return error.outcome;
  if (error instanceof JiraObjectUnaddressable) return { kind: "itemGone", reason: error.message };
  if (error instanceof JiraBadDate) return { kind: "unretrievable", reason: error.message, code: "refused_by_source" };
  if (error instanceof JiraIssueTooLarge) return { kind: "unretrievable", reason: error.message, code: "too_large" };
  // The mandatory arm of the registry's probes: the object exists, its bytes will not fit through here.
  if (error instanceof ResponseTooLarge) return { kind: "unretrievable", reason: error.message, code: "too_large" };
  if (error instanceof JiraIncompleteIssue || error instanceof JiraResponseUnreadable) {
    return { kind: "retry", reason: error.message };
  }
  if (isTransientTransportFailure(error)) return { kind: "retry", reason: "the Jira transport could not complete" };
  if (error instanceof HttpResponseError) return classifyStatus(error);
  return { kind: "fatal", reason: error instanceof Error ? error.message : String(error) };
}

function classifyStatus(error: HttpResponseError): SourceOutcome {
  const { status, headers } = error.response;
  if (status === 401) return { kind: "credentialStale", reason: "Jira refused the token (401)" };
  if (status === 403) return { kind: "forbidden", reason: "Jira refused access (403)" };
  if (status === 404) {
    return OBJECT_PATH.test(pathnameOf(error.request.url))
      ? { kind: "itemGone", reason: "Jira no longer has this object (404)" }
      : { kind: "fatal", reason: "Jira has no such site or project listing (404) — the pick may be stale" };
  }
  const retryAfterMs = jiraRetryAfterMs(headers);
  const wait = retryAfterMs === undefined ? {} : { retryAfterMs };
  if (status === 429) return { kind: "throttled", reason: `Jira is rate limiting this app (429)${rateLimitReason(headers)}`, ...wait };
  if (status >= 500 || status === 408) return { kind: "retry", reason: `Jira answered ${status}`, ...wait };
  return { kind: "fatal", reason: `Jira answered ${status}` };
}
