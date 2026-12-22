import { describe, expect, it } from "vitest";
import { databaseProbeRefusalOf } from "../src/modules/connections/database-probe-refusal.js";
import { SqlFailure, type SqlFailureInit } from "../src/modules/ingestion/sql-failure.js";
import { SqlProbeRefusal } from "../src/modules/ingestion/sql-probe-refusal.js";

/**
 * **The probe's reason table**  — a failed database probe, as the one
 * refusal the database form names, or `undefined` for the reasonless `503`. A decision table over the
 * adapter's `SqlFailure` (stage and SQLSTATE or code) and the plugin's `SqlProbeRefusal`; the rows are
 * the spec's, the expected reasons typed from it rather than derived.
 */

const failure = (init: SqlFailureInit) => new SqlFailure(init);
const HOST_KEY = { type: "ssh-ed25519", fingerprint: `SHA256:${"b".repeat(43)}` };

describe("a failed database probe, as a refusal", () => {
  const rows: readonly [string, unknown, string | undefined][] = [
    ["a refused address or name, judged before any socket", failure({ stage: "guard", code: "refused" }), "host_refused"],
    ["a name with no address", failure({ stage: "resolve", code: "ENOTFOUND" }), "host_not_found"],
    ["a name with no address of either family", failure({ stage: "resolve", code: "ENODATA" }), "host_not_found"],
    ["TCP refused", failure({ stage: "connect", code: "ECONNREFUSED" }), "host_unreachable"],
    ["TCP unreachable", failure({ stage: "connect", code: "EHOSTUNREACH" }), "host_unreachable"],
    ["the deadline before TCP connected", failure({ stage: "connect", code: "connect_timeout" }), "host_unreachable"],
    // TLS [§5.5]: `N` to SSLRequest; every certificate code but the name's; the name's.
    ["a server that answered N to SSLRequest", failure({ stage: "tls", code: "tls_unavailable" }), "tls_unavailable"],
    ["a certificate no pasted or public CA signed", failure({ stage: "tls", code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" }), "tls_untrusted"],
    ["an intermediate pasted without its root", failure({ stage: "tls", code: "UNABLE_TO_GET_ISSUER_CERT" }), "tls_untrusted"],
    ["a chain whose issuer is nowhere", failure({ stage: "tls", code: "UNABLE_TO_GET_ISSUER_CERT_LOCALLY" }), "tls_untrusted"],
    ["a self-signed root in the chain", failure({ stage: "tls", code: "SELF_SIGNED_CERT_IN_CHAIN" }), "tls_untrusted"],
    ["a self-signed server certificate", failure({ stage: "tls", code: "DEPTH_ZERO_SELF_SIGNED_CERT" }), "tls_untrusted"],
    ["an expired certificate", failure({ stage: "tls", code: "CERT_HAS_EXPIRED" }), "tls_untrusted"],
    ["a certificate not valid yet", failure({ stage: "tls", code: "CERT_NOT_YET_VALID" }), "tls_untrusted"],
    ["an untrusted certificate", failure({ stage: "tls", code: "CERT_UNTRUSTED" }), "tls_untrusted"],
    ["a certificate whose signature fails", failure({ stage: "tls", code: "CERT_SIGNATURE_FAILURE" }), "tls_untrusted"],
    ["a certificate for another name", failure({ stage: "tls", code: "ERR_TLS_CERT_ALTNAME_INVALID" }), "tls_name_mismatch"],
    ["a wrong password", failure({ stage: "auth", sqlstate: "28P01" }), "login_rejected"],
    ["a pooler refusing the login", failure({ stage: "auth", sqlstate: "08P01" }), "login_refused_by_pooler"],
    ["pg_hba or a role that may not log in", failure({ stage: "auth", sqlstate: "28000" }), "login_not_allowed"],
    ["a socket up and no ReadyForQuery before the deadline", failure({ stage: "auth", code: "connect_timeout" }), "login_timed_out"],
    ["no such database", failure({ stage: "auth", sqlstate: "3D000" }), "database_not_found"],
    ["no CONNECT on the database", failure({ stage: "auth", sqlstate: "42501" }), "database_not_allowed"],
    ["a database that does not allow connections", failure({ stage: "auth", sqlstate: "55000" }), "database_not_allowed"],
    ["a server below PostgreSQL 12", new SqlProbeRefusal("server_too_old"), "server_too_old"],
    ["a role that reads nothing", new SqlProbeRefusal("nothing_readable"), "nothing_readable"],
    // The reasonless 503 [§8.4]: a resolver outage, a server at its limit or starting up, anything unmapped.
    ["a resolver that timed out", failure({ stage: "resolve", code: "ETIMEOUT" }), undefined],
    ["a resolver that refused", failure({ stage: "resolve", code: "ESERVFAIL" }), undefined],
    ["too many connections", failure({ stage: "auth", sqlstate: "53300" }), undefined],
    ["a server starting up", failure({ stage: "auth", sqlstate: "57P03" }), undefined],
    ["a connect failure with no code at all", failure({ stage: "connect" }), undefined],
    ["a statement failing", failure({ stage: "statement", sqlstate: "42501" }), undefined],
    ["something that is not a SQL failure", new Error("boom"), undefined],
    // Any other `stage: tls` failure names no mistake [§5.5].
    ["a TLS failure with no code", failure({ stage: "tls" }), undefined],
    ["a TLS failure with a socket code", failure({ stage: "tls", code: "ECONNRESET" }), undefined],
    // The tunnel [§6.6, §8.4].
    ["the bastion refused TCP, or was unreachable", failure({ stage: "ssh", code: "unreachable" }), "ssh_unreachable"],
    ["the deadline before the SSH login ended", failure({ stage: "ssh", code: "timeout" }), "ssh_unreachable"],
    ["a bastion hanging up before its banner", failure({ stage: "ssh", code: "penalised" }), "ssh_penalised"],
    ["an unconfirmed host key", failure({ stage: "ssh", code: "host_key_unconfirmed", hostKey: HOST_KEY }), "ssh_host_key_unconfirmed"],
    ["our key refused", failure({ stage: "ssh", code: "auth_refused" }), "ssh_key_refused"],
    ["a channel refused with reason 1", failure({ stage: "ssh", code: "forward_denied" }), "ssh_forward_denied"],
    ["a channel refused with reason 2, or the deadline while it was pending", failure({ stage: "ssh", code: "target_unreachable" }), "ssh_target_unreachable"],
    // A changed key is answered only after the un-narrowed dial learns the key to show (§6.5).
    ["a changed host key, before the un-narrowed dial", failure({ stage: "ssh", code: "host_key_changed" }), undefined],
    ["an unconfirmed host key the failure does not carry", failure({ stage: "ssh", code: "host_key_unconfirmed" }), undefined],
    ["a reset during the SSH handshake", failure({ stage: "ssh", code: "ECONNRESET" }), undefined],
    ["an SSH failure with no code", failure({ stage: "ssh" }), undefined],
  ];

  it("maps every failure to the spec's reason, or to the reasonless 503", () => {
    for (const [what, cause, reason] of rows) {
      expect(databaseProbeRefusalOf(cause)?.reason, `${what} → ${reason ?? "503, no reason"}`).toBe(reason);
    }
  });

  it("hands the host-key box the key the bastion showed; changed only when a pinned set left it out", () => {
    const shown = failure({ stage: "ssh", code: "host_key_unconfirmed", hostKey: HOST_KEY });
    expect(databaseProbeRefusalOf(shown)?.details).toEqual({ fingerprint: HOST_KEY.fingerprint, key_type: "ssh-ed25519", changed: false });

    const pinned = [{ type: "ssh-ed25519", fingerprint: `SHA256:${"a".repeat(43)}` }];
    expect(databaseProbeRefusalOf(shown, { pinned })?.details).toEqual({ fingerprint: HOST_KEY.fingerprint, key_type: "ssh-ed25519", changed: true });
    // The key the person is shown is one already pinned: nothing changed.
    expect(databaseProbeRefusalOf(shown, { pinned: [...pinned, HOST_KEY] })?.details).toMatchObject({ changed: false });
  });

  it("carries no details on any other refusal", () => {
    expect(databaseProbeRefusalOf(failure({ stage: "ssh", code: "auth_refused" }))?.details).toBeUndefined();
  });

  it("says in its message what the reason says, and nothing the server did", () => {
    const refusal = databaseProbeRefusalOf(failure({ stage: "auth", sqlstate: "28P01" }));
    expect(refusal?.message.length).toBeGreaterThan(0);
    expect(refusal?.message).not.toContain("28P01");
  });
});
