import { ObjectReadFailure, type SourceOutcome } from "../../source-outcome.js";
import { HttpResponseError, ResponseTooLarge, isTransientTransportFailure } from "../../transport.js";
import { MetabaseListingFailure, MetabaseObjectGone, MetabaseResponseInvalid } from "./metabase-api.js";

/**
 * Provider failures are classified here; retries and Connection state remain Runtime policy. One status table for every request: a listing shares the
 * rows that are about the read (401, 429, 5xx, no answer) and turns the rest `fatal`, because a
 * listing that failed must never be treated as one skipped object.
 */
export function classifyMetabaseError(error: unknown): SourceOutcome {
  if (error instanceof ObjectReadFailure) return classifyMetabaseError(error.failure);
  const listing = error instanceof MetabaseListingFailure;
  const failure = listing ? error.cause : error;
  if (failure instanceof HttpResponseError) {
    const status = failure.response.status;
    if (status === 401) return { kind: "credentialStale", reason: "Metabase rejected the API key" };
    if (status === 429) return { kind: "throttled", reason: "Metabase temporarily limited requests" };
    if (status >= 500) return { kind: "retry", reason: `Metabase answered ${status}` };
    if (!listing && status === 404) return { kind: "itemGone", reason: "Metabase no longer has this object" };
    const csvExport = !listing && new URL(failure.request.url).pathname.endsWith("/query/csv");
    // A key that may view a question but not download its results: the question is still there, so
    // this must not cost the read its deletion permit.
    if (csvExport && status === 403) return { kind: "unretrievable", reason: "Metabase did not allow this result to be downloaded", code: "refused_by_source" };
    if (!listing && status === 403) return { kind: "forbidden", reason: "Metabase did not allow this object to be read" };
    // Metabase answers a query that cannot run — bad SQL, a driver error — with a 400 before streaming.
    if (csvExport && status === 400) return { kind: "unretrievable", reason: "Metabase could not run this question", code: "refused_by_source" };
    return { kind: "fatal", reason: `Metabase answered ${status}` };
  }
  if (isTransientTransportFailure(failure)) return { kind: "retry", reason: "Metabase could not be reached" };
  if (listing) return { kind: "fatal", reason: error.message };
  if (droppedMidStream(failure)) return { kind: "retry", reason: "Metabase dropped the connection mid-download" };
  if (failure instanceof MetabaseObjectGone) return { kind: "itemGone", reason: failure.message };
  // One malformed answer about one object costs that object, not the read.
  if (failure instanceof MetabaseResponseInvalid) return { kind: "unretrievable", reason: failure.message, code: "refused_by_source" };
  if (failure instanceof ResponseTooLarge) return { kind: "unretrievable", reason: failure.message, code: "too_large" };
  return { kind: "fatal", reason: failure instanceof Error ? failure.message : "Metabase read failed" };
}

/** undici's `TypeError("terminated")`: the socket closed while the body was streaming, after a 200. */
function droppedMidStream(error: unknown): boolean {
  return error instanceof TypeError && error.message === "terminated";
}
