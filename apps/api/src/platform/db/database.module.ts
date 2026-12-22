import { Global, Injectable, Module, type OnApplicationShutdown } from "@nestjs/common";
import { drizzle } from "drizzle-orm/node-postgres";
import { ConfigService } from "../config/config.service.js";
import { type Database, type DatabaseHandle, createDatabaseHandle, trySessionAdvisoryLock } from "./database.js";

/**
 * Drizzle, wired into the Nest graph, `@Global()` for the same reason `ConfigModule`
 * is: `platform/` is infrastructure the five domain modules consume, never the reverse.
 *
 * **The connection is lazy, and that is load-bearing.** L0a's acceptance criterion is that
 * `main.api.ts` answers `GET /health` with `200` and *touches no database*, and all four
 * entrypoints share one module graph — so constructing this provider must not open a pool. The
 * first property access does. A boot with no `DATABASE_URL` therefore succeeds and only fails if
 * something actually asks for the database, with a message that says which variable is missing.
 *
 * Migrations do **not** run here; `main.migrate.ts`
 * is the only caller of `runMigrations`.
 */
@Injectable()
export class DatabaseService implements OnApplicationShutdown {
  readonly #config: ConfigService;
  #handle: DatabaseHandle | undefined;
  #maxConnections = 13;

  constructor(config: ConfigService) {
    this.#config = config;
  }

  /** The Drizzle handle every repository is constructed with. Opens the pool on first access. */
  get db(): Database {
    return this.#open().db;
  }

  /** A session lock may span provider I/O; its short transactions use this same leased client. */
  async withSessionAdvisoryLock<T>(key: string, work: (db: Database) => Promise<T>): Promise<T> {
    const client = await this.#open().pool.connect();
    let locked = false;
    let failedUnlock: Error | undefined;
    try {
      await client.query("select pg_advisory_lock(hashtextextended($1,0))", [key]);
      locked = true;
      return await work(drizzle({client}) as Database);
    } finally {
      try { if (locked) await client.query("select pg_advisory_unlock(hashtextextended($1,0))", [key]); }
      catch (error) { failedUnlock = error instanceof Error ? error : new Error("session lock release failed"); }
      client.release(failedUnlock);
    }
  }

  /**
   * The same lock without the wait [`trySessionAdvisoryLock`]: `undefined`, and `work` not run, while
   * another session holds `key`. `work` uses this service's pool; the leased client only holds the lock.
   */
  async withSessionTryAdvisoryLock<T>(key: string, work: () => Promise<T>): Promise<T | undefined> {
    return trySessionAdvisoryLock(this.#open().pool, key, work);
  }

  #open(): DatabaseHandle {
    if (this.#handle) return this.#handle;
    const url = this.#config.config.databaseUrl;
    if (!url) {
      throw new Error(
        "DATABASE_URL is not set, and something asked for the database. There is no fallback " +
          "connection string — see platform/config.",
      );
    }
    // 13, not pg's 10, for api, admin and cron; the worker raises its own through `sizePool`.
    // 3 × 13 + the worker's 54 = 93, under Postgres's `max_connections` of 100.
    this.#handle = createDatabaseHandle({ connectionString: url, maxConnections: this.#maxConnections });
    return this.#handle;
  }

  /**
   * **Sets this process's pool bound before the pool opens**  — only the
   * worker calls it, because only the worker runs more slots than 13 connections cover. Throws once
   * the pool is open: a bound set too late is a bound silently not set.
   */
  sizePool(maxConnections: number): void {
    if (this.#handle) throw new Error("the database pool is already open; size it before first use");
    this.#maxConnections = maxConnections;
  }

  /** Nest's shutdown hook, so SIGTERM drains the pool instead of dropping connections. */
  async onApplicationShutdown(): Promise<void> {
    const handle = this.#handle;
    this.#handle = undefined;
    await handle?.close();
  }
}

@Global()
@Module({
  providers: [DatabaseService],
  exports: [DatabaseService],
})
export class DatabaseModule {}
