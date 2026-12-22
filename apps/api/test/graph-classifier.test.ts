import { describe, expect, it } from "vitest";
import { ObjectReadFailure, SourceReadAborted } from "../src/modules/ingestion/source-outcome.js";
import {
  GraphBadDate,
  GraphIncompleteObject,
  GraphObjectGone,
  GraphReadRefused,
  GraphResponseUnreadable,
  classifyGraphError,
  graphRetryAfterMs,
} from "../src/modules/ingestion/sources/microsoft-graph/graph-errors.js";
import { HttpResponseError, RequestTimedOut, ResponseTooLarge } from "../src/modules/ingestion/transport.js";
import { fakeResponse } from "./support/fake-graph-session.js";

/** **The classifier table**: status and path shape, never a body. */

const BASE = "https://graph.microsoft.com/v1.0";
const http = (status: number, path: string, headers: Record<string, string> = {}, body: unknown = {}) =>
  new HttpResponseError({ method: "GET", url: `${BASE}${path}` }, fakeResponse({ status, headers, body }));

describe("the table", () => {
  it("429 is throttled and honours Retry-After", () => {
    expect(classifyGraphError(http(429, "/me/messages", { "retry-after": "12" }))).toMatchObject({ kind: "throttled", retryAfterMs: 12_000 });
    expect(classifyGraphError(http(429, "/me/messages")).kind).toBe("throttled");
  });

  it("401 is credentialStale and 403 is forbidden", () => {
    expect(classifyGraphError(http(401, "/me")).kind).toBe("credentialStale");
    expect(classifyGraphError(http(403, "/me/messages/m")).kind).toBe("forbidden");
  });

  it("404 on one object is itemGone", () => {
    for (const path of ["/me/messages/AAA=", "/me/messages/AAA=/attachments", "/me/calendars/C1/events/E1", "/me/mailFolders/F1"]) {
      expect(classifyGraphError(http(404, `${path}?$select=id`)).kind).toBe("itemGone");
    }
  });

  it("404 on /me/mailFolders is fatal, on /me/messages/<id> is itemGone", () => {
    expect(classifyGraphError(http(404, "/me/mailFolders")).kind).toBe("fatal");
    expect(classifyGraphError(http(404, "/me/mailFolders/F1/childFolders")).kind).toBe("fatal");
    expect(classifyGraphError(http(404, "/me/calendars/C1/events")).kind).toBe("fatal");
    expect(classifyGraphError(http(404, "/me/messages/m")).kind).toBe("itemGone");
  });

  it("5xx, 408, a transport failure and an unreadable body are retry", () => {
    for (const status of [500, 502, 503, 408]) expect(classifyGraphError(http(status, "/me")).kind).toBe("retry");
    expect(classifyGraphError(new RequestTimedOut({ method: "GET", url: `${BASE}/me` }, 1)).kind).toBe("retry");
    expect(classifyGraphError(new GraphResponseUnreadable("/me")).kind).toBe("retry");
  });

  it("a 503 with Retry-After is retry carrying retryAfterMs", () => {
    expect(classifyGraphError(http(503, "/me", { "retry-after": "5" }))).toMatchObject({ kind: "retry", retryAfterMs: 5_000 });
  });

  it("Retry-After '', 0, abc give no retryAfterMs", () => {
    for (const value of ["", "0", "abc", "-3"]) {
      expect(graphRetryAfterMs({ "retry-after": value })).toBeUndefined();
      expect(classifyGraphError(http(429, "/me", { "retry-after": value }))).not.toHaveProperty("retryAfterMs");
    }
  });

  it("ResponseTooLarge is unretrievable too_large", () => {
    expect(classifyGraphError(new ResponseTooLarge(10))).toMatchObject({ kind: "unretrievable", code: "too_large" });
  });

  it("GraphBadDate is unretrievable refused_by_source; GraphIncompleteObject is retry", () => {
    expect(classifyGraphError(new GraphBadDate("start"))).toMatchObject({ kind: "unretrievable", code: "refused_by_source" });
    expect(classifyGraphError(new GraphIncompleteObject("body")).kind).toBe("retry");
  });

  it("GraphObjectGone is itemGone; GraphIncompleteObject(\"calendar.name\") is retry", () => {
    expect(classifyGraphError(new GraphObjectGone("the calendar of this event (404)")).kind).toBe("itemGone");
    expect(classifyGraphError(new GraphIncompleteObject("calendar.name")).kind).toBe("retry");
  });

  it("an unknown 4xx is fatal with the status", () => {
    expect(classifyGraphError(http(418, "/me"))).toMatchObject({ kind: "fatal", reason: expect.stringContaining("418") });
  });

  it("a refused read, and an error nobody knows, are fatal", () => {
    expect(classifyGraphError(new GraphReadRefused("x")).kind).toBe("fatal");
    expect(classifyGraphError(new Error("registry probe")).kind).toBe("fatal");
  });

  it("an object failure and an aborted read answer with the outcome inside", () => {
    expect(classifyGraphError(new ObjectReadFailure(http(404, "/me/messages/m"), "a message")).kind).toBe("itemGone");
    expect(classifyGraphError(new SourceReadAborted({ kind: "fatal", reason: "stop" })).kind).toBe("fatal");
  });
});

describe("what a reason may carry", () => {
  it("no reason carries a response body", () => {
    const secret = "SECRET-BODY-TEXT";
    for (const status of [400, 401, 403, 404, 408, 418, 429, 500, 503]) {
      const outcome = classifyGraphError(http(status, "/me/messages/m", { "retry-after": "2" }, { error: { message: secret } }));
      expect(outcome.reason).not.toContain(secret);
    }
    expect(classifyGraphError(new Error(secret)).reason).not.toContain(secret);
  });
});
