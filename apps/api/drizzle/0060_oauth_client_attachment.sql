-- 0060_oauth_client_attachment — record the issuing OAuth client without guessing legacy grant identity.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL transaction_timeout = '3s';--> statement-breakpoint
ALTER TABLE "credentials" ADD COLUMN "oauth_client_id" text;
--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;--> statement-breakpoint
SET LOCAL transaction_timeout = DEFAULT;
