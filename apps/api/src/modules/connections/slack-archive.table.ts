import { sql } from "drizzle-orm";
import { check, date, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { timestampColumns, vaultIdColumn } from "../../platform/db/columns.js";
import { vaults } from "../identity/vaults.table.js";
import { connections } from "./connections.table.js";

export const slackArchiveStates = pgTable("slack_archive_states", {
  connectionId: uuid("connection_id").primaryKey().references(() => connections.id, { onDelete: "cascade" }),
  vaultId: vaultIdColumn().references(() => vaults.id, { onDelete: "cascade" }),
  archiveDays: integer("archive_days").notNull(),
  generation: integer("generation").notNull().default(1),
  lastManualAt: timestamp("last_manual_at", { withTimezone: true }),
  ...timestampColumns(),
}, (table) => [check("slack_archive_depth", sql`${table.archiveDays} >= 30`), check("slack_archive_generation", sql`${table.generation} > 0`)]);

export type SlackArchiveOrigin = "initial" | "rollout" | "selection" | "expansion" | "gap" | "manual";
export type SlackArchiveLifecycle = "pending" | "running" | "interrupted" | "completed" | "cancelled";
export const slackArchiveOperations = pgTable("slack_archive_operations", {
  id: uuid("id").primaryKey(),
  connectionId: uuid("connection_id").notNull().references(() => connections.id, { onDelete: "cascade" }),
  vaultId: vaultIdColumn().references(() => vaults.id, { onDelete: "cascade" }),
  origin: text("origin").$type<SlackArchiveOrigin>().notNull(),
  lifecycle: text("lifecycle").$type<SlackArchiveLifecycle>().notNull().default("pending"),
  requestId: text("request_id"),
  fromDay: date("from_day").notNull(),
  throughDay: date("through_day").notNull(),
  archiveDays: integer("archive_days").notNull(),
  generation: integer("generation").notNull(),
  config: jsonb("config").$type<Record<string, unknown>>().notNull(),
  connectedAt: timestamp("connected_at", { withTimezone: true }),
  catalogDiscovered: timestamp("catalog_discovered", { withTimezone: true }),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  ...timestampColumns(),
}, (table) => [
  uniqueIndex("slack_archive_request_unique").on(table.connectionId, table.requestId),
  uniqueIndex("slack_archive_one_unfinished").on(table.connectionId).where(sql`${table.lifecycle} in ('pending', 'running', 'interrupted')`),
  index("slack_archive_operation_vault_idx").on(table.vaultId, table.connectionId),
  check("slack_archive_operation_interval", sql`${table.fromDay} <= ${table.throughDay}`),
]);

/** Discovery and settlement are separate: only final guarded Manifest landing advances nextThroughDay. */
export const slackArchiveChannels = pgTable("slack_archive_channels", {
  operationId: uuid("operation_id").notNull().references(() => slackArchiveOperations.id, { onDelete: "cascade" }),
  connectionId: uuid("connection_id").notNull().references(() => connections.id, { onDelete: "cascade" }),
  vaultId: vaultIdColumn().references(() => vaults.id, { onDelete: "cascade" }),
  channelId: text("channel_id").notNull(),
  nextThroughDay: date("next_through_day"),
  attemptedThroughDay: date("attempted_through_day"),
  discoveredFromDay: date("discovered_from_day"),
  discoveredThroughDay: date("discovered_through_day"),
  settledFromDay: date("settled_from_day"),
  settledThroughDay: date("settled_through_day"),
  providerLimited: timestamp("provider_limited", { withTimezone: true }),
  ...timestampColumns(),
}, (table) => [primaryKey({ columns: [table.operationId, table.channelId] }), index("slack_archive_channel_vault_idx").on(table.vaultId, table.connectionId)]);

/** Complete scan intervals survive operations; adjacent intervals are merged by the repository. */
export const slackArchiveCoverage = pgTable("slack_archive_coverage", {
  connectionId: uuid("connection_id").notNull().references(() => connections.id, { onDelete: "cascade" }),
  vaultId: vaultIdColumn().references(() => vaults.id, { onDelete: "cascade" }),
  channelId: text("channel_id").notNull(),
  fromDay: date("from_day").notNull(),
  throughDay: date("through_day").notNull(),
  ...timestampColumns(),
}, (table) => [primaryKey({ columns: [table.connectionId, table.channelId, table.fromDay] }),
  index("slack_archive_coverage_vault_idx").on(table.vaultId, table.connectionId),
  check("slack_archive_coverage_interval", sql`${table.fromDay} <= ${table.throughDay}`),
]);

export type SlackArchiveState = typeof slackArchiveStates.$inferSelect;
export type SlackArchiveOperation = typeof slackArchiveOperations.$inferSelect;
export type SlackArchiveChannel = typeof slackArchiveChannels.$inferSelect;
export type SlackArchiveScan = typeof slackArchiveCoverage.$inferSelect;
