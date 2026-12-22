-- 0044_common_billing_transactions — preserve original money and verification before retiring payment/adjustment projections.
-- Ordinary dev update; unknown historical outcomes remain checking until fresh complete provider verification.
CREATE TABLE "billing_transactions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"source" text DEFAULT 'paddle' NOT NULL,
	"subscription_id" uuid,
	"currency" text NOT NULL,
	"purchase_amount" bigint,
	"payable_amount" bigint,
	"collected_amount" bigint,
	"outcome" text DEFAULT 'checking' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"collected_at" timestamp with time zone,
	CONSTRAINT "billing_transaction_source" CHECK ("billing_transactions"."source" = 'paddle'),
	CONSTRAINT "billing_transaction_outcome" CHECK ("billing_transactions"."outcome" in ('pending','failed','paid','canceled','checking')),
	CONSTRAINT "billing_transaction_amounts" CHECK ("billing_transactions"."purchase_amount" >= 0 and "billing_transactions"."payable_amount" >= 0 and "billing_transactions"."collected_amount" >= 0)
);
--> statement-breakpoint
ALTER TABLE billing_payments RENAME TO billing_paddle_transactions;
--> statement-breakpoint
ALTER TABLE billing_paddle_transactions RENAME CONSTRAINT billing_payments_account_id_accounts_id_fk TO billing_paddle_transactions_account_id_accounts_id_fk;
--> statement-breakpoint
ALTER INDEX billing_payment_external_key RENAME TO billing_paddle_transaction_external_key;
--> statement-breakpoint
ALTER TABLE billing_paddle_transactions ADD COLUMN common_transaction_id uuid;
--> statement-breakpoint
ALTER TABLE billing_paddle_transactions ADD COLUMN source text DEFAULT 'paddle' NOT NULL;
--> statement-breakpoint
ALTER TABLE billing_paddle_transactions ADD COLUMN provider_status text DEFAULT 'unknown' NOT NULL;
--> statement-breakpoint
ALTER TABLE billing_paddle_transactions ADD COLUMN provider_created_at timestamp with time zone;
--> statement-breakpoint
ALTER TABLE billing_paddle_transactions ADD COLUMN verification jsonb;
--> statement-breakpoint
ALTER TABLE billing_checkouts ADD COLUMN common_transaction_id uuid;
--> statement-breakpoint
ALTER TABLE billing_checkouts ADD COLUMN source text DEFAULT 'paddle' NOT NULL;
--> statement-breakpoint
UPDATE billing_paddle_transactions SET common_transaction_id=gen_random_uuid() WHERE common_transaction_id IS NULL;
--> statement-breakpoint
UPDATE billing_paddle_transactions p SET verification=jsonb_build_object(
  'transaction_currency',p.currency,
  'complete_at', (SELECT b.reconciled_at FROM billing_accounts b WHERE b.account_id=p.account_id),
  'adjustments', coalesce((SELECT jsonb_agg(jsonb_build_object(
    'id',a.id,'updated_at',a.provider_updated_at,'action',a.action,'status',a.status,'currency',a.currency,
    'item_id',a.item_id,'amount',a.amount::text,'tax',a.tax::text,'unresolved',a.unresolved) ORDER BY a.id)
    FROM billing_adjustments a WHERE a.environment=p.environment AND a.transaction_id=p.id AND a.account_id=p.account_id),'[]'::jsonb));
--> statement-breakpoint
INSERT INTO billing_transactions (id,account_id,source,subscription_id,currency,purchase_amount,payable_amount,collected_amount,outcome,created_at,updated_at)
SELECT p.common_transaction_id,p.account_id,'paddle',s.common_subscription_id,p.currency,p.consideration,p.payable,p.captured,'checking',
       coalesce(c.created_at,p.provider_updated_at),p.provider_updated_at
