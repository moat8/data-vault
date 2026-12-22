import type { SourceOutcome } from "../../source-outcome.js";
import { UnusableCredential } from "../../credential-authorizer.js";
import { HttpResponseError, ResponseTooLarge, isTransientTransportFailure } from "../../transport.js";
import { IbkrFlexError, IbkrStatementNotReady, IbkrStatementTooLarge } from "./flex-api.js";
import { IbkrStatementDtd, IbkrStatementNotXml, IbkrStatementUnreadable } from "./statement.js";

export class IbkrQueryUnfit extends Error {
  constructor(readonly missing: readonly string[]) {
    super(`IBKR Query is missing: ${missing.join(", ")}`);
    this.name = "IbkrQueryUnfit";
  }
}

export class IbkrQueryChanged extends Error {
  constructor(readonly reason: string) {
    super(`IBKR Query changed: ${reason}`);
    this.name = "IbkrQueryChanged";
  }
}

/**
 * **What can go wrong reading IBKR, and what the runtime does about it**  — block B builds
 * the table and the error classes here. The scaffold's classifier passes the registry's teeth
 * (`source-registry.ts` `#assertClassifierAnswers`) and answers `fatal` for everything else.
 */
export function classifyIbkrError(error: unknown): SourceOutcome {
  // The bare transport error must stay `unretrievable` whatever the reader wraps.
  if (error instanceof ResponseTooLarge) {
    return { kind: "unretrievable", reason: "an IBKR response exceeded the transport's ceiling", code: "too_large" };
  }
  if (error instanceof IbkrStatementTooLarge) return { kind: "fatal", reason: "an IBKR statement exceeded the transport's ceiling" };
  if (error instanceof UnusableCredential) return { kind: "credentialStale", reason: "the IBKR Flex token was rejected" };
  if (error instanceof IbkrQueryUnfit) return { kind: "forbidden", reason: error.missing.join(", ") };
  if (error instanceof IbkrQueryChanged) return { kind: "needsReconnect", reason: error.reason };
  // A Query set to CSV/Text: on the probe `providerAccount` turns it into `IbkrQueryUnfit`; a read finds the Query changed.
  if (error instanceof IbkrStatementNotXml) return { kind: "needsReconnect", reason: "the Query's format is not XML" };
  if (error instanceof IbkrStatementDtd) return { kind: "fatal", reason: "an IBKR statement contains a DTD" };
  if (error instanceof IbkrStatementUnreadable || error instanceof IbkrStatementNotReady || isTransientTransportFailure(error)) {
    return { kind: "retry", reason: "IBKR did not return a readable statement" };
  }
  if (error instanceof HttpResponseError) {
    const status = error.response.status;
    if (status === 429 || status === 401 || status === 403 || status >= 500) {
      return { kind: status === 429 ? "throttled" : "retry", reason: `IBKR HTTP ${status}` };
    }
  }
  if (error instanceof IbkrFlexError) {
    if ([1011, 1012, 1013, 1015].includes(error.code)) return { kind: "credentialStale", reason: `IBKR ${error.code}` };
    if ([1010, 1014, 1016, 1025].includes(error.code)) return { kind: "needsReconnect", reason: `IBKR ${error.code}` };
    if (error.code === 1018) return { kind: "throttled", reason: `IBKR ${error.code}` };
    if ([1001, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1017, 1021].includes(error.code)) return { kind: "retry", reason: `IBKR ${error.code}` };
    return { kind: "fatal", reason: `IBKR ${error.code}` };
  }
  return { kind: "fatal", reason: `ibkr: ${error instanceof Error ? error.name : "unknown error"}` };
}
