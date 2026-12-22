-- 0041_free_default_without_trial — retire Platform trial without changing independent Account data.
DROP TABLE "platform_trials";--> statement-breakpoint
DROP TABLE "billing_activation";--> statement-breakpoint
ALTER TABLE "connections" ADD COLUMN "tariff_paused" boolean DEFAULT false NOT NULL;
