import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectReadFailure } from "../src/modules/ingestion/source-outcome.js";
import {
  FirefliesAccountUnidentifiable,
  FirefliesConnectionUnidentified,
  FirefliesMeetingGone,
  classifyFirefliesError,
} from "../src/modules/ingestion/sources/fireflies/errors.js";
import {
  FirefliesApiError,
  type FirefliesOperation,
  FirefliesResponseUnreadable,
} from "../src/modules/ingestion/sources/fireflies/fireflies-api.js";
import { FirefliesMeetingUnaddressable } from "../src/modules/ingestion/sources/fireflies/paths.js";
import {
  HttpResponseError,
  RequestTimedOut,
  ResponseTooLarge,
  toHttpResponse,
} from "../src/modules/ingestion/transport.js";
import { FAKE_FIREFLIES_LEAKED_EMAIL } from "./support/fake-fireflies.js";

/**
 * The codes,
 * the statuses, `retryAfter`'s arithmetic, idempotence over `ObjectReadFailure`, and no `message`.
 */

const NOW = Date.parse("2026-09-30T10:00:00Z");
const REQUEST = { method: "POST" as const, url: "https://api.fireflies.ai/graphql" };

/** One `errors[]` entry as Fireflies documents it, with a message that must never reach a reason. */
function apiError(code: string | undefined, operation: FirefliesOperation = "transcripts", metadata: object = {}): FirefliesApiError {
  return new FirefliesApiError(operation, {
    message: `Refused for ${FAKE_FIREFLIES_LEAKED_EMAIL}`,
    code,
    extensions: { code, status: 403, metadata },
  });
}

const http = (status: number): HttpResponseError => new HttpResponseError(REQUEST, toHttpResponse(status, {}, new Uint8Array()));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the codes inside a 200 [spec §8]", () => {
  it("auth_failed is credentialStale", () => {
    expect(classifyFirefliesError(apiError("auth_failed")).kind).toBe("credentialStale");
  });

  it("too_many_requests is throttled for metadata.retryAfter − now, when positive and finite", () => {
    expect(classifyFirefliesError(apiError("too_many_requests", "transcripts", { retryAfter: NOW + 7_000 }))).toMatchObject({
      kind: "throttled",
      retryAfterMs: 7_000,
    });
    for (const retryAfter of [NOW, NOW - 1, "soon", undefined, Number.POSITIVE_INFINITY]) {
      const outcome = classifyFirefliesError(apiError("too_many_requests", "transcripts", { retryAfter }));
      expect(outcome.kind, String(retryAfter)).toBe("throttled");
      expect(outcome, String(retryAfter)).not.toHaveProperty("retryAfterMs");
    }
  });

  it("object_not_found is itemGone on a meeting and fatal elsewhere", () => {
    expect(classifyFirefliesError(apiError("object_not_found", "transcript")).kind).toBe("itemGone");
    expect(classifyFirefliesError(apiError("object_not_found", "transcripts")).kind).toBe("fatal");
    expect(classifyFirefliesError(apiError("object_not_found", "user")).kind).toBe("fatal");
  });

  it("paid_required, forbidden, not_in_team, require_elevated_privilege, account_cancelled, require_ai_credits, invalid_arguments, args_required and unsupported_platform are fatal", () => {
    for (const code of [
      "paid_required",
      "forbidden",
      "not_in_team",
      "require_elevated_privilege",
      "account_cancelled",
      "require_ai_credits",
      "invalid_arguments",
      "args_required",
      "unsupported_platform",
    ]) {
      expect(classifyFirefliesError(apiError(code)).kind, `${code} is fatal`).toBe("fatal");
    }
  });

  it("request_timeout, invariant_violation and service_unavailable are retry", () => {
    for (const code of ["request_timeout", "invariant_violation", "service_unavailable"]) {
      expect(classifyFirefliesError(apiError(code)).kind, `${code} is retry`).toBe("retry");
    }
  });

  it("an unknown code, or none at all, is fatal", () => {
    expect(classifyFirefliesError(apiError("something_new")).kind).toBe("fatal");
    expect(classifyFirefliesError(apiError(undefined)).kind).toBe("fatal");
  });

  it("reads the code off the entry when extensions carry none", () => {
    expect(classifyFirefliesError(new FirefliesApiError("user", { code: "auth_failed" })).kind).toBe("credentialStale");
  });

  it("⚠ carries the operation, the code and the status — never the message", () => {
    const { reason } = classifyFirefliesError(apiError("paid_required", "transcript"));

    expect(reason).toContain("transcript");
    expect(reason).toContain("paid_required");
    expect(reason).toContain("403");
    expect(reason).not.toContain(FAKE_FIREFLIES_LEAKED_EMAIL);
    expect(reason).not.toContain("Refused");
  });
});

describe("the statuses and the transport [spec §8]", () => {
  it("HTTP 500, 502, 503, 401 and 403 are retry", () => {
    for (const status of [500, 502, 503, 401, 403]) expect(classifyFirefliesError(http(status)).kind, `HTTP ${status} is retry`).toBe("retry");
  });

  it("HTTP 429 from an edge is throttled, with the platform's own pause", () => {
    const outcome = classifyFirefliesError(http(429));

    expect(outcome.kind).toBe("throttled");
    expect(outcome).not.toHaveProperty("retryAfterMs");
  });

  it("HTTP 400, 404 and 302 are fatal", () => {
    for (const status of [400, 404, 302]) expect(classifyFirefliesError(http(status)).kind, `HTTP ${status} is fatal`).toBe("fatal");
  });

  it("a network failure, a timeout and a 2xx we cannot read are retry", () => {
    expect(classifyFirefliesError(new TypeError("fetch failed")).kind).toBe("retry");
    expect(classifyFirefliesError(new RequestTimedOut(REQUEST, 30_000)).kind).toBe("retry");
    expect(classifyFirefliesError(new FirefliesResponseUnreadable("transcripts", "the body is not JSON")).kind).toBe("retry");
  });

  it("ResponseTooLarge is unretrievable", () => {
    expect(classifyFirefliesError(new ResponseTooLarge(32 * 1024 * 1024))).toMatchObject({ kind: "unretrievable", code: "too_large" });
  });
});

describe("this Source's own errors", () => {
  it("an unidentified account or Connection is fatal", () => {
    expect(classifyFirefliesError(new FirefliesAccountUnidentifiable()).kind).toBe("fatal");
    expect(classifyFirefliesError(new FirefliesConnectionUnidentified("c", "path name")).kind).toBe("fatal");
  });

  it("a gone meeting is itemGone, an unplaceable one forbidden, anything else fatal", () => {
    expect(classifyFirefliesError(new FirefliesMeetingGone("x", "gone")).kind).toBe("itemGone");
    expect(classifyFirefliesError(new FirefliesMeetingUnaddressable("no date")).kind).toBe("forbidden");
    expect(classifyFirefliesError(new Error("ours")).kind).toBe("fatal");
    expect(classifyFirefliesError("a string").kind).toBe("fatal");
  });

  it("is idempotent over ObjectReadFailure, however deep", () => {
    for (const error of [apiError("auth_failed"), apiError("object_not_found", "transcript"), http(503), new ResponseTooLarge(1)]) {
      const wrapped = new ObjectReadFailure(new ObjectReadFailure(error, "inner"), "outer");
      expect(classifyFirefliesError(wrapped)).toEqual(classifyFirefliesError(error));
    }
  });
});
