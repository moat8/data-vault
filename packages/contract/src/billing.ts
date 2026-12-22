import { z } from "zod";

const timestamp = z.iso.datetime();
export const billingIntervalSchema = z.enum(["monthly", "yearly"]);
export const accountPlanSchema = z.object({
  plan: z.enum(["free", "pro"]),
  connection_limit: z.int().positive().nullable(),
  connection_usage: z.int().nonnegative(),
  over_limit: z.boolean(),
  effective_until: timestamp.nullable(),
  next_change_at: timestamp.nullable(),
  server_time: timestamp,
});
export type AccountPlanWire = z.infer<typeof accountPlanSchema>;
export const billingLocationSchema = z.strictObject({
  country_code: z.string().regex(/^[A-Z]{2}$/),
  postal_code: z.string().trim().min(1).max(200).optional(),
});
export const billingPricesRequestSchema = z.strictObject({
  intervals: z.array(billingIntervalSchema).min(1).max(2).refine(values => new Set(values).size === values.length),
  location: billingLocationSchema.optional(),
});
export const billingPricesResponseSchema = z.object({
  environment: z.enum(["sandbox", "live"]),
  currency: z.string().regex(/^[A-Z]{3}$/),
  location: z.object({country_code: z.string().regex(/^[A-Z]{2}$/), postal_code: z.string().nullable()}).nullable(),
  offers: z.array(z.object({
    interval: billingIntervalSchema,
    offer_id: z.string().regex(/^[a-f0-9]{64}$/),
    price_id: z.string(), product_id: z.string(),
    subtotal: z.string().regex(/^\d+$/), formatted_subtotal: z.string(),
  })),
});
export type BillingLocationWire = z.infer<typeof billingLocationSchema>;
export type BillingPricesResponseWire = z.infer<typeof billingPricesResponseSchema>;
export const billingCheckoutRequestSchema = z.strictObject({
  interval: billingIntervalSchema,
  location: billingLocationSchema.optional(),
});
export const billingCheckoutResponseSchema = z.discriminatedUnion("state", [
  z.object({
    attempt_id: z.uuid(),
    state: z.literal("ready"),
    offer: billingPricesResponseSchema.optional(),
    transaction_id: z.string(),
    environment: z.enum(["sandbox", "live"]),
    client_token: z.string(),
  }),
  z.object({
    attempt_id: z.uuid(),
    state: z.literal("pending"),
    retry_after_seconds: z.literal(5),
  }),
]);
export const billingCheckoutCancelRequestSchema = z.strictObject({
  attempt_id: z.uuid(),
});
export const billingCheckoutCancelResponseSchema = z.union([
  z.object({ state: z.literal("canceled") }),
  z.object({ state: z.literal("pending"), retry_after_seconds: z.literal(5) }),
]);
export const billingEmptyRequestSchema = z.strictObject({});
export const billingPortalRequestSchema = z.union([
  billingEmptyRequestSchema,
  z.strictObject({ cancel_subscription_id: z.uuid() }),
]);
export const billingPortalResponseSchema = z.object({ url: z.url() });
export const billingPublicConfigResponseSchema = z.object({
  billing_enabled: z.boolean().optional(),
  enabled: z.boolean(),
  environment: z.enum(["sandbox", "live"]).nullable(),
  client_token: z.string().nullable(),
});
export const billingSummaryResponseSchema = z.object({
  enforcement_enabled: z.boolean(),
  purchase_checking: z.boolean().optional(),
  plan: accountPlanSchema,
  subscriptions: z.array(z.discriminatedUnion("source", [
    z.object({
      id: z.uuid(), plan: z.literal("pro"), source: z.literal("manual"),
      created_at: timestamp, starts_at: timestamp, expires_at: timestamp.nullable(), indefinite: z.boolean(),
      manual: z.object({ revoked_at: timestamp.nullable() }),
    }),
    z.object({
      id: z.uuid(), plan: z.literal("pro"), source: z.literal("paddle"),
      created_at: timestamp, starts_at: timestamp, expires_at: timestamp.nullable(), indefinite: z.literal(false),
      interval: billingIntervalSchema, status: z.string(),
      trial_end: timestamp.nullable().optional(),
      eligible_period_end: timestamp.nullable(), grace_deadline: timestamp.nullable(),
      scheduled_action: z.enum(["cancel", "pause"]).nullable(), scheduled_effective_at: timestamp.nullable(),
      unresolved: z.boolean(),
    }),
  ])),
  checkout: z.object({
    state: z.enum([
      "none",
      "pending",
      "ready",
      "confirming",
      "unresolved",
      "canceled",
    ]),
    attempt_id: z.uuid().nullable(),
    interval: billingIntervalSchema.nullable(),
    transaction_id: z.string().nullable(),
    reference: z.string().nullable(),
  }),
  permitted_intervals: z.array(billingIntervalSchema),
  transactions: z.array(z.object({
    id: z.uuid(), source: z.literal("paddle"), subscription_id: z.uuid().nullable(),
    interval: billingIntervalSchema.nullable(),
    invoice_available: z.boolean(),
    created_at: timestamp, updated_at: timestamp, collected_at: timestamp.nullable(),
    currency: z.string().regex(/^[A-Z]{3}$/),
    purchase_amount: z.string().regex(/^\d+$/).nullable(),
    payable_amount: z.string().regex(/^\d+$/).nullable(),
    collected_amount: z.string().regex(/^\d+$/).nullable(),
    outcome: z.enum(["pending", "failed", "paid", "canceled", "checking"]),
  })),
});
export type BillingSummaryWire = z.infer<typeof billingSummaryResponseSchema>;
export type BillingCheckoutResponseWire = z.infer<
  typeof billingCheckoutResponseSchema
>;
export type BillingPublicConfigWire = z.infer<
  typeof billingPublicConfigResponseSchema
>;
