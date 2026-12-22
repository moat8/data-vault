import { ObjectReadFailure, type SourceOutcome } from "../../source-outcome.js";
import { HttpResponseError, ResponseTooLarge, isTransientTransportFailure } from "../../transport.js";
import { AirtableListingFailure, AirtableReadLimit, AirtableResponseInvalid } from "./airtable-api.js";

/** Ambiguous missing/forbidden responses never become a permissive deletion verdict. */
export function classifyAirtableError(error: unknown): SourceOutcome {
  if (error instanceof ObjectReadFailure) return classifyAirtableError(error.failure);
  if (error instanceof AirtableListingFailure) return classifyAirtableError(error.cause);
  if (error instanceof AirtableReadLimit) return { kind: "fatal", reason: error.message };
  if (error instanceof HttpResponseError) {
    const status = error.response.status;
    if (status === 401) return { kind: "credentialStale", reason: "Airtable rejected the access token" };
    if (status === 429) {
      let code: unknown;
      try {
        const body = error.response.json<{ error?: unknown }>();
        code = typeof body.error === "string" ? body.error : body.error && typeof body.error === "object" ? (body.error as { type?: unknown }).type : undefined;
      } catch { /* Malformed body still honours the status; no message is read or logged. */ }
      if (code === "PUBLIC_API_BILLING_LIMIT_EXCEEDED") return { kind: "fatal", reason: "Airtable monthly API allowance is exhausted" };
      const seconds = Number(error.response.headers["retry-after"]);
      return { kind: "throttled", reason: "Airtable limited requests", retryAfterMs: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 30_000 };
    }
    if (status >= 500 || status === 408) return { kind: "retry", reason: `Airtable answered ${status}` };
    if (status === 403 || status === 404) return { kind: "forbidden", reason: "Airtable did not provide access to this resource" };
    if (status === 422) return { kind: "forbidden", reason: "Airtable refused the listing iterator or parameters" };
    return { kind: "fatal", reason: `Airtable answered ${status}` };
  }
  if (isTransientTransportFailure(error)) return { kind: "retry", reason: "Airtable could not be reached" };
  if (error instanceof ResponseTooLarge) return { kind: "unretrievable", reason: "Airtable response exceeds the transport ceiling", code: "too_large" };
  if (error instanceof AirtableResponseInvalid) return { kind: "forbidden", reason: error.message };
  return { kind: "fatal", reason: "Airtable read failed" };
}
