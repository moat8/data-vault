import { boolean, bigint, check, foreignKey, index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { applicationAuthorizations } from "../platform/platform.table.js";
import { idColumn, timestampColumns, vaultIdColumn } from "../../platform/db/columns.js";
import type { ConnectionScope } from "../../platform/db/scope/connection-scope.js";
import type { FileFilters } from "../../platform/db/scope/file-filter.js";
import { vaults } from "./vaults.table.js";

/**
 * A **Device** — one enrolled CLI install, desktop app or third-party agent. It is a
 * principal in its own right: it holds its own credential, carries its own scope, and is revoked on
 * its own, without disturbing the others and without touching a browser session.
 *
 * ## Only the hash is stored, and there is no way back
 *
 * `token_sha256` is the SHA-256 of 48 random bytes handed to the Device exactly once, at redeem.
 * The plaintext is never written anywhere: not in a column, not in a log, not in a response after
 * the first. Losing it means **revoke + re-enroll, never re-reveal**  — so
 * no repository method returns a token and none should be added that does.
 *
 * ## `revoked_at`, and why there is no cache in front of it
 *
 * Revocation is a column, read on **every** request by the authenticator, exactly as a session is. That is what makes "a revoked Device is
 * denied on the next request" true rather than eventually true. A token cache here would buy a
 * round trip and sell the only revocation mechanism this credential has.
 *
 * `revoked_at` is a timestamp rather than a `deleted_at` tombstone, and this is not a soft delete: the row is the record that the Device existed and when it stopped
 * being trusted, which is what the dashboard's Device list and any later audit read. Nothing filters
 * it out to pretend it never happened.
 *
 * ## `sources` is the whole of scope
 *
 * `"all"` or an explicit list of Connection ids, and nothing else.
 *
 * `updated_at` comes from the shared convention  rather than from the spec's column list,
 * exactly as it does on `sessions`: `revoked_at` is written to an existing row, so the table has
 * something to say with it.
 */
export const devices = pgTable(
  "devices",
  {
    id: idColumn(),
    vaultId: vaultIdColumn().references(() => vaults.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"standard" | "application">().notNull().default("standard"),
    applicationAuthorizationId: uuid("application_authorization_id"),
    /**
     * What the person sees in the Device list — display only, never an authorization input. The
     * name the person typed when minting the Setup code, else the client's own  — until the person renames it (`PUT /api/dashboard/devices/:deviceId/name`).
     */
    name: text("name").notNull(),
    /** SHA-256 (hex) of the bearer token. The plaintext exists only in the redeem response. */
    tokenSha256: text("token_sha256").notNull(),
    scopeRevision: bigint("scope_revision", { mode: "bigint" }).notNull().default(sql`0`),
    sources: jsonb("sources").$type<ConnectionScope>().notNull(),
    /** Per-Connection file filters, inherited from the Setup code; `null` = none. See `file-filter.ts`. */
    fileFilters: jsonb("file_filters").$type<FileFilters>(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    /** When it last called `POST /api/device/pulse`. Display only. */
    lastPulseAt: timestamp("last_pulse_at", { withTimezone: true }),
    /**
     * What the client last said about itself (`x-moat8-client-name` / `-version` / `-platform`) and
     * the address it called from — refreshed with `last_seen_at`, so at most a minute stale. Display
     * only, self-reported, never an authorization input.
     */
    clientName: text("client_name"),
    clientVersion: text("client_version"),
    /** Unknown until explicitly reported; never inferred from name/platform or enrollment origin. */
    clientKind: text("client_kind").$type<"cli" | "desktop">(),
    platform: text("platform"),
    ip: text("ip"),
    dataDeletionSupported: boolean("data_deletion_supported").notNull().default(false),
    dataDeletionRequestedAt: timestamp("data_deletion_requested_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    ...timestampColumns(),
  },
  (table) => [
    check("devices_scope_revision_nonnegative", sql`${table.scopeRevision} >= 0`),
    check("devices_client_kind", sql`${table.clientKind} in ('cli', 'desktop')`),
    check("devices_application_origin", sql`(${table.kind} = 'standard' and ${table.applicationAuthorizationId} is null) or (${table.kind} = 'application' and ${table.applicationAuthorizationId} is not null)`),
    foreignKey({name: "devices_application_origin_vault_fk", columns: [table.applicationAuthorizationId, table.vaultId], foreignColumns: [applicationAuthorizations.id, applicationAuthorizations.vaultId]}).onDelete("cascade"),
    index("devices_application_origin").on(table.applicationAuthorizationId),
    // Unique for the same reason `sessions_token_sha256_key` is: this is the lookup key of the
    // whole Device authentication path, and two rows sharing a hash would be two Devices one token
    // opens.
    uniqueIndex("devices_token_sha256_key").on(table.tokenSha256),
  ],
);

export type DeviceRow = typeof devices.$inferSelect;
