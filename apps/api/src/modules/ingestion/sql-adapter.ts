import type { OutboundAddressGuard } from "../../platform/net/outbound-address-guard.js";
import { SqlFailure } from "./sql-failure.js";
import type { SqlText } from "./sql-text.js";
import { type CopyStream, MAX_RESPONSE_BYTES, type SqlRow, type SqlTarget, type SqlTransport } from "./transport.js";
import type { TunnelOpener } from "./tunnel-opener.js";

/**
 * **The SQL adapter: one connection per session, calls taken one at a time**.
 *
 * This file is the half of the adapter that knows lifetimes and nothing of a driver: a queue, a lazily
 * opened connection, a reopen after a loss, and the session's signal. The other half —
 * `pg-connection.ts` — opens a connection and runs one statement in one transaction. Neither names a
 * catalog, a table or a column: the adapter is protocol, the plugin is policy.
 *
 * - **One connection per session, opened on the first call**, by the {@link SqlOpener} the session
 *   access carries — a closure over the credential document, built in `credential-authorizer.ts`,
 *   which takes the guard and the tunnel opener **at call time** so nothing this class holds has a
 *   password on it. No pool: the session's signal is the only lifetime the runtime has.
 * - **Calls are serialised.** The census body pass runs four `fetchObject`s at once and they take
 *   turns here; one statement in flight per session is structural, which is why `maxInFlight` stays
 *   refused for `directConn`. **Every timer starts when a call leaves the queue** — the opener's
 *   deadline included — never when it joins it, or four queued COPYs would time out behind each
 *   other (§17 C37).
 * - **A reopen is not a retry.** When a failure left the connection unusable (`connectionLost`, a cut
 *   at the byte ceiling, a response too large), the next call opens a fresh one; it costs no budget
 *   token. A loss seen while no call ran — a FATAL on an idle client — is thrown by the next call, so
 *   the classifier sees it, and the call after that reopens.
 * - **The session's abort destroys the socket** (and the tunnel): a COPY stops within 1.5 s; a
 *   statement still sorting stops at its next write or at the server's `statement_timeout`. No
 *   `pg_cancel_backend`.
 */

/** Every bound the adapter keeps, in milliseconds and bytes (§2.6). Injected smaller by tests only. */
export interface SqlLimits {
  /** The opener's one deadline over resolve → guard → TCP → (SSH →) startup, TLS and auth. */
  readonly connectDeadlineMs: number;
  /** Wall clock per statement, `BEGIN`/`SET`/`COMMIT` included: a half-open socket the server's own 60 s cannot reach. */
  readonly statementMs: number;
  /** A COPY with no byte received for this long is a dead link. */
  readonly copyIdleMs: number;
  /** A COPY trickling for longer than this holds a worker without end. */
  readonly copyAbsoluteMs: number;
  /** `copyOut` keeps the longest prefix of whole records within this. */
  readonly copyCeilingBytes: number;
  /** `query` answers `ResponseTooLarge` past this many bytes of row text. */
  readonly queryCeilingBytes: number;
  /** `query`'s default row ceiling. */
  readonly rowCeiling: number;
}

export const DEFAULT_SQL_LIMITS: SqlLimits = {
  connectDeadlineMs: 20_000,
  statementMs: 70_000,
  copyIdleMs: 70_000,
  copyAbsoluteMs: 5 * 60_000,
  // `fetch ≤ deliver` against `MAX_DOWNLOADABLE_BYTES` holds by construction: the HTTP adapter's own.
  copyCeilingBytes: MAX_RESPONSE_BYTES,
  queryCeilingBytes: MAX_RESPONSE_BYTES,
  rowCeiling: 10_000,
};

/** What a COPY left once its transaction settled. */
export interface CopyResult {
  readonly chunks: readonly Uint8Array[];
  readonly truncated: boolean;
  readonly rowCount: number;
}

/**
 * **The adapter's private handle on one open connection** — `query`, `copyOut`, `close` and the
 * state a reopen reads. The driver's client is a private field of the class behind it and appears
 * in no exported type.
 */
export interface SqlConnection {
  query(statement: SqlText, rowCeiling: number): Promise<readonly SqlRow[]>;
  copyOut(statement: SqlText): Promise<CopyResult>;
  /** `false` once the connection is lost, cut or closed: the next call opens a new one. */
  readonly usable: boolean;
  /** A loss seen while no call ran, handed over once: the next call throws it. */
  takeIdleFailure(): SqlFailure | undefined;
  /** Destroys the socket. Idempotent. */
  close(): void;
}

