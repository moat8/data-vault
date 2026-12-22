-- Reverts `0028_connection_path_name_and_account_label.sql` — two columns back into one.
--
-- ## ⚠ This directory is not a migration folder and nothing runs it for you
--
-- Drizzle's migrator reads `meta/_journal.json` and opens `<folder>/<tag>.sql` for each entry; a
-- subdirectory is invisible to it, which is exactly why this file lives in one. It is **hand-run**,
-- against a database whose journal you then truncate back to `0027` yourself:
--
--   psql "$DATABASE_URL" -1 -f apps/api/drizzle/down/0028_connection_path_name_and_account_label.sql
--
-- `-1` matters: like the forward migration, this is one transaction or nothing.
--
-- The repo's standing rule is that there are no down-migrations and that a rollback is a restore
-- plus a forward fix [`platform/db/migrate.ts`]. That rule is not repealed here. This file exists
-- because 0028 is the first migration that could strand a value — one column becoming two — and the
-- claim "every value survives" is only worth something if the way back is written down and run by a
-- test rather than reasoned about. `test/integration/connection-name-columns-migration.test.ts`
-- applies it and asserts the restored `display_name` is byte-identical to the seeded one.
--
-- ## Why it is exact
--
-- `display_name = account_label ?? path_name ?? the registry's name for the type`, and every row 0028
-- touched falls into one of those three:
--
-- - a name the person typed, or a provider's name for an account → copied to `account_label`, kept;
-- - a `path_name` a Vault path reads (tl;dv, jira, notion, linear) → never nulled, kept;
-- - `Gmail` / `Google Drive` / `Google Calendar` / `Linear`, the catalog's own string that
--   `source-connect.tsx` sent, and `Slack` / `Telegram` / `PostgreSQL`, the old server-side fallback
--   to the same string → nulled in both columns, and rebuilt below from `source_type`.
--
-- The *old* label is gone and this restores the new one. That is a property of the
-- split, not a defect of this file: the new column is meant to follow reality.
--
-- ⚠ The names below are literals of what the registry said on 2026-09-18, for the same reason 0028's
-- lists are. The final `source_type` fallback catches a row of a type this map has never heard of —
-- a Source added after this file was written — so restoring the `NOT NULL` can never fail; such a
-- row gets its catalog key back rather than a name, which is visibly wrong instead of silently
-- absent.
UPDATE "connections" SET "account_label" = COALESCE(
  "account_label",
  "path_name",
  CASE "source_type"
    WHEN 'gmail' THEN 'Gmail'
    WHEN 'google_drive' THEN 'Google Drive'
    WHEN 'google_calendar' THEN 'Google Calendar'
    WHEN 'slack' THEN 'Slack'
    WHEN 'telegram' THEN 'Telegram'
    WHEN 'fathom' THEN 'Fathom'
    WHEN 'tldv' THEN 'tl;dv'
    WHEN 'postgres' THEN 'PostgreSQL'
    WHEN 'jira' THEN 'Jira'
    WHEN 'notion' THEN 'Notion'
    WHEN 'linear' THEN 'Linear'
    WHEN 'fixture-files' THEN 'Files on this computer'
    WHEN 'fixture-files-always-full' THEN 'Files on this computer (re-read in full)'
  END,
  "source_type"
);

ALTER TABLE "connections" DROP COLUMN "path_name";

ALTER TABLE "connections" RENAME COLUMN "account_label" TO "display_name";

ALTER TABLE "connections" ALTER COLUMN "display_name" SET NOT NULL;
