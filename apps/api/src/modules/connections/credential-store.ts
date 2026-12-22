import { Inject, Injectable } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { DatabaseService } from "../../platform/db/database.module.js";
import type { DbExecutor } from "../../platform/db/database.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { CREDENTIAL_CIPHER, type CredentialCipher } from "./credential-cipher.js";
import { CredentialsRepository } from "./credentials.repository.js";
import type { CredentialRow } from "./credentials.table.js";
import { type CredentialKind, type SourceCredential, mintSourceCredentialFromStore } from "./source-credential.js";

/** Postgres `lock_not_available` — what a `lock_timeout` raises. */
const LOCK_NOT_AVAILABLE = "55P03";

/** The text the renewal lock's key is hashed from. Exported so a test can find the lock in `pg_locks`. */
export function renewalLockKey(connectionId: string): string {
  return `credential-renewal:${connectionId}`;
}

/**
 * `true` when `error` is a lock wait that ran out of `lock_timeout`. Walks the `cause` chain, since
 * Drizzle wraps the driver error [`connection-lifecycle.service.ts`, `isProviderAccountCollision`].
 */
export function isLockTimeout(error: unknown): boolean {
  for (let candidate = error, depth = 0; candidate !== undefined && candidate !== null && depth < 8; depth += 1) {
    if (typeof candidate !== "object") return false;
    const fields = candidate as { code?: unknown; cause?: unknown };
    if (fields.code === LOCK_NOT_AVAILABLE) return true;
    candidate = fields.cause;
  }
  return false;
}

/**
 * **The one place a stored secret becomes a `SourceCredential`**, and the one caller of
 * `mintSourceCredentialFromStore`.
 *
 * Everything above it holds the sealed bytes (`CredentialsRepository`) or the opaque value
 * (`SourceRuntime`); this class is the join between them, and it is deliberately small enough that
 * "where does a plaintext exist?" has a one-file answer. The plaintext lives for the duration of
 * `open`, inside a `SourceCredential`'s `#secret`, and is read exactly once afterwards — by
 * `modules/ingestion/credential-authorizer.ts`, which turns it into a request-signing closure.
 *
 * A KMS implementation is a different binding of `CREDENTIAL_CIPHER` in `connections.module.ts` and
 * no edit here, which `test/credential-cipher.test.ts` proves by running this class against a
 * second implementation.
 */

export interface AttachCredentialInput {
  readonly kind: CredentialKind;
  readonly oauthClientId?: string | null;
  /** The plaintext, as the flow received it from the provider. Sealed before it reaches a row. */
  readonly secret: string;
  readonly expiresAt?: Date;
  /**
   * The attachment episode this write belongs to, when it belongs to one that began earlier — a
   * mid-read renewal, and nothing else. `undefined` is the connect path, whose write *is* the
   * attachment. [`CredentialsRepository`'s `UpsertCredentialInput.episode` carries the whole
   * argument.]
   */
  readonly episode?: Date | null;
}

@Injectable()
export class CredentialStore {
  readonly #database: DatabaseService;
  readonly #cipher: CredentialCipher;

  constructor(database: DatabaseService, @Inject(CREDENTIAL_CIPHER) cipher: CredentialCipher) {
    this.#database = database;
    this.#cipher = cipher;
  }

  /**
   * Seals a secret and attaches it to a Connection, replacing whatever was there.
   *
   * `db` is a parameter so the attach can run **inside** the transaction that also moves the
   * Connection's state — a credential written by a transaction that then rolls back its transition
   * would leave a Connection in `needs_reconnect` holding a live token, which is a state no reader
   * can interpret. Same reason `ScopedDatabase.for` takes a `DbExecutor`.
   *
   * ⚠ **`false` now has three meanings, and the last two are the point**:
   * the Connection is not in this Vault, **or** it is `disconnected`, **or** it is `active` again
   * under a *different* attachment — a renewal that lost the race with a *Disconnect*, or with a
   * *Disconnect and reconnect*, must not put a token back on a row whose episode it no longer
   * belongs to. The two connect-path callers turn any of them into `NoSuchConnection`, which is the
   * same answer they gave before; `Oauth2RefreshCredentialRenewal` says all three in its message.
   * [`CredentialsRepository.attach` carries the predicate and the whole argument.]
   *
   * ⚠⚠ **With no `db`, this opens a transaction — it does not fall back to the pool**. The repository's two statements are a check and a write guarded by one
   * row lock, and *a lock taken in autocommit is released by the next statement*
   * [`connections.repository.ts`, `lockById`] — so the pooled default made the lock decorative for
   * the one caller the whole promise was written about, the mid-read renewal, which passes no
   * executor. The shape is `ReconciliationService.purgeConnection`'s, and for the same reason:
   * *given nothing, this opens one; given a `tx`, it is inside a bigger one.*
   *
   * The seal is taken **outside** it. `CredentialCipher` is a substitution seam whose next
   * implementation is a KMS call, and a network round trip inside a transaction that
   * holds a Connection's row lock is how a disconnect ends up waiting on somebody else's provider.
   */
  async attach(
    scope: VaultScope,
    connectionId: string,
    input: AttachCredentialInput,
    db?: DbExecutor,
  ): Promise<boolean> {
    const secretEncrypted = await this.#cipher.encrypt(input.secret, { connectionId, purpose: "source-credential" });
    const write = async (executor: DbExecutor): Promise<boolean> => {
      const row = await new CredentialsRepository(executor).attach(scope, connectionId, {
        kind: input.kind,
        oauthClientId: input.oauthClientId,
        secretEncrypted,
        expiresAt: input.expiresAt,
        episode: input.episode,
      });
      return row !== undefined;
    };
    if (db) return write(db);
    return this.#database.db.transaction(write);
  }

