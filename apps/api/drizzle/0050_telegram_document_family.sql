-- 0050_telegram_document_family — index new sealed document families, preserving all old messages.
-- Nullable, with no backfill: legacy documents have no downloadable handles.
ALTER TABLE "telegram_messages" ADD COLUMN "family_key" text;--> statement-breakpoint
CREATE INDEX "telegram_messages_connection_id_family_key_idx" ON "telegram_messages" USING btree ("connection_id","family_key","chat_id","message_id") WHERE not held and family_key is not null;
