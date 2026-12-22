-- 0036_converter_content_type_reset — retry Converter format refusals after Default support.
-- Successful output bytes are unchanged. Reset only the affected refusal rows and their owners;
-- Gmail also needs its history admission reset to revisit a quiet thread.
-- Preserve paths, hashes, Buffer rows, memberships, selection and force_full_next_read.
WITH refused_files AS (
    SELECT id, connection_id
    FROM manifest_files
    WHERE source_type IN ('google_drive', 'gmail', 'slack')
      AND unretrievable_code = 'refused_by_source'
      AND unretrievable_reason = 'converter: unsupported_content'
), reset_cursors AS (
    UPDATE connections SET cursor = NULL
    WHERE source_type = 'gmail'
      AND id IN (SELECT connection_id FROM refused_files)
), affected_files AS (
    SELECT id FROM refused_files
    UNION
    SELECT parent_file_id FROM manifest_file_memberships
    WHERE child_file_id IN (SELECT id FROM refused_files)
)
UPDATE manifest_files SET source_version = NULL
WHERE id IN (SELECT id FROM affected_files);