export interface SqlOpenerDeps {
  readonly guard: OutboundAddressGuard;
  /** The session's tunnel opener, bound to the Vault (§6.6). */
  readonly tunnel: TunnelOpener;
  readonly signal: AbortSignal;
  readonly limits?: Partial<SqlLimits> | undefined;
}

/** Opens one connection. A closure over the credential document; see `credential-authorizer.ts`. */
export type SqlOpener = (deps: SqlOpenerDeps) => Promise<SqlConnection>;

export function sqlLimitsOf(overrides: Partial<SqlLimits> | undefined): SqlLimits {
  return { ...DEFAULT_SQL_LIMITS, ...overrides };
}

/** What a call meets once the session's signal has aborted: the connection is gone with the session. */
function sessionEnded(): SqlFailure {
  return new SqlFailure({ stage: "statement", code: "connection_lost", connectionLost: true });
}

/** A COPY that runs when first iterated and yields only once its transaction has settled. */
class SettledCopyStream implements CopyStream {
  readonly #run: () => Promise<CopyResult>;
  #running: Promise<CopyResult> | undefined;
  #settled: CopyResult | undefined;

  constructor(run: () => Promise<CopyResult>) {
    this.#run = run;
  }

  get truncated(): boolean {
    return this.#settled?.truncated ?? false;
  }

  rowCount(): number {
    if (this.#settled === undefined) throw new Error("a CopyStream's rowCount() is valid once the stream has settled");
    return this.#settled.rowCount;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
    this.#running ??= this.#run();
    const settled = await this.#running;
    this.#settled = settled;
    yield* settled.chunks;
  }
}

export class SessionSqlTransport implements SqlTransport {
  readonly #admit: (() => Promise<void>) | undefined;
  readonly #open: SqlOpener;
  readonly #target: SqlTarget;
  readonly #guard: OutboundAddressGuard;
  readonly #tunnel: TunnelOpener;
  readonly #signal: AbortSignal;
  readonly #limits: SqlLimits;
  #connection: SqlConnection | undefined;
  #tail: Promise<void> = Promise.resolve();

  constructor(options: {
    readonly admit?: () => Promise<void>;
    readonly access: { readonly open: SqlOpener; readonly target: SqlTarget };
    readonly guard: OutboundAddressGuard;
    readonly tunnel: TunnelOpener;
    readonly signal: AbortSignal;
    readonly limits?: Partial<SqlLimits>;
  }) {
    this.#admit = options.admit;
    this.#open = options.access.open;
    this.#target = options.access.target;
    this.#guard = options.guard;
    this.#tunnel = options.tunnel;
    this.#signal = options.signal;
    this.#limits = sqlLimitsOf(options.limits);
    const onAbort = (): void => {
      this.#drop();
      this.#tunnel.close();
    };
    if (this.#signal.aborted) onAbort();
    else this.#signal.addEventListener("abort", onAbort, { once: true });
  }

  query(statement: SqlText, options: { readonly rowCeiling?: number } = {}): Promise<readonly SqlRow[]> {
    const rowCeiling = options.rowCeiling ?? this.#limits.rowCeiling;
    return this.#enqueue((connection) => connection.query(statement, rowCeiling));
  }

  copyOut(statement: SqlText): CopyStream {
    return new SettledCopyStream(() => this.#enqueue((connection) => connection.copyOut(statement)));
  }

  target(): SqlTarget {
    return this.#target;
  }

  #enqueue<T>(work: (connection: SqlConnection) => Promise<T>): Promise<T> {
    const turn = this.#tail.then(() => this.#take(work));
    this.#tail = turn.then(
      () => undefined,
      () => undefined,
    );
    return turn;
  }

  /** One call's turn: everything from here on — the open included — is timed from now. */
  async #take<T>(work: (connection: SqlConnection) => Promise<T>): Promise<T> {
    await this.#admit?.();
    if (this.#signal.aborted) throw sessionEnded();
    const idle = this.#connection?.takeIdleFailure();
    if (idle !== undefined) {
      this.#drop();
      throw idle;
    }
    if (this.#connection !== undefined && !this.#connection.usable) this.#drop();

    let connection = this.#connection;
    if (connection === undefined) {
      connection = await this.#open({ guard: this.#guard, tunnel: this.#tunnel, signal: this.#signal, limits: this.#limits });
      if (this.#signal.aborted) {
        connection.close();
        throw sessionEnded();
      }
      this.#connection = connection;
    }
    try {
      await this.#admit?.();
      return await work(connection);
    } finally {
      if (!connection.usable && this.#connection === connection) this.#drop();
    }
  }

  #drop(): void {
    this.#connection?.close();
    this.#connection = undefined;
  }
}
