import { afterEach, describe, expect, it, vi } from "vitest";
import { ObjectReadFailure } from "../src/modules/ingestion/source-outcome.js";
import {
  TldvMeetingGone,
  TldvMeetingRefused,
  classifyTldvError,
  tldvRetryAfterMs,
} from "../src/modules/ingestion/sources/tldv/errors.js";
import { TldvMeetingUnaddressable } from "../src/modules/ingestion/sources/tldv/paths.js";
import { TldvResponseUnreadable } from "../src/modules/ingestion/sources/tldv/tldv-api.js";
import { HttpResponseError, ResponseTooLarge, toHttpResponse } from "../src/modules/ingestion/transport.js";

/**
 * Every refusal is built the way the transport builds it: a status, headers and tl;dv's own body. The
 * classifier reads **status and headers only**, so all but one row here would pass with any body at
 * all — and the exception proves the rule rather than breaking it: `401` is decided by the
 * `content-type` **header**, never by what is inside the envelope.
 */

const MEETING_ID = "65a1b2c3d4e5f6a7b8c9d0e1";
const LISTING = "https://pasta.tldv.io/v1alpha1/meetings?page=3&limit=100";
const TRANSCRIPT = `https://pasta.tldv.io/v1alpha1/meetings/${MEETING_ID}/transcript`;

/** tl;dv's own `401` envelope, with the path echoed [live, 113 bytes on `/meetings`]. */
const UNAUTHORIZED = JSON.stringify({
  name: "AuthorizationRequiredError",
  message: "Authorization is required for request on GET /v1alpha1/meetings",
});

function refusal(status: number, url = LISTING, headers: Record<string, string> = {}, body = ""): HttpResponseError {
  return new HttpResponseError(
    { method: "GET", url },
    toHttpResponse(status, { "content-type": "application/json; charset=utf-8", ...headers }, new TextEncoder().encode(body)),
  );
}

afterEach(() => {
  vi.useRealTimers();
});

