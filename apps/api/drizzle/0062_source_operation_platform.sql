-- 0062_source_operation_platform — metadata-only write attempts and immutable owner upgrade snapshots.
SET LOCAL lock_timeout = '1s';--> statement-breakpoint
SET LOCAL transaction_timeout = '3s';--> statement-breakpoint
CREATE TABLE "source_operation_attempts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"vault_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"application_id" uuid NOT NULL,
	"authorization_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"source_type" text NOT NULL,
	"operation_id" text NOT NULL,
	"contract_version" integer NOT NULL,
	"credential_id" uuid NOT NULL,
	"attachment_at" timestamp with time zone NOT NULL,
	"hmac_key_id" text NOT NULL,
	"key_hmac" text NOT NULL,
	"input_hmac" text NOT NULL,
	"owner" uuid NOT NULL,
	"state" text NOT NULL,
	"outcome" text,
	"reason_code" text,
	"deadline" timestamp with time zone NOT NULL,
	"dedupe_expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "oauth_states" ADD COLUMN "attachment_snapshot" jsonb;--> statement-breakpoint
ALTER TABLE "oauth_states" ADD COLUMN "operation_upgrade" jsonb;--> statement-breakpoint
ALTER TABLE "source_operation_attempts" ADD CONSTRAINT "source_operation_attempts_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_operation_attempts" ADD CONSTRAINT "source_operation_attempts_application_id_platform_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "platform_applications"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_operation_attempts" ADD CONSTRAINT "source_operation_attempts_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_operation_attempts" ADD CONSTRAINT "source_operation_attempts_authorization_id_vault_id_application_authorizations_id_vault_id_fk" FOREIGN KEY ("authorization_id","vault_id") REFERENCES "application_authorizations"("id","vault_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "source_operation_attempts_key" ON "source_operation_attempts" USING btree ("authorization_id","connection_id","operation_id","key_hmac");--> statement-breakpoint
CREATE INDEX "source_operation_attempts_expiry" ON "source_operation_attempts" USING btree ("dedupe_expires_at");--> statement-breakpoint
CREATE INDEX "source_operation_attempts_hmac_key" ON "source_operation_attempts" USING btree ("hmac_key_id");
--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;--> statement-breakpoint
SET LOCAL transaction_timeout = DEFAULT;
