-- 0039_billing_platform_access — Account subscriptions, trial activation and durable provider facts.
-- Existing Accounts receive trials only through the explicit activation/backfill command.
CREATE TABLE "billing_activation" (
	"id" integer PRIMARY KEY NOT NULL,
	"activated_at" timestamp with time zone NOT NULL,
	"duration_days" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_activation_singleton" CHECK ("billing_activation"."id" = 1),
	CONSTRAINT "billing_activation_duration" CHECK ("billing_activation"."duration_days" > 0)
);
--> statement-breakpoint
CREATE TABLE "platform_trials" (
	"account_id" uuid PRIMARY KEY NOT NULL,
	"issued_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"duration_days" integer NOT NULL,
	"activation_id" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "platform_trials_duration" CHECK ("platform_trials"."duration_days" > 0),
	CONSTRAINT "platform_trials_interval" CHECK ("platform_trials"."expires_at" > "platform_trials"."issued_at")
);
--> statement-breakpoint
CREATE TABLE "billing_accounts" (
	"account_id" uuid PRIMARY KEY NOT NULL,
	"generation" integer DEFAULT 0 NOT NULL,
	"deleting" boolean DEFAULT false NOT NULL,
	"reconciliation_requested" boolean DEFAULT false NOT NULL,
	"reconciled_at" timestamp with time zone,
	"reconciliation_cursor" text
);
--> statement-breakpoint
CREATE TABLE "billing_adjustments" (
	"id" text NOT NULL,
	"environment" text NOT NULL,
	"account_id" uuid NOT NULL,
	"transaction_id" text NOT NULL,
	"action" text NOT NULL,
	"status" text NOT NULL,
	"currency" text NOT NULL,
	"item_id" text,
	"amount" bigint NOT NULL,
	"tax" bigint NOT NULL,
	"provider_updated_at" timestamp with time zone NOT NULL,
	"unresolved" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "billing_audit" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"operation_id" uuid NOT NULL,
	"action" text NOT NULL,
	"actor" text NOT NULL,
	"reason" text NOT NULL,
	"result" text NOT NULL,
	"evidence" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "billing_catalog" (
	"environment" text PRIMARY KEY NOT NULL,
	"product_id" text NOT NULL,
	"monthly_price_id" text NOT NULL,
	"yearly_price_id" text NOT NULL,
	"currency" text NOT NULL,
	"validated_at" timestamp with time zone NOT NULL,
	"digest" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "billing_checkouts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"environment" text NOT NULL,
	"customer_id" text,
	"transaction_id" text,
	"interval" text NOT NULL,
	"price_id" text NOT NULL,
	"product_id" text NOT NULL,
	"currency" text NOT NULL,
	"state" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "billing_customers" (
	"account_id" uuid PRIMARY KEY NOT NULL,
	"environment" text NOT NULL,
	"customer_id" text NOT NULL,
	"operation_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "billing_inbox" (
	"event_id" text NOT NULL,
	"environment" text NOT NULL,
	"event_type" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"entity_id" text NOT NULL,
	"customer_id" text,
	"digest" text NOT NULL,
	"phase" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"retry_at" timestamp with time zone,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"conflict" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "billing_manual_grants" (
	"id" uuid PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone,
	"indefinite" boolean NOT NULL,
	"revoked_at" timestamp with time zone,
	"operation_id" uuid NOT NULL,
	CONSTRAINT "billing_grant_deadline" CHECK (("billing_manual_grants"."indefinite" and "billing_manual_grants"."expires_at" is null) or (not "billing_manual_grants"."indefinite" and "billing_manual_grants"."expires_at" > "billing_manual_grants"."starts_at"))
);
--> statement-breakpoint
CREATE TABLE "billing_operations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"account_id" uuid,
	"environment" text NOT NULL,
	"action" text NOT NULL,
	"request_hash" text NOT NULL,
	"actor" text NOT NULL,
	"reason" text NOT NULL,
	"phase" text NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"lease_until" timestamp with time zone,
	"correlation" uuid NOT NULL,
	"result" jsonb,
	"evidence" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "billing_payments" (
	"id" text NOT NULL,
	"environment" text NOT NULL,
	"account_id" uuid NOT NULL,
	"customer_id" text NOT NULL,
	"subscription_id" text,
	"origin" text NOT NULL,
	"item_id" text,
	"price_id" text,
	"currency" text NOT NULL,
	"consideration" bigint NOT NULL,
	"payable" bigint NOT NULL,
	"captured" bigint NOT NULL,
	"period_start" timestamp with time zone,
	"period_end" timestamp with time zone,
	"eligible" boolean NOT NULL,
	"unresolved" boolean NOT NULL,
	"adjustment_digest" text NOT NULL,
	"provider_updated_at" timestamp with time zone NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "billing_renewal_clocks" (
	"environment" text NOT NULL,
	"transaction_id" text NOT NULL,
	"subscription_id" text NOT NULL,
	"account_id" uuid NOT NULL,
	"boundary" timestamp with time zone NOT NULL,
	"anchor" timestamp with time zone,
	"deadline" timestamp with time zone NOT NULL,
	"evidence" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "billing_request_budget" (
	"id" uuid PRIMARY KEY NOT NULL,
	"environment" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"lease_until" timestamp with time zone NOT NULL,
	"completed" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "billing_subscriptions" (
	"id" text NOT NULL,
	"environment" text NOT NULL,
	"account_id" uuid NOT NULL,
	"customer_id" text NOT NULL,
	"originating_transaction_id" text,
	"status" text NOT NULL,
	"interval" text NOT NULL,
	"period_start" timestamp with time zone,
	"period_end" timestamp with time zone,
	"scheduled_action" text,
	"scheduled_effective_at" timestamp with time zone,
	"paid_until" timestamp with time zone,
	"grace_until" timestamp with time zone,
	"failure_anchor" timestamp with time zone,
	"confirmed_boundary" timestamp with time zone,
	"unresolved" boolean DEFAULT false NOT NULL,
	"duplicate" boolean DEFAULT false NOT NULL,
	"provider_updated_at" timestamp with time zone NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "retired_billing_identities" (
	"environment" text NOT NULL,
	"external_id" text NOT NULL,
	"operation_id" uuid NOT NULL,
	"retired_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "platform_trials" ADD CONSTRAINT "platform_trials_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_trials" ADD CONSTRAINT "platform_trials_activation_id_billing_activation_id_fk" FOREIGN KEY ("activation_id") REFERENCES "billing_activation"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_accounts" ADD CONSTRAINT "billing_accounts_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_adjustments" ADD CONSTRAINT "billing_adjustments_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_checkouts" ADD CONSTRAINT "billing_checkouts_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_customers" ADD CONSTRAINT "billing_customers_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_manual_grants" ADD CONSTRAINT "billing_manual_grants_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_operations" ADD CONSTRAINT "billing_operations_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_payments" ADD CONSTRAINT "billing_payments_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_renewal_clocks" ADD CONSTRAINT "billing_renewal_clocks_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_subscriptions" ADD CONSTRAINT "billing_subscriptions_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "billing_adjustment_external_key" ON "billing_adjustments" USING btree ("environment","id");--> statement-breakpoint
CREATE UNIQUE INDEX "billing_checkout_transaction_key" ON "billing_checkouts" USING btree ("environment","transaction_id");--> statement-breakpoint
CREATE UNIQUE INDEX "billing_checkout_unresolved_account_key" ON "billing_checkouts" USING btree ("account_id") WHERE "billing_checkouts"."state" not in ('canceled', 'completed');--> statement-breakpoint
CREATE UNIQUE INDEX "billing_customer_external_key" ON "billing_customers" USING btree ("environment","customer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "billing_inbox_event_key" ON "billing_inbox" USING btree ("environment","event_id");--> statement-breakpoint
CREATE INDEX "billing_inbox_pending" ON "billing_inbox" USING btree ("phase","retry_at");--> statement-breakpoint
CREATE INDEX "billing_operations_account_phase" ON "billing_operations" USING btree ("account_id","phase");--> statement-breakpoint
CREATE UNIQUE INDEX "billing_payment_external_key" ON "billing_payments" USING btree ("environment","id");--> statement-breakpoint
CREATE UNIQUE INDEX "billing_renewal_clock_key" ON "billing_renewal_clocks" USING btree ("environment","transaction_id");--> statement-breakpoint
CREATE UNIQUE INDEX "billing_subscription_external_key" ON "billing_subscriptions" USING btree ("environment","id");--> statement-breakpoint
CREATE UNIQUE INDEX "retired_billing_identity_key" ON "retired_billing_identities" USING btree ("environment","external_id");