import { describe, expect, it } from "vitest";
import type { SourceOutcomeKind } from "../src/modules/ingestion/source-outcome.js";
import { SqlFailure, type SqlFailureInit } from "../src/modules/ingestion/sql-failure.js";
import { AccountNotKnown, NothingReadable, RelationNotListed, SchemaNotListed } from "../src/modules/ingestion/sources/postgres/errors.js";
import { postgresSource } from "../src/modules/ingestion/sources/postgres/postgres.js";
import { MAX_RESPONSE_BYTES, ResponseTooLarge } from "../src/modules/ingestion/transport.js";

/**
 * **The classifier, as the spec's two decision tables**. Every row of both tables is at least one
 * case here, named after the row, with the outcome the table gives it and the reason §12.4 prints —
 * `pg:<stage>:<sqlstate | code>`, never driver text.
 *
 * The failures are constructed: which `SqlFailure` a real server or network produces for each moment is
 * `sql-failure.test.ts`'s and `integration/sql-adapter.test.ts`'s to prove, and what the runtime does
 * with each outcome is `integration/postgres-failures.test.ts`'s. The SSH rows have no bastion behind
 * them yet; the kinds ride in `code` (§17 C6), so the table holds for them
 * already.
 */

const classify = postgresSource.errorClassifier;

type Row = readonly [label: string, failure: SqlFailureInit, kind: SourceOutcomeKind, reason: string];

function expectRows(rows: readonly Row[]): void {
  for (const [label, init, kind, reason] of rows) {
    expect(classify(new SqlFailure(init)), label).toEqual({ kind, reason });
  }
}

