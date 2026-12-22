import { ObjectReadFailure, type SourceOutcome } from "../../source-outcome.js";
import { HttpResponseError, ResponseTooLarge, isTransientTransportFailure } from "../../transport.js";
import { FirefliesApiError, FirefliesResponseUnreadable } from "./fireflies-api.js";
import { FirefliesMeetingUnaddressable } from "./paths.js";

/**
 * **Fireflies' errors, mapped into the runtime's closed vocabulary**.
 *
 * | Fireflies answers | Outcome |
 * |---|---|
 * | `auth_failed` | `credentialStale` |
 * | `too_many_requests` | `throttled`, `retryAfterMs = metadata.retryAfter − now` when positive and finite |
 * | `object_not_found` on `transcript(id)` / elsewhere | `itemGone` / `fatal` |
 * | `request_timeout`, `invariant_violation`, `service_unavailable` | `retry` |
 * | every other code, documented or not | `fatal`, loud |
 * | HTTP 429 | `throttled`, the platform's own pause |
 * | HTTP 5xx, 401, 403, a network failure, a timeout, a `2xx` we cannot read | `retry` |
 * | any other HTTP status | `fatal` |
 * | `ResponseTooLarge` | `unretrievable` |
 * | `FirefliesAccountUnidentifiable`, `FirefliesConnectionUnidentified` | `fatal` |
 *
 * ⚠ **Codes and statuses, never bodies**: a `reason` reaches the log verbatim, so it carries the
 * operation, the code and the status, and never a Fireflies `message`.
 */

/**
 * Thrown by `providerAccount` when `user` answers no usable `user_id`. An empty identity
 * would match every other unidentified Connection in the same-account guard and merge two people's
 * budget buckets and folders; nothing is stored.
 */
export class FirefliesAccountUnidentifiable extends Error {
  constructor() {
    super("Fireflies' user query returned no user_id — a Connection cannot be identified");
    this.name = "FirefliesAccountUnidentifiable";
  }
}

/**
 * **A read without the account or the folder name**. Read-wide on purpose: raised
 * outside `ObjectReadFailure`, so the read stops rather than invent a path segment
 * (`sources/tldv/errors.ts`'s `TldvConnectionUnidentified`).
 */
export class FirefliesConnectionUnidentified extends Error {
  constructor(connectionId: string, missing: string) {
    super(
      `connection ${connectionId} has no ${missing}, so this read cannot say whose meetings it is reading — a ` +
        "Fireflies path is rooted at fireflies/<name>__<user_id>/ and a read may not invent one",
    );
    this.name = "FirefliesConnectionUnidentified";
  }
}

/** **A meeting that is not there any more** — `itemGone`. */
export class FirefliesMeetingGone extends Error {
  constructor(sourceObjectId: string, why: string) {
    super(`the Fireflies meeting ${sourceObjectId} is gone: ${why}`);
    this.name = "FirefliesMeetingGone";
  }
}

const RETRY_CODES: ReadonlySet<string> = new Set(["request_timeout", "invariant_violation", "service_unavailable"]);

/** **The classifier.** It may not throw — it runs inside the runtime's own `catch`. Idempotent over `ObjectReadFailure`. */
export function classifyFirefliesError(error: unknown): SourceOutcome {
  if (error instanceof ObjectReadFailure) return classifyFirefliesError(error.failure);

  if (error instanceof FirefliesMeetingGone) return { kind: "itemGone", reason: error.message };
  // A fetched meeting with no date cannot be placed: skipped and asked again next pass, as tl;dv does.
  if (error instanceof FirefliesMeetingUnaddressable) return { kind: "forbidden", reason: error.message };
  // The registry's mandatory arm: one oversized meeting costs its bytes, never the Connection.
  if (error instanceof ResponseTooLarge) return { kind: "unretrievable", reason: error.message, code: "too_large" };
  if (error instanceof FirefliesResponseUnreadable) return { kind: "retry", reason: error.message };
  if (error instanceof FirefliesApiError) return classifyCode(error);

  if (error instanceof HttpResponseError) {
    const { status } = error.response;
    // An edge's 429 pauses the bucket for the platform's own interval, as tl;dv's headerless one [D1].
    if (status === 429) return { kind: "throttled", reason: error.message };
    // 401/403 in front of a GraphQL API that answers every refusal inside a `200` are an edge's, not
    // Fireflies' — tl;dv's rule: a stranger may not end a Connection.
    const transient = status >= 500 || status === 401 || status === 403;
    return { kind: transient ? "retry" : "fatal", reason: error.message };
  }
  if (isTransientTransportFailure(error)) return { kind: "retry", reason: `Fireflies could not be reached: ${error.message}` };

  return { kind: "fatal", reason: error instanceof Error ? error.message : String(error) };
}

function classifyCode(error: FirefliesApiError): SourceOutcome {
  const reason = error.message;
  switch (error.code) {
    case "auth_failed":
      return { kind: "credentialStale", reason };
    case "too_many_requests": {
      const waitMs = error.retryAfter === undefined ? Number.NaN : error.retryAfter - Date.now();
      return { kind: "throttled", reason, ...(Number.isFinite(waitMs) && waitMs > 0 ? { retryAfterMs: waitMs } : {}) };
    }
    case "object_not_found":
      return error.operation === "transcript" ? { kind: "itemGone", reason } : { kind: "fatal", reason };
    default:
      return error.code !== undefined && RETRY_CODES.has(error.code) ? { kind: "retry", reason } : { kind: "fatal", reason };
  }
}
