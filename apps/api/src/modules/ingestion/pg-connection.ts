import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import pg from "pg";
import { to as copyTo } from "pg-copy-streams";
import { OutboundGuardFailure } from "../../platform/net/outbound-address-guard.js";
import type { DirectConnDocument } from "./credential-authorizer.js";
import { CsvRecordScanner } from "./csv-record-scanner.js";
import { type CopyResult, type SqlConnection, type SqlLimits, type SqlOpenerDeps, sqlLimitsOf } from "./sql-adapter.js";
import { CONNECTION_LOST, type SqlFact, SqlFailure, type SqlStage, failureFields, firstSpecificFact, readFact } from "./sql-failure.js";
import { type SqlText, inlinedSql, parameterisedSql } from "./sql-text.js";
import { sslOptionsFor } from "./sql-tls.js";
import { ResponseTooLarge, type SqlRow } from "./transport.js";
import type { HostKeyTrust } from "./tunnel-opener.js";

/**
 * **The `pg` half of the SQL adapter: the opener, and one connection**.
 *
 * ## The opener: one sequence under one deadline, one stage per failure
 *
 * `resolve → guard → TCP to the judged address → pg startup (TLS, auth) → ReadyForQuery`, all of it
 * under **one** deadline (20 s) composed with the session's signal. The name is resolved once, by the
 * outbound address guard, and `pg` is handed **the address** — never the name — so there is no second
 * lookup; TLS carries the typed name (`sql-tls.ts`). Which stage a failure names comes from how far
 * the sequence got and what was seen: no TCP yet is `connect`, a socket up and the deadline firing is
 * `auth`/`connect_timeout` (*the login did not finish*), a certificate code or `tls_unavailable` is
 * `tls`, a startup ErrorResponse is `auth` with its SQLSTATE.
 *
 * ## One statement, one transaction
 *
 * Every `query` and `copyOut` runs as `BEGIN READ ONLY` + the pinned settings (one statement of
 * `set_config(…, true)` calls, unmetered) → the statement → `COMMIT` (`ROLLBACK` on failure). Nothing
 * of it is a startup parameter: PgBouncer in transaction mode answers FATAL `08P01` to
 * `statement_timeout`, `lock_timeout`, `idle_in_transaction_session_timeout` or `options` there, and
 * `26000` to a named statement — so the startup packet carries `user`, `database`,
 * `application_name` and `pg`'s own `client_encoding`, and the statement is always the unnamed one.
 * `tcp_user_timeout` joins the set only from PostgreSQL 12, where it exists.
 *
 * ## What the client is given, and what it is kept from
 *
 * - **An identity type parser, on this client only** — every value comes back as the server's text.
 *   Never `pg.types.setTypeParser`, which is process-global and our own store's too.
 * - **No timeout in the client config** — the deadline and the per-statement timers are ours.
 * - **No `options` or `replication` from the environment**: `pg` falls back to `PGOPTIONS` and
 *   `PGREPLICATION` when the config leaves them unset, and either would ride in the startup packet.
 * - **The `'error'` listener is attached at construction, before `connect`** — an idle-in-transaction
 *   FATAL arrives as an `'error'` event, and an unhandled one crashes Node.
 *
 * The `pg.Client` — which keeps `password` on `connectionParameters` — is a private field of the class
 * below, which no exported type names.
 */

const APPLICATION_NAME = "moat8-data-vault";

/** Every value as the server's text; per client, never process-global. */
const IDENTITY_TYPES = { getTypeParser: () => (value: string) => value } as unknown as pg.CustomTypesConfig;

/**
 * The pinned settings, set local to the statement's own transaction (§2.3). One statement, and one
 * round trip with its `BEGIN`: `SET LOCAL` of `tcp_user_timeout` before 12 would fail every statement
 * with `42704`, hence the `CASE`.
 */
export const OPEN_TRANSACTION =
  "BEGIN READ ONLY; SELECT " +
  [
    "set_config('statement_timeout', '60s', true)",
    "set_config('lock_timeout', '5s', true)",
    "set_config('idle_in_transaction_session_timeout', '30s', true)",
    "CASE WHEN current_setting('server_version_num')::int >= 120000 THEN set_config('tcp_user_timeout', '70s', true) END",
    "set_config('DateStyle', 'ISO, YMD', true)",
    "set_config('TimeZone', 'UTC', true)",
    "set_config('IntervalStyle', 'iso_8601', true)",
    "set_config('bytea_output', 'hex', true)",
    "set_config('extra_float_digits', '3', true)",
  ].join(", ");

