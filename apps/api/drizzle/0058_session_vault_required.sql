-- 0058_session_vault_required — backfill legacy sessions before requiring the Vault each session shows.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL transaction_timeout = '3s';--> statement-breakpoint
UPDATE "sessions" s SET "vault_id" = oldest.id
FROM (SELECT DISTINCT ON (account_id) id, account_id FROM "vaults" ORDER BY account_id, created_at, id) oldest
WHERE s.vault_id IS NULL AND s.account_id = oldest.account_id;--> statement-breakpoint
ALTER TABLE "sessions" ALTER COLUMN "vault_id" SET NOT NULL;--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;--> statement-breakpoint
SET LOCAL transaction_timeout = DEFAULT;
