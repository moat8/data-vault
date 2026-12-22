-- 0054_application_devices — preserve existing Standard enrollment and bind Application origins to their Vault.
CREATE UNIQUE INDEX "application_authorizations_id_vault" ON "application_authorizations" USING btree ("id","vault_id");--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "kind" text DEFAULT 'standard' NOT NULL;--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "application_authorization_id" uuid;--> statement-breakpoint
ALTER TABLE "setup_codes" ADD COLUMN "kind" text DEFAULT 'standard' NOT NULL;--> statement-breakpoint
ALTER TABLE "setup_codes" ADD COLUMN "application_authorization_id" uuid;--> statement-breakpoint
ALTER TABLE "devices" ADD CONSTRAINT "devices_application_origin_vault_fk" FOREIGN KEY ("application_authorization_id","vault_id") REFERENCES "application_authorizations"("id","vault_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "setup_codes" ADD CONSTRAINT "setup_codes_application_origin_vault_fk" FOREIGN KEY ("application_authorization_id","vault_id") REFERENCES "application_authorizations"("id","vault_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "devices_application_origin" ON "devices" USING btree ("application_authorization_id");--> statement-breakpoint
CREATE INDEX "setup_codes_application_origin" ON "setup_codes" USING btree ("application_authorization_id");--> statement-breakpoint
ALTER TABLE "devices" ADD CONSTRAINT "devices_application_origin" CHECK (("devices"."kind" = 'standard' and "devices"."application_authorization_id" is null) or ("devices"."kind" = 'application' and "devices"."application_authorization_id" is not null and "devices"."sources" = '"all"'::jsonb and "devices"."file_filters" is null));--> statement-breakpoint
ALTER TABLE "setup_codes" ADD CONSTRAINT "setup_codes_application_origin" CHECK (("setup_codes"."kind" = 'standard' and "setup_codes"."application_authorization_id" is null) or ("setup_codes"."kind" = 'application' and "setup_codes"."application_authorization_id" is not null and "setup_codes"."sources" = '"all"'::jsonb and "setup_codes"."file_filters" is null));