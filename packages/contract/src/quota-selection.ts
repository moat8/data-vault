import { z } from "zod";
import { accountPlanSchema } from "./billing.js";

export const quotaSelectionRequestSchema = z.strictObject({
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  selected_ids: z.array(z.uuid()).refine((ids) => new Set(ids).size === ids.length, "Connection IDs must be unique"),
});
export const quotaSelectionResponseSchema = z.object({
  state: z.enum(["required", "confirmed", "not_needed"]),
  plan: accountPlanSchema,
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  selectable_ids: z.array(z.uuid()),
  selected_ids: z.array(z.uuid()),
  connections: z.array(z.object({id: z.uuid(), vault_id: z.uuid(), vault_name: z.string(), source_type: z.string(), account_label: z.string().nullable()})),
});
export type QuotaSelectionRequest = z.infer<typeof quotaSelectionRequestSchema>;
export type QuotaSelectionResponse = z.infer<typeof quotaSelectionResponseSchema>;

export const connectionTariffPausedDetailsSchema = z.strictObject({
  plan: z.enum(["free", "pro"]), connection_limit: z.int().positive().nullable(), connection_usage: z.int().nonnegative(),
  connections_path: z.literal("/app/"), billing_path: z.literal("/app/billing"),
});
export const connectionSelectionStaleDetailsSchema = connectionTariffPausedDetailsSchema.extend({selection_path: z.literal("/app/sources/select")});
