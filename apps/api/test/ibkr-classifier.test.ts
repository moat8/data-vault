import { describe, expect, it } from "vitest";
import { UnusableCredential } from "../src/modules/ingestion/credential-authorizer.js";
import { IbkrQueryChanged, IbkrQueryUnfit, classifyIbkrError } from "../src/modules/ingestion/sources/ibkr/errors.js";
import { IbkrFlexError, IbkrStatementNotReady, IbkrStatementTooLarge } from "../src/modules/ingestion/sources/ibkr/flex-api.js";
import { IbkrStatementDtd, IbkrStatementNotXml, IbkrStatementUnreadable } from "../src/modules/ingestion/sources/ibkr/statement.js";
import { HttpResponseError, RequestTimedOut, ResponseTooLarge, toHttpResponse } from "../src/modules/ingestion/transport.js";

/** **Every row of the classifier's table**  — one row, one test. */

const REQUEST = { method: "GET" as const, url: "https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/SendRequest" };
const http = (status: number): HttpResponseError => new HttpResponseError(REQUEST, toHttpResponse(status, {}, new Uint8Array()));
const flex = (code: number): IbkrFlexError => new IbkrFlexError(code, "SendRequest");

describe("a Flex code", () => {
  it("maps every code of the table to its outcome", () => {
    const rows: [number, string][] = [
      ...[1011, 1012, 1013, 1015].map((code): [number, string] => [code, "credentialStale"]),
      // 1025 is the block after failed attempts: no automatic retries.
      [1025, "needsReconnect"],
      // 1010, 1014 and 1016 on a read.
      ...[1010, 1014, 1016].map((code): [number, string] => [code, "needsReconnect"]),
      [1018, "throttled"],
      ...[1001, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1017, 1021].map((code): [number, string] => [code, "retry"]),
    ];
    for (const [code, kind] of rows) expect(classifyIbkrError(flex(code)).kind, `${code} is ${kind}`).toBe(kind);
  });

  it("1020 and 1099 are fatal with the code in the reason", () => {
    for (const code of [1020, 1099]) {
      expect(classifyIbkrError(flex(code)), `${code} is fatal`).toMatchObject({ kind: "fatal", reason: expect.stringContaining(String(code)) });
    }
  });
});

describe("an HTTP status", () => {
  it("429 is throttled; 401, 403, 500 and 503 are retry", () => {
    const rows: [number, string][] = [
      [429, "throttled"],
      [401, "retry"],
      [403, "retry"],
      [500, "retry"],
      [503, "retry"],
    ];
    for (const [status, kind] of rows) expect(classifyIbkrError(http(status)).kind, `${status} is ${kind}`).toBe(kind);
  });
});

describe("the Query", () => {
  it("a Query that is unfit on the probe is forbidden, with the missing grants as the reason", () => {
    expect(classifyIbkrError(new IbkrQueryUnfit(["Trades: section is not selected"]))).toMatchObject({ kind: "forbidden", reason: "Trades: section is not selected" });
  });

  it("a Query that changed on a read is needsReconnect", () => {
    expect(classifyIbkrError(new IbkrQueryChanged("the Query returned another account")).kind).toBe("needsReconnect");
  });

  it("a statement in CSV or Text is needsReconnect on a read (the probe turns it into IbkrQueryUnfit)", () => {
    expect(classifyIbkrError(new IbkrStatementNotXml()).kind).toBe("needsReconnect");
  });
});

describe("a body that is not a statement", () => {
  it("a broken or truncated xml or html body is retry", () => {
    for (const kind of ["xml", "html"] as const) {
      expect(classifyIbkrError(new IbkrStatementUnreadable(kind)).kind, `${kind} body`).toBe("retry");
    }
  });

  it("a statement that never became ready is retry", () => {
    expect(classifyIbkrError(new IbkrStatementNotReady()).kind).toBe("retry");
  });

  it("a DTD is fatal", () => {
    expect(classifyIbkrError(new IbkrStatementDtd()).kind).toBe("fatal");
  });
});

describe("the transport and the signer", () => {
  it("a network failure is retry", () => {
    expect(classifyIbkrError(new RequestTimedOut(REQUEST, 1000)).kind).toBe("retry");
  });

  it("a token outside the key grammar is credentialStale", () => {
    expect(classifyIbkrError(new UnusableCredential("apiKey", "the key has characters outside the grammar")).kind).toBe("credentialStale");
  });

  it("a statement over the ceiling, wrapped by the client, is fatal", () => {
    expect(classifyIbkrError(new IbkrStatementTooLarge()).kind).toBe("fatal");
  });

  it("⚠ the bare ResponseTooLarge stays unretrievable / too_large — the registry's tooth", () => {
    expect(classifyIbkrError(new ResponseTooLarge(1))).toMatchObject({ kind: "unretrievable", code: "too_large" });
  });

  it("any other error — the signer's, say — is fatal", () => {
    expect(classifyIbkrError(new Error("the parameter t is already set")).kind).toBe("fatal");
  });
});

describe("what a reason may carry", () => {
  it("never a body: operation, code, status", () => {
    const outcomes = [flex(1012), http(500), new IbkrStatementUnreadable("html")].map(classifyIbkrError);
    for (const outcome of outcomes) expect(JSON.stringify(outcome)).not.toMatch(/<|ErrorMessage/);
  });
});
