import { customType, text, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * The schema conventions, as code. Every table is `snake_case`
 * and plural; every table's columns start from here, so a convention is applied by *using* it
 * rather than by remembering it.
 *
 * Not encoded here because they are absences rather than columns:
 *
 * - **No soft delete.** No `deleted_at` helper exists, on purpose — the prototype's tombstones are
 *   the thing being left behind, and where an ADR demands a hard delete it means it. A tombstone appears only where a *named* decision asks for one.
 * - **No money, plans or quotas**.
 */

/**
 * The primary key of every table: `uuid`, and **no database default** — the value is minted by
 * `newUuidV7()` in application code. A `defaultRandom()` here would silently give back
 * a v4 and cost the creation-time ordering the whole convention exists for.
 */
export function idColumn() {
  return uuid("id").primaryKey();
}

/**
 * `created_at` / `updated_at`, `timestamptz not null default now()`, on every table.
 *
 * `updated_at` is maintained by **the application** — every repository update sets it explicitly.
 * A trigger would be invisible to Drizzle's inferred types, so the column would drift
 * from the type that claims to describe it.
 */
export function timestampColumns() {
  return {
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  };
}

/**
 * The tenant column of a Vault-owned table. Its presence is what makes a table reachable through
 * a `VaultScope` — see [`scope/vault-owned.ts`](./scope/vault-owned.ts), whose filter helper does
 * not type-check against a table that lacks it.
 *
 * The foreign key to `vaults` is deliberately *not* added here: `vaults` does not exist until L1,
 * and the reference belongs in the table that declares it, where a reviewer of that migration can
 * see it.
 */
export function vaultIdColumn() {
  return uuid("vault_id").notNull();
}

/**
 * A state machine's column: **`text`, not a Postgres enum**. Altering a pg enum is the
 * one routinely painful migration in this stack, and every state machine here (Connection's four
 * states, Device, Session) is expected to gain members.
 *
 * The validating half is a Zod union in the module that owns the state — the column is `text` at
 * the database and a closed union at every boundary that reads or writes it.
 */
export function stateColumn(name: string) {
  return text(name).notNull();
}

/**
 * **`bytea`, for sealed bytes and nothing else**.
 *
 * Drizzle 0.45 ships no built-in for it. It lived as a local copy in `credentials.table.ts`, whose note
 * said a shared helper *"would invite a second table to store opaque bytes casually"*, and then as a
 * second copy in `oauth-states.table.ts`, whose note said a third table would be the signal the helper
 * had earned its place here. The Telegram store is that third table, arriving with a ticket behind it.
 *
 * ⚠ Every column typed with it holds an envelope one of the two ciphers in `modules/connections/`
 * sealed, and nothing else: a secret sealed by `credential-cipher.ts`, or a Telegram store document
 * sealed by `telegram-store-cipher.ts` under a data key the first one sealed. A column of
 * plaintext bytes is not what this helper is for.
 *
 * `node-postgres` hands `bytea` back as a `Buffer`; the app's type is `Uint8Array`, which is what
 * `node:crypto` produces and consumes, so the mapping is one `Buffer.from` in each direction.
 */
export const bytea = customType<{ data: Uint8Array; driverData: Buffer }>({
  dataType: () => "bytea",
  toDriver: (value) => Buffer.from(value),
  fromDriver: (value) => new Uint8Array(value),
});
