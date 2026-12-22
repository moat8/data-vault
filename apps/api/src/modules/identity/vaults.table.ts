import { sql } from "drizzle-orm";
import { bigint, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { idColumn, timestampColumns } from "../../platform/db/columns.js";
import { accounts } from "./accounts.table.js";

/**
 * The Vault — *what* an Account has, as opposed to *who* it is. It is the tenant root
 * that Manifest rows, the Delivery Buffer, Connections and Devices hang off, and its `id` is the
 * value inside every `VaultScope` (`platform/db/scope/`).
 *
 * It lives beside `accounts` in `modules/identity/` rather than in `modules/vault/` because the
 * row belongs to identity — `modules/vault/` owns the Vault's *contents*, which is where L3's
 * `manifest_files` and `buffer_objects` went.
 *
 * ## `account_id` is `NOT NULL`, one owner column, and that is the policy
 *
 *  A second Account reaching Vault A would be a transfer of one
 * person's restricted-scope Gmail/Drive/Calendar data to another human, which **Google's Limited
 * Use policy forbids**. The shape of this row is what shuts it out: one owner column, fixed at
 * creation. An Account may own several Vaults — that is not a second owner — and two Vaults of one
 * owner are kept apart by `VaultScope`, not by this table. The unique index on `account_id` that
 * once stood here forbade a second Vault of the *same* owner and had nothing to do with Limited Use;
 * migration 0057 dropped it.
 *
 * Consequently there is no `members`, `grants`, `shares` or `role` table anywhere in this
 * codebase, and no ownership check reads a set instead of a single value.
 *
 * `(id, account_id)` is unique so `sessions` can point at a Vault *of its own Account* with a
 * composite foreign key; `(account_id, lower(name))` is unique because two Vaults of one Account
 * are told apart by name, regardless of case.
 *
 * `on delete cascade`: account deletion is a hard delete, so the Vault goes with the Account rather than being orphaned.
 *
 * ## Two freshness columns
 *
 * `manifest_version` and `last_pulse_at`. They live on `vaults` rather than in
 * `modules/vault/` because they are columns of *this* row; the Manifest's own tables are
 * `modules/vault/manifest-files.table.ts` and `buffer-objects.table.ts`, and they hang off this
 * `id` the way the doc comment above always said they would.
 *
 * `last_refresh_at` and `last_refresh_error` are no longer written or read:
 * with a job per Connection there is no Vault-wide refresh to stamp, and the per-Connection stamps
 * (`connections.last_read_at`, `last_read_failed_at`) carry the truth at the grain a person reads.
 * The columns themselves stay until a build without them has lived on prod, so a rollback to code
 * that still writes them needs no restore [backlog 22].
 */
export const vaults = pgTable(
  "vaults",
  {
    id: idColumn(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    /**
     * What the person calls this Vault: 1–64 characters after trim, unique within the Account
     * regardless of case. The default stays: an older server, and the first Vault of an Account,
     * insert a Vault without a name.
     */
    name: text("name").notNull().default("Main"),
    /**
     * **The Manifest's version, bumped in the same transaction as any Manifest mutation**. A counter and not a hash: the client compares it for **equality
     * only**, never ordering, so a hash would buy nothing and cost a scan of the very thing this
     * exists to avoid reading. Serialised as a string on the wire, which is why the column is
     * `bigint` and the mode below is `bigint` — a `number` mode would silently lose precision at
     * 2^53 and, worse, would make the wire type a lie.
     *
     * **Version 0 means never reconciled.** Any *completed* reconciliation bumps it, including one
     * that produced zero files. An empty Manifest at
     * version ≥ 1 is *legitimately* empty and a Device may delete accordingly. empty at version 0
     * is *unknown*.
     */
    // `.default(sql`0`)` and not `.default(0n)`: drizzle-kit 0.31.10 snapshots the default with
    // `JSON.stringify`, which throws `Do not know how to serialize a BigInt` and takes
    // `db:generate` down with it. The emitted DDL is the same `DEFAULT 0`.
    manifestVersion: bigint("manifest_version", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    /**
     * When a Device last pulsed — stamped by `POST /api/device/pulse` and by nothing else.
     *
     * **Warm is this column within 3× the interval the server named, computed on read**. There is no `cold` flag
     * beside it and no job that maintains one: a boolean a job flips would be a second source of
     * truth for a comparison one `SELECT` already answers, and it would be wrong for however long
     * the job was behind. Three intervals rather than one so a single dropped pulse does not stop
     * the world.
     */
    lastPulseAt: timestamp("last_pulse_at", { withTimezone: true }),
    /** @deprecated Nothing writes or reads it; kept only as a rollback window [backlog 22]. */
    lastRefreshAt: timestamp("last_refresh_at", { withTimezone: true }),
    /** @deprecated Nothing writes or reads it; kept only as a rollback window [backlog 22]. */
    lastRefreshError: text("last_refresh_error"),
    ...timestampColumns(),
  },
  (table) => [
    uniqueIndex("vaults_id_account_id_key").on(table.id, table.accountId),
    uniqueIndex("vaults_account_id_name_key").on(table.accountId, sql`lower(${table.name})`),
  ],
);

export type VaultRow = typeof vaults.$inferSelect;
