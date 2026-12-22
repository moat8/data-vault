-- 0038_connection_instruction_catalog — sealed normalized guide metadata and its revision.
-- Nullable on existing Connections; ordinary reads backfill under the attachment-episode lock.
ALTER TABLE "connections" ADD COLUMN "instruction_catalog_sealed" "bytea";--> statement-breakpoint
ALTER TABLE "connections" ADD COLUMN "instruction_catalog_revision" text;
