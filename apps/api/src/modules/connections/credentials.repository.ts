import { and, eq, exists, inArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { DbExecutor } from "../../platform/db/database.js";
import { ownedByVault } from "../../platform/db/scope/vault-owned.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../platform/db/uuid.js";
import type { ConnectionState } from "./connection-state.js";
import { connections } from "./connections.table.js";
import { type CredentialRow, credentials } from "./credentials.table.js";

/**
 * The `credentials` table's rows — **scoped through the Connection they hang off**.
 *
 * `credentials` has no `vault_id` [see `credentials.table.ts`], so `ownedByVault` cannot be pointed
 * at it. That does **not** make this an `unscoped/` repository: the data has a tenant, it just
 * reaches it through one join. Every method here takes a `VaultScope` first like every other
 * Vault-owned repository, and every statement carries an `exists (select 1 from connections where
 * id = … and vault_id = …)` built from the scope — so a credential belonging to another Vault is
 * not *filtered out*, it is never selected, updated or deleted in the first place.
 *
 * **Nothing in this file can read a secret.** It moves `secret_encrypted` in and out as opaque
 * bytes; the cipher lives in `credential-cipher.ts`, and the one thing that puts a plaintext into a
 * `SourceCredential` is `credential-store.ts`.
 */

export interface UpsertCredentialInput {
  readonly kind: string;
  readonly oauthClientId?: string | null;
  /** Already sealed by `CredentialCipher`. This repository never sees a plaintext. */
  readonly secretEncrypted: Uint8Array;
  readonly expiresAt: Date | undefined;
  /**
   * ⚠⚠ **Which attachment episode this write belongs to** — `connections.connected_at`, the same
   * value `ConnectionsRepository.lockIfLive` compares.
   *
   * Three values, and each one is a different caller rather than a setting:
   *
   * - **`undefined` — this write *is* the attachment.** `completeConnect` and `reconnect` attach
   *   inside the transaction that then writes a *new* `connected_at`, so there is no episode yet to
   *   carry and an equality against the old one would refuse every reconnect in the product.
   * - **A `Date` — this write belongs to an episode that began earlier**, which is only ever a
   *   mid-read renewal [`ingestion/credential-renewal.ts`]. Without it the state predicate below
   *   answers `true` for `disconnect → beginReconnect → reconnect`: the row is `active` again, and
   *   the in-flight read's renewal would overwrite the **new** episode's credential with one minted
   *   from the previous grant's refresh token — after which `granted_scopes` claims an authority the
   *   stored credential does not carry. No state can see that; only the episode can.
   * - **`null` — refused without a statement**, the way `lockIfLive` refuses one: a renewal whose
   *   Connection has no episode has no live attachment to renew for.
   */
  readonly episode?: Date | null;
}

export class CredentialsRepository {
  readonly #db: DbExecutor;

  constructor(db: DbExecutor) {
    this.#db = db;
  }

  /**
   * **Replaces the attachment in place** — the write reconnect performs. The unique
   * index on `connection_id` is what turns "attach" into "replace"; there is no delete-then-insert,
   * because a window in which a Connection has no credential is a window in which a concurrent read
   * decides the Connection is broken.
   *
   * Returns `undefined` when the Connection is not in this scope — nothing is written, and the
   * caller answers "no such Connection" rather than leaking that one exists elsewhere.
   *
   * ## ⚠⚠ **A `disconnected` Connection is refused, and that predicate is the whole of a promise**
   *
   * The condition used to be *this Connection is in this Vault*, full stop — and this statement is
   * an `insert … on conflict do update`, so with the row **deleted** there is no conflict and the
   * insert simply succeeds. A read that met `credentialStale` renews mid-read
   * [`source-runtime.ts`, `credential-renewal.ts`]; if the person pressed *Disconnect* while it ran,
   * the renewal landed **after** `disconnect` had deleted the row and **re-created** it: a
   * `disconnected` Connection holding a freshly minted, encrypted **refresh token that nothing will
   * ever delete** — no sweep touches this table, a second disconnect cannot run, and only a later
   * reconnect would overwrite it. Against a disconnect confirmation that tells a person the opposite
   * [`sources/gmail/gmail.ts`].
   *
   * **`connecting` is on the list and it has to be**: `completeConnect` and `reconnect` attach
   * *before* they move the row to `active`, both inside one transaction, so a first connect and a
   * reauthorization are both attaching to a `connecting` row. The list is the three states that can
   * still become `active`.
   *
   * ⚠ **A state predicate cannot see a *reconnect*, and half this promise is therefore the episode**
   * — `disconnect → beginReconnect → reconnect` ends on an `active` row that this list admits, and
   * the write that lands on it belongs to an attachment that is over. See
   * `UpsertCredentialInput.episode`, which is the other half.
   *
   * **The read takes the row lock**, for the same reason `ReconciliationService.reconcile` does: this is otherwise check-then-write, and a disconnect committing between the two
   * statements would put the row back. `disconnect` holds that lock from its first statement to its
   * commit, so a renewal arriving mid-disconnect waits here and then reads the `disconnected` row it
   * is about to be refused by. Lock order is `connections` first everywhere, so there is no cycle to
   * reason about.
   *
   * ## ⚠⚠ **`db` must be a transaction, and that is a requirement rather than an observation**
   *
   * These are **two** statements, so the lock above only guards the insert below if it is still held
   * when the insert runs — and *a lock taken in autocommit is released by the next statement*
   * [`connections.repository.ts`, `lockById`], which would leave every sentence above true of
   * nothing. This docblock used to describe what the callers happened to do; the caller the promise
   * was written about — the mid-read renewal — passed no executor at all and took `CredentialStore`'s
   * default, which is the **pool**: the lock died with the `select`, and the two statements were not
   * even guaranteed to land on the same backend. So it is stated as an obligation, and
   * `CredentialStore.attach` discharges it for every caller — it opens a transaction when it is
   * given none, exactly as `ReconciliationService.purgeConnection` does.
   */
  async attach(
    scope: VaultScope,
    connectionId: string,
    input: UpsertCredentialInput,
  ): Promise<CredentialRow | undefined> {
    // Fails closed before a statement, the way `lockIfLive` does, and for the same reason: SQL's
    // `connected_at = null` is `unknown` and matches no row, so this line only says so a round trip
    // earlier. See `UpsertCredentialInput.episode` for who passes what.
    if (input.episode === null) return undefined;
    const owned = await this.#db
      .select({ id: connections.id })
      .from(connections)
      .where(this.#attachable(scope, connectionId, input.episode))
      .limit(1)
      .for("update");
    if (!owned[0]) return undefined;

    const now = new Date();
    const rows = await this.#db
      .insert(credentials)
      .values({
        id: newUuidV7(),
        connectionId,
        kind: input.kind,
        oauthClientId: input.oauthClientId ?? null,
        secretEncrypted: input.secretEncrypted,
        expiresAt: input.expiresAt ?? null,
      })
      .onConflictDoUpdate({
        target: credentials.connectionId,
        set: {
          kind: input.kind,
        oauthClientId: input.oauthClientId ?? null,
          secretEncrypted: input.secretEncrypted,
          expiresAt: input.expiresAt ?? null,
          updatedAt: now,
        },
      })
      .returning();
    return rows[0];
  }

  /**
   * **The renewal's re-read**: the sealed row, but only while
   * `attach` would still accept a write for this episode — the same predicate, so the re-read and the
   * write cannot disagree about which attachment is live.
   *
   * No row lock. The renewal holds its advisory lock here, and the `connections` row is locked only
   * by `attach`, after the token POST, so a disconnect never waits on a provider.
   */
  async findAttachable(
    scope: VaultScope,
    connectionId: string,
    episode: Date | null,
  ): Promise<CredentialRow | undefined> {
    if (episode === null) return undefined;
    const rows = await this.#db
      .select({ credential: credentials })
      .from(credentials)
      .innerJoin(connections, eq(connections.id, credentials.connectionId))
      .where(this.#attachable(scope, connectionId, episode))
      .limit(1);
    return rows[0]?.credential;
  }

  /** The sealed row for a Connection in this scope, or `undefined`. Opened by `credential-store.ts`. */
  async findByConnection(scope: VaultScope, connectionId: string): Promise<CredentialRow | undefined> {
    const rows = await this.#db
      .select()
      .from(credentials)
      .where(and(eq(credentials.connectionId, connectionId), this.#connectionIsInScope(scope, connectionId)))
      .limit(1);
    return rows[0];
  }

  /** Immutable attachment identity, without reading ciphertext or opening the Credential. */
  /** Randomized ciphertext revision fences old-token evidence without hashing a plaintext secret. */
  async attachmentIdentity(scope: VaultScope, connectionId: string): Promise<(Pick<CredentialRow, "id" | "oauthClientId"> & {readonly revision: string}) | undefined> {
    const [row] = await this.#db.select({id: credentials.id, oauthClientId: credentials.oauthClientId, revision: sql<string>`encode(sha256(${credentials.secretEncrypted}), 'hex')`}).from(credentials)
      .where(and(eq(credentials.connectionId, connectionId), this.#connectionIsInScope(scope, connectionId))).limit(1);
    return row;
  }

  /**
   * **Disconnection deletes the Credential regardless**. There is no flag and no soft delete.
   */
  async deleteByConnection(scope: VaultScope, connectionId: string): Promise<boolean> {
    const rows = await this.#db
      .delete(credentials)
      .where(and(eq(credentials.connectionId, connectionId), this.#connectionIsInScope(scope, connectionId)))
      .returning({ id: credentials.id });
    return rows.length > 0;
  }

  /**
   * **`attach`'s predicate, written once** — this Connection, in this Vault, in a state that can
   * still become `active`, and (for a mid-read renewal) still the episode the read began under. See
   * `attach` for why each clause is there.
   */
  #attachable(scope: VaultScope, connectionId: string, episode: Date | undefined): SQL | undefined {
    return and(
      ownedByVault(connections, scope),
      eq(connections.id, connectionId),
      inArray(connections.state, ["connecting", "active", "needs_reconnect"] satisfies ConnectionState[]),
      episode === undefined ? undefined : eq(connections.connectedAt, episode),
    );
  }

  /** The tenant filter, written once: the Connection this credential hangs off is in the scope. */
  #connectionIsInScope(scope: VaultScope, connectionId: string): SQL {
    return exists(
      this.#db
        .select({ one: sql`1` })
        .from(connections)
        .where(and(eq(connections.id, connectionId), ownedByVault(connections, scope))),
    );
  }
}
