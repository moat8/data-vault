-- Additive report only: existing Devices retain unknown client kind; no identity or scope backfill.
SET LOCAL lock_timeout = '1s';
--> statement-breakpoint
SET LOCAL transaction_timeout = '3s';
--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "client_kind" text;--> statement-breakpoint
ALTER TABLE "devices" ADD CONSTRAINT "devices_client_kind" CHECK ("devices"."client_kind" in ('cli', 'desktop'));
--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;
--> statement-breakpoint
SET LOCAL transaction_timeout = DEFAULT;
