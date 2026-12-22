import { ObjectReadFailure, type SourceOutcome } from "../../source-outcome.js";
import { HttpResponseError, ResponseTooLarge } from "../../transport.js";
import { FathomResponseUnreadable } from "./fathom-api.js";

/**
 * **Fathom's errors, mapped into the runtime's closed vocabulary**.
 *
 * | Fathom answers | Outcome |
 * |---|---|
 * | 401, any endpoint, HTML or JSON | `credentialStale` (a heavy call's `401` is re-checked first; see below) |
 * | 403 on `/meetings` | `fatal` — the read fails, the Connection stays `active` |
 * | 429 | `throttled`; `Retry-After` (seconds or HTTP-date), else `RateLimit-Reset`, else absent |
 * | 5xx, a network error, a timeout, a 2xx whose body is not JSON | `retry` |
 * | 400, anything else | `fatal` — our bug |
 * | `ResponseTooLarge` | `unretrievable` |
 *
 * **Status and headers, never bodies.** Fathom's 401, 404 and 429 are `text/html` with nothing in
 * them *(live)*, so there is no body to read, and a classifier keyed on one would be keyed on a
 * stranger's HTML the day an edge proxy answers instead.
 *
 * **What never reaches here**: a part's own answer. A heavy call's `404`, `{summary: null}`,
 * `{transcript: []}`, `403` and a live-token `401` are read by `fetchObject` into the part's state, and the file lands anyway. Only what `fetchObject` does not understand is thrown.
 *
 * ⚠ **A heavy `401` is re-checked before anything reaches here.** Fathom answers 401 — the same bytes
 * as a dead token — for a recording the token may not read *(live)*, so `fetchObject` repeats the
 * window lookup on the same token first (`extractor.ts`, `#recheck`). The only `401` it throws is the
 * re-check's own, and that one is a dead token: `credentialStale` below.
 *
 * **Nothing here costs the deletion permit**: a walk failure yields no census at all, and a body-pass
 * skip never touches it.
 */

/**
 * **A meeting that is not there any more** — `itemGone`, the one outcome that keeps the deletion
 * permit and lets the Manifest row go.
 *
 * Raised by `fetchObject` in three places: the window lookup that no longer lists the recording (it
 * was deleted or un-shared between the census and the fetch), the re-check after a part's `401` that
 * no longer lists it, and an object id
 * that does not parse (which only a corrupt Manifest row or a forged addressed Prepare can produce).
 * All say the same thing about the Vault: there is no meeting at this address to render.
 */
export class FathomMeetingGone extends Error {
  constructor(sourceObjectId: string, why: string) {
    super(`the Fathom meeting ${sourceObjectId} is gone: ${why}`);
    this.name = "FathomMeetingGone";
  }
}

/**
 * **The classifier.** ⚠ It may not throw — it runs inside the runtime's own `catch` — so every header
 * it reads is checked rather than trusted, and anything it does not recognise is `fatal`.
 */
export function classifyFathomError(error: unknown): SourceOutcome {
  // Classified by what is inside it, as every shipped classifier does. Idempotent.
  if (error instanceof ObjectReadFailure) return classifyFathomError(error.failure);

  if (error instanceof FathomMeetingGone) return { kind: "itemGone", reason: error.message };

  // ⚠ The mandatory arm: `SourceRegistry` refuses a classifier that answers anything else here. Our
  // own 32 MiB ceiling on one transcript costs that meeting's bytes and never the Connection.
  if (error instanceof ResponseTooLarge) return { kind: "unretrievable", reason: error.message, code: "too_large" };

  if (error instanceof FathomResponseUnreadable) return { kind: "retry", reason: error.message };

  if (error instanceof HttpResponseError) return classifyStatus(error);

  if (isNetworkFailure(error)) {
    return { kind: "retry", reason: `Fathom could not be reached: ${(error as Error).message} [retry]` };
  }

  // A bare `Error`, a string, whatever a stranger threw — the honest default, and loud.
  return { kind: "fatal", reason: error instanceof Error ? error.message : String(error) };
}

function classifyStatus(error: HttpResponseError): SourceOutcome {
  const { status, headers } = error.response;
  const said = (outcome: string): string => `Fathom answered GET ${pathOf(error.request.url)} ${status} [${outcome}]`;

  // Every endpoint, HTML or JSON. Doorkeeper kills the old access token at the moment of refresh, so
  // a 401 is ordinarily another process's renewal — the runtime's re-read handles that.
  if (status === 401) return { kind: "credentialStale", reason: said("credentialStale") };

  if (status === 429) {
    const retryAfterMs = fathomRetryAfterMs(headers, Date.now());
    return { kind: "throttled", reason: said("throttled"), ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
  }

  if (status >= 500 && status <= 599) return { kind: "retry", reason: said("retry") };

  // ⚠ A 403 on the listing is `fatal`, not `needsReconnect`: undocumented, never seen live, and an
  // edge guard's HTML 403 must not send people to reconnect for nothing. A deactivated user arrives
  // as 401 → refresh → `invalid_grant` instead. The same answer as the fall-through below, written out
  // because it is the row a reader will want to "fix".
  if (status === 403) return { kind: "fatal", reason: said("fatal — a refusal of the listing") };

  // 400 and every status Fathom does not document here: a request we built wrongly.
  return { kind: "fatal", reason: said("fatal") };
}

/**
 * **How long Fathom asked us to wait, in ms, or `undefined`**.
 *
 * `Retry-After` first — seconds or an HTTP-date — then `RateLimit-Reset` in seconds. Fathom sends both
 * on a 429, equal *(live)*. Only a **positive, finite** wait is admitted: `Number("") === 0`, and an
 * empty or zero header would turn *stop* into an immediate re-request. Anything else is
 * absent, and the runtime's own default pause takes it — the safer of the two answers.
 */
export function fathomRetryAfterMs(headers: Readonly<Record<string, string>>, nowMs: number): number | undefined {
  const retryAfter = headers["retry-after"]?.trim();
  if (retryAfter !== undefined && retryAfter !== "") {
    const seconds = positiveSeconds(retryAfter);
    if (seconds !== undefined) return seconds * 1000;
    // An HTTP-date is never a bare number, so it is only tried when the header is not one.
    if (!/^[\d.+-]+$/.test(retryAfter)) {
      const at = Date.parse(retryAfter);
      if (Number.isFinite(at) && at > nowMs) return at - nowMs;
    }
  }
  const reset = headers["ratelimit-reset"]?.trim();
  const seconds = reset === undefined ? undefined : positiveSeconds(reset);
  return seconds === undefined ? undefined : seconds * 1000;
}

function positiveSeconds(value: string): number | undefined {
  if (value === "") return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
}

/**
 * A socket that never answered: `fetch`'s own `TypeError("fetch failed")`, or the transport's
 * per-request timeout aborting it. Neither is anything Fathom said, and both are worth one retry.
 * ⚠ The read's own cancellation aborts the same way; the Extractor tells it apart by the session's
 * signal and throws `SourceReadAborted` instead, so an `AbortError` that reaches here is a timeout.
 */
function isNetworkFailure(error: unknown): boolean {
  if (error instanceof TypeError) return error.message === "fetch failed";
  if (error instanceof Error) return error.name === "AbortError" || error.name === "TimeoutError";
  return false;
}

/**
 * The origin and the path's shape for a `reason`, which reaches the log verbatim: no query (a window
 * lookup's carries a meeting's instant) and no recording id [`transport.ts`, `originOf`].
 */
function pathOf(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname.replace(/\/\d+(?=\/|$)/g, "/{id}")}`;
  } catch {
    return "(unparseable url)";
  }
}
