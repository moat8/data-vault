import pg from "pg";
import { describe, expect, it } from "vitest";
import { SqlFailure, firstSpecificFact, readFact } from "../src/modules/ingestion/sql-failure.js";

/**
 * **`SqlFailure`: the adapter's own failure, never the driver's error**. A stage, the first SQLSTATE the client saw or one code from a closed set, and whether the
 * connection is gone — and no text of anybody else's.
 */

/** A `DatabaseError` as `pg`'s parser builds one from an ErrorResponse. */
function databaseError(sqlstate: string, severity: "ERROR" | "FATAL", message: string): pg.DatabaseError {
  const error = new pg.DatabaseError(message, message.length, "error");
  error.code = sqlstate;
  error.severity = severity;
  return error;
}

function codedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

describe("SqlFailure", () => {
  it("says its stage and its most specific fact, and nothing else", () => {
    expect(new SqlFailure({ stage: "auth", sqlstate: "28P01" }).message).toBe("auth: 28P01");
    expect(new SqlFailure({ stage: "connect", code: "ECONNREFUSED" }).message).toBe("connect: ECONNREFUSED");
    expect(new SqlFailure({ stage: "statement" }).message).toBe("statement: failed");
  });

  it("drops a code outside the closed set and a SQLSTATE that is not five characters", () => {
    const failure = new SqlFailure({ stage: "connect", code: "EAI_AGAIN" as never, sqlstate: "not-a-state" });
    expect(failure.code).toBeUndefined();
    expect(failure.sqlstate).toBeUndefined();
    expect(failure.message).toBe("connect: failed");
  });
});

describe("readFact — what one thrown value or 'error' event says", () => {
  it("reads a SQLSTATE, and a FATAL as a lost connection", () => {
    expect(readFact(databaseError("57014", "ERROR", "canceling statement due to statement timeout"))).toEqual({
      kind: "sqlstate",
      sqlstate: "57014",
      fatal: false,
    });
    expect(readFact(databaseError("57P01", "FATAL", "terminating connection due to administrator command"))).toEqual({
      kind: "sqlstate",
      sqlstate: "57P01",
      fatal: true,
    });
  });

  it("reads certificate codes, socket and resolver errnos", () => {
    expect(readFact(codedError("UNABLE_TO_VERIFY_LEAF_SIGNATURE", "unable to verify the first certificate"))).toEqual({
      kind: "tls",
      code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    });
    expect(readFact(codedError("ECONNRESET", "read ECONNRESET"))).toEqual({ kind: "errno", code: "ECONNRESET" });
    expect(readFact(codedError("ENOTFOUND", "queryA ENOTFOUND db.example"))).toEqual({ kind: "errno", code: "ENOTFOUND" });
  });

  it("reads pg's message for a server that refuses TLS as a code", () => {
    // [13→07.6] The only text of pg's the adapter reads, turned into a code here so no driver text
    // reaches a classifier. `test/sql-opener.test.ts` drives the same path against a server that answers N.
    expect(readFact(new Error("The server does not support SSL connections"))).toEqual({ kind: "adapter", code: "tls_unavailable" });
  });

  it("reads no fact from pg's bare terminations — a lost connection is known from the adapter's state", () => {
    // [§2.5] pg reports most losses as a plain Error; `pg-connection.ts` knows them from `'end'`.
    expect(readFact(new Error("Connection terminated unexpectedly"))).toBeUndefined();
    expect(readFact(new Error("Client has encountered a connection error and is not queryable"))).toBeUndefined();
    expect(readFact(new Error("something nobody planned for"))).toBeUndefined();
    expect(readFact("not even an error")).toBeUndefined();
  });
});

describe("firstSpecificFact — the first SQLSTATE, else the first TLS code, else the first errno, else an adapter code", () => {
  it("keeps the first SQLSTATE of a FATAL on an idle client and ignores the echo after it", () => {
    const fact = firstSpecificFact([
      readFact(databaseError("25P03", "FATAL", "terminating connection due to idle-in-transaction timeout")),
      readFact(new Error("Connection terminated unexpectedly")),
      readFact(databaseError("08P01", "FATAL", "server conn crashed?")),
    ]);
    expect(fact).toEqual({ kind: "sqlstate", sqlstate: "25P03", fatal: true });
  });

  it("prefers a TLS code that arrived after a bare termination, and an errno over an adapter code", () => {
    expect(
      firstSpecificFact([
        readFact(new Error("Connection terminated unexpectedly")),
        readFact(codedError("ECONNRESET", "read ECONNRESET")),
        readFact(codedError("SELF_SIGNED_CERT_IN_CHAIN", "self-signed certificate in certificate chain")),
      ]),
    ).toEqual({ kind: "tls", code: "SELF_SIGNED_CERT_IN_CHAIN" });
    expect(
      firstSpecificFact([readFact(new Error("The server does not support SSL connections")), readFact(codedError("EPIPE", "write EPIPE"))]),
    ).toEqual({ kind: "errno", code: "EPIPE" });
  });

  it("answers nothing when nothing specific was seen", () => {
    expect(firstSpecificFact([readFact(new Error("?")), undefined])).toBeUndefined();
  });
});
