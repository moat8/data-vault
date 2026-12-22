SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL transaction_timeout = '3s';--> statement-breakpoint
ALTER TABLE "connections" ADD COLUMN "converter_ocr_revision" text;--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;--> statement-breakpoint
SET LOCAL transaction_timeout = DEFAULT;
