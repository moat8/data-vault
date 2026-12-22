import { ObjectReadFailure, type SourceOutcome } from "../../source-outcome.js";
import { HttpResponseError, ResponseTooLarge } from "../../transport.js";
import { TldvMeetingUnaddressable } from "./paths.js";
import { TldvResponseUnreadable } from "./tldv-api.js";

/**
 * **tl;dv's errors, mapped into the runtime's closed vocabulary**.
 *
 * | tl;dv answers | Outcome |
 * |---|---|
 * | **401 with `content-type: application/json`** — tl;dv's own `AuthorizationRequiredError` | `credentialStale` → `needs_reconnect` at once |
 * | **401 without a JSON content type** — an edge or a proxy answering for tl;dv | `retry` |
 * | 429 | `throttled`; `retryAfterMs` from `Retry-After`, else absent |
 * | 5xx, a network error, a timeout, a 3xx, a 2xx whose body is not JSON | `retry` |
 * | 403 on the listing or on a re-check | `fatal` — the read fails, the Connection stays `active` |
 * | 400, 404 on the listing, anything else | `fatal` — our bug |
 * | `ResponseTooLarge` | `unretrievable` |
 *
 * ## ⚠⚠ The JSON gate on `401`, and why it is a header check
 *
 * An `apiKey` credential cannot be renewed and a tl;dv Connection cannot be repaired, so
 * `credentialStale` here is **irreversible**: it sends the person to *remove this source and add
 * tl;dv again*, which costs a new Connection, a full re-read of ~1 000 files and ~3 000 calls, and a
 * re-delivery to every Device. It is therefore said **only when sure**, and the thing that makes it
 * sure is tl;dv's own envelope: a bad key and a missing key both answer `401 application/json
 * AuthorizationRequiredError` on every path but `/health` *(live; the prototype's dead key got it
 * 1 491 times)*, while every HTML answer ever seen from in front of tl;dv was an nginx `502` or an
 * Express `Cannot GET`.
 *
 * It is the **content type** and never the body. Fathom accepts an HTML `401` as stale
 * because it can renew and re-check; tl;dv can do neither, so a stranger's `401` must not end a
 * Connection. If tl;dv ever changes its `401` to non-JSON the failure is a read that fails every
 * pulse with `last_read_outcome = retry` — visible, and the person's remedy is the same either way.
 * The safer wrong side.
 *
 * ## ⚠⚠ Never parse a 5xx body, and never log one
 *
 * A page past tl;dv's 10 000 result window answers `500` with a ~2.5 MB JSON body carrying tl;dv's
 * internal Elasticsearch query — **the key owner's email**, their internal user id, the team's email
 * domain and group ids *(live)*. The walk never requests such a page, but the classifier
 * is the net under that: its `reason` is `GET <origin><path> answered <status>`, with 24-hex segments
 * rewritten to `{id}` and no query at all, and it reads no body for any status.
 *
 * ## What never reaches here
 *
 * A **part's** own answer. `/transcript`'s `204`, empty notes, a `403` on either part, a `404` after
 * `GET /meetings/{id}` was `200`, and a `401` the re-check proved per-object are all read by
 * `fetchObject` into the part's state, and the file lands anyway. A `GET` body whose `happenedAt` nobody can parse.
 *
 * **Nothing here costs the deletion permit**: a walk failure yields no census at all, and a body-pass
 * skip never touches one.
 */

/**
 * **A meeting that is not there any more** — `itemGone`, the one outcome that keeps the deletion
 * permit and lets the Manifest row go.
 *
 * Raised by `fetchObject` in two places: a `404` from `GET /meetings/{id}` (it was deleted or
 * un-shared between the census and the fetch), and an object id that is not 24 lowercase hex, which
 * only a corrupt Manifest row or a forged addressed Prepare can produce. Both say the same thing
 * about the Vault: there is no meeting at this address to render.
 */
export class TldvMeetingGone extends Error {
  constructor(sourceObjectId: string, why: string) {
    super(`the tl;dv meeting ${sourceObjectId} is gone: ${why}`);
    this.name = "TldvMeetingGone";
  }
}

