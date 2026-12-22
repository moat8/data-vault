import { describe, expect, it } from "vitest";
import { ObjectReadFailure, SourceReadAborted } from "../src/modules/ingestion/source-outcome.js";
import {
  JiraBadDate,
  JiraIncompleteIssue,
  JiraIssueTooLarge,
  JiraReadRefused,
  JiraResponseUnreadable,
  classifyJiraError,
  jiraRetryAfterMs,
} from "../src/modules/ingestion/sources/jira/errors.js";
import { JiraObjectUnaddressable } from "../src/modules/ingestion/sources/jira/paths.js";
import { HttpResponseError, RequestTimedOut, ResponseTooLarge } from "../src/modules/ingestion/transport.js";

/** **The classifier**: codes and statuses, never bodies. */

const BASE = "https://api.atlassian.com/ex/jira/11111111-aaaa-4aaa-8aaa-111111111111/rest/api/3";
const SECRET_BODY = "SECRET-PROVIDER-BODY alice@example.com";

function http(status: number, path: string, headers: Record<string, string> = {}): HttpResponseError {
  const body = new TextEncoder().encode(SECRET_BODY);
  return new HttpResponseError(
    { method: "GET", url: `${BASE}/${path}` },
    { status, headers, body, json: () => JSON.parse(SECRET_BODY), text: () => SECRET_BODY },
  );
}

describe("statuses", () => {
  it("401 is credentialStale", () => {
    expect(classifyJiraError(http(401, "issue/10234"))).toMatchObject({ kind: "credentialStale" });
  });

  it("403 is forbidden — the Extractor proves it with /myself first", () => {
    expect(classifyJiraError(http(403, "issue/10234"))).toMatchObject({ kind: "forbidden" });
    expect(classifyJiraError(http(403, "search/jql"))).toMatchObject({ kind: "forbidden" });
  });

  it("404 on an issue, its lists or a project is itemGone", () => {
    for (const path of ["issue/10234", "issue/10234/comment", "issue/10234/worklog", "issue/10234/changelog", "project/10001"]) {
      expect(classifyJiraError(http(404, path)), path).toMatchObject({ kind: "itemGone" });
    }
  });

  it("404 on a listing is fatal: the person's pick is stale", () => {
    for (const path of ["project/search", "search/jql"]) {
      expect(classifyJiraError(http(404, path)), path).toMatchObject({ kind: "fatal" });
    }
  });

  it("429 is throttled with Retry-After, and RateLimit-Reason in the reason", () => {
    expect(classifyJiraError(http(429, "issue/1", { "retry-after": "12", "ratelimit-reason": "jira-quota-global-based" }))).toEqual({
      kind: "throttled",
      reason: "Jira is rate limiting this app (429) [jira-quota-global-based]",
      retryAfterMs: 12_000,
    });
  });

  it("a Retry-After that is empty, zero or not a number sends no wait", () => {
    for (const value of ["", "0", "abc", "-5"]) {
      const outcome = classifyJiraError(http(429, "issue/1", { "retry-after": value }));
      expect(outcome, value).toMatchObject({ kind: "throttled" });
      expect(outcome, value).not.toHaveProperty("retryAfterMs");
      expect(jiraRetryAfterMs({ "retry-after": value }), value).toBeUndefined();
    }
  });

  it("a RateLimit-Reason that is not a plain token is not echoed", () => {
    const outcome = classifyJiraError(http(429, "issue/1", { "ratelimit-reason": "<script>alert(1)</script>" }));
    expect(outcome.reason).toBe("Jira is rate limiting this app (429)");
  });

  it("5xx and 408 are retry; the transport's own failures too", () => {
    for (const status of [500, 502, 503, 408]) expect(classifyJiraError(http(status, "issue/1")), String(status)).toMatchObject({ kind: "retry" });
    expect(classifyJiraError(new RequestTimedOut({ method: "GET", url: BASE }, 1))).toMatchObject({ kind: "retry" });
    expect(classifyJiraError(new TypeError("fetch failed"))).toMatchObject({ kind: "retry" });
  });

  it("an unknown 4xx is fatal and names the status", () => {
    expect(classifyJiraError(http(400, "search/jql"))).toEqual({ kind: "fatal", reason: "Jira answered 400" });
    expect(classifyJiraError(http(418, "issue/1"))).toEqual({ kind: "fatal", reason: "Jira answered 418" });
  });
});

describe("the read's own failures", () => {
  it("a response too large and an overflow list past the ceiling are unretrievable (too_large) — that object only", () => {
    expect(classifyJiraError(new ResponseTooLarge(1_000))).toMatchObject({ kind: "unretrievable", code: "too_large" });
    expect(classifyJiraError(new JiraIssueTooLarge("comments"))).toMatchObject({ kind: "unretrievable", code: "too_large" });
  });

  it("JiraBadDate is unretrievable (refused_by_source) and names the field", () => {
    const outcome = classifyJiraError(new JiraBadDate("created"));
    expect(outcome).toMatchObject({ kind: "unretrievable", code: "refused_by_source" });
    expect(outcome.reason).toContain("created");
  });

  it("JiraIncompleteIssue and an unreadable body are retry, and name the block", () => {
    const outcome = classifyJiraError(new JiraIncompleteIssue("comment"));
    expect(outcome).toMatchObject({ kind: "retry" });
    expect(outcome.reason).toContain("comment");
    expect(classifyJiraError(new JiraResponseUnreadable("an issue"))).toMatchObject({ kind: "retry" });
  });

  it("an object nobody can place is itemGone; a refused read is fatal", () => {
    expect(classifyJiraError(new JiraObjectUnaddressable("bad id"))).toMatchObject({ kind: "itemGone" });
    expect(classifyJiraError(new JiraReadRefused("no sites"))).toMatchObject({ kind: "fatal" });
  });

  it("classifies what an ObjectReadFailure holds, and passes an abort's verdict through", () => {
    expect(classifyJiraError(new ObjectReadFailure(new JiraBadDate("updated"), "an issue"))).toMatchObject({ kind: "unretrievable" });
    const aborted = new SourceReadAborted({ kind: "fatal", reason: "cancelled" });
    expect(classifyJiraError(aborted)).toEqual({ kind: "fatal", reason: "cancelled" });
  });

  it("never lets a provider body into a reason", () => {
    const errors = [http(401, "issue/1"), http(403, "issue/1"), http(404, "issue/1"), http(429, "issue/1"), http(500, "issue/1"), http(400, "issue/1")];
    for (const error of errors) expect(JSON.stringify(classifyJiraError(error))).not.toContain("SECRET");
  });
});
