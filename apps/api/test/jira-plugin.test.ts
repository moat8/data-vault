import { describe, expect, it } from "vitest";
import { isReadOnlyGrant } from "../src/modules/ingestion/auth-kind.js";
import { catalogEntryOf } from "../src/modules/ingestion/source-catalog.js";
import { SourceReadAborted } from "../src/modules/ingestion/source-outcome.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import type { SourceSession } from "../src/modules/ingestion/source-session.js";
import {
  JIRA_SOURCE_TYPE,
  JiraAccountUnidentifiable,
  defineJiraSource,
} from "../src/modules/ingestion/sources/jira/jira.js";
import { vendoredWorkerPolicyOf } from "../src/modules/ingestion/vendored/vendored-extractor.js";
import { browseJira } from "../src/modules/ingestion/sources/jira/selection.js";
import { type HttpRequest, HttpResponseError, MAX_RESPONSE_BYTES, ResponseTooLarge, toHttpResponse } from "../src/modules/ingestion/transport.js";

/**
 * **`jira` is a native Source of the catalog**.
 *
 * The declaration alone: nothing here starts a worker. A read against the fake Atlassian is
 * `integration/jira-read.test.ts`.
 */

const jira = defineJiraSource();

describe("the thirteen slots", () => {
  it("registers, which is where the budget's teeth and the classifier's probes are run", () => {
    expect(() => new SourceRegistry().register(jira)).not.toThrow();
  });

  it("grants read-only access, with the browse tree wired in", () => {
    expect(jira.selection).toEqual({ browse: browseJira });
    expect(isReadOnlyGrant(jira.authKind)).toBe(true);
  });
});

describe("what a person is told about it", () => {
  it("names the provider, is named by the person, and is not vendored nor experimental", () => {
    const entry = catalogEntryOf(jira, {
      hasOauthClient: (key) => key === "jira",
      publicOrigin: undefined,
    });
    expect(entry).toMatchObject({ sourceType: JIRA_SOURCE_TYPE, displayName: "Jira", available: true, accountNameless: false });
    expect(JSON.stringify(entry)).not.toMatch(/airweave|vendor|worker|python/i);
    // Experimental would move it to `refresh-experimental`, where a read deletes no file.
    expect(jira.experimental).toBe(false);
    expect(vendoredWorkerPolicyOf(jira.extractor)).toBeUndefined();
  });
});

describe("providerAccount — the Atlassian account behind the grant [spec §5]", () => {
  const sessionAnswering = (status: number, body: unknown, seen: HttpRequest[] = []): SourceSession =>
    ({
      http: () => ({
        send: async (request: HttpRequest) => {
          seen.push(request);
          return toHttpResponse(status, { "content-type": "application/json" }, new TextEncoder().encode(JSON.stringify(body)));
        },
      }),
    }) as unknown as SourceSession;

  it("asks /me and answers its account_id, no owner, and its name", async () => {
    const seen: HttpRequest[] = [];
    const session = sessionAnswering(200, { account_id: "5b10ac8d82e05b22cc7d4ef5", name: "Ada Invented", email: "ada@example.invalid" }, seen);

    await expect(jira.providerAccount(session)).resolves.toEqual({
      account: "5b10ac8d82e05b22cc7d4ef5",
      credentialOwner: null,
      accountName: "Ada Invented",
    });
    expect(seen.map((request) => `${request.method} ${request.url}`)).toEqual(["GET https://api.atlassian.com/me"]);
  });

  it("answers no name — not an empty string — when /me names none", async () => {
    for (const name of ["", "  ", undefined]) {
      await expect(
        jira.providerAccount(sessionAnswering(200, { account_id: "5b10ac8d82e05b22cc7d4ef5", name })),
        JSON.stringify(name),
      ).resolves.toMatchObject({ accountName: null });
    }
  });

  it("fails closed when /me names no account", async () => {
    for (const body of [{ name: "Nobody" }, { account_id: "" }, { account_id: 42 }]) {
      await expect(jira.providerAccount(sessionAnswering(200, body)), JSON.stringify(body)).rejects.toBeInstanceOf(
        JiraAccountUnidentifiable,
      );
    }
    expect(jira.errorClassifier(new JiraAccountUnidentifiable())).toMatchObject({ kind: "fatal" });
  });
});

describe("the classifier", () => {
  it("passes a named outcome through, and names an oversized response", () => {
    const throttled = { kind: "throttled", reason: "Atlassian said 429", retryAfterMs: 5_000 } as const;
    expect(jira.errorClassifier(new SourceReadAborted(throttled))).toEqual(throttled);
    expect(jira.errorClassifier(new ResponseTooLarge(MAX_RESPONSE_BYTES))).toMatchObject({ kind: "unretrievable" });
    const refused = new HttpResponseError(
      { method: "GET", url: "https://api.atlassian.com/me" },
      toHttpResponse(401, {}, new Uint8Array()),
    );
    expect(jira.errorClassifier(refused)).toEqual({ kind: "credentialStale", reason: "Jira refused the token (401)" });
  });
});
