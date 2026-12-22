import { index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { bytea, idColumn, timestampColumns, vaultIdColumn } from "../../platform/db/columns.js";
import { connections } from "./connections.table.js";

/** Recoverable provider writes. Connecting attempts count zero; this never reserves plan capacity. */
export const pushRegistrations = pgTable("push_registration_attempts", {
  id: idColumn(),
  vaultId: vaultIdColumn(),
  // Unknown registration/cleanup authority must survive until definitively settled.
  connectionId: uuid("connection_id").notNull().references(() => connections.id, {onDelete: "restrict"}),
  sourceType: text("source_type").notNull(),
  providerAccountId: text("provider_account_id").notNull(),
  purpose: text("purpose").notNull().$type<"connect" | "repair" | "revive">(),
  expectedState: text("expected_state").notNull(),
  expectedConnectedAt: timestamp("expected_connected_at", {withTimezone: true}),
  candidateSecretSha256: text("candidate_secret_sha256").notNull(),
  payloadEncrypted: bytea("payload_encrypted").notNull(),
  phase: text("phase").notNull().$type<"registering" | "cleanup">(),
  retryAt: timestamp("retry_at", {withTimezone: true}).notNull(),
  ...timestampColumns(),
}, (table) => [
  uniqueIndex("push_registration_provider_key").on(table.sourceType, table.providerAccountId),
  uniqueIndex("push_registration_connection_key").on(table.connectionId),
  uniqueIndex("push_registration_secret_key").on(table.candidateSecretSha256),
  index("push_registration_retry_idx").on(table.retryAt),
]);

export type PushRegistrationRow = typeof pushRegistrations.$inferSelect;
