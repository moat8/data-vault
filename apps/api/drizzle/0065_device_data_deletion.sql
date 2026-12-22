SET LOCAL lock_timeout = '1s';
--> statement-breakpoint
SET LOCAL transaction_timeout = '3s';
--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "data_deletion_supported" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "data_deletion_requested_at" timestamp with time zone;
--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;
--> statement-breakpoint
SET LOCAL transaction_timeout = DEFAULT;
