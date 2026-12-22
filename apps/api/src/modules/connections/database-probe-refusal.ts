import type { ConnectionRefusalReason, SshHostKeyUnconfirmedDetails } from "@moat8/contract";
import { SqlFailure, type SqlFailureCode, isSqlTlsCode } from "../ingestion/sql-failure.js";
import { SqlProbeRefusal } from "../ingestion/sql-probe-refusal.js";
import type { SshHostKey } from "../ingestion/tunnel-opener.js";

/**
 * **The database probe's one table: a failure, as the fixable mistake it names**.
 *
 * The probe on the `direct_connection` path opens a SQL session from the pasted document and runs the
 * plugin's one statement. What can go wrong arrives as the adapter's `SqlFailure` — a stage and a
 * SQLSTATE or a code from a closed set, never driver text — or as the plugin's `SqlProbeRefusal`, and
 * this is where either becomes a `409` reason. The route branches on the connect path, never on a
 * provider, so the table reads no Source's name.
 *
 * `undefined` is the reasonless `503`, and that is a decision rather than a fallthrough: a resolver
 * outage, a server at its connection limit or starting up (`53300`, `57P03`), the probe's own 30 s and
 * anything unmapped — the login may well be fine, and naming a mistake would be a lie. A changed host
 * key is not answered here as it stands: the probe first makes one un-narrowed dial to learn the key it
 * must show, and answers what that dial met.
 *
 * `message` is the envelope's, for a console; the sentence a person reads is the web's, keyed on the
 * reason, composed with the host and port the form holds. Neither names a host, a user or an address.
 */
const DATABASE_PROBE_REFUSALS = {
  host_refused: { reason: "host_refused", message: "This host resolves to a private, local or reserved address." },
  host_not_found: { reason: "host_not_found", message: "This host name could not be resolved." },
  host_unreachable: { reason: "host_unreachable", message: "This host could not be reached on that port." },
  tls_unavailable: { reason: "tls_unavailable", message: "This server does not offer TLS." },
  tls_untrusted: { reason: "tls_untrusted", message: "The server's certificate is not signed by a CA this login trusts." },
  tls_name_mismatch: { reason: "tls_name_mismatch", message: "The server's certificate is not issued for this host." },
  ssh_unreachable: { reason: "ssh_unreachable", message: "The bastion could not be reached over SSH." },
  ssh_penalised: { reason: "ssh_penalised", message: "The bastion is refusing new logins for a moment after failed ones." },
  ssh_host_key_unconfirmed: { reason: "ssh_host_key_unconfirmed", message: "The bastion's host key has not been confirmed." },
  ssh_key_refused: { reason: "ssh_key_refused", message: "The bastion refused the Vault's key." },
  ssh_forward_denied: { reason: "ssh_forward_denied", message: "The bastion would not open a path to the database." },
  ssh_target_unreachable: { reason: "ssh_target_unreachable", message: "The bastion could not reach the database host." },
  login_rejected: { reason: "login_rejected", message: "The user name or password is wrong." },
  login_refused_by_pooler: { reason: "login_refused_by_pooler", message: "The connection pooler refused this login." },
  login_not_allowed: { reason: "login_not_allowed", message: "The server does not accept this login from Moat8." },
  login_timed_out: { reason: "login_timed_out", message: "The server accepted the connection but did not finish the login." },
  database_not_found: { reason: "database_not_found", message: "There is no database with this name." },
  database_not_allowed: { reason: "database_not_allowed", message: "This user may not connect to this database." },
  server_too_old: { reason: "server_too_old", message: "This server is older than the oldest Moat8 reads." },
  nothing_readable: { reason: "nothing_readable", message: "This user can read no tables here." },
} as const satisfies Record<string, { readonly reason: ConnectionRefusalReason; readonly message: string }>;

type DatabaseProbeRefusalRow = (typeof DATABASE_PROBE_REFUSALS)[keyof typeof DATABASE_PROBE_REFUSALS];

/** A refusal, and — for the host-key box alone — the `details` it carries beside its reason. */
export type DatabaseProbeRefusal = DatabaseProbeRefusalRow & { readonly details?: SshHostKeyUnconfirmedDetails };

/** The tunnel's codes (§6.6) and the refusal each names. `host_key_*` are answered apart, below. */
const SSH_REFUSALS: Partial<Record<SqlFailureCode, DatabaseProbeRefusalRow>> = {
  unreachable: DATABASE_PROBE_REFUSALS.ssh_unreachable,
  timeout: DATABASE_PROBE_REFUSALS.ssh_unreachable,
  penalised: DATABASE_PROBE_REFUSALS.ssh_penalised,
  auth_refused: DATABASE_PROBE_REFUSALS.ssh_key_refused,
  forward_denied: DATABASE_PROBE_REFUSALS.ssh_forward_denied,
  target_unreachable: DATABASE_PROBE_REFUSALS.ssh_target_unreachable,
};

