/**
 * **A database login that works and still cannot be connected**.
 *
 * A SQL Source's `providerAccount` runs one statement at the probe, and two of its answers are
 * refusals that are not failures of the SQL seam — the server is older than the Source reads, or the
 * role can read nothing. The routes branch on the connect path, never on
 * a provider). Neither carries a host, a user or anything the server said.
 */
export type SqlProbeRefusalReason = "server_too_old" | "nothing_readable";

export class SqlProbeRefusal extends Error {
  readonly reason: SqlProbeRefusalReason;

  constructor(reason: SqlProbeRefusalReason) {
    super(`probe: ${reason}`);
    this.name = "SqlProbeRefusal";
    this.reason = reason;
  }
}