const SOCKET_CODES = ["ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "ECONNRESET", "EPIPE"] as const;
const RESOLVER_CODES = ["ENOTFOUND", "ENODATA", "ETIMEOUT", "ESERVFAIL", "EREFUSED", "ECANCELLED"] as const;
const TLS_CERTIFICATE_CODES = [
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_UNTRUSTED",
  "CERT_SIGNATURE_FAILURE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
] as const;
const ALL_STAGES = ["resolve", "guard", "ssh", "connect", "tls", "auth", "statement", "stream"] as const;

describe("§12.1 — read-wide: can't get in ends the Connection, can't reach it keeps trying", () => {
  it("auth, 28P01 → credentialStale (directConn is not renewable, so needs_reconnect)", () => {
    expectRows([["a wrong password", { stage: "auth", sqlstate: "28P01", connectionLost: true }, "credentialStale", "pg:auth:28P01"]]);
  });

  it("auth, 28000, 3D000, 42501, 55000, 08P01 → needsReconnect", () => {
    expectRows(
      ["28000", "3D000", "42501", "55000", "08P01"].map(
        (sqlstate): Row => [sqlstate, { stage: "auth", sqlstate, connectionLost: true }, "needsReconnect", `pg:auth:${sqlstate}`],
      ),
    );
  });

  it("guard → needsReconnect", () => {
    expectRows([
      ["a refused address", { stage: "guard", code: "refused" }, "needsReconnect", "pg:guard:refused"],
      ["a guard failure with no code", { stage: "guard" }, "needsReconnect", "pg:guard:failed"],
    ]);
  });

  it("tls, a certificate code or tls_unavailable → needsReconnect", () => {
    expectRows([
      ...TLS_CERTIFICATE_CODES.map((code): Row => [code, { stage: "tls", code, connectionLost: true }, "needsReconnect", `pg:tls:${code}`]),
      // An adapter code, but a tls-stage one: the tls row wins over the adapter-codes row (§17 C7).
      ["tls_unavailable", { stage: "tls", code: "tls_unavailable", connectionLost: true }, "needsReconnect", "pg:tls:tls_unavailable"],
    ]);
  });

  it("tls, a socket errno or connection_lost → retry (a network failure during the handshake, §17 C7)", () => {
    expectRows([
      ...SOCKET_CODES.map((code): Row => [code, { stage: "tls", code, connectionLost: true }, "retry", `pg:tls:${code}`]),
      ["connection_lost", { stage: "tls", code: "connection_lost", connectionLost: true }, "retry", "pg:tls:connection_lost"],
    ]);
  });

  it("ssh: host_key_changed, host_key_unconfirmed, auth_refused, forward_denied → needsReconnect", () => {
    expectRows(
      (["host_key_changed", "host_key_unconfirmed", "auth_refused", "forward_denied"] as const).map(
        (code): Row => [code, { stage: "ssh", code }, "needsReconnect", `pg:ssh:${code}`],
      ),
    );
  });

  it("resolve, any code → retry", () => {
    expectRows([
      ...RESOLVER_CODES.map((code): Row => [code, { stage: "resolve", code }, "retry", `pg:resolve:${code}`]),
      // A resolver code outside the closed set is dropped to nothing; it is still the resolver failing.
      ["a resolver code outside the set", { stage: "resolve" }, "retry", "pg:resolve:failed"],
    ]);
  });

  it("connect, any code → retry", () => {
    expectRows([
      ...SOCKET_CODES.map((code): Row => [code, { stage: "connect", code, connectionLost: true }, "retry", `pg:connect:${code}`]),
      ["a dial that ended with nothing specific", { stage: "connect", connectionLost: true }, "retry", "pg:connect:failed"],
    ]);
  });

  it("ssh: unreachable, timeout, target_unreachable → retry", () => {
    expectRows(
      (["unreachable", "timeout", "target_unreachable"] as const).map((code): Row => [code, { stage: "ssh", code }, "retry", `pg:ssh:${code}`]),
    );
  });

  it("ssh: penalised → throttled, with the default pause", () => {
    const outcome = classify(new SqlFailure({ stage: "ssh", code: "penalised" }));
    expect(outcome).toEqual({ kind: "throttled", reason: "pg:ssh:penalised" });
    // No `retryAfterMs`: the runtime's default pause, never a number we would be guessing.
    expect(outcome).not.toHaveProperty("retryAfterMs");
  });

  it("connection_lost, connect_timeout, statement_timeout at any stage → retry (§17 C46)", () => {
    expectRows(
      ALL_STAGES.flatMap((stage) =>
        (["connection_lost", "connect_timeout", "statement_timeout"] as const).map(
          (code): Row => [`${stage}/${code}`, { stage, code, connectionLost: true }, "retry", `pg:${stage}:${code}`],
        ),
      ),
    );
  });

  it("connectionLost set, or a socket errno, at auth or ssh → retry (a reset during startup, a pooler dropping us; §17 C46)", () => {
    expectRows([
      ...(["auth", "ssh"] as const).flatMap((stage) =>
        SOCKET_CODES.map((code): Row => [`${stage}/${code}`, { stage, code, connectionLost: true }, "retry", `pg:${stage}:${code}`]),
      ),
      ["auth, lost with nothing specific", { stage: "auth", connectionLost: true }, "retry", "pg:auth:failed"],
      ["ssh, lost with nothing specific", { stage: "ssh", connectionLost: true }, "retry", "pg:ssh:failed"],
    ]);
  });

  it("57P01, 57P02, 57P03, 57P04, 57P05, 25P03 → retry, at any stage", () => {
    expectRows(
      ["57P01", "57P02", "57P03", "57P04", "57P05", "25P03"].flatMap((sqlstate) =>
        (["auth", "statement", "stream"] as const).map(
          (stage): Row => [`${stage}/${sqlstate}`, { stage, sqlstate, connectionLost: true }, "retry", `pg:${stage}:${sqlstate}`],
        ),
      ),
    );
  });

  it("53300, 53100, 53200 → throttled, with the default pause, at auth (statement and stream: below)", () => {
    for (const sqlstate of ["53300", "53100", "53200"]) {
      const outcome = classify(new SqlFailure({ stage: "auth", sqlstate, connectionLost: true }));
      expect(outcome, `auth/${sqlstate}`).toEqual({ kind: "throttled", reason: `pg:auth:${sqlstate}` });
    }
  });

  it("NothingReadable — the census found zero relations → forbidden (§17 C47)", () => {
    expect(classify(new NothingReadable())).toEqual({ kind: "forbidden", reason: "pg:census:nothing_readable" });
  });

  it("anything else at resolve…auth, or not a SqlFailure → fatal (loud; the Connection stays active)", () => {
    expectRows([
      // A startup ErrorResponse the table does not name: the server said something specific we do not understand.
      ["auth, an unlisted SQLSTATE", { stage: "auth", sqlstate: "XX000", connectionLost: true }, "fatal", "pg:auth:XX000"],
      ["auth, 0A000", { stage: "auth", sqlstate: "0A000", connectionLost: true }, "fatal", "pg:auth:0A000"],
      ["tls, nothing specific", { stage: "tls" }, "fatal", "pg:tls:failed"],
      ["ssh, nothing specific and not lost", { stage: "ssh" }, "fatal", "pg:ssh:failed"],
      ["auth, nothing specific and not lost", { stage: "auth" }, "fatal", "pg:auth:failed"],
    ]);
    expect(classify(new Error("something the adapter never builds"))).toEqual({ kind: "fatal", reason: "pg:unclassified:Error" });
    expect(classify("a thrown string")).toEqual({ kind: "fatal", reason: "pg:unclassified" });
    expect(classify(new AccountNotKnown())).toEqual({ kind: "fatal", reason: "pg:read:account_not_known" });
  });

  it("ResponseTooLarge (not a SqlFailure) → unretrievable, too large", () => {
    expect(classify(new ResponseTooLarge(MAX_RESPONSE_BYTES))).toEqual({
      kind: "unretrievable",
      reason: "pg:statement:too_large",
      code: "too_large",
    });
  });
});

describe("§12.2 — per relation: every statement failure is that relation's, never the read's", () => {
  const STATEMENT_STAGES = ["statement", "stream"] as const;
  const rowsAt = (sqlstate: string, kind: SourceOutcomeKind): Row[] =>
    STATEMENT_STAGES.map((stage): Row => [`${stage}/${sqlstate}`, { stage, sqlstate }, kind, `pg:${stage}:${sqlstate}`]);

  it("42P01 → itemGone (dropped since the census; Prepare answers it too)", () => {
    expectRows(rowsAt("42P01", "itemGone"));
    expect(classify(new RelationNotListed())).toEqual({ kind: "itemGone", reason: "pg:fetch:relation_not_listed" });
    expect(classify(new SchemaNotListed())).toEqual({ kind: "itemGone", reason: "pg:browse:schema_not_listed" });
  });

  it("42501 → itemGone (the grant was revoked since the listing: access lost)", () => {
    expectRows(rowsAt("42501", "itemGone"));
  });

  it("57014, 55P03 → retry (our statement or lock timeout)", () => {
    expectRows([...rowsAt("57014", "retry"), ...rowsAt("55P03", "retry")]);
  });

  it("40001, 40P01 → retry (a hot-standby conflict or a deadlock)", () => {
    expectRows([...rowsAt("40001", "retry"), ...rowsAt("40P01", "retry")]);
  });

  it("42703 → retry (a column dropped between listing and read)", () => {
    expectRows(rowsAt("42703", "retry"));
  });

  it("53400 → retry (our sort hit their temp_file_limit — our size, not their server's health)", () => {
    expectRows(rowsAt("53400", "retry"));
  });

  it("22021, 42704, class 22, XX, 58, anything else → retry (skipped; the next pass asks again)", () => {
    expectRows(["22021", "42704", "22023", "22P02", "XX000", "XX001", "58030", "0A000", "42601", "28P01", "3D000"].flatMap((s) => rowsAt(s, "retry")));
    // With no SQLSTATE at all: a code the adapter knows, or nothing.
    expectRows([
      ["statement, nothing specific", { stage: "statement" }, "retry", "pg:statement:failed"],
      ["stream, a socket errno", { stage: "stream", code: "ECONNRESET", connectionLost: true }, "retry", "pg:stream:ECONNRESET"],
    ]);
  });

  it("connectionLost set, whatever the SQLSTATE → retry (the next relation reopens)", () => {
    expectRows(
      ["42P01", "42501", "57014", "XX000"].flatMap((sqlstate) =>
        STATEMENT_STAGES.map(
          (stage): Row => [`${stage}/${sqlstate} lost`, { stage, sqlstate, connectionLost: true }, "retry", `pg:${stage}:${sqlstate}`],
        ),
      ),
    );
  });

  it("53100, 53200, 53300 → throttled (read-wide even when wrapped), lost or not", () => {
    for (const sqlstate of ["53100", "53200", "53300"]) {
      for (const stage of STATEMENT_STAGES) {
        for (const connectionLost of [false, true]) {
          expect(classify(new SqlFailure({ stage, sqlstate, connectionLost })), `${stage}/${sqlstate}/${connectionLost}`).toEqual({
            kind: "throttled",
            reason: `pg:${stage}:${sqlstate}`,
          });
        }
      }
    }
  });

  it("never answers fatal for a statement- or stream-stage failure, whatever it carries", () => {
    // Every SQLSTATE class the server defines, every code the adapter can carry, lost or not.
    const classes = ["00", "01", "02", "03", "08", "09", "0A", "0B", "0F", "0L", "0P", "0Z", "20", "21", "22", "23", "24", "25", "26", "27", "28", "2B", "2D", "2F", "34", "38", "39", "3B", "3D", "3F", "40", "42", "44", "53", "54", "55", "57", "58", "72", "F0", "HV", "P0", "XX"];
    const codes = [...SOCKET_CODES, ...RESOLVER_CODES, ...TLS_CERTIFICATE_CODES, "connection_lost", "connect_timeout", "statement_timeout", "tls_unavailable", "refused"] as const;
    for (const stage of STATEMENT_STAGES) {
      for (const connectionLost of [false, true]) {
        for (const klass of classes) {
          for (const suffix of ["000", "001", "P01"]) {
            const outcome = classify(new SqlFailure({ stage, sqlstate: `${klass}${suffix}`, connectionLost }));
            expect(outcome.kind, `${stage}/${klass}${suffix}`).not.toBe("fatal");
          }
        }
        for (const code of codes) {
          expect(classify(new SqlFailure({ stage, code, connectionLost })).kind, `${stage}/${code}`).not.toBe("fatal");
        }
      }
    }
  });
});

describe("§12.4 — the reason vocabulary", () => {
  it("is pg:<stage>:<sqlstate | code | failed> for every SqlFailure", () => {
    for (const stage of ALL_STAGES) {
      expect(classify(new SqlFailure({ stage, sqlstate: "28000" })).reason).toBe(`pg:${stage}:28000`);
      expect(classify(new SqlFailure({ stage, code: "ECONNRESET" })).reason).toBe(`pg:${stage}:ECONNRESET`);
      expect(classify(new SqlFailure({ stage })).reason).toBe(`pg:${stage}:failed`);
    }
    // The SQLSTATE outranks a code: it is the first specific fact the client saw (§2.5).
    expect(classify(new SqlFailure({ stage: "statement", sqlstate: "57014", code: "ECONNRESET" })).reason).toBe("pg:statement:57014");
  });

  it("never carries a thrown error's message — only its class name", () => {
    const driverText = 'password authentication failed for user "moat8_reader" at db.customer.test (10.0.0.7)';
    const outcome = classify(Object.assign(new Error(driverText), { name: "DatabaseError" }));
    expect(outcome).toEqual({ kind: "fatal", reason: "pg:unclassified:DatabaseError" });
  });
});