/**
 * Opens one connection to the route a `directConn` document names: §4's sequence under one deadline.
 * Called only by the opener closure `credential-authorizer.ts` builds over the parsed document.
 */
export async function openSqlConnection(route: DirectConnDocument, deps: SqlOpenerDeps, trust: HostKeyTrust = {}): Promise<SqlConnection> {
  const limits = sqlLimitsOf(deps.limits);
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), limits.connectDeadlineMs);
  const signal = AbortSignal.any([deps.signal, deadline.signal]);
  try {
    if (route.ssh !== undefined) {
      // Tunnelled (§6.6): the guard judges the bastion, never the database host, which the bastion
      // resolves. `pg` gets the channel itself as its `stream`, and the typed host for TLS only — it
      // never dials it. The channel counts as the socket being up (§4's `auth`/`connect_timeout`).
      const channel: Duplex = await deps.tunnel.open({
        ssh: route.ssh,
        database: { host: route.host, port: route.port },
        guard: deps.guard,
        signal,
        onHostKeys: trust.onHostKeys,
        confirmedHostKey: trust.confirmedHostKey,
      });
      const connection = new PgSqlConnection(
        {
          host: route.host,
          port: route.port,
          database: route.database,
          user: route.user,
          password: route.password,
          ssl: sslOptionsFor(route.tls, route.host),
          stream: () => channel,
        },
        limits,
      );
      await connection.start(signal, () => deadline.signal.aborted);
      return connection;
    }

    let address: string;
    try {
      address = (await deps.guard.resolve(route.host, signal)).address;
    } catch (thrown) {
      if (thrown instanceof OutboundGuardFailure) throw new SqlFailure({ stage: thrown.stage, code: thrown.code });
      throw thrown;
    }

    const connection = new PgSqlConnection(
      {
        host: address,
        port: route.port,
        database: route.database,
        user: route.user,
        password: route.password,
        ssl: sslOptionsFor(route.tls, route.host),
      },
      limits,
    );
    await connection.start(signal, () => deadline.signal.aborted);
    return connection;
  } finally {
    clearTimeout(timer);
  }
}

/** The stage a failed startup names, from what was seen and how far the socket got (§4). */
function startupStage(fact: SqlFact | undefined, tcpUp: boolean): SqlStage {
  if (fact?.kind === "sqlstate") return "auth";
  if (fact?.kind === "tls" || (fact?.kind === "adapter" && fact.code === "tls_unavailable")) return "tls";
  return tcpUp ? "auth" : "connect";
}

/** Bytes of row text, the measure `query`'s ceiling is kept in. */
function rowBytes(row: SqlRow): number {
  let bytes = 0;
  for (const value of Object.values(row)) if (value !== null) bytes += Buffer.byteLength(value, "utf8");
  return bytes;
}

/** `pg`'s internals this class reads: the parameters `getStartupConf` reads, and the connection. */
interface ClientInternals {
  readonly connectionParameters: { options?: string | undefined; replication?: string | undefined };
  readonly connection: pg.Connection & { stream: Socket };
}

type ConnectConfig = Pick<pg.ClientConfig, "host" | "port" | "database" | "user" | "password" | "ssl" | "stream">;

class PgSqlConnection implements SqlConnection {
  readonly #client: pg.Client;
  readonly #limits: SqlLimits;
  /** The TCP socket `pg` dials; after TLS `pg` reads a TLS socket over it. */
  readonly #socket: Socket;
  #facts: (SqlFact | undefined)[] = [];
  #tcpUp = false;
  #ready = false;
  #busy = false;
  #lost = false;
  #closed = false;
  #ended = false;
  #idleLoss = false;

