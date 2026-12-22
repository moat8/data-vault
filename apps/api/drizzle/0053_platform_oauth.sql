-- 0053_platform_oauth — confidential application registry, owner authorizations and encrypted OAuth state.
CREATE TABLE "application_authorizations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"vault_id" uuid NOT NULL,
	"application_id" uuid NOT NULL,
	"scopes" jsonb NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oauth_provider_state" (
	"model" text NOT NULL,
	"id_hash" text NOT NULL,
	"payload_encrypted" "bytea" NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"uid_hash" text,
	"grant_hash" text,
	"account_id" uuid,
	"application_id" uuid,
	"authorization_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "oauth_provider_state_model_id_hash_pk" PRIMARY KEY("model","id_hash")
);
--> statement-breakpoint
CREATE TABLE "platform_applications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"secret_hash" text NOT NULL,
	"callbacks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"disabled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "application_authorizations" ADD CONSTRAINT "application_authorizations_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "application_authorizations" ADD CONSTRAINT "application_authorizations_vault_id_vaults_id_fk" FOREIGN KEY ("vault_id") REFERENCES "vaults"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "application_authorizations" ADD CONSTRAINT "application_authorizations_application_id_platform_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "platform_applications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_provider_state" ADD CONSTRAINT "oauth_provider_state_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_provider_state" ADD CONSTRAINT "oauth_provider_state_application_id_platform_applications_id_fk" FOREIGN KEY ("application_id") REFERENCES "platform_applications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_provider_state" ADD CONSTRAINT "oauth_provider_state_authorization_id_application_authorizations_id_fk" FOREIGN KEY ("authorization_id") REFERENCES "application_authorizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "application_authorizations_application" ON "application_authorizations" USING btree ("application_id");--> statement-breakpoint
CREATE UNIQUE INDEX "application_authorizations_active" ON "application_authorizations" USING btree ("account_id","application_id") WHERE "application_authorizations"."revoked_at" is null;--> statement-breakpoint
CREATE INDEX "oauth_provider_state_expiry" ON "oauth_provider_state" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "oauth_provider_state_uid" ON "oauth_provider_state" USING btree ("uid_hash");--> statement-breakpoint
CREATE INDEX "oauth_provider_state_grant" ON "oauth_provider_state" USING btree ("grant_hash");--> statement-breakpoint
CREATE INDEX "oauth_provider_state_application" ON "oauth_provider_state" USING btree ("application_id");--> statement-breakpoint
CREATE INDEX "oauth_provider_state_account" ON "oauth_provider_state" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "oauth_provider_state_authorization" ON "oauth_provider_state" USING btree ("authorization_id");
