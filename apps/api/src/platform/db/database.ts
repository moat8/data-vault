import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pgModule from "pg";

const { Pool } = pgModule;

/**
 * The database handle every repository takes. Deliberately the bare `NodePgDatabase` and not a wrapper: repositories compose queries
 * with it, and the scoping invariant is carried by the **arguments** those repositories take
 * ([`scope/vault-scope.ts`](./scope/vault-scope.ts)), not by hiding the query builder.
 */
export type Database = NodePgDatabase<Record<string, never>>;

/**
 * What a repository is actually constructed with: **either** the pooled handle **or** an open
 * transaction. Both are `PgDatabase`s and expose the same builder, so one type covers both and a
 * repository never has to know which it got.
 *
 * This exists because of a hard requirement rather than for tidiness: an Account and its Vault are
 * created **in one transaction**  — a half-created Account with no Vault is a
 * principal that resolves to no tenant. The transaction is opened by the service, which then
 * builds its repositories over the `tx`; typing the repositories to `Database` alone would have
 * forced a cast at exactly the boundary the invariant lives on.
 */
export type DbExecutor = Parameters<Parameters<Database["transaction"]>[0]>[0] | Database;

/**
 * **How long a caller waits for a pooled connection before pg-pool gives up**. pg-pool's own default is unset, which means no
 * deadline at all — a caller against an exhausted pool queues forever, so exhaustion is invisible
 * as a failure and surfaces only as latency nobody can point at. Not binding today (a refresh job
 * holds one pooled connection at a time: 50 slots and 2 fan-outs of the worker's 54, see
 * `refresh.consumer.ts`), and generous against that; it is set now so a pool that does run out fails loudly rather than waiting forever.
 */
const CONNECTION_TIMEOUT_MS = 10_000;

export interface DatabaseHandleOptions {
  readonly connectionString: string;
  /**
   * Sets `search_path` as a libpq startup parameter, so every connection this pool opens is
   * scoped before any query runs on it. Used by the integration harness, which gives each test
   * file its own Postgres schema, and by the `migrate` command when it builds the test template.
   * Nothing in production passes it.
   */
  readonly searchPath?: string;
  /** Bounds a `migrate` run or a test pool; `DatabaseService` sets 13, the worker 54. */
  readonly maxConnections?: number;
}

export interface DatabaseHandle {
  readonly db: Database;
  readonly pool: pgModule.Pool;
  close(): Promise<void>;
}

/** One pool, one Drizzle instance over it, and the `close()` that shutdown and tests both need. */
export function createDatabaseHandle(options: DatabaseHandleOptions): DatabaseHandle {
  const pool = new Pool({
    connectionString: options.connectionString,
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
    ...(options.searchPath === undefined ? {} : { options: `-c search_path=${options.searchPath}` }),
    ...(options.maxConnections === undefined ? {} : { max: options.maxConnections }),
  });
  const db = drizzle({ client: pool }) as Database;
  return {
    db,
    pool,
    close: () => pool.end(),
  };
}

/**
 * **A session advisory lock that never waits** — `DatabaseService.withSessionAdvisoryLock`'s
 * sibling, on the same key hash. `work` runs while one leased client holds `key`, and its result is
 * answered; if another session already holds the key, `undefined` is answered and `work` never runs.
 * For a chore that both cron replicas can start in the same minute [`housekeeping.cron.ts`], where
 * waiting would only run the same sweep twice in a row.
 *
 * The leased client does nothing but hold the lock: no transaction is open on it, so `work` may span
 * provider I/O and runs its queries on the pool as usual. Released in `finally`; a client whose
 * unlock failed is destroyed rather than returned, so the lock cannot outlive `work` on a pooled
 * connection.
 */
export async function trySessionAdvisoryLock<T>(
  pool: pgModule.Pool,
  key: string,
  work: () => Promise<T>,
): Promise<T | undefined> {
  const client = await pool.connect();
  let locked = false;
  let failedUnlock: Error | undefined;
  try {
    const { rows } = await client.query<{ locked: boolean }>(
      "select pg_try_advisory_lock(hashtextextended($1,0)) as locked",
      [key],
    );
    locked = rows[0]?.locked === true;
    if (!locked) return undefined;
    return await work();
  } finally {
    try {
      if (locked) await client.query("select pg_advisory_unlock(hashtextextended($1,0))", [key]);
    } catch (error) {
      failedUnlock = error instanceof Error ? error : new Error("session lock release failed");
    }
    client.release(failedUnlock);
  }
}