FROM billing_paddle_transactions p
LEFT JOIN billing_subscriptions s ON s.environment=p.environment AND s.id=p.subscription_id AND s.account_id=p.account_id
LEFT JOIN billing_checkouts c ON c.environment=p.environment AND c.transaction_id=p.id AND c.account_id=p.account_id;
--> statement-breakpoint
UPDATE billing_checkouts c SET common_transaction_id=coalesce((SELECT p.common_transaction_id FROM billing_paddle_transactions p WHERE p.environment=c.environment AND p.id=c.transaction_id AND p.account_id=c.account_id),gen_random_uuid()) WHERE common_transaction_id IS NULL;
--> statement-breakpoint
INSERT INTO billing_transactions (id,account_id,source,currency,outcome,created_at,updated_at)
SELECT c.common_transaction_id,c.account_id,'paddle',c.currency,CASE WHEN c.state='canceled' THEN 'canceled' ELSE 'checking' END,c.created_at,c.updated_at
FROM billing_checkouts c WHERE NOT EXISTS (SELECT 1 FROM billing_transactions t WHERE t.id=c.common_transaction_id);
--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM billing_paddle_transactions p LEFT JOIN billing_transactions t ON t.id=p.common_transaction_id AND t.account_id=p.account_id AND t.source='paddle'
    WHERE t.id IS NULL OR t.currency<>p.currency OR t.purchase_amount<>p.consideration OR t.payable_amount<>p.payable OR t.collected_amount<>p.captured) THEN
    RAISE EXCEPTION 'Transaction mapping or original monetary facts changed';
  END IF;
  IF EXISTS (SELECT 1 FROM billing_adjustments a WHERE NOT EXISTS (
    SELECT 1 FROM billing_paddle_transactions p, jsonb_array_elements(p.verification->'adjustments') e
    WHERE p.environment=a.environment AND p.id=a.transaction_id AND p.account_id=a.account_id AND e->>'id'=a.id
      AND (e->>'updated_at')::timestamptz=a.provider_updated_at AND e->>'amount'=a.amount::text AND e->>'tax'=a.tax::text
      AND e->>'action'=a.action AND e->>'status'=a.status AND e->>'currency'=a.currency
      AND (e->>'item_id') IS NOT DISTINCT FROM a.item_id AND (e->>'unresolved')::boolean=a.unresolved)) THEN
    RAISE EXCEPTION 'Prior financial verification evidence has no complete owned mapping';
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE billing_paddle_transactions ALTER COLUMN common_transaction_id SET NOT NULL;
--> statement-breakpoint
ALTER TABLE billing_paddle_transactions ALTER COLUMN verification SET NOT NULL;
--> statement-breakpoint
ALTER TABLE billing_checkouts ALTER COLUMN common_transaction_id SET NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX billing_transaction_owner_source_key ON billing_transactions (id,account_id,source);
--> statement-breakpoint
CREATE UNIQUE INDEX billing_paddle_transaction_common_key ON billing_paddle_transactions (common_transaction_id);
--> statement-breakpoint
ALTER TABLE billing_transactions ADD CONSTRAINT billing_transactions_account_id_accounts_id_fk FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE billing_transactions ADD CONSTRAINT billing_transaction_owned_subscription_fk FOREIGN KEY (subscription_id,account_id,source) REFERENCES account_subscriptions(id,account_id,source);
--> statement-breakpoint
ALTER TABLE billing_paddle_transactions ADD CONSTRAINT billing_paddle_transaction_owned_common_fk FOREIGN KEY (common_transaction_id,account_id,source) REFERENCES billing_transactions(id,account_id,source) ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE billing_checkouts ADD CONSTRAINT billing_checkout_owned_transaction_fk FOREIGN KEY (common_transaction_id,account_id,source) REFERENCES billing_transactions(id,account_id,source) ON DELETE cascade;
--> statement-breakpoint
ALTER TABLE billing_checkouts ADD CONSTRAINT billing_checkout_source CHECK (source='paddle');
--> statement-breakpoint
ALTER TABLE billing_paddle_transactions ADD CONSTRAINT billing_paddle_transaction_source CHECK (source='paddle');
--> statement-breakpoint
ALTER TABLE billing_paddle_transactions DROP COLUMN currency, DROP COLUMN consideration, DROP COLUMN payable, DROP COLUMN captured;
--> statement-breakpoint
DROP TABLE billing_adjustments;
