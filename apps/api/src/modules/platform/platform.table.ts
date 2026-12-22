import { sql } from "drizzle-orm";
import { pgTable, text, timestamp, uuid, jsonb, primaryKey, uniqueIndex, index } from "drizzle-orm/pg-core";
import { bytea, idColumn, timestampColumns } from "../../platform/db/columns.js";
import { accounts } from "../identity/accounts.table.js";
import { vaults } from "../identity/vaults.table.js";

export const platformApplications = pgTable("platform_applications", {
  id: idColumn(), name: text("name").notNull(), secretHash: text("secret_hash").notNull(),
  callbacks: jsonb("callbacks").$type<string[]>().notNull().default([]),
  disabledAt: timestamp("disabled_at", {withTimezone: true}), ...timestampColumns(),
});
export const applicationAuthorizations = pgTable("application_authorizations", {
  id: idColumn(),
  accountId: uuid("account_id").notNull().references(() => accounts.id, {onDelete: "cascade"}),
  vaultId: uuid("vault_id").notNull().references(() => vaults.id, {onDelete: "cascade"}),
  applicationId: uuid("application_id").notNull().references(() => platformApplications.id),
  scopes: jsonb("scopes").$type<string[]>().notNull(),
  revokedAt: timestamp("revoked_at", {withTimezone: true}), ...timestampColumns(),
}, (t) => [uniqueIndex("application_authorizations_id_vault").on(t.id, t.vaultId), index("application_authorizations_application").on(t.applicationId), uniqueIndex("application_authorizations_active").on(t.accountId, t.applicationId).where(sql`${t.revokedAt} is null`)]);
export const oauthProviderState = pgTable("oauth_provider_state", {
  model: text("model").notNull(), idHash: text("id_hash").notNull(),
  payloadEncrypted: bytea("payload_encrypted").notNull(),
  expiresAt: timestamp("expires_at", {withTimezone: true}).notNull(),
  consumedAt: timestamp("consumed_at", {withTimezone: true}),
  uidHash: text("uid_hash"), grantHash: text("grant_hash"),
  accountId: uuid("account_id").references(() => accounts.id, {onDelete: "cascade"}),
  vaultId: uuid("vault_id").references(() => vaults.id, {onDelete: "cascade"}),
  applicationId: uuid("application_id").references(() => platformApplications.id),
  authorizationId: uuid("authorization_id").references(() => applicationAuthorizations.id, {onDelete: "cascade"}),
  ...timestampColumns(),
}, (t) => [primaryKey({columns: [t.model, t.idHash]}), index("oauth_provider_state_expiry").on(t.expiresAt), index("oauth_provider_state_uid").on(t.uidHash), index("oauth_provider_state_grant").on(t.grantHash), index("oauth_provider_state_application").on(t.applicationId), index("oauth_provider_state_account").on(t.accountId), index("oauth_provider_state_authorization").on(t.authorizationId)]);
