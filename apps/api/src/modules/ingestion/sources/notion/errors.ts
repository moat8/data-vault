import { ObjectReadFailure, SourceReadAborted, type SourceOutcome } from "../../source-outcome.js";
import { HttpResponseError, ResponseTooLarge, isTransientTransportFailure } from "../../transport.js";

export class NotionIncomplete extends Error {
  constructor(detail: string) { super(`Notion read is incomplete: ${detail}`); this.name = "NotionIncomplete"; }
}
/** A checked refusal of a single repair. A later request can see new permissions. */
export class NotionRepairUnavailable extends Error {}
export class NotionTrashed extends Error {
  constructor() { super("Notion explicitly marked this document as in trash"); this.name = "NotionTrashed"; }
}
export class NotionUnsupported extends Error {
  constructor() { super("Notion does not support reading this content"); this.name = "NotionUnsupported"; }
}
/** Only the picker uses this verdict; it never grants a file-deletion permit. */
export class NotionSelectionUnavailable extends Error {
  constructor() { super("This Notion selection is no longer available"); this.name = "NotionSelectionUnavailable"; }
}

/** A 404 is deliberately NOT itemGone: Notion uses it for both absence and unshared content. */
export function classifyNotionError(error: unknown): SourceOutcome {
  if (error instanceof SourceReadAborted) return error.outcome;
  if (error instanceof ObjectReadFailure) return classifyNotionError(error.failure);
  if (error instanceof NotionTrashed) return { kind: "itemGone", reason: error.message };
  if (error instanceof NotionRepairUnavailable || error instanceof NotionSelectionUnavailable) return { kind: "forbidden", reason: error.message };
  if (error instanceof NotionUnsupported) return { kind: "unretrievable", code: "refused_by_source", reason: error.message };
  if (error instanceof NotionIncomplete) return { kind: "retry", reason: error.message };
  if (error instanceof ResponseTooLarge) return { kind: "unretrievable", code: "too_large", reason: error.message };
  if (isTransientTransportFailure(error)) return { kind: "retry", reason: "the Notion transport did not complete" };
  if (error instanceof HttpResponseError) {
    const { status, headers } = error.response;
    const seconds = Number(headers["retry-after"]);
    const wait = Number.isFinite(seconds) && seconds > 0 ? { retryAfterMs: seconds * 1000 } : {};
    if (status === 401) return { kind: "needsReconnect", reason: "Notion refused the integration credential (401)" };
    if (status === 429 || status === 529) return { kind: "throttled", reason: `Notion is throttling this workspace (${status})`, ...wait };
    if (status === 403) return { kind: "retry", reason: "Notion refused access; existing files are preserved (403)" };
    if (status === 404) return { kind: "retry", reason: "Notion could not resolve the object or its permission; existing files are preserved (404)" };
    if (status === 400 || status === 422) return { kind: "retry", reason: `Notion refused this document request (${status}); existing files are preserved` };
    if (status >= 500 || status === 408 || status === 409) return { kind: "retry", reason: `Notion temporarily answered ${status}`, ...wait };
    return { kind: "fatal", reason: `Notion answered ${status}` };
  }
  return { kind: "fatal", reason: error instanceof Error ? error.message : "an unrecognised Notion failure" };
}
