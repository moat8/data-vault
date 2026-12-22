-- 0037_text_attachment_backfill — discover old TXT/MD attachments in Gmail's selected corpus.
-- Gmail previously excluded these files without child rows; revisit threads to discover them.
-- Keep successful child versions so existing documents are reused, and preserve all delivered data.
UPDATE manifest_files SET source_version = NULL
WHERE source_type = 'gmail' AND kind = 'email_thread';
--> statement-breakpoint
UPDATE connections SET cursor = NULL WHERE source_type = 'gmail';
