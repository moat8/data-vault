-- 0040_slack_archive_progress — durable Slack archive policy, operations and completed intervals.
CREATE TABLE "slack_archive_channels" (
	"operation_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"vault_id" uuid NOT NULL,
	"channel_id" text NOT NULL,
	"next_through_day" date,
	"attempted_through_day" date,
	"discovered_from_day" date,
	"discovered_through_day" date,
	"settled_from_day" date,
	"settled_through_day" date,
	"provider_limited" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_archive_channels_operation_id_channel_id_pk" PRIMARY KEY("operation_id","channel_id")
);
--> statement-breakpoint
CREATE TABLE "slack_archive_coverage" (
	"connection_id" uuid NOT NULL,
	"vault_id" uuid NOT NULL,
	"channel_id" text NOT NULL,
	"from_day" date NOT NULL,
	"through_day" date NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_archive_coverage_connection_id_channel_id_from_day_pk" PRIMARY KEY("connection_id","channel_id","from_day"),
	CONSTRAINT "slack_archive_coverage_interval" CHECK ("slack_archive_coverage"."from_day" <= "slack_archive_coverage"."through_day")
);
--> statement-breakpoint
CREATE TABLE "slack_archive_operations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"connection_id" uuid NOT NULL,
	"vault_id" uuid NOT NULL,
	"origin" text NOT NULL,
	"lifecycle" text DEFAULT 'pending' NOT NULL,
	"request_id" text,
	"from_day" date NOT NULL,
	"through_day" date NOT NULL,
	"archive_days" integer NOT NULL,
	"generation" integer NOT NULL,
	"config" jsonb NOT NULL,
	"connected_at" timestamp with time zone,
	"catalog_discovered" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_archive_operation_interval" CHECK ("slack_archive_operations"."from_day" <= "slack_archive_operations"."through_day")
);
--> statement-breakpoint
CREATE TABLE "slack_archive_states" (
	"connection_id" uuid PRIMARY KEY NOT NULL,
	"vault_id" uuid NOT NULL,
	"archive_days" integer NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"last_manual_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_archive_depth" CHECK ("slack_archive_states"."archive_days" >= 30),
	CONSTRAINT "slack_archive_generation" CHECK ("slack_archive_states"."generation" > 0)
);
--> statement-breakpoint
ALTER TABLE "slack_archive_channels" ADD CONSTRAINT "slack_archive_channels_operation_id_slack_archive_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "slack_archive_operations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_archive_channels" ADD CONSTRAINT "slack_archive_channels_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_archive_channels" ADD CONSTRAINT "slack_archive_channels_vault_id_vaults_id_fk" FOREIGN KEY ("vault_id") REFERENCES "vaults"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_archive_coverage" ADD CONSTRAINT "slack_archive_coverage_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_archive_coverage" ADD CONSTRAINT "slack_archive_coverage_vault_id_vaults_id_fk" FOREIGN KEY ("vault_id") REFERENCES "vaults"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_archive_operations" ADD CONSTRAINT "slack_archive_operations_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_archive_operations" ADD CONSTRAINT "slack_archive_operations_vault_id_vaults_id_fk" FOREIGN KEY ("vault_id") REFERENCES "vaults"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_archive_states" ADD CONSTRAINT "slack_archive_states_connection_id_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_archive_states" ADD CONSTRAINT "slack_archive_states_vault_id_vaults_id_fk" FOREIGN KEY ("vault_id") REFERENCES "vaults"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "slack_archive_channel_vault_idx" ON "slack_archive_channels" USING btree ("vault_id","connection_id");--> statement-breakpoint
CREATE INDEX "slack_archive_coverage_vault_idx" ON "slack_archive_coverage" USING btree ("vault_id","connection_id");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_archive_request_unique" ON "slack_archive_operations" USING btree ("connection_id","request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "slack_archive_one_unfinished" ON "slack_archive_operations" USING btree ("connection_id") WHERE "slack_archive_operations"."lifecycle" in ('pending', 'running', 'interrupted');--> statement-breakpoint
CREATE INDEX "slack_archive_operation_vault_idx" ON "slack_archive_operations" USING btree ("vault_id","connection_id");
