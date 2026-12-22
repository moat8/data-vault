import { afterEach, describe, expect, it, vi } from "vitest";
import { ObjectReadFailure } from "../src/modules/ingestion/source-outcome.js";
import { FathomMeetingGone, classifyFathomError, fathomRetryAfterMs } from "../src/modules/ingestion/sources/fathom/errors.js";
import { FathomResponseUnreadable } from "../src/modules/ingestion/sources/fathom/fathom-api.js";
import { HttpResponseError, ResponseTooLarge, toHttpResponse } from "../src/modules/ingestion/transport.js";

/**
 * Every refusal is built the way the transport builds it: status, headers and Fathom's live body —
 * which for 401, 404 and 429 is **empty `text/html`**. The classifier reads status and headers and
 * never a body, so each row here would pass with any body at all.
 */

const MEETINGS = "https://api.fathom.ai/external/v1/meetings?created_before=2026-09-11T10%3A00%3A00.000Z";
const TRANSCRIPT = "https://api.fathom.ai/external/v1/recordings/123456789/transcript";

function refusal(status: number, url = MEETINGS, headers: Record<string, string> = {}, body = ""): HttpResponseError {
  return new HttpResponseError(
    { method: "GET", url },
    toHttpResponse(status, { "content-type": "text/html", ...headers }, new TextEncoder().encode(body)),
  );
}

afterEach(() => {
  vi.useRealTimers();
});

describe("classifyFathomError — spec §8", () => {
  it("401, any endpoint, HTML or JSON → credentialStale", () => {
    for (const url of [MEETINGS, TRANSCRIPT]) {
      expect(classifyFathomError(refusal(401, url)).kind).toBe("credentialStale");
    }
    const json = refusal(401, MEETINGS, { "content-type": "application/json" }, '{"error":"invalid_token"}');
    expect(classifyFathomError(json).kind).toBe("credentialStale");
  });

  it("⚠ 403 on /meetings → fatal: the read fails, and nothing sends a person to reconnect", () => {
    expect(classifyFathomError(refusal(403)).kind).toBe("fatal");
    // The window lookup is the same endpoint.
    const lookup = refusal(403, `${MEETINGS}&created_after=2026-08-23T14%3A30%3A11.000Z`);
    expect(classifyFathomError(lookup).kind).toBe("fatal");
  });

  it("429 → throttled, with Retry-After in seconds or as an HTTP-date, falling back to RateLimit-Reset, and to no hint at all", () => {
    // seconds
    expect(classifyFathomError(refusal(429, TRANSCRIPT, { "retry-after": "54", "ratelimit-reset": "54" })), "seconds").toMatchObject({
      kind: "throttled",
      retryAfterMs: 54_000,
    });
    // HTTP-date
    vi.useFakeTimers({ now: Date.parse("2026-09-11T10:00:00Z") });
    expect(classifyFathomError(refusal(429, MEETINGS, { "retry-after": "Fri, 11 Sep 2026 10:00:30 GMT" })), "HTTP-date").toMatchObject({
      kind: "throttled",
      retryAfterMs: 30_000,
    });
    // RateLimit-Reset, then nothing
    expect(classifyFathomError(refusal(429, MEETINGS, { "ratelimit-reset": "12" })), "RateLimit-Reset").toMatchObject({
      kind: "throttled",
      retryAfterMs: 12_000,
    });
    const bare = classifyFathomError(refusal(429));
    expect(bare.kind, "no header").toBe("throttled");
    expect(bare, "no header").not.toHaveProperty("retryAfterMs");
  });

  it("admits only a positive, finite wait — an empty or zero header is no hint, never a hot retry", () => {
    for (const header of ["", " ", "0", "-5", "abc", "Infinity"]) {
      expect(fathomRetryAfterMs({ "retry-after": header }, 0), JSON.stringify(header)).toBeUndefined();
    }
    // A date already past is no hint either; RateLimit-Reset then decides.
    expect(fathomRetryAfterMs({ "retry-after": "Thu, 01 Jan 1970 00:00:00 GMT", "ratelimit-reset": "7" }, 1_000)).toBe(7_000);
  });

  it("5xx → retry", () => {
    for (const status of [500, 502, 503, 504]) {
      expect(classifyFathomError(refusal(status, TRANSCRIPT)).kind, String(status)).toBe("retry");
    }
  });

  it("a network error and a timeout → retry", () => {
    expect(classifyFathomError(new TypeError("fetch failed")).kind).toBe("retry");
    const aborted = new Error("This operation was aborted");
    aborted.name = "AbortError";
    expect(classifyFathomError(aborted).kind).toBe("retry");
    const timedOut = new Error("The operation timed out");
    timedOut.name = "TimeoutError";
    expect(classifyFathomError(timedOut).kind).toBe("retry");
  });

  it("a 2xx whose body is not JSON → retry", () => {
    expect(classifyFathomError(new FathomResponseUnreadable("/meetings", "the body is not JSON")).kind).toBe("retry");
  });

  it("400, and any status Fathom does not document here → fatal: our bug", () => {
    // The `include_summary` refusal under OAuth is a 400 with a JSON body; an unparseable date is a
    // 400 with an empty one *(live)*. Both are requests we built wrongly.
    const includeRefused = refusal(400, MEETINGS, { "content-type": "application/json" }, '{"error":"OAuth users are not allowed…"}');
    expect(classifyFathomError(includeRefused).kind).toBe("fatal");
    expect(classifyFathomError(refusal(400)).kind).toBe("fatal");
    expect(classifyFathomError(refusal(404, "https://api.fathom.ai/external/v1/recordingz")).kind).toBe("fatal");
    expect(classifyFathomError(refusal(418)).kind).toBe("fatal");
  });

  it("ResponseTooLarge → unretrievable, too_large", () => {
    expect(classifyFathomError(new ResponseTooLarge(32 * 1024 * 1024))).toMatchObject({
      kind: "unretrievable",
      code: "too_large",
    });
  });

  it("a meeting gone from the listing → itemGone, the one outcome that keeps the permit", () => {
    expect(classifyFathomError(new FathomMeetingGone("123456789-20260823T143012Z", "the listing no longer names it")).kind).toBe(
      "itemGone",
    );
  });

  it("classifies what an ObjectReadFailure holds, and anything else it does not know as fatal", () => {
    const wrapped = new ObjectReadFailure(refusal(503, TRANSCRIPT), "the Fathom meeting 123456789-20260823T143012Z");
    expect(classifyFathomError(wrapped).kind).toBe("retry");
    expect(classifyFathomError(new Error("something of ours")).kind).toBe("fatal");
    expect(classifyFathomError("a string").kind).toBe("fatal");
    expect(classifyFathomError(undefined).kind).toBe("fatal");
  });

  it("names neither the query nor the recording id in a reason, which reaches the log", () => {
    const { reason } = classifyFathomError(refusal(503, `${TRANSCRIPT}?x=1`));
    expect(reason).toContain("https://api.fathom.ai/external/v1/recordings/{id}/transcript");
    expect(reason).not.toContain("123456789");
    expect(classifyFathomError(refusal(403)).reason).not.toContain("created_before");
  });
});
