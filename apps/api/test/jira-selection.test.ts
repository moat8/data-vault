import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isSkipping } from "../src/modules/ingestion/source-outcome.js";
import type { SourceSession } from "../src/modules/ingestion/source-session.js";
import { vendoredErrorClassifier } from "../src/modules/ingestion/vendored/vendored-errors.js";
import { browseJira } from "../src/modules/ingestion/sources/jira/selection.js";
import { type HttpRequest, HttpResponseError, toHttpResponse } from "../src/modules/ingestion/transport.js";
import { type FakeAtlassian, startFakeAtlassian } from "./support/fake-atlassian.js";

/**
 * **The Jira picker: sites, then projects**.
 *
 * Driven against `fake-atlassian.ts` rather than a stubbed session,
 * `google-calendar-selection.test.ts`'s reason: paging and a gone site's `404` are properties of the
 * *response*, and a hand double would agree with any implementation. `api.atlassian.com` is
 * hard-coded in `selection.ts`, as it is in `jira.ts`'s own `providerAccount`, so the session forwards
 * to the fake's loopback port itself rather than taking an injectable base URL.
 */

const ACME = { cloudId: "11111111-aaaa-4aaa-8aaa-111111111111", name: "acme", url: "https://acme.atlassian.net" };
const GLOBEX = { cloudId: "22222222-bbbb-4bbb-8bbb-222222222222", name: "globex", url: "https://globex.atlassian.net" };

let fake: FakeAtlassian;

beforeEach(async () => {
  fake = await startFakeAtlassian({ clientId: "c", clientSecret: "s", accountId: "5b10ac8d82e05b22cc7d4ef5" });
  fake.addSite(ACME);
  fake.addSite(GLOBEX);
});

afterEach(async () => {
  await fake?.close();
});

/** A session that forwards `api.atlassian.com` to the fake, throwing as `BudgetedHttpTransport` would. */
function session(): SourceSession {
  const { accessToken } = fake.doorkeeper.grant();
  return {
    http: () => ({
      send: async (request: HttpRequest) => {
        const url = new URL(request.url);
        const answer = await fetch(`${fake.origin}${url.pathname}${url.search}`, {
          method: request.method,
          headers: { authorization: `Bearer ${accessToken}` },
        });
        const response = toHttpResponse(answer.status, answer.headers, new Uint8Array(await answer.arrayBuffer()));
        if (answer.status >= 300) throw new HttpResponseError({ method: request.method, url: request.url }, response);
        return response;
      },
    }),
  } as unknown as SourceSession;
}

const browse = (nodeId: string | null, pageToken?: string): ReturnType<typeof browseJira> => browseJira(session(), nodeId, pageToken);

describe("the roots — one node per accessible site", () => {
  it("lists both sites as expandable folders", async () => {
    const page = await browse(null);

    expect(page.nextPageToken).toBeUndefined();
    expect(page.nodes).toEqual([
      { id: ACME.cloudId, name: ACME.name, kind: "folder", hasChildren: true },
      { id: GLOBEX.cloudId, name: GLOBEX.name, kind: "folder", hasChildren: true },
    ]);
  });
});

describe("a site — its projects, paged at 50", () => {
  it("names each project 'KEY — Name' as a leaf, and pages through startAt", async () => {
    for (let index = 0; index < 60; index += 1) {
      fake.addProject({ cloudId: ACME.cloudId, id: `${10_000 + index}`, key: `WEB${index}`, name: `Website ${index}` });
    }

    const first = await browse(ACME.cloudId);
    expect(first.nodes).toHaveLength(50);
    expect(first.nodes[0]).toEqual({ id: `${ACME.cloudId}/10000`, name: "WEB0 — Website 0", kind: "file", hasChildren: false });
    expect(first.nextPageToken).toBe("50");

    const second = await browse(ACME.cloudId, first.nextPageToken);
    expect(second.nodes).toHaveLength(10);
    expect(second.nextPageToken).toBeUndefined();
    expect(second.nodes.at(-1)?.id).toBe(`${ACME.cloudId}/10059`);
  });

  it("throws a site the grant no longer has, and the classifier calls it skippable", async () => {
    const thrown = await browse("gone-cloud-id").then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(thrown).toBeDefined();
    expect(isSkipping(vendoredErrorClassifier("Jira")(thrown))).toBe(true);
  });
});
