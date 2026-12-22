import { jsonb, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { timestampColumns } from "../../platform/db/columns.js";
import { accounts } from "../identity/accounts.table.js";

/** Last confirmed choice, retained until verified Pro resets the tariff-pause cycle. */
export const quotaSelections = pgTable("connection_quota_selections", {
  accountId: uuid("account_id").primaryKey().references(() => accounts.id, {onDelete: "cascade"}),
  fingerprint: text("fingerprint").notNull(),
  appliedFingerprint: text("applied_fingerprint").notNull(),
  selectedIds: jsonb("selected_ids").notNull().$type<string[]>(),
  ...timestampColumns(),
});
