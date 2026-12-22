import { accountPlanSchema } from "./billing.js";
import { z } from "zod";
import { isoTimestamp } from "./dashboard-primitives.js";

/** `GET /api/dashboard/account` — the Settings screen's account line. */
export const dashboardAccountResponseSchema = z.object({
  /**
   * Google's `email` claim — a display value Google lets a person change, never the identity (that
   * is `google_sub`, which is on no wire). Not `z.email()`: the value is Google's, the screen only
   * prints it, and a formatting opinion here would blank the Settings screen over a valid address.
   */
  email: z.string().min(1),
  /** When the Account was created — `accounts.created_at`, the honest answer to "since when". */
  connected_since: isoTimestamp,
  /**
   * When the person objected to product analytics, or `null` while they have not. The Settings screen's *Usage analytics* switch is off exactly when this is set.
   */
  analytics_objected_at: isoTimestamp.nullable(),
  plan_choice_completed_at: isoTimestamp.nullable(),
});

export type DashboardAccountResponseWire = z.infer<typeof dashboardAccountResponseSchema>;

/**
 * `PUT /api/dashboard/account/analytics` — `true` objects to product analytics, `false` withdraws
 * the objection. Saying `true` again keeps the first time.
 */
export const setAnalyticsObjectionRequestSchema = z.object({ objected: z.boolean() });

export type SetAnalyticsObjectionRequestWire = z.infer<typeof setAnalyticsObjectionRequestSchema>;

/** The answer: the stored value, as `GET /api/dashboard/account` would now show it. */
export const setAnalyticsObjectionResponseSchema = z.object({
  analytics_objected_at: isoTimestamp.nullable(),
});

/** One explicit Free choice; no client-supplied Account, plan, amount or completion time. */
export const completePlanChoiceRequestSchema = z.strictObject({action: z.literal("free")});
export const completePlanChoiceResponseSchema = z.object({plan_choice_completed_at: isoTimestamp, plan: accountPlanSchema});
export type CompletePlanChoiceResponseWire = z.infer<typeof completePlanChoiceResponseSchema>;

/** One signed-in browser, on the Settings screen's sessions list. Expired sessions are not listed. */
export const dashboardSessionSchema = z.object({
  /** Interpolated into the revoke path, never rendered. */
  id: z.uuid(),
  created_at: isoTimestamp,
  /** The caller's address when the session was issued. `null` when the server could not tell. */
  ip: z.string().nullable(),
  /** The raw `User-Agent` at sign-in. The SPA turns it into *browser on OS*. */
  user_agent: z.string().nullable(),
  /** The session making this request. */
  current: z.boolean(),
});

export type DashboardSessionWire = z.infer<typeof dashboardSessionSchema>;

/** `GET /api/dashboard/sessions` — newest first. */
export const dashboardSessionsResponseSchema = z.object({
  sessions: z.array(dashboardSessionSchema),
});

export type DashboardSessionsResponseWire = z.infer<typeof dashboardSessionsResponseSchema>;

/** `POST /api/dashboard/sessions/:sessionId/revoke`. */
export const revokeSessionResponseSchema = z.object({ revoked: z.literal(true) });
