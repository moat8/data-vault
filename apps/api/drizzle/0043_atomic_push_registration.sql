-- 0043_atomic_push_registration — recover uncertain push registration without holding SQL/Account locks across provider I/O.
-- New empty recovery table; no existing Account, Connection, credential, receipt or Manifest data is rewritten.
CREATE TABLE "push_registration_attempts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"vault_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"source_type" text NOT NULL,
	"provider_account_id" text NOT NULL,
	"purpose" text NOT NULL,
	"expected_state" text NOT NULL,
	"expected_connected_at" timestamp with time zone,
	"candidate_secret_sha256" text NOT NULL,
	"payload_encrypted" "bytea" NOT NULL,
	"phase" text NOT NULL,
	"retry_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "push_registration_attempts" ADD CONSTRAINT "push_registration_attempts_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "connections"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "push_registration_provider_key" ON "push_registration_attempts" USING btree ("source_type","provider_account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "push_registration_connection_key" ON "push_registration_attempts" USING btree ("connection_id");--> statement-breakpoint
CREATE UNIQUE INDEX "push_registration_secret_key" ON "push_registration_attempts" USING btree ("candidate_secret_sha256");--> statement-breakpoint
CREATE INDEX "push_registration_retry_idx" ON "push_registration_attempts" USING btree ("retry_at");