  /**
   * Opens the Connection's credential, or `undefined` when it has none.
   *
   * A Connection with no credential is not an error here — it is `connecting`, or it is
   * `disconnected`, and the caller that cares is the runtime, which refuses to read a Connection
   * that is not `active` before it ever asks.
   */
  async open(
    scope: VaultScope,
    connectionId: string,
    db: DbExecutor = this.#database.db,
  ): Promise<SourceCredential | undefined> {
    return this.#openRow(connectionId, await new CredentialsRepository(db).findByConnection(scope, connectionId));
  }

  /**
   * **The renewal's re-read**: the stored credential, or `undefined`
   * when `attach` would refuse a write for this episode — disconnected, reconnected since, or not in
   * this Vault. Same predicate as `attach`, so the two cannot disagree. The renewal also reopens
   * through it after its commit, so a reconnect that landed in between is not handed to the old read.
   */
  async openAttachable(
    scope: VaultScope,
    connectionId: string,
    episode: Date | null,
    db: DbExecutor = this.#database.db,
  ): Promise<SourceCredential | undefined> {
    return this.#openRow(connectionId, await new CredentialsRepository(db).findAttachable(scope, connectionId, episode));
  }

  /**
   * ⚠⚠ **One transaction holding the Connection's renewal lock**.
   *
   * A Postgres advisory **transaction** lock on a hash of `credential-renewal:<connection id>`, so
   * every process renewing one Connection queues here and a dead process releases it with its
   * session. A hash collision only serialises two unrelated renewals. `lockTimeoutMs` bounds the
   * wait for **this lock only**; a timeout rejects with Postgres's `lock_not_available`, which
   * {@link isLockTimeout} recognises.
   *
   * ⚠ The bound is lifted again once the lock is held. `work` takes the `connections` row lock in
   * `attach` *after* the token POST, when the provider has already rotated the pair; timing out
   * there — behind a long reconciliation, say — would throw away a pair nobody else holds, and the
   * next renewal would meet `invalid_grant`. Waiting is harmless; losing the pair ends the Connection.
   *
   * Lock order is advisory → `connections` → `credentials`: `work` must take the `connections` row
   * lock only through `attach`, after anything slow, so a disconnect never waits on a provider.
   */
  async withRenewalLock<T>(
    connectionId: string,
    lockTimeoutMs: number,
    work: (tx: DbExecutor) => Promise<T>,
  ): Promise<T> {
    if (!Number.isInteger(lockTimeoutMs) || lockTimeoutMs <= 0) {
      throw new RangeError(`a renewal lock timeout must be a positive whole number of ms, not ${lockTimeoutMs}`);
    }
    return this.#database.db.transaction(async (tx) => {
      // `set_config(…, true)` is `SET LOCAL` with a bound parameter; the session's own value is
      // put back once the advisory lock is held.
      const before = await tx.execute<{ previous: string }>(
        sql`select current_setting('lock_timeout') as previous, set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`,
      );
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${renewalLockKey(connectionId)}, 0))`);
      await tx.execute(sql`select set_config('lock_timeout', ${before.rows[0]?.previous ?? "0"}, true)`);
      return work(tx);
    });
  }

  async #openRow(connectionId: string, row: CredentialRow | undefined): Promise<SourceCredential | undefined> {
    if (!row) return undefined;
    const secret = await this.#cipher.decrypt(row.secretEncrypted, { connectionId, purpose: "source-credential" });
    return mintSourceCredentialFromStore({
      kind: row.kind as CredentialKind,
      connectionId,
      secret,
      expiresAt: row.expiresAt ?? undefined,
    });
  }

  /** Deletes the attachment. Disconnection's second half; unconditional. */
  async detach(scope: VaultScope, connectionId: string, db: DbExecutor = this.#database.db): Promise<boolean> {
    return new CredentialsRepository(db).deleteByConnection(scope, connectionId);
  }
}
