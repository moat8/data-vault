import {ObjectReadFailure, type SourceOutcome} from "../../source-outcome.js";
import {HttpResponseError, ResponseTooLarge, isTransientTransportFailure} from "../../transport.js";
import {TeamsReadLimit, TeamsResponseInvalid} from "./teams-api.js";
import {TeamsLegacyIdentity} from "./identity.js";

export function classifyTeamsError(error: unknown): SourceOutcome {
  if (error instanceof ObjectReadFailure) return classifyTeamsError(error.failure);
  if (error instanceof HttpResponseError) {
    const status = error.response.status;
    if (status === 401) return {kind: "credentialStale", reason: "Teams rejected the access token"};
    if (status === 429) {
      const seconds = Number(error.response.headers["retry-after"]);
      const wait = seconds * 1000;
      return {kind: "throttled", reason: "Teams limited requests", retryAfterMs: Number.isFinite(wait) && wait > 0 ? wait : 30_000};
    }
    if (status === 408 || status >= 500) return {kind: "retry", reason: `Teams answered ${status}`};
    if (status === 403 || status === 404) return {kind: "forbidden", reason: "Teams did not provide access to this resource"};
    return {kind: "fatal", reason: `Teams answered ${status}`};
  }
  if (isTransientTransportFailure(error)) return {kind: "retry", reason: "Teams could not be reached"};
  if (error instanceof ResponseTooLarge) return {kind: "unretrievable", reason: "Teams response exceeds the transport ceiling", code: "too_large"};
  if (error instanceof TeamsResponseInvalid) return {kind: "forbidden", reason: error.message};
  if (error instanceof TeamsLegacyIdentity || error instanceof TeamsReadLimit) return {kind: "fatal", reason: error.message};
  return {kind: "fatal", reason: "Teams read failed"};
}