  constructor(config: ConnectConfig, limits: SqlLimits) {
    this.#limits = limits;
    this.#client = new pg.Client({
      ...config,
      application_name: APPLICATION_NAME,
      types: IDENTITY_TYPES,
      // Explicit, so `PGSSLNEGOTIATION=direct` in an environment cannot change the handshake.
      sslnegotiation: "postgres",
    });
    const internals = this.#client as unknown as ClientInternals;
    internals.connectionParameters.options = undefined;
    internals.connectionParameters.replication = undefined;

    // Before `connect`, always: an unhandled `'error'` crashes the process.
    this.#client.on("error", (error) => this.#onClientError(error));
    // A notice is never a failure — `57P02` included, which arrives as a WARNING (§2.5).
    this.#client.on("notice", () => undefined);
    // The first error seen on the connection itself — a TLS code through a tunnel arrives here after a
    // code-less rejection — is kept, and outranks a bare termination.
    internals.connection.on("error", (error: unknown) => this.#facts.push(readFact(error)));
    // **A lost connection is known from here, not from `pg`'s words** (§2.5). Registered before `pg`'s
    // own `'end'` handler (added in `connect`), so the state is set before `pg` fails the pending calls.
    internals.connection.on("end", () => this.#onEnd());
    this.#socket = internals.connection.stream;
    this.#socket.once("connect", () => {
      this.#tcpUp = true;
    });
  }

  get usable(): boolean {
    return this.#ready && !this.#lost && !this.#closed;
  }

  /** The startup, raced against the deadline and the session's signal. */
  async start(signal: AbortSignal, deadlineFired: () => boolean): Promise<void> {
    const connecting = this.#client.connect();
    // Settled either way, so a rejection that arrives after the race was lost is never unhandled.
    connecting.catch(() => undefined);
    let onAbort: () => void = () => undefined;
    const aborted = new Promise<"aborted">((resolve) => {
      onAbort = () => resolve("aborted");
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const outcome = await Promise.race([connecting.then(() => "ready" as const), aborted]);
      if (outcome === "aborted") {
        const stage = this.#tcpUp ? "auth" : "connect";
        this.close();
        throw new SqlFailure({ stage, code: deadlineFired() ? "connect_timeout" : "connection_lost", connectionLost: true });
      }
      this.#ready = true;
      this.#facts = [];
    } catch (thrown) {
      if (thrown instanceof SqlFailure) throw thrown;
      this.#facts.push(readFact(thrown));
      const fact = firstSpecificFact([...this.#facts, this.#ended ? CONNECTION_LOST : undefined]);
      this.close();
      throw new SqlFailure({ stage: startupStage(fact, this.#tcpUp), ...failureFields(fact), connectionLost: true });
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  takeIdleFailure(): SqlFailure | undefined {
    if (!this.#idleLoss || this.#closed) return undefined;
    this.#idleLoss = false;
    const fact = firstSpecificFact([...this.#facts, CONNECTION_LOST]);
    return new SqlFailure({ stage: "statement", ...failureFields(fact), connectionLost: true });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#lost = true;
    const current = (this.#client as unknown as ClientInternals).connection.stream;
    if (current !== this.#socket) current.destroy();
    this.#socket.destroy();
  }

  async query(statement: SqlText, rowCeiling: number): Promise<readonly SqlRow[]> {
    const { text, values } = parameterisedSql(statement);
    return this.#inTransaction(() => this.#timed(this.#rows(text, values, rowCeiling), "statement"));
  }

  async copyOut(statement: SqlText): Promise<CopyResult> {
    const text = `COPY (${inlinedSql(statement)}) TO STDOUT (FORMAT csv, HEADER)`;
    const drained = await this.#inTransaction(() => this.#drain(text));
    return {
      chunks: drained.scanner.kept(),
      truncated: drained.cut,
      // After a cut there is no `COPY n` tag, so the scanner counts; otherwise the tag, read only now
      // that `COMMIT` has settled — in the stream's `'end'` it was still 0 in 3 runs of 1 200.
      rowCount: drained.cut ? Math.max(0, drained.scanner.records - 1) : drained.rowCount(),
    };
  }

  /** `BEGIN READ ONLY` + the pinned settings → `body` → `COMMIT`; `ROLLBACK` on failure. */
  async #inTransaction<T>(body: () => Promise<T>): Promise<T> {
    this.#busy = true;
    this.#facts = [];
    try {
      await this.#timed(this.#client.query(OPEN_TRANSACTION), "statement");
      const value = await body();
      // A cut at the ceiling dropped the connection: there is nothing left to commit.
      if (this.usable) await this.#timed(this.#client.query("COMMIT"), "statement");
      return value;
    } catch (thrown) {
      const failure = this.#failureOf(thrown, "statement");
      if (this.usable) await this.#timed(this.#client.query("ROLLBACK"), "statement").catch(() => this.close());
      throw failure;
    } finally {
      this.#busy = false;
      // What a later idle loss reports starts from nothing this call saw.
      this.#facts = [];
    }
  }

  /** The unnamed statement, always through the extended protocol: one statement per call, never two. */
  #rows(text: string, values: readonly unknown[], rowCeiling: number): Promise<SqlRow[]> {
    return new Promise((resolve, reject) => {
      const rows: SqlRow[] = [];
      let bytes = 0;
      let over = false;
      const query = new pg.Query({ text, values: [...values], queryMode: "extended" } as pg.QueryConfig);
      query.on("row", (row: SqlRow) => {
        if (over) return;
        rows.push(row);
        bytes += rowBytes(row);
        if (rows.length > rowCeiling || bytes > this.#limits.queryCeilingBytes) {
          over = true;
          // The server is still sending; dropping the connection stops it, and the next call reopens.
          this.close();
          reject(new ResponseTooLarge(rows.length > rowCeiling ? rowCeiling : this.#limits.queryCeilingBytes));
        }
      });
      query.on("error", reject);
      query.on("end", () => resolve(rows));
      this.#client.query(query);
    });
  }

  /**
   * Reads the COPY straight into the bounded buffer and **never waits on anything slower** while it
   * is open: a backend writing to a stalled reader services no cancel, not even `statement_timeout`
   * [13→03.2]. At the ceiling it keeps the whole records, drops the connection and settles.
   */
  #drain(text: string): Promise<{ scanner: CsvRecordScanner; cut: boolean; rowCount: () => number }> {
    return new Promise((resolve, reject) => {
      const scanner = new CsvRecordScanner(this.#limits.copyCeilingBytes);
      const stream = this.#client.query(copyTo(text));
      let firstByte = false;
      let settled = false;
      const stage = (): SqlStage => (firstByte ? "stream" : "statement");
      const timeOut = (): void => {
        if (settled) return;
        finish();
        this.close();
        reject(new SqlFailure({ stage: stage(), code: "statement_timeout", connectionLost: true }));
      };
      let idle = setTimeout(timeOut, this.#limits.copyIdleMs);
      const absolute = setTimeout(timeOut, this.#limits.copyAbsoluteMs);
      const finish = (): void => {
        settled = true;
        clearTimeout(idle);
        clearTimeout(absolute);
      };
      stream.on("data", (chunk: Buffer) => {
        if (settled) return;
        firstByte = true;
        clearTimeout(idle);
        idle = setTimeout(timeOut, this.#limits.copyIdleMs);
        if (!scanner.push(chunk)) {
          finish();
          this.close();
          resolve({ scanner, cut: true, rowCount: () => 0 });
        }
      });
      stream.on("end", () => {
        if (settled) return;
        finish();
        resolve({ scanner, cut: false, rowCount: () => stream.rowCount });
      });
      stream.on("error", (error: unknown) => {
        if (settled) return;
        finish();
        // A failure mid-stream discards what arrived: nothing has been yielded, and nothing will be.
        reject(this.#failureOf(error, stage()));
      });
    });
  }

  /** Races one round trip against the per-statement wall clock (§2.6). */
  #timed<T>(work: Promise<T>, stage: SqlStage): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.close();
        reject(new SqlFailure({ stage, code: "statement_timeout", connectionLost: true }));
      }, this.#limits.statementMs);
      work.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  /** Whatever a call threw, as the adapter's own failure; ours pass through untouched. */
  #failureOf(thrown: unknown, stage: SqlStage): unknown {
    if (thrown instanceof SqlFailure || thrown instanceof ResponseTooLarge) return thrown;
    this.#facts.push(readFact(thrown));
    const fact = firstSpecificFact([...this.#facts, this.#lost ? CONNECTION_LOST : undefined]);
    // Gone when the state says so, when the server said FATAL or PANIC, or when the socket failed.
    const lost = this.#lost || (fact?.kind === "sqlstate" && fact.fatal) || fact?.kind === "errno";
    if (lost) this.#lost = true;
    return new SqlFailure({ stage, ...failureFields(fact), connectionLost: lost });
  }

  #onClientError(error: unknown): void {
    this.#facts.push(readFact(error));
    // Once connected, `pg` emits `'error'` only when the socket is dead.
    if (!this.#ready) return;
    this.#lost = true;
    if (!this.#busy && !this.#closed) this.#idleLoss = true;
  }

  /** The connection's socket closed: `'end'` before ReadyForQuery, or under a ready client. */
  #onEnd(): void {
    const wasUsable = this.#ready && !this.#closed;
    this.#ended = true;
    this.#lost = true;
    if (wasUsable && !this.#busy) this.#idleLoss = true;
  }
}
