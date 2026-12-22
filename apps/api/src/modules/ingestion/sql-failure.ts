import pg from "pg";
import type { SshHostKey } from "./tunnel-opener.js";

/**
 * **`SqlFailure`: what the SQL adapter throws — built by the adapter, never the driver's error**.
 *
 * `pg`'s and `ssh2`'s error texts quote the host, the user, the database, our client address and
 * the dialled address; a `DatabaseError` also carries `detail`, `where`, `hint` and the server's
 * source file. A classifier's `reason` is persisted and logged, so the adapter never rethrows what the
 * driver threw: it **reads one fact** off each thrown value or `'error'` event ({@link readFact}),
 * keeps **the first specific one** ({@link firstSpecificFact}) and builds this — a stage, a SQLSTATE
 * or one code from a closed set, and whether the connection is gone. The scrubbing is by
 * construction: there is no field to put a text in. `test/extractor-cannot-reach-a-secret.test.ts`
 * feeds it real texts and proves it.
 */

export type SqlStage = "resolve" | "guard" | "ssh" | "connect" | "tls" | "auth" | "statement" | "stream";

/** The adapter's own codes: known from its state, never from a driver's text. */
const ADAPTER_CODES = ["connection_lost", "connect_timeout", "statement_timeout", "tls_unavailable"] as const;
const SOCKET_CODES = ["ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "ECONNRESET", "EPIPE"] as const;
/** `dns.Resolver`'s, as the outbound address guard reports them. */
const RESOLVER_CODES = ["ENOTFOUND", "ENODATA", "ETIMEOUT", "ESERVFAIL", "EREFUSED", "ECANCELLED"] as const;
const GUARD_CODES = ["refused"] as const;
const TLS_CODES = [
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
/** The SSH tunnel's kinds (§6.6), carried in `code` [§17 C6]. */
const SSH_CODES = [
  "host_key_unconfirmed",
  "host_key_changed",
  "auth_refused",
  "forward_denied",
  "target_unreachable",
  "unreachable",
  "timeout",
  "penalised",
] as const;

export type SqlAdapterCode = (typeof ADAPTER_CODES)[number];
export type SqlSocketCode = (typeof SOCKET_CODES)[number];
export type SqlResolverCode = (typeof RESOLVER_CODES)[number];
export type SqlTlsCode = (typeof TLS_CODES)[number];
export type SqlSshCode = (typeof SSH_CODES)[number];

/** The closed set. Anything else is dropped to `undefined` rather than copied through. */
export type SqlFailureCode = SqlAdapterCode | SqlSocketCode | SqlResolverCode | (typeof GUARD_CODES)[number] | SqlTlsCode | SqlSshCode;

const ALL_CODES: ReadonlySet<string> = new Set([
  ...ADAPTER_CODES,
  ...SOCKET_CODES,
  ...RESOLVER_CODES,
  ...GUARD_CODES,
  ...TLS_CODES,
  ...SSH_CODES,
]);
const TLS: ReadonlySet<string> = new Set(TLS_CODES);
const SOCKET: ReadonlySet<string> = new Set(SOCKET_CODES);
const ERRNO: ReadonlySet<string> = new Set([...SOCKET_CODES, ...RESOLVER_CODES]);
const SQLSTATE = /^[0-9A-Z]{5}$/;

/** Whether a code is one of the certificate codes Node's TLS reports — `tls_unavailable` is not. */
export function isSqlTlsCode(code: string): code is SqlTlsCode {
  return TLS.has(code);
}

/** Whether a code is one of the socket errnos — a network failure, never a resolver's. */
export function isSqlSocketCode(code: string): code is SqlSocketCode {
  return SOCKET.has(code);
}

export interface SqlFailureInit {
  readonly stage: SqlStage;
  readonly sqlstate?: string | undefined;
  readonly code?: SqlFailureCode | undefined;
  readonly connectionLost?: boolean;
  /** Stage `ssh`, `host_key_unconfirmed` only: the key the bastion announced. Not a secret. */
  readonly hostKey?: SshHostKey | undefined;
}

export class SqlFailure extends Error {
  readonly stage: SqlStage;
  /** Five characters: the first SQLSTATE the client saw. */
  readonly sqlstate: string | undefined;
  readonly code: SqlFailureCode | undefined;
  /** A FATAL or PANIC, or the client emitted `'error'`/`'end'`: the next call opens a new connection. */
  readonly connectionLost: boolean;
  readonly hostKey: SshHostKey | undefined;

  constructor(init: SqlFailureInit) {
    const sqlstate = init.sqlstate !== undefined && SQLSTATE.test(init.sqlstate) ? init.sqlstate : undefined;
    const code = init.code !== undefined && ALL_CODES.has(init.code) ? init.code : undefined;
    super(`${init.stage}: ${sqlstate ?? code ?? "failed"}`);
    this.name = "SqlFailure";
    this.stage = init.stage;
    this.sqlstate = sqlstate;
    this.code = code;
    this.connectionLost = init.connectionLost ?? false;
    // Copied field by field: an object handed in could carry more than the two it is typed as.
    this.hostKey =
      init.hostKey === undefined ? undefined : { type: String(init.hostKey.type), fingerprint: String(init.hostKey.fingerprint) };
  }
}

/** One fact read off a thrown value or an `'error'` event. */
export type SqlFact =
  | { readonly kind: "sqlstate"; readonly sqlstate: string; readonly fatal: boolean }
  | { readonly kind: "tls"; readonly code: SqlTlsCode }
  | { readonly kind: "errno"; readonly code: SqlSocketCode | SqlResolverCode }
  | { readonly kind: "adapter"; readonly code: "tls_unavailable" | "connection_lost" };

/** What the adapter adds when its own state says the connection ended and nothing more specific was seen. */
export const CONNECTION_LOST: SqlFact = { kind: "adapter", code: "connection_lost" };

/**
 * ⚠ **`pg`'s exact text for a server that answered `N` to SSLRequest** (`lib/connection.js`, pg
 * 8.23) — the one driver message the adapter reads, matched here so that it becomes a code and no
 * text reaches a classifier [13→07.6]. `test/sql-failure.test.ts` pins it; a `pg` upgrade that
 * rewords it fails there, not in production.
 */
const TLS_UNAVAILABLE_MESSAGE = "The server does not support SSL connections";

/**
 * The one fact a thrown value says, or `undefined` when it says nothing the closed set names.
 *
 * A lost connection is **not** read here: `pg` reports most of them as a plain `Error` with neither
 * SQLSTATE nor code (*Connection terminated unexpectedly*, and three more), so the adapter knows one
 * from its own state — the connection's `'end'` — and adds `connection_lost` itself (§2.5).
 */
export function readFact(thrown: unknown): SqlFact | undefined {
  if (thrown instanceof pg.DatabaseError) {
    if (thrown.code === undefined || !SQLSTATE.test(thrown.code)) return undefined;
    return { kind: "sqlstate", sqlstate: thrown.code, fatal: thrown.severity === "FATAL" || thrown.severity === "PANIC" };
  }
  if (!(thrown instanceof Error)) return undefined;
  const code = (thrown as { code?: unknown }).code;
  if (typeof code === "string" && TLS.has(code)) return { kind: "tls", code: code as SqlTlsCode };
  if (typeof code === "string" && ERRNO.has(code)) return { kind: "errno", code: code as SqlSocketCode | SqlResolverCode };
  if (thrown.message === TLS_UNAVAILABLE_MESSAGE) return { kind: "adapter", code: "tls_unavailable" };
  return undefined;
}

const PRIORITY: readonly SqlFact["kind"][] = ["sqlstate", "tls", "errno", "adapter"];

/**
 * **The first specific fact wins** [§2.5, §17 C7]: the first SQLSTATE the client saw; else the first
 * TLS code; else the first socket or resolver errno; else an adapter code. A FATAL on an idle client
 * arrives as the `DatabaseError` and then *Connection terminated unexpectedly* — through PgBouncer
 * with an `08P01` between — and the echoes after the first are ignored; a TLS code through a tunnel
 * arrives after a code-less rejection, and still wins.
 */
export function firstSpecificFact(facts: readonly (SqlFact | undefined)[]): SqlFact | undefined {
  for (const kind of PRIORITY) {
    const found = facts.find((fact) => fact?.kind === kind);
    if (found) return found;
  }
  return undefined;
}

/** The fact's SQLSTATE or code, in the shape {@link SqlFailure} takes. */
export function failureFields(fact: SqlFact | undefined): { sqlstate?: string; code?: SqlFailureCode } {
  if (fact === undefined) return {};
  return fact.kind === "sqlstate" ? { sqlstate: fact.sqlstate } : { code: fact.code };
}
