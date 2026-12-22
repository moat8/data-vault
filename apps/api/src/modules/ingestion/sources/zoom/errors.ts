import { BudgetNotDeclared } from "../../request-budget.js";
import { ObjectReadFailure, type SourceOutcome } from "../../source-outcome.js";
import { DestinationNotAllowed, HttpResponseError, ResponseTooLarge, isTransientTransportFailure } from "../../transport.js";
import { ZoomResponseInvalid } from "./zoom-api.js";

/** The meeting is no longer listed where its id says it was: deleted, trashed, or its recording removed. */
export class ZoomMeetingGone extends Error {
  constructor(sourceObjectId: string) { super(`the Zoom meeting ${sourceObjectId} is no longer listed`); this.name = "ZoomMeetingGone"; }
}

/** Ambiguous refusals never become a permissive deletion verdict; no provider body is read or logged. */
export function classifyZoomError(error: unknown): SourceOutcome {
  if (error instanceof ObjectReadFailure) return classifyZoomError(error.failure);
  if (error instanceof ZoomMeetingGone) return { kind: "itemGone", reason: error.message };
  if (error instanceof HttpResponseError) {
    const status = error.response.status;
    if (status === 401) return { kind: "credentialStale", reason: "Zoom rejected the access token" };
    if (status === 429) {
      const seconds = Number(error.response.headers["retry-after"]);
      return { kind: "throttled", reason: "Zoom limited requests", retryAfterMs: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 60_000 };
    }
    if (status >= 500 || status === 408) return { kind: "retry", reason: `Zoom answered ${status}` };
    if (status === 403 || status === 404) return { kind: "forbidden", reason: "Zoom did not provide access to this resource" };
    return { kind: "fatal", reason: `Zoom answered ${status}` };
  }
  if (isTransientTransportFailure(error)) return { kind: "retry", reason: "Zoom could not be reached" };
  if (error instanceof ResponseTooLarge) return { kind: "unretrievable", reason: "Zoom response exceeds the transport ceiling", code: "too_large" };
  // A download redirected to a host this Source does not list (see `zoom.ts`): the budget refuses it
  // before the transport does. Per meeting, never the Connection.
  if (error instanceof BudgetNotDeclared || error instanceof DestinationNotAllowed) {
    return { kind: "unretrievable", reason: "Zoom serves this recording from a host Moat8 does not reach", code: "refused_by_source" };
  }
  if (error instanceof ZoomResponseInvalid) return { kind: "forbidden", reason: error.message };
  return { kind: "fatal", reason: "Zoom read failed" };
}
