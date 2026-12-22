-- 0028_connection_path_name_and_account_label — `connections.display_name` stops doing two
-- incompatible jobs.
--
-- One column was both the card's title *and* the readable half of a Vault path segment for tl;dv and
-- the three vendored Sources (`<name>__<account id>`). A title wants to follow reality; a path
-- segment must never move. So:
--
--   display_name  NOT NULL   →   path_name      NULL   -- renamed in place, values untouched
--                                account_label  NULL   -- new
--
-- Hand-written rather than `drizzle-kit generate`d: a diff cannot infer a rename or a backfill, and the interactive resolver would have offered drop-and-create, which is the one
-- shape that loses every value. The snapshot in `meta/0028_snapshot.json` was written to match, and
-- `drizzle-kit generate` reports nothing to do against it.
--
-- ## ⚠ The order of the four data statements is the whole safety of this migration
--
-- The copy precedes both nulls, and all six statements are inside one transaction — drizzle's
-- migrator wraps every pending file in a single `session.transaction` [`pg-core/dialect.cjs`]. If
-- the copy ran second, a row whose name the first null removed would hold a value in neither column
-- and it would be gone. Nothing here is recoverable from anywhere else: the only copy of a person's
-- typed Connection name is the row.
--
-- 1. **Rename, in place.** Not `ADD COLUMN` + `UPDATE` + `DROP COLUMN`: a rename never rewrites the
--    heap, and — the part that matters — it cannot leave a row behind. The four Sources whose Vault
--    paths read this value are `tldv`, `jira`, `notion` and `linear`, and a folder that moved would
--    re-download every file every Device holds for that Connection.
-- 2. **Drop the `NOT NULL`**, because step 5 nulls it for every Source that never put it in a path.
-- 3. **`account_label`, nullable**: `null` is "there is genuinely nothing to say", which is the true
--    answer for a Connection still `connecting`.
-- 4. **Copy, for every row.** After this statement every value exists twice; nothing after it can
--    lose one.
-- 5. **Null the labels that are our word and not the person's.** ⚠ Only seven `source_type`s, and
--    the list is here *because* of what it leaves out: these are exactly the Sources whose connect
--    form never asked for a name, so a row holding `Gmail` can only be the catalog's own string,
--    copied in by `source-connect.tsx`, and a row holding `Slack`, `Telegram` or `PostgreSQL` can
--    only be the old `?? plugin.display.name` fallback of the paste and database routes. Notion's and
--    Jira's forms *did* ask, so a Notion Connection a person deliberately called `Notion` keeps that
--    name — a comparison cannot tell their word from ours, and where it cannot, the person's word
--    wins.
-- 6. **Null the path names no path reads.** The only statement here that touches a value a path
--    could read, and it touches exactly the Sources whose paths do not read it.
--
-- ⚠ **`linear` appears in step 5 and not in step 6, deliberately.** Its `path_name` keeps the string
-- `Linear` because `linear/Linear__<viewer id>/…` is already on disk, and the alternative is moving
-- every Linear file on every Device. Its `account_label` is nulled like the other six, so the card
-- says `Linear` over the viewer's real name from the next reconnect on, while the folder stays where
-- it is. The two diverge, and that is the trade this migration takes.
--
-- ## The lists are literals, and that is the point
--
-- Both `source_type` lists and all seven type names are written out here rather than read from the
-- plugin registry. A migration that changes meaning when somebody renames a plugin is not a
-- migration — it is a query that happens to have run once. These values are what the registry said
-- on 2026-09-18, and they are now history.
--
-- ## Reverting
--
-- `down/0028_connection_path_name_and_account_label.sql`, hand-run. It is **exact** for the database
-- this migration is applied to: every value dropped here is either sitting in the other column or
-- derivable from `source_type`. It stops being exact once a reconnect has rewritten an
-- `account_label` — at that point the *old* label is gone and the revert restores the new one. This
-- repo otherwise has no down-migrations and wants none [`platform/db/migrate.ts`: rollback is a
-- restore plus a forward fix]; this file's revert exists because one column is becoming two and the
-- split is the only migration here that could strand a value, so it is written and tested rather
-- than assumed.
ALTER TABLE "connections" RENAME COLUMN "display_name" TO "path_name";--> statement-breakpoint
ALTER TABLE "connections" ALTER COLUMN "path_name" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "connections" ADD COLUMN "account_label" text;--> statement-breakpoint
UPDATE "connections" SET "account_label" = "path_name";--> statement-breakpoint
UPDATE "connections" SET "account_label" = NULL
WHERE ("source_type", "path_name") IN (
  ('gmail', 'Gmail'),
  ('google_drive', 'Google Drive'),
  ('google_calendar', 'Google Calendar'),
  ('linear', 'Linear'),
  ('slack', 'Slack'),
  ('telegram', 'Telegram'),
  ('postgres', 'PostgreSQL')
);--> statement-breakpoint
UPDATE "connections" SET "path_name" = NULL
WHERE "source_type" NOT IN ('tldv', 'jira', 'notion', 'linear');
