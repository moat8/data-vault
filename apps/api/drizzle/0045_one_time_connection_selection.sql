-- 0045_one_time_connection_selection — durable same-choice retry, no existing data rewrite.
CREATE TABLE "connection_quota_selections" (
	"account_id" uuid PRIMARY KEY NOT NULL,
	"fingerprint" text NOT NULL,
	"applied_fingerprint" text NOT NULL,
	"selected_ids" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "connection_quota_selections" ADD CONSTRAINT "connection_quota_selections_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE cascade ON UPDATE no action;
