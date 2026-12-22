-- Existing Devices retain scope/token/revocation; zero starts the addressed revision.
SET LOCAL lock_timeout = '1s';
--> statement-breakpoint
SET LOCAL transaction_timeout = '3s';
--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "scope_revision" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "devices" ADD CONSTRAINT "devices_scope_revision_nonnegative" CHECK ("devices"."scope_revision" >= 0);
--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;
--> statement-breakpoint
SET LOCAL transaction_timeout = DEFAULT;
