import { z } from "zod";

/**
 * **Sign-in by email — the wire**.
 *
 * `request` answers `200 {sent: true}` whether or not the address has an Account, and whether or not a
 * message actually left: the endpoint is not an oracle for who has signed up. The only other answers
 * are `429 rate_limited` (per IP) and `503 email_sign_in_unavailable` (no SMTP outside development).
 *
 * `confirm` is the one public write: it turns a token into a session and answers `200 {signed_in: true}`
 * with the session cookie set; the SPA then navigates to the dashboard, which loads the session the usual
 * way. Its failures — `400 invalid_token`, `410 link_expired`, `409 link_used` — are the error envelope
 * with those codes. One more is possible and is not the link's fault: `429 rate_limited`, when the
 * address is new and the per-IP account-creation limit
 * refuses to create the Account — the link is released, not spent, and works again once the window
 * passes.
 */
export const emailSignInRequestSchema = z.object({
  email: z.email().max(254),
  /**
   * The sign-in screen's *Don't send me tips and offers*: `true` when it was checked,
   * absent otherwise. Sealed into the link, and applied only if confirming it creates the Account.
   */
  tips_opt_out: z.boolean().optional(),
});
export type EmailSignInRequestWire = z.infer<typeof emailSignInRequestSchema>;

export const emailSignInRequestResponseSchema = z.object({
  sent: z.literal(true),
});
export type EmailSignInRequestResponseWire = z.infer<typeof emailSignInRequestResponseSchema>;

export const emailSignInConfirmSchema = z.object({
  /** Opaque to the SPA: carried from the address bar as-is, never parsed, never logged. */
  token: z.string().min(1).max(4096),
});
export type EmailSignInConfirmWire = z.infer<typeof emailSignInConfirmSchema>;

export const emailSignInConfirmResponseSchema = z.object({
  signed_in: z.literal(true),
});
export type EmailSignInConfirmResponseWire = z.infer<typeof emailSignInConfirmResponseSchema>;

/**
 * `GET /api/auth/methods` [on-prem package] — which ways in this server offers. `google` is a sign-in
 * client configured; `email` is a relay configured, or a development boot, which prints the link. A
 * customer's server may have either or both.
 */
export const signInMethodsResponseSchema = z.object({
  google: z.boolean(),
  email: z.boolean(),
  billing_enabled: z.boolean().optional(),
  source_code_url: z.string().nullable().optional(),
});
export type SignInMethodsWire = z.infer<typeof signInMethodsResponseSchema>;
