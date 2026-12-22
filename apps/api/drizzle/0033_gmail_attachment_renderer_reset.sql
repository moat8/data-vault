-- 0033_gmail_attachment_renderer_reset — discover files in the existing Gmail corpus.
-- A quiet Gmail cursor suppresses the census, so reset both comparison and admission.
-- Preserve paths, hashes, delivered bytes, memberships, selection and force_full_next_read;
-- other Sources are intentionally untouched.
UPDATE manifest_files SET source_version = NULL WHERE source_type = 'gmail';
--> statement-breakpoint
UPDATE connections SET cursor = NULL WHERE source_type = 'gmail';
