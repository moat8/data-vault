-- 0052_loops_payment_announced — When Loops was told about a payment; grandfather existing payments.
ALTER TABLE "billing_transactions" ADD COLUMN "loops_announced_at" timestamp with time zone;
--> statement-breakpoint
UPDATE "billing_transactions" SET "loops_announced_at" = CURRENT_TIMESTAMP WHERE "outcome" = 'paid' AND "loops_announced_at" IS NULL;
