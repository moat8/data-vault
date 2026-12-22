-- 0055_application_device_scope — allow Connection selection and file filters for Application Devices.
ALTER TABLE "devices" DROP CONSTRAINT "devices_application_origin";--> statement-breakpoint
ALTER TABLE "setup_codes" DROP CONSTRAINT "setup_codes_application_origin";--> statement-breakpoint
ALTER TABLE "devices" ADD CONSTRAINT "devices_application_origin" CHECK (("devices"."kind" = 'standard' and "devices"."application_authorization_id" is null) or ("devices"."kind" = 'application' and "devices"."application_authorization_id" is not null));--> statement-breakpoint
ALTER TABLE "setup_codes" ADD CONSTRAINT "setup_codes_application_origin" CHECK (("setup_codes"."kind" = 'standard' and "setup_codes"."application_authorization_id" is null) or ("setup_codes"."kind" = 'application' and "setup_codes"."application_authorization_id" is not null));
