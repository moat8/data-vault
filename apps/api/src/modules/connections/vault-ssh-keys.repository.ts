import { and, asc, eq } from "drizzle-orm";
import type { DbExecutor } from "../../platform/db/database.js";
import { ownedByVault, vaultIdFor } from "../../platform/db/scope/vault-owned.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../platform/db/uuid.js";
import { type VaultSshKeySlot, vaultSshKeys } from "./vault-ssh-keys.table.js";

/**
 * **`vault_ssh_keys`, scoped**. Every method takes the Vault's scope
 * first, so no key can be read or moved without naming its tenant.
 *
 * ⚠ **The panel's read never selects the private half.** `list` names its columns by hand, so
 * `private_key_encrypted` is absent from the query rather than dropped from a row above it; the sealed
 * bytes leave this file only through `sealed`, whose one caller is `vault-ssh-key-opener.ts`.
 *
 * Rotation is several statements, and the transaction around them is the caller's
 * (`vault-ssh-key.service.ts`): build this repository on the transaction's executor.
 */

/** A key's public half, as the panel shows it. */
export interface VaultSshPublicKey {
  readonly slot: VaultSshKeySlot;
  readonly publicKey: string;
  readonly fingerprint: string;
  readonly createdAt: Date;
}

/** A key's private half, still sealed. */
export interface SealedVaultSshKey {
  readonly slot: VaultSshKeySlot;
  readonly fingerprint: string;
  readonly privateKeyEncrypted: Uint8Array;
}

/** What a new row carries: a generated key whose private half is already sealed. */
export interface NewVaultSshKey {
  readonly publicKey: string;
  readonly fingerprint: string;
  readonly privateKeyEncrypted: Uint8Array;
}

/** `current` first — the order the tunnel offers them in (§6.6) and the panel lists them in. */
const CURRENT_FIRST = asc(vaultSshKeys.slot);

export class VaultSshKeysRepository {
  readonly #db: DbExecutor;

  constructor(db: DbExecutor) {
    this.#db = db;
  }

  /** The Vault's keys, public halves only, `current` first. Empty until the first ensure. */
  async list(scope: VaultScope): Promise<VaultSshPublicKey[]> {
    return this.#db
      .select({
        slot: vaultSshKeys.slot,
        publicKey: vaultSshKeys.publicKey,
        fingerprint: vaultSshKeys.fingerprint,
        createdAt: vaultSshKeys.createdAt,
      })
      .from(vaultSshKeys)
      .where(ownedByVault(vaultSshKeys, scope))
      .orderBy(CURRENT_FIRST);
  }

  /**
   * The slots this Vault holds, **locked** until the caller's transaction ends — so two regenerates
   * serialise here, and the second sees the first's `previous` and is refused.
   */
  async lockSlots(scope: VaultScope): Promise<VaultSshKeySlot[]> {
    const rows = await this.#db
      .select({ slot: vaultSshKeys.slot })
      .from(vaultSshKeys)
      .where(ownedByVault(vaultSshKeys, scope))
      .for("update");
    return rows.map((row) => row.slot);
  }

  /**
   * Inserts `current` unless the Vault already has one: two ensures at once both generate a key, one
   * row wins the unique `(vault_id, slot)`, and the caller reads back the winner's.
   */
  async insertCurrentIfAbsent(scope: VaultScope, key: NewVaultSshKey): Promise<void> {
    await this.#db
      .insert(vaultSshKeys)
      .values({ id: newUuidV7(), vaultId: vaultIdFor(scope), slot: "current", ...key })
      .onConflictDoNothing({ target: [vaultSshKeys.vaultId, vaultSshKeys.slot] });
  }

  /** Moves `current` to `previous`. The caller has locked the slots and seen no `previous`. */
  async moveCurrentToPrevious(scope: VaultScope): Promise<void> {
    await this.#db
      .update(vaultSshKeys)
      .set({ slot: "previous" })
      .where(and(ownedByVault(vaultSshKeys, scope), eq(vaultSshKeys.slot, "current")));
  }

  /** Retire: deletes `previous`, if there is one. */
  async deletePrevious(scope: VaultScope): Promise<void> {
    await this.#db.delete(vaultSshKeys).where(and(ownedByVault(vaultSshKeys, scope), eq(vaultSshKeys.slot, "previous")));
  }

  /** The sealed private halves, `current` first. For `vault-ssh-key-opener.ts` alone. */
  async sealed(scope: VaultScope): Promise<SealedVaultSshKey[]> {
    return this.#db
      .select({
        slot: vaultSshKeys.slot,
        fingerprint: vaultSshKeys.fingerprint,
        privateKeyEncrypted: vaultSshKeys.privateKeyEncrypted,
      })
      .from(vaultSshKeys)
      .where(ownedByVault(vaultSshKeys, scope))
      .orderBy(CURRENT_FIRST);
  }
}
