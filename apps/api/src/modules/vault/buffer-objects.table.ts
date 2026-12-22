import { boolean, bigint, index, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { idColumn, timestampColumns, vaultIdColumn } from "../../platform/db/columns.js";
import { vaults } from "../identity/vaults.table.js";

/**
 * The **Delivery Buffer** — one row per (Vault, content hash) recording that bytes *may* be in
 * object storage under `storage_key`.
 *
 * ## It is an entity, and that is the whole decision
 *
 * In the prototype the Buffer was a `storage_key` column on the artifact row plus a bucket, and
 * that shape leaks by construction: every content change overwrote the column with a key derived
 * from the *new* hash, erasing the only record of the old object (`store.js:1316-1317`). An audit
 * found **1 425 of 2 844 stored objects referenced by nothing**, unreachable except by listing the
 * whole bucket. Here a new hash means a *new row*, and the old row survives — unreferenced and
 * **findable by a query**.
 *
 * ## The Manifest links here by hash, never by foreign key
 *
 * There is no `manifest_files.buffer_object_id`, and adding one would be the bug. A foreign key
 * must be nulled when the object is purged, which means **purge writes to the Manifest** — exactly
 * what `purgeArtifactContent` did (`store.js:1396`). Under hash linkage the sweep never touches a
 * Manifest row, and "is this file available right now" is a lookup for a row with that hash in this
 * Vault. Storage-level dedup survives with it: several files may share one object, and liveness is
 * a `NOT EXISTS` rather than a maintained counter that can drift.
 *
 * ## The invariant: this table is always a superset of object storage
 *
 * Two ordering rules, which are one invariant:
 *
 * 1. Create the row **before** the bucket write.
 * 2. Delete the bucket object **before** the row.
 *
 * A surplus row is harmless — deleting a key that is not there is a no-op, and the next sweep
 * retries. A surplus *object* is the leak. Both halves live in `delivery-buffer.service.ts`, and
 * the integration suite proves the second one by deliberately failing the storage delete.
 *
 * ## `expires_at` is the clock, and a read moves it
 *
 * The
 * window is a constant, so `last_confirmed_at + window` carries the same information and is the
 * column the sweep can index. `refreshExpiry` is what a read that re-confirms content calls; a
 * pulse does **not** call it.
 *
 * There is deliberately **no status column**. A failed storage delete leaves the row present and
 * still expired, which is a known state the next sweep retries, and that is the property the
 * status was there to provide.
 */
export const bufferObjects = pgTable(
  "buffer_objects",
  {
    id: idColumn(),
    vaultId: vaultIdColumn().references(() => vaults.id, { onDelete: "cascade" }),
    /** The content address. Unique per Vault — the same bytes are stored once. */
    contentHash: text("content_hash").notNull(),
    /** Where the bytes are in the bucket. Content-derived, so dedup is free. */
    storageKey: text("storage_key").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    /** When the sweep may collect it: the last read that confirmed the content, plus the window. */
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /** Survives PUT/landing failures until a valid referenced landing records the wake. */
    recoveryPending: boolean("recovery_pending").notNull().default(false),
    ...timestampColumns(),
  },
  (table) => [
    uniqueIndex("buffer_objects_vault_id_content_hash_key").on(table.vaultId, table.contentHash),
    // The sweep's query is `expires_at <= now()` **across every Vault** — it is cron's, it has no
    // principal and therefore no scope, so this index is not a vault-prefixed one.
    index("buffer_objects_expires_at_idx").on(table.expiresAt),
  ],
);

export type BufferObjectRow = typeof bufferObjects.$inferSelect;
