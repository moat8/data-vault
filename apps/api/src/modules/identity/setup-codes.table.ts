import { check, foreignKey, index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { applicationAuthorizations } from "../platform/platform.table.js";
import { idColumn, timestampColumns, vaultIdColumn } from "../../platform/db/columns.js";
import type { ConnectionScope } from "../../platform/db/scope/connection-scope.js";
import type { FileFilters } from "../../platform/db/scope/file-filter.js";
import { devices } from "./devices.table.js";
import { vaults } from "./vaults.table.js";

/**
 * A **Setup code** — the short-lived, scoped credential a person mints in the dashboard and types
 * into a fresh install. It exists to move a Device's enrollment across a gap no
 * session can cross: the laptop being set up has no browser session, and the person does have one.
 *
 * Four properties, and each is enforced somewhere a reader can point at:
 *
 * - **12 characters** — `setup-codes.service.ts`, where it is generated. What the person is *shown*
 *   is `M8-4F2K-9QX7-K4TP`; the prefix and the grouping are for the trip from screen to keyboard and
 *   are undone before anything reaches this table.
 * - **24-hour TTL** — `expires_at`, written once at mint and compared on redeem.
 * - **Single use** — `redeemed_at`, set by a conditional `update … where redeemed_at is null` so two
 *   racing redemptions cannot both win.
 * - **Hash only at rest** — `code_sha256`. The plaintext is in the mint response and nowhere else;
 *   there is no endpoint that reads a code back out and no repository method that returns one.
 *
 * `redeemed_by_device_id` is the record of *which* Device a code produced — the one link between a
 * dashboard action and the credential it created, which is what makes "this laptop was enrolled on
 * Tuesday from that code" answerable later. `on delete set null` rather than cascade: deleting the
 * Device must not delete the history of the enrollment.
 *
 * **A redeemed or expired code is not deleted.** Housekeeping belongs to L3's cron, and until it
 * exists a spent row is inert: every read path checks `redeemed_at is null` and `expires_at`.
 *
 * ## `cancelled_at` — the fifth property, added by the dashboard
 *
 * The pending row on `/devices` offers **Cancel** and never *Show again*: only `code_sha256` is
 * stored, so a lost code is replaced rather than re-revealed. Cancelling is what makes "replaced"
 * mean the old one stops working.
 *
 * It is a **timestamp on the surviving row**, not a delete, for the reason `devices.revoked_at` is:
 * the row is the record that a credential-bearing code was minted, and erasing it would erase that.
 * The pending list excludes cancelled rows, so the code leaves the screen; the redeem path checks
 * the column, so it also leaves the world. Expiry still reclaims the row on cron's schedule
 * [`unscoped/setup-code-credentials.repository.ts`], which is deliberately unchanged — a cancelled
 * code and a spent one are both inert credentials with the same 24-hour ceiling.
 */
export const setupCodes = pgTable(
  "setup_codes",
  {
    id: idColumn(),
    vaultId: vaultIdColumn().references(() => vaults.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"standard" | "application">().notNull().default("standard"),
    applicationAuthorizationId: uuid("application_authorization_id"),
    /** SHA-256 (hex) of the normalised 12-character code. The plaintext is never stored. */
    codeSha256: text("code_sha256").notNull(),
    /** The scope the Device inherits at redeem. See `connection-scope.ts`. */
    sources: jsonb("sources").$type<ConnectionScope>().notNull(),
    /** Per-Connection file filters the Device inherits with `sources`; `null` = none. See `file-filter.ts`. */
    fileFilters: jsonb("file_filters").$type<FileFilters>(),
    /**
     * The optional name the person gave the Device at mint; becomes `devices.name` at redeem.
     * `null` falls back to the client's own.
     */
    deviceName: text("device_name"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    redeemedAt: timestamp("redeemed_at", { withTimezone: true }),
    redeemedByDeviceId: uuid("redeemed_by_device_id").references(() => devices.id, { onDelete: "set null" }),
    /**
     * When the person cancelled this code from the dashboard, `null` while it is still offerable. A cancelled code is refused by redeem and absent from the pending list;
     * the row survives as the record that it was minted.
     */
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    ...timestampColumns(),
  },
  (table) => [
    check("setup_codes_application_origin", sql`(${table.kind} = 'standard' and ${table.applicationAuthorizationId} is null) or (${table.kind} = 'application' and ${table.applicationAuthorizationId} is not null)`),
    foreignKey({name: "setup_codes_application_origin_vault_fk", columns: [table.applicationAuthorizationId, table.vaultId], foreignColumns: [applicationAuthorizations.id, applicationAuthorizations.vaultId]}).onDelete("cascade"),
    index("setup_codes_application_origin").on(table.applicationAuthorizationId),
    // The lookup key of the redeem path — and unique, so one typed code can never resolve to two
    // Vaults.
    uniqueIndex("setup_codes_code_sha256_key").on(table.codeSha256),
  ],
);

export type SetupCodeRow = typeof setupCodes.$inferSelect;
