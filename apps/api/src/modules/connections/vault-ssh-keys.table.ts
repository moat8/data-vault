import { sql } from "drizzle-orm";
import { check, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { bytea, idColumn, vaultIdColumn } from "../../platform/db/columns.js";
import { vaults } from "../identity/vaults.table.js";

/**
 * **A Vault's SSH keys: `current`, and `previous` while a rotation overlaps**.
 *
 * The key is made the first time a connect form turns SSH on, and it is the same key on every tunnelled
 * Connection in the Vault — so it hangs off the Vault, not off a Connection, and a Connection's
 * Credential never carries it: rotating the key never re-seals a Credential.
 *
 * - **`(vault_id, slot)` is unique**, so a Vault holds at most two keys. Regenerating moves `current`
 *   to `previous` and is refused while `previous` exists — two slots, no queue.
 * - **`ON DELETE CASCADE`** from `vaults`, which cascades from `accounts`: deleting the Account takes
 *   the keys. Disconnecting a Connection does **not**.
 * - **The private half is sealed** under the `vault-ssh-key` purpose, bound to this Vault
 *   [`credential-cipher.ts`], by `vault-ssh-key-opener.ts` — the one file that seals or opens it. The
 *   public half and its fingerprint are plain: the panel shows them, and they need no cipher.
 *
 * No `updated_at`: a row is never edited except to move from `current` to `previous`, and when that
 * happened is the next key's `created_at`.
 */

export const VAULT_SSH_KEY_SLOTS = ["current", "previous"] as const;

export type VaultSshKeySlot = (typeof VAULT_SSH_KEY_SLOTS)[number];

export const vaultSshKeys = pgTable(
  "vault_ssh_keys",
  {
    id: idColumn(),
    vaultId: vaultIdColumn().references(() => vaults.id, { onDelete: "cascade" }),
    slot: text("slot").$type<VaultSshKeySlot>().notNull(),
    /** The `authorized_keys` body, comment included: `ssh-rsa AAAA… moat8-data-vault@<host>`. */
    publicKey: text("public_key").notNull(),
    /** `SHA256:…`, as `ssh-keygen -l` prints it and the customer's sshd logs it. */
    fingerprint: text("fingerprint").notNull(),
    /** The `openssh-key-v1` private key, sealed — see the header. Read by the opener alone. */
    privateKeyEncrypted: bytea("private_key_encrypted").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("vault_ssh_keys_vault_id_slot_key").on(table.vaultId, table.slot),
    check("vault_ssh_keys_slot_known", sql`${table.slot} in ('current', 'previous')`),
  ],
);

export type VaultSshKeyRow = typeof vaultSshKeys.$inferSelect;
