-- 0047_delivery_recovery_wakeups — Record bounded delivery recovery without changing membership.
ALTER TABLE "buffer_objects" ADD COLUMN "recovery_pending" boolean DEFAULT false NOT NULL;