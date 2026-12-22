-- 0061_operation_permission_evidence — attachment-bound capability facts, null is unknown.
SET LOCAL lock_timeout = '1s';
--> statement-breakpoint
SET LOCAL transaction_timeout = '3s';
--> statement-breakpoint
ALTER TABLE "connections" ADD COLUMN "operation_capabilities" jsonb;
--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;
--> statement-breakpoint
SET LOCAL transaction_timeout = DEFAULT;
