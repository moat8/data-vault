import { index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { idColumn, timestampColumns, vaultIdColumn } from "../../platform/db/columns.js";
import { devices } from "../identity/devices.table.js";
import { vaults } from "../identity/vaults.table.js";

/**
 * **What a Device says it wrote**.
 *
 * The last rung of the ladder. Everything below it — the Source read, the Manifest, the Delivery
 * Buffer — is ours to observe directly; whether the bytes reached the person's disk is not, and
 * this table is the only place that fact can come from. Until a row exists, the board says
 * *"not confirmed"*, which is different from *"nothing delivered"* and must stay different.
 *
 * ## Counts, never a list
 *
 * Seven numbers and no file identity. A row per delivered file would put a hash of the person's own
 * content here for every Device that holds it, and the client is forbidden per-file bookkeeping in
 * the first place. Nothing
 * here is derived from a provider: no path, no hash, no object id.
 *
 * ## ⚠ The dedupe key is ours, not the Device's
 *
 * `(device_id, manifest_version)` — and the Manifest version is a counter **this server** issues.
 * The first draft keyed on `finished_at` too, which the Device sends: a clock that has drifted then
 * produces a row on every pulse, roughly 1 920 a day per Device instead of a handful.
 * Keyed this way, the row count is bounded by how often *we* change the Manifest, and a repeated
 * report for a version already recorded is an update rather than a second row.
 *
 * `finished_at` is kept because a person reading a row wants to know when the pass ended, and is
 * used for nothing else: every window is measured on `received_at`, which is our clock.
 */
export const deliveries = pgTable(
  "deliveries",
  {
    id: idColumn(),
    vaultId: vaultIdColumn().references(() => vaults.id, { onDelete: "cascade" }),
    /** Whose report this is. Cascades: a revoked Device's confirmations go with it. */
    deviceId: uuid("device_id")
      .notNull()
      .references(() => devices.id, { onDelete: "cascade" }),
    /** The Manifest version the pass was synced to — ours, and half the dedupe key. */
    manifestVersion: text("manifest_version").notNull(),
    /**
     * What the Device says it was shown. **Not the denominator any more** — kept because the gap
     * between it and `server_listed` is its own signal: a Device that paged through less of the
     * Manifest than exists has a different fault from one that paged through all of it and wrote
     * less [T6].
     */
    listed: integer("listed").notNull(),
    /**
     * ⚠ **The denominator, counted by this server at the moment the report arrived.**
     *
     * A Device's own `listed` is how much of the Manifest it managed to page through, so a
     * paginator that stopped early reports a hundred per cent of a smaller whole — wrong, and
     * wrong in the reassuring direction. This column is `ManifestFilesRepository.countVisibleForDevice`
     * under the same `where` that serves the Manifest.
     *
     * Nullable for the rows written before it existed, and **fixed at report time rather than read
     * live**: a file that appeared after the pass is not something the Device failed to deliver,
     * and a denominator recomputed at scrape time would make every new file dent the share until
     * the next sync.
     */
    serverListed: integer("server_listed"),
    /**
     * **Everything the server found in the Source for this Device, refusals included**: the
     * denominator of "how much of the corpus is actually on disk" [T6].
     *
     * It differs from `server_listed` by exactly the files the Source refused to hand over. The
     * ratio stays below a hundred per cent while the Source refuses anything, and that is the honest
     * answer: a document Drive will not export is not on the person's disk, however well delivery
     * works.
     */
    serverTotal: integer("server_total"),
    /** Rows the pass wrote to disk. */
    written: integer("written").notNull(),
    /** Rows already on disk when the pass began — delivered earlier, and still there. */
    present: integer("present").notNull(),
    /** Rows whose bytes the pass could not get. */
    missing: integer("missing").notNull(),
    failed: integer("failed").notNull(),
    tooLarge: integer("too_large").notNull(),
    /** The Device's own clock, for a person reading the row. Never used to place it in time. */
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    /** Ours. Every window — the delivered share over a day — is measured on this. */
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    ...timestampColumns(),
  },
  (table) => [
    uniqueIndex("deliveries_device_id_manifest_version_key").on(table.deviceId, table.manifestVersion),
    // The sweep's query is `received_at < now() - window` across every Vault — cron's, with no
    // principal and therefore no scope, so this index is not vault-prefixed [buffer_objects does
    // the same for the same reason].
    index("deliveries_received_at_idx").on(table.receivedAt),
  ],
);

export type DeliveryRow = typeof deliveries.$inferSelect;