/**
 * The host-key box [§6.5, §8.4]: the key the bastion showed, and whether a pinned set left it out. A
 * `host_key_unconfirmed` that carries no key cannot be shown, so it names nothing.
 */
function hostKeyRefusalOf(failure: SqlFailure, pinned: readonly SshHostKey[]): DatabaseProbeRefusal | undefined {
  const shown = failure.hostKey;
  if (shown === undefined) return undefined;
  const changed = pinned.length > 0 && !pinned.some((key) => key.fingerprint === shown.fingerprint);
  return {
    ...DATABASE_PROBE_REFUSALS.ssh_host_key_unconfirmed,
    details: { fingerprint: shown.fingerprint, key_type: shown.type, changed },
  };
}

/** The socket codes and the adapter's deadline that mean *TCP never came up* (§4's `connect` rows). */
const UNREACHABLE_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ECONNRESET",
  "EPIPE",
  "connect_timeout",
]);

/**
 * TLS [§5.5]: a server that answered `N` to SSLRequest is `tls_unavailable`; a certificate for another
 * name is `tls_name_mismatch`; every other certificate code — an unknown issuer, a pasted intermediate
 * without its root, an expired or not-yet-valid certificate — is `tls_untrusted`, whose fix is the same
 * person's (the code stays in the log). Anything else at `stage: tls` names no mistake.
 */
function tlsRefusalOf(code: SqlFailureCode | undefined): DatabaseProbeRefusalRow | undefined {
  if (code === "tls_unavailable") return DATABASE_PROBE_REFUSALS.tls_unavailable;
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID") return DATABASE_PROBE_REFUSALS.tls_name_mismatch;
  return code !== undefined && isSqlTlsCode(code) ? DATABASE_PROBE_REFUSALS.tls_untrusted : undefined;
}

/** Every startup ErrorResponse is `stage: auth`; these are the ones a person can fix (§4). */
const AUTH_SQLSTATES: Readonly<Record<string, DatabaseProbeRefusalRow>> = {
  "28P01": DATABASE_PROBE_REFUSALS.login_rejected,
  "08P01": DATABASE_PROBE_REFUSALS.login_refused_by_pooler,
  "28000": DATABASE_PROBE_REFUSALS.login_not_allowed,
  "3D000": DATABASE_PROBE_REFUSALS.database_not_found,
  "42501": DATABASE_PROBE_REFUSALS.database_not_allowed,
  "55000": DATABASE_PROBE_REFUSALS.database_not_allowed,
};

/**
 * **A key outside the pinned set, which is not answered as it stands** [§6.5]: the probe first makes
 * one un-narrowed dial to learn the key the box must show, and answers what that dial met.
 */
export function needsUnnarrowedDial(cause: unknown): boolean {
  return cause instanceof SqlFailure && cause.stage === "ssh" && cause.code === "host_key_changed";
}

/**
 * A failed probe as the refusal it names, or `undefined` for the reasonless `503`. `pinned` is the host
 * keys the stored document pins — on the edit — which is what makes a shown key `changed`.
 */
export function databaseProbeRefusalOf(
  cause: unknown,
  context: { readonly pinned?: readonly SshHostKey[] } = {},
): DatabaseProbeRefusal | undefined {
  if (cause instanceof SqlProbeRefusal) return DATABASE_PROBE_REFUSALS[cause.reason];
  if (!(cause instanceof SqlFailure)) return undefined;
  switch (cause.stage) {
    case "ssh":
      if (cause.code === "host_key_unconfirmed") return hostKeyRefusalOf(cause, context.pinned ?? []);
      return cause.code === undefined ? undefined : SSH_REFUSALS[cause.code];
    case "guard":
      return DATABASE_PROBE_REFUSALS.host_refused;
    case "resolve":
      return cause.code === "ENOTFOUND" || cause.code === "ENODATA" ? DATABASE_PROBE_REFUSALS.host_not_found : undefined;
    case "connect":
      return cause.code !== undefined && UNREACHABLE_CODES.has(cause.code) ? DATABASE_PROBE_REFUSALS.host_unreachable : undefined;
    case "tls":
      return tlsRefusalOf(cause.code);
    case "auth":
      if (cause.sqlstate !== undefined) return AUTH_SQLSTATES[cause.sqlstate];
      return cause.code === "connect_timeout" ? DATABASE_PROBE_REFUSALS.login_timed_out : undefined;
    default:
      return undefined;
  }
}