/**
 * ⚠ **A meeting tl;dv will not show this key at all** — `GET /meetings/{id}` refused an id the listing
 * named and this Source validated: with a `403`, or with a `401` the re-check proved was
 * the meeting's own and not the key's.
 *
 * `itemGone`: access to the meeting is lost, and we do not keep what the person can no longer see. It was `forbidden` until 2026-09-23. Neither status has been
 * seen for a valid id: live, `GET /meetings/{id}` answered `200` on all twelve sampled, including the
 * three whose *parts* were refused.
 *
 * A separate class from {@link TldvMeetingGone} because the reason says which it was.
 */
export class TldvMeetingRefused extends Error {
  constructor(sourceObjectId: string, why: string) {
    super(`tl;dv refused the meeting ${sourceObjectId}: ${why}`);
    this.name = "TldvMeetingRefused";
  }
}

/**
 * Thrown when a read needs a fact only the Connection row holds — the key's fingerprint, or the name
 * the person gave the Connection — and it is not there.
 *
 * **Read-wide on purpose**: raised outside `ObjectReadFailure`, so the classifier answers `fatal` and
 * the read stops rather than inventing a path segment. Every tl;dv path is
 * `tldv/<name>__<12 hex of the fingerprint>/…`, and a made-up segment costs a person's folder layout
 * permanently, where a refused read costs one pulse.
 */
export class TldvConnectionUnidentified extends Error {
  constructor(connectionId: string, missing: string) {
    super(
      `connection ${connectionId} has no ${missing}, so this read cannot say whose meetings it is reading — a tl;dv ` +
        "path is rooted at tldv/<name>__<12 hex of the key's fingerprint>/ and a read may not invent one",
    );
    this.name = "TldvConnectionUnidentified";
  }
}

/**
 * **The classifier.** ⚠ It may not throw — it runs inside the runtime's own `catch` — so every header
 * it reads is checked rather than trusted, and anything it does not recognise is `fatal`.
 */
export function classifyTldvError(error: unknown): SourceOutcome {
  // Classified by what is inside it, as every shipped classifier does. Idempotent.
  if (error instanceof ObjectReadFailure) return classifyTldvError(error.failure);

  if (error instanceof TldvMeetingGone) return { kind: "itemGone", reason: error.message };
  if (error instanceof TldvMeetingRefused) return { kind: "itemGone", reason: error.message };

  // ⚠ **A meeting `GET /meetings/{id}` answered `200` for and this Source cannot place** — an
  // `happenedAt` nobody can parse. `forbidden` rather than `fatal` or `itemGone`,
  // because what §5.2 asks for is exactly `forbidden`'s reaction: *skip it with a warning, re-asked
  // next pass*. `fatal` would fail the whole read over one meeting, and `itemGone` would retire a
  // meeting tl;dv had just served. The listing's time is deliberately not a fallback: a file must
  // not flip between tl;dv's two stores.
  if (error instanceof TldvMeetingUnaddressable) return { kind: "forbidden", reason: error.message };

  // ⚠ The mandatory arm: `SourceRegistry` refuses a classifier that answers anything else here. Our
  // own 32 MiB ceiling on one transcript costs that meeting's bytes and never the Connection.
  if (error instanceof ResponseTooLarge) return { kind: "unretrievable", reason: error.message, code: "too_large" };

  if (error instanceof TldvResponseUnreadable) return { kind: "retry", reason: error.message };

  if (error instanceof HttpResponseError) return classifyStatus(error);

  if (isNetworkFailure(error)) {
    return { kind: "retry", reason: `tl;dv could not be reached: ${(error as Error).message} [retry]` };
  }

  // A bare `Error`, a string, whatever a stranger threw — the honest default, and loud.
  return { kind: "fatal", reason: error instanceof Error ? error.message : String(error) };
}

