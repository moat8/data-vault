-- 0048_plan_choice_completed — Remember Account plan choice and grandfather existing Accounts.
ALTER TABLE "accounts" ADD COLUMN "plan_choice_completed_at" timestamp with time zone;
--> statement-breakpoint
UPDATE "accounts" SET "plan_choice_completed_at" = CURRENT_TIMESTAMP WHERE "plan_choice_completed_at" IS NULL;
