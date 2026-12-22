-- 0051_push_parent_lookup — bounded pending-parent and occurrence-family Manifest queries.
-- Indexes only; no content, versions, cursors, memberships or ownership are changed.
CREATE INDEX "manifest_files_pending_parent_idx" ON "manifest_files" USING btree ("vault_id","connection_id","source_type","kind","source_object_id") WHERE "manifest_files"."source_version" is null;--> statement-breakpoint
CREATE INDEX "manifest_files_object_prefix_idx" ON "manifest_files" USING btree ("vault_id","connection_id","source_type","source_object_id" text_pattern_ops);
