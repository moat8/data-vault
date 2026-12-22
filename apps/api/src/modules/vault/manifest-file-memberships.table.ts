import { sql } from "drizzle-orm";
import { check, index, pgTable, primaryKey, uuid } from "drizzle-orm/pg-core";
import { manifestFiles } from "./manifest-files.table.js";

/** Ownership between existing Manifest files; file retirement remains explicit reconciliation. */
export const manifestFileMemberships = pgTable(
  "manifest_file_memberships",
  {
    parentFileId: uuid("parent_file_id").notNull().references(() => manifestFiles.id, { onDelete: "cascade" }),
    childFileId: uuid("child_file_id").notNull().references(() => manifestFiles.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.parentFileId, table.childFileId] }),
    check("manifest_file_memberships_distinct_files", sql`${table.parentFileId} <> ${table.childFileId}`),
    index("manifest_file_memberships_child_idx").on(table.childFileId),
  ],
);
