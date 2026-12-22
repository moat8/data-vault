-- 0034_slack_attachment_renderer_reset — discover files in the existing selected Slack corpus.
-- Replace the historical thread seal and file-name renderer without extending the Horizon.
-- Preserve paths, hashes, delivered bytes, memberships, selection and force_full_next_read;
-- Gmail and every other Source remain untouched.
UPDATE manifest_files SET source_version = NULL WHERE source_type = 'slack';
--> statement-breakpoint
UPDATE connections SET cursor = NULL WHERE source_type = 'slack';
