import { describe, expect, it } from "vitest";
import { ObjectReadFailure } from "../src/modules/ingestion/source-outcome.js";
import { classifyMetabaseError } from "../src/modules/ingestion/sources/metabase/errors.js";
import { MetabaseListingFailure, MetabaseObjectGone, MetabaseResponseInvalid } from "../src/modules/ingestion/sources/metabase/metabase-api.js";
import { HttpResponseError, RequestTimedOut, ResponseTooLarge, toHttpResponse } from "../src/modules/ingestion/transport.js";

/**
 * Every failure is built the way the transport builds it, and each one reaches
 * the classifier wrapped as the Extractor wraps it, since that is how the Runtime hands it over.
 */

const ORIGIN = "https://metabase.example.com";
const CSV = `${ORIGIN}/api/card/7/query/csv`;
const CARD = `${ORIGIN}/api/card/7`;
const LISTING = `${ORIGIN}/api/collection/root/items?limit=100&offset=0`;

function refusal(status: number, url: string): HttpResponseError {
  const body = new TextEncoder().encode(JSON.stringify({ error: "nope" }));
  return new HttpResponseError({ method: url === CSV ? "POST" : "GET", url }, toHttpResponse(status, { "content-type": "application/json" }, body));
}

function ofObject(error: unknown): ObjectReadFailure {
  return new ObjectReadFailure(error, "Metabase question_result 7");
}

describe("classifyMetabaseError — spec § Classification", () => {
  it.each([
    ["CSV 400 (a failing query) → unretrievable refused_by_source", refusal(400, CSV), { kind: "unretrievable", code: "refused_by_source" }],
    ["CSV 403 (view without download) → unretrievable refused_by_source", refusal(403, CSV), { kind: "unretrievable", code: "refused_by_source" }],
    ["card 403 → forbidden", refusal(403, CARD), { kind: "forbidden" }],
    ["CSV 404 → itemGone", refusal(404, CSV), { kind: "itemGone" }],
    ["card 404 → itemGone", refusal(404, CARD), { kind: "itemGone" }],
    ["an archived or unaddressable object → itemGone", new MetabaseObjectGone(), { kind: "itemGone" }],
    ["CSV 401 → credentialStale", refusal(401, CSV), { kind: "credentialStale" }],
    ["CSV 429 → throttled", refusal(429, CSV), { kind: "throttled" }],
    ["CSV 500 → retry", refusal(500, CSV), { kind: "retry" }],
    ["CSV 503 → retry", refusal(503, CSV), { kind: "retry" }],
    ["the CSV request timed out → retry", new RequestTimedOut({ method: "POST", url: CSV }, 120_000), { kind: "retry" }],
    ["the connection dropped mid-stream, status already 200 → retry", new TypeError("terminated"), { kind: "retry" }],
    ["a refused connection → retry", new TypeError("fetch failed"), { kind: "retry" }],
    ["a CSV over the cap → unretrievable too_large", new ResponseTooLarge(32 * 1024 * 1024), { kind: "unretrievable", code: "too_large" }],
    ["a 400 anywhere but the CSV → fatal", refusal(400, CARD), { kind: "fatal" }],
    ["a CSV 200 without a CSV content type → unretrievable refused_by_source", new MetabaseResponseInvalid("CSV export"), { kind: "unretrievable", code: "refused_by_source" }],
    ["a card that is not a JSON object → unretrievable refused_by_source", new MetabaseResponseInvalid("card"), { kind: "unretrievable", code: "refused_by_source" }],
  ])("%s", (_, error, expected) => {
    expect(classifyMetabaseError(ofObject(error))).toMatchObject(expected);
  });

  it.each([
    ["listing 401 → credentialStale", refusal(401, LISTING), { kind: "credentialStale" }],
    ["listing 429 → throttled", refusal(429, LISTING), { kind: "throttled" }],
    ["listing 502 → retry", refusal(502, LISTING), { kind: "retry" }],
    ["listing timed out → retry", new RequestTimedOut({ method: "GET", url: LISTING }, 30_000), { kind: "retry" }],
    ["listing dropped mid-stream → fatal: listings keep their mapping", new TypeError("terminated"), { kind: "fatal" }],
    ["listing 403 → fatal: never one skipped object", refusal(403, LISTING), { kind: "fatal" }],
    ["listing 404 → fatal: never one skipped object", refusal(404, LISTING), { kind: "fatal" }],
    ["a malformed listing → fatal: never one skipped object", new MetabaseResponseInvalid("collection items"), { kind: "fatal" }],
  ])("%s", (_, cause, expected) => {
    expect(classifyMetabaseError(new MetabaseListingFailure(cause))).toMatchObject(expected);
  });
});
