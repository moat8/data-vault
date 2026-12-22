import { Injectable } from "@nestjs/common";
import { VAULT_LIMIT, type VaultEntryWire, normalizeVaultName } from "@moat8/contract";
import { sql } from "drizzle-orm";
import type { DbExecutor } from "../../platform/db/database.js";
import { DatabaseService } from "../../platform/db/database.module.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { ApiError } from "../../platform/http/api-error.js";
import { VaultsRepository } from "./unscoped/vaults.repository.js";
import type { VaultRow } from "./vaults.table.js";

/** Postgres `unique_violation` — `(account_id, lower(name))` is unique, so a taken name lands here. */
const UNIQUE_VIOLATION = "23505";

function isUniqueViolation(error: unknown): boolean {
  // Drizzle wraps the driver error, so the pg `code` is a few `cause`s down.
  for (let candidate = error, depth = 0; typeof candidate === "object" && candidate !== null && depth < 8; depth += 1) {
    const fields = candidate as { code?: unknown; cause?: unknown };
    if (fields.code === UNIQUE_VIOLATION) return true;
    candidate = fields.cause;
  }
  return false;
}

const toEntry = (row: VaultRow): VaultEntryWire => ({
  id: row.id,
  name: row.name,
  created_at: row.createdAt.toISOString(),
});

/**
 * **The Account's Vaults** — list, create, rename, and the switch of a Session onto one. `accountId` is the principal's and never the request's; a Vault id from the
 * request is matched *inside* that Account, so another Account's Vault is a `404` by the same path
 * an unknown id is.
 */
@Injectable()
export class VaultsService {
  readonly #database: DatabaseService;

  constructor(database: DatabaseService) {
    this.#database = database;
  }

  async list(accountId: string, currentVaultId: string) {
    const rows = await new VaultsRepository(this.#database.db).listByAccountId(accountId);
    return { vaults: rows.map(toEntry), current_vault_id: currentVaultId };
  }

  async create(accountId: string, rawName: string): Promise<VaultEntryWire> {
    const name = this.#validName(rawName);
    try {
      return await this.#database.db.transaction(async (tx) => {
        // One create per Account at a time, so parallel requests cannot all pass the count below.
        await lockAccountVaults(tx, accountId);
        const repository = new VaultsRepository(tx);
        if ((await repository.listByAccountId(accountId)).length >= VAULT_LIMIT) {
          throw new ApiError(409, "vault_limit_reached", `An Account holds at most ${VAULT_LIMIT} Vaults`);
        }
        return toEntry(await repository.create(accountId, name));
      });
    } catch (error) {
      throw this.#nameError(error);
    }
  }

  async rename(accountId: string, requestedId: string, rawName: string): Promise<VaultEntryWire> {
    const owned = await this.#owned(accountId, requestedId);
    const name = this.#validName(rawName);
    try {
      const row = await new VaultsRepository(this.#database.db).rename(owned, name);
      if (!row) throw notFound();
      return toEntry(row);
    } catch (error) {
      throw this.#nameError(error);
    }
  }

  async switchTo(accountId: string, sessionId: string, requestedId: string): Promise<void> {
    // Under the Account's Vault lock, as create and delete are: a Vault deleted a moment
    // earlier is simply not found, instead of a switched Session being cascaded away with it.
    await this.#database.db.transaction(async (tx) => {
      await lockAccountVaults(tx, accountId);
      const owned = await this.#owned(accountId, requestedId, tx);
      if ((await new VaultsRepository(tx).setSessionVault(sessionId, owned)) === 0) throw notFound();
    });
  }

  /**
   * The Vault a delete may remove, with Main beside it: only the Vault this Session
   * shows, named by the request, and never Main — the oldest Vault, the one every sign-in opens.
   * Any other id, an owned one included, is a `404`, as an unknown one is. Asked once up front, cheaply,
   * and again under the Account's Vault lock with that transaction as `db`.
   */
  async deletable(
    accountId: string,
    shown: VaultScope,
    requestedId: string,
    db: DbExecutor = this.#database.db,
  ): Promise<{ readonly doomed: VaultRow; readonly main: VaultRow }> {
    const list = await new VaultsRepository(db).listByAccountId(accountId);
    const doomed = list.find((vault) => vault.id === requestedId.toLowerCase() && vault.id === shown.vaultId);
    const main = list[0];
    if (!doomed || !main) throw notFound();
    if (doomed.id === main.id) throw new ApiError(409, "vault_is_main", "Main is the Vault every sign-in opens; it cannot be deleted");
    return { doomed, main };
  }

  /**
   * The Account's Vault the request names, found among the Account's own — so a repository never
   * receives an id out of a request. Another Account's Vault, an unknown id and a string that is no id
   * all miss the list alike. ponytail: reads the whole list, which is a handful of rows per Account.
   */
  async #owned(accountId: string, requestedId: string, db: DbExecutor = this.#database.db): Promise<VaultRow> {
    const owned = (await new VaultsRepository(db).listByAccountId(accountId)).find(
      (vault) => vault.id === requestedId.toLowerCase(),
    );
    if (!owned) throw notFound();
    return owned;
  }

  #validName(raw: string): string {
    const name = normalizeVaultName(raw);
    // Postgres `text` cannot hold U+0000; `normalizeVaultName` (frozen) lets it through, and the insert is a 500.
    if (name === null || name.includes("\0")) throw new ApiError(400, "invalid_vault_name", "A Vault name is 1 to 64 characters");
    return name;
  }

  #nameError(error: unknown): unknown {
    return isUniqueViolation(error)
      ? new ApiError(409, "vault_name_taken", "This Account already has a Vault with that name")
      : error;
  }
}

/**
 * Creates, switches and deletes of one Account's Vaults take turns, so a count or a Main read stays true
 * until commit. Held to the end of the transaction `tx` belongs to.
 */
export async function lockAccountVaults(tx: DbExecutor, accountId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`vaults:${accountId}`}, 0))`);
}

function notFound(): ApiError {
  return new ApiError(404, "vault_not_found", "No such Vault");
}