describe("classifyTldvError — spec §8", () => {
  it("⚠⚠ 401 with a JSON content type → credentialStale: tl;dv's own refusal of the key", () => {
    for (const url of [LISTING, TRANSCRIPT]) {
      expect(classifyTldvError(refusal(401, url, {}, UNAUTHORIZED)).kind, url).toBe("credentialStale");
    }
    // The header decides, not the envelope — a bare `application/json` with no charset is tl;dv too.
    expect(classifyTldvError(refusal(401, LISTING, { "content-type": "application/json" }, "")).kind).toBe("credentialStale");
  });

  it("⚠⚠ 401 without a JSON content type → retry: a stranger must not end an unrepairable Connection", () => {
    // Never seen from tl;dv; every HTML answer in front of it was an nginx `502` or an Express page.
    // tl;dv cannot renew and cannot be repaired, so the safer wrong side is a read that fails.
    for (const contentType of ["text/html", "text/html; charset=utf-8", "text/plain"]) {
      expect(classifyTldvError(refusal(401, LISTING, { "content-type": contentType }, "<html>401</html>")).kind, contentType).toBe(
        "retry",
      );
    }
    // A `401` with no content type at all is not tl;dv's either.
    const bare = new HttpResponseError({ method: "GET", url: LISTING }, toHttpResponse(401, {}, new Uint8Array()));
    expect(classifyTldvError(bare).kind).toBe("retry");
  });

  it("429 → throttled, with Retry-After in seconds or as an HTTP-date, and with no hint when there is no header at all", () => {
    expect(classifyTldvError(refusal(429, LISTING, { "retry-after": "7" })), "seconds").toMatchObject({
      kind: "throttled",
      retryAfterMs: 7_000,
    });
    vi.useFakeTimers({ now: Date.parse("2026-09-14T10:00:00Z") });
    expect(classifyTldvError(refusal(429, LISTING, { "retry-after": "Mon, 14 Sep 2026 10:00:30 GMT" })), "HTTP-date").toMatchObject({
      kind: "throttled",
      retryAfterMs: 30_000,
    });
    // ⚠ tl;dv sent **no rate-limit header of any kind** across 146 live requests of every status, and
    // nothing has ever provoked a `429`. The platform's own 60-second pause takes it.
    const bare = classifyTldvError(refusal(429));
    expect(bare.kind, "no header").toBe("throttled");
    expect(bare, "no header").not.toHaveProperty("retryAfterMs");
  });

  it("admits only a positive, finite wait — an empty or zero header is no hint, never a hot retry", () => {
    for (const header of ["", " ", "0", "-5", "abc", "Infinity", "NaN"]) {
      expect(tldvRetryAfterMs({ "retry-after": header }, 0), JSON.stringify(header)).toBeUndefined();
    }
    // A date already past is no hint either, and `RateLimit-Reset` is deliberately not read: tl;dv has
    // never sent one, and guessing its units is a way to pause for an hour.
    expect(tldvRetryAfterMs({ "retry-after": "Thu, 01 Jan 1970 00:00:00 GMT" }, 1_000)).toBeUndefined();
    expect(tldvRetryAfterMs({ "ratelimit-reset": "7" }, 0)).toBeUndefined();
    expect(tldvRetryAfterMs({}, 0)).toBeUndefined();
  });

  it("5xx → retry, the leaking result-window 500 included", () => {
    for (const status of [500, 502, 503, 504]) {
      expect(classifyTldvError(refusal(status, TRANSCRIPT)).kind, String(status)).toBe("retry");
    }
  });

  it("a network error and a timeout → retry", () => {
    expect(classifyTldvError(new TypeError("fetch failed")).kind).toBe("retry");
    const aborted = new Error("This operation was aborted");
    aborted.name = "AbortError";
    expect(classifyTldvError(aborted).kind).toBe("retry");
    const timedOut = new Error("The operation timed out");
    timedOut.name = "TimeoutError";
    expect(classifyTldvError(timedOut).kind).toBe("retry");
  });

  it("a 2xx whose body is not JSON → retry", () => {
    expect(classifyTldvError(new TldvResponseUnreadable("the meeting listing", "the body is not JSON")).kind).toBe("retry");
  });

  it("⚠ 403 on the listing → fatal: the read fails and the Connection stays active", () => {
    // A key whose plan lapsed would presumably land here. A reconnect could not fix it — tl;dv is not
    // repairable — so `needsReconnect` would be wrong twice.
    expect(classifyTldvError(refusal(403, LISTING, {}, '{"name":"ForbiddenError"}')).kind).toBe("fatal");
  });

  it("400, a 404 on the listing, a 3xx and anything else → fatal: our bug", () => {
    expect(classifyTldvError(refusal(400, LISTING, {}, '{"name":"ParamNormalizationError"}')).kind).toBe("fatal");
    expect(classifyTldvError(refusal(404, "https://pasta.tldv.io/v1alpha1/meetingz")).kind).toBe("fatal");
    expect(classifyTldvError(refusal(302)).kind).toBe("fatal");
    expect(classifyTldvError(refusal(418)).kind).toBe("fatal");
  });

  it("ResponseTooLarge → unretrievable, too_large — the mandatory arm", () => {
    expect(classifyTldvError(new ResponseTooLarge(32 * 1024 * 1024))).toMatchObject({
      kind: "unretrievable",
      code: "too_large",
    });
  });

  it("a meeting tl;dv answered 404 for → itemGone, the one outcome that keeps the permit", () => {
    expect(classifyTldvError(new TldvMeetingGone(MEETING_ID, "tl;dv answered 404 for it")).kind).toBe("itemGone");
  });

  it("⚠ a meeting tl;dv refused → itemGone (access lost); one it cannot place → forbidden", () => {
    expect(classifyTldvError(new TldvMeetingRefused(MEETING_ID, "it answered 403 for an id it had listed")).kind).toBe("itemGone");
    // `GET /meetings/{id}` refused an id
    // the same key still reads the listing with. One skip, never the Connection.
    expect(
      classifyTldvError(
        new TldvMeetingRefused(MEETING_ID, "it answered 401 for an id it had listed, to a key that still reads the listing"),
      ).kind,
    ).toBe("itemGone");
    // A `GET` body whose `happenedAt` will not parse is skipped with a warning and
    // asked for again next pass. never `fatal`, and never `itemGone` for a meeting tl;dv just served.
    expect(classifyTldvError(new TldvMeetingUnaddressable("its happenedAt \"soon\" is not an instant")).kind).toBe("forbidden");
  });

  it("classifies what an ObjectReadFailure holds, and anything it does not know as fatal", () => {
    const wrapped = new ObjectReadFailure(refusal(503, TRANSCRIPT), `the tl;dv meeting ${MEETING_ID}`);
    expect(classifyTldvError(wrapped).kind).toBe("retry");
    expect(classifyTldvError(new Error("something of ours")).kind).toBe("fatal");
    expect(classifyTldvError("a string").kind).toBe("fatal");
    expect(classifyTldvError(undefined).kind).toBe("fatal");
  });

  it("⚠⚠ names neither the query nor the meeting id in a reason, which reaches the log verbatim", () => {
    const { reason } = classifyTldvError(refusal(503, `${TRANSCRIPT}?x=1`));
    expect(reason).toContain("https://pasta.tldv.io/v1alpha1/meetings/{id}/transcript");
    expect(reason).not.toContain(MEETING_ID);
    // A `to` window's query carries a meeting's instant; a `500`'s body carries the key owner's email.
    expect(classifyTldvError(refusal(503)).reason).not.toContain("page=");
    const leaking = refusal(500, LISTING, {}, JSON.stringify({ options: { query: { userEmail: "owner@acme.example" } } }));
    expect(classifyTldvError(leaking).reason).not.toContain("owner@acme.example");
  });

  it("is idempotent: classifying its own answer twice says the same thing", () => {
    const wrapped = new ObjectReadFailure(new ObjectReadFailure(refusal(429), "inner"), "outer");
    expect(classifyTldvError(wrapped).kind).toBe("throttled");
  });
});
