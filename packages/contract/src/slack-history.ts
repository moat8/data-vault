import { z } from "zod";
import { isoTimestamp } from "./dashboard-primitives.js";

export const archiveStatusSchema = z.object({
  available: z.boolean(),
  state: z.enum(["idle", "queued", "reading", "paused", "completed"]),
  kind: z.enum(["import", "reread"]).nullable(),
  operation_id: z.uuid().nullable(),
  accepted_at: isoTimestamp.nullable(),
  next_manual_at: isoTimestamp.nullable(),
  waiting_for_device: z.boolean(),
  disabled_reason: z.enum(["unfinished", "cooldown", "inactive", "platform_access"]).nullable(),
});
export type ArchiveStatusWire = z.infer<typeof archiveStatusSchema>;
export const rereadHistoryRequestSchema = z.strictObject({ request_id: z.uuid().optional() }).default({});
export const rereadHistoryResponseSchema = z.object({ archive_status: archiveStatusSchema });
export type RereadHistoryResponseWire = z.infer<typeof rereadHistoryResponseSchema>;
export const rereadHistoryRefusalDetailsSchema = z.object({
  reason: z.enum(["history_unavailable", "history_inactive", "history_unfinished", "history_cooldown"]),
  next_manual_at: isoTimestamp.optional(),
});
export type RereadHistoryRefusalReason = z.infer<typeof rereadHistoryRefusalDetailsSchema>["reason"];
