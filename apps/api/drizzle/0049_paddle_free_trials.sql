-- 0049_paddle_free_trials — separate confirmed free trial windows from paid terms.
-- Existing subscriptions retain their paid/grace facts; trial windows start unconfirmed.
ALTER TABLE "billing_transactions" DROP CONSTRAINT "billing_transaction_outcome";--> statement-breakpoint
ALTER TABLE "billing_subscriptions" ADD COLUMN "trial_start" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing_subscriptions" ADD COLUMN "trial_end" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing_subscriptions" ADD CONSTRAINT "billing_subscription_trial_window" CHECK (("billing_subscriptions"."trial_start" is null and "billing_subscriptions"."trial_end" is null) or ("billing_subscriptions"."trial_start" is not null and "billing_subscriptions"."trial_end" is not null and "billing_subscriptions"."trial_end" > "billing_subscriptions"."trial_start"));--> statement-breakpoint
ALTER TABLE "billing_transactions" ADD CONSTRAINT "billing_transaction_outcome" CHECK ("billing_transactions"."outcome" in ('pending','failed','paid','canceled','checking','trial'));
