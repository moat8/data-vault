import { foreignKey, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { idColumn, timestampColumns } from "../../platform/db/columns.js";
import { accounts } from "../identity/accounts.table.js";
import { connections } from "../connections/connections.table.js";
import { applicationAuthorizations, platformApplications } from "./platform.table.js";

export type MutationOutcome = "succeeded" | "rejected" | "conflict" | "partial" | "unknown";
export type OutcomeReason = "provider_rejected" | "provider_conflict" | "operation_partial" | "operation_outcome_unknown" | "operation_admission_rejected";
export const sourceOperationAttempts = pgTable("source_operation_attempts", {
  id: idColumn(), vaultId: uuid("vault_id").notNull(),
  accountId: uuid("account_id").notNull().references(() => accounts.id, {onDelete: "cascade"}),
  applicationId: uuid("application_id").notNull().references(() => platformApplications.id, {onDelete: "cascade"}),
  authorizationId: uuid("authorization_id").notNull(), connectionId: uuid("connection_id").notNull(),
  sourceType: text("source_type").notNull(), operationId: text("operation_id").notNull(),
  contractVersion: integer("contract_version").notNull(),
  credentialId: uuid("credential_id").notNull(), attachmentAt: timestamp("attachment_at", {withTimezone: true}).notNull(),
  hmacKeyId: text("hmac_key_id").notNull(), keyHmac: text("key_hmac").notNull(), inputHmac: text("input_hmac").notNull(),
  owner: uuid("owner").notNull(), state: text("state").$type<"reserved" | "dispatching" | "completed">().notNull(),
  outcome: text("outcome").$type<MutationOutcome>(),
  reasonCode: text("reason_code").$type<OutcomeReason>(),
  deadline: timestamp("deadline", {withTimezone: true}).notNull(),
  dedupeExpiresAt: timestamp("dedupe_expires_at", {withTimezone: true}).notNull(),
  ...timestampColumns(),
}, t => [
  uniqueIndex("source_operation_attempts_key").on(t.authorizationId, t.connectionId, t.operationId, t.keyHmac),
  index("source_operation_attempts_expiry").on(t.dedupeExpiresAt),
  index("source_operation_attempts_hmac_key").on(t.hmacKeyId),
  foreignKey({columns: [t.connectionId], foreignColumns: [connections.id]}).onDelete("cascade"),
  foreignKey({columns: [t.authorizationId, t.vaultId], foreignColumns: [applicationAuthorizations.id, applicationAuthorizations.vaultId]}).onDelete("cascade"),
]);
export type OperationAttempt = typeof sourceOperationAttempts.$inferSelect;