function classifyStatus(error: HttpResponseError): SourceOutcome {
  const { status, headers } = error.response;
  const said = (outcome: string): string => `tl;dv answered GET ${pathOf(error.request.url)} ${status} [${outcome}]`;

  if (status === 401) {
    // ⚠ The whole gate, and it is one line because the argument is in the header above: tl;dv's own
    // refusal is JSON, a stranger's is not, and only tl;dv's may end a Connection that cannot be
    // repaired. `content-type` carries a charset live, so this is a prefix test, not equality.
    return isJson(headers)
      ? { kind: "credentialStale", reason: said("credentialStale — tl;dv's own JSON refusal of the key") }
      : { kind: "retry", reason: said("retry — a 401 that is not tl;dv's own JSON refusal") };
  }

  if (status === 429) {
    const retryAfterMs = tldvRetryAfterMs(headers, Date.now());
    return { kind: "throttled", reason: said("throttled"), ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
  }

  if (status >= 500 && status <= 599) return { kind: "retry", reason: said("retry") };

  // ⚠ A `403` is `fatal`, not `needsReconnect`: the read fails and the Connection stays `active`. A
  // key whose plan lapsed would presumably land here (never seen), and a reconnect could not fix it —
  // tl;dv is not repairable, and the person's remedy is a new key on a plan that has an API. Written
  // out because it is the row a reader will want to "fix". A part's own `403` never reaches here.
  if (status === 403) return { kind: "fatal", reason: said("fatal — a refusal of the listing") };

  // 400, a 404 on the listing, a 3xx, and every status tl;dv does not document: a request we built
  // wrongly. Object ids are validated before any call, so tl;dv's `403` for a malformed id path and
  // its `400` for a non-Mongo id are both unprovokable by construction.
  return { kind: "fatal", reason: said("fatal") };
}

/** tl;dv's own envelopes are `application/json`, with a charset on some answers. */
function isJson(headers: Readonly<Record<string, string>>): boolean {
  return (headers["content-type"] ?? "").trim().toLowerCase().startsWith("application/json");
}

/**
 * **How long tl;dv asked us to wait, in ms, or `undefined`**.
 *
 * ⚠ **tl;dv sends no rate-limit header of any kind** — no `RateLimit-*`, no `X-RateLimit-*`, no
 * `Retry-After` — across 146 live requests of every kind and status, and nothing has ever provoked a
 * `429` at all. So this reads `Retry-After` and nothing else, and the common answer is `undefined`,
 * which leaves the platform's own 60-second pause. `RateLimit-Reset` is deliberately not read: it
 * would be a header tl;dv has never sent, and guessing its units is a way to pause for an hour.
 *
 * Only a **positive, finite** wait is admitted: `Number("") === 0`, and an empty or zero header would
 * turn *stop* into an immediate re-request.
 */
export function tldvRetryAfterMs(headers: Readonly<Record<string, string>>, nowMs: number): number | undefined {
  const retryAfter = headers["retry-after"]?.trim();
  if (retryAfter === undefined || retryAfter === "") return undefined;
  const seconds = positiveSeconds(retryAfter);
  if (seconds !== undefined) return seconds * 1000;
  // An HTTP-date is never a bare number, so it is only tried when the header is not one.
  if (/^[\d.+-]+$/.test(retryAfter)) return undefined;
  const at = Date.parse(retryAfter);
  return Number.isFinite(at) && at > nowMs ? at - nowMs : undefined;
}

function positiveSeconds(value: string): number | undefined {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
}

/**
 * A socket that never answered: `fetch`'s own `TypeError("fetch failed")`, or the transport's
 * per-request timeout aborting it. Neither is anything tl;dv said, and both are worth one retry —
 * stage's prototype timed out at 30 s in ~1 % of runs, mostly on listing pages.
 * ⚠ The read's own cancellation aborts the same way; the Extractor tells it apart by the session's
 * signal and throws `SourceReadAborted` instead, so an `AbortError` that reaches here is a timeout.
 */
function isNetworkFailure(error: unknown): boolean {
  if (error instanceof TypeError) return error.message === "fetch failed";
  if (error instanceof Error) return error.name === "AbortError" || error.name === "TimeoutError";
  return false;
}

/**
 * ⚠ The origin and the path's **shape** for a `reason`, which reaches the log verbatim: **no query**
 * (a `to` window's carries a meeting's instant) and **no meeting id** — every 24-hex segment becomes
 * `{id}` [`transport.ts`, `originOf`]. And no body, ever: see this file's header.
 */
function pathOf(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname.replace(/\/[0-9a-fA-F]{24}(?=\/|$)/g, "/{id}")}`;
  } catch {
    return "(unparseable url)";
  }
}
