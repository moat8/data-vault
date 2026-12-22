-- 0042_common_account_subscriptions — preserve manual UUIDs and map Paddle facts to owned common UUIDs.
-- Ordinary dev update: stop incompatible workers first; no provider effects or unrelated data changes.
ALTER TABLE "billing_manual_grants" RENAME TO "account_subscriptions";
--> statement-breakpoint
ALTER TABLE "account_subscriptions" DROP CONSTRAINT "billing_grant_deadline";
--> statement-breakpoint
ALTER TABLE "account_subscriptions" RENAME CONSTRAINT "billing_manual_grants_account_id_accounts_id_fk" TO "account_subscriptions_account_id_accounts_id_fk";
--> statement-breakpoint
ALTER TABLE "account_subscriptions" ADD COLUMN "plan" text DEFAULT 'pro' NOT NULL;
--> statement-breakpoint
ALTER TABLE "account_subscriptions" ADD COLUMN "source" text DEFAULT 'manual' NOT NULL;
--> statement-breakpoint
ALTER TABLE "account_subscriptions" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;
--> statement-breakpoint
ALTER TABLE "account_subscriptions" ADD COLUMN "last_operation_id" uuid;
--> statement-breakpoint
UPDATE account_subscriptions s SET
  created_at = coalesce((SELECT o.created_at FROM billing_operations o WHERE o.id = s.operation_id), s.starts_at),
  last_operation_id = coalesce((SELECT o.id FROM billing_operations o WHERE o.account_id=s.account_id AND o.result->>'grant_id'=s.id::text AND o.action in ('grant','extend','indefinite','revoke') AND o.phase in ('succeeded','noop') ORDER BY o.updated_at DESC, o.id DESC LIMIT 1), s.operation_id);
--> statement-breakpoint
ALTER TABLE "billing_subscriptions" ADD COLUMN "common_subscription_id" uuid;
--> statement-breakpoint
ALTER TABLE "billing_subscriptions" ADD COLUMN "source" text DEFAULT 'paddle' NOT NULL;
--> statement-breakpoint
UPDATE billing_subscriptions SET common_subscription_id = gen_random_uuid();
--> statement-breakpoint
INSERT INTO account_subscriptions (id, account_id, plan, source, created_at, starts_at, expires_at, indefinite, operation_id, last_operation_id)
SELECT s.common_subscription_id, s.account_id, 'pro', 'paddle', coalesce(o.created_at, s.provider_updated_at),
       coalesce(s.period_start, s.provider_updated_at), s.period_end, false, c.operation_id, c.operation_id
FROM billing_subscriptions s JOIN billing_customers c ON c.account_id = s.account_id AND c.environment = s.environment AND c.customer_id = s.customer_id
LEFT JOIN billing_operations o ON o.id = c.operation_id;
--> statement-breakpoint
-- Validate complete, owned one-to-one mappings before enforcing/using the new projection.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM billing_subscriptions p LEFT JOIN account_subscriptions s ON s.id=p.common_subscription_id AND s.account_id=p.account_id AND s.source='paddle' WHERE s.id IS NULL) THEN
    RAISE EXCEPTION 'Paddle common subscription mapping is incomplete or not owned';
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "billing_subscriptions" ALTER COLUMN "common_subscription_id" SET NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "account_subscription_owner_source_key" ON "account_subscriptions" ("id","account_id","source");
--> statement-breakpoint
CREATE UNIQUE INDEX "billing_subscription_common_key" ON "billing_subscriptions" ("common_subscription_id");
--> statement-breakpoint
ALTER TABLE "billing_subscriptions" ADD CONSTRAINT "billing_subscription_owned_common_fk" FOREIGN KEY ("common_subscription_id","account_id","source") REFERENCES "account_subscriptions"("id","account_id","source") ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE "account_subscriptions" ADD CONSTRAINT "account_subscription_plan" CHECK ("plan" = 'pro');
--> statement-breakpoint
ALTER TABLE "account_subscriptions" ADD CONSTRAINT "account_subscription_source" CHECK ("source" in ('manual', 'paddle'));
--> statement-breakpoint
ALTER TABLE "account_subscriptions" ADD CONSTRAINT "account_subscription_term" CHECK ("source" = 'paddle' or (("indefinite" and "expires_at" is null) or (not "indefinite" and "expires_at" > "starts_at")));
--> statement-breakpoint
ALTER TABLE "account_subscriptions" ADD CONSTRAINT "account_subscription_paddle_term" CHECK ("source" = 'manual' or (not "indefinite" and "revoked_at" is null));
--> statement-breakpoint
ALTER TABLE "billing_subscriptions" ADD CONSTRAINT "billing_subscription_source" CHECK ("source" = 'paddle');
