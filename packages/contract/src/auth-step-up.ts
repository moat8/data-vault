import { z } from "zod";

/**
 * **Confirming it is you by email, and where the Google window lands**.
 *
 * Both halves are authenticated writes — the session that asks is the session that is confirmed —
 * so neither is one.4's public writes, and neither takes an address: the link goes to
 * the Account's own.
 *
 * `request` answers `200` with the address it wrote to, shortened (`e…@example.com`) — enough to
 * say where to look, and nothing a signed-in person does not already know. It also sets an HttpOnly
 * cookie that binds the link to the browser that asked. `429 rate_limited` when
 * asked too often, `503 email_sign_in_unavailable` when the server cannot send mail.
 *
 * `confirm` answers `200 {confirmed: true}` and moves the session's recent-authentication clock. Its
 * refusals are the sign-in link's — `400 invalid_token`, `410 link_expired`, `409 link_used` — plus
 * `403 step_up_other_session` for a link opened in another browser — or in a browser that shares the
 * session but not that cookie — which leaves the link unspent.
 */
export const stepUpEmailRequestResponseSchema = z.object({
  sent: z.literal(true),
  /** The Account's address with the local part shortened to its first character. */
  to: z.string().min(1),
});
export type StepUpEmailRequestResponseWire = z.infer<typeof stepUpEmailRequestResponseSchema>;

export const stepUpEmailConfirmSchema = z.object({
  /** Opaque to the SPA, as the sign-in link's is: carried from the address bar, never parsed. */
  token: z.string().min(1).max(4096),
});
export type StepUpEmailConfirmWire = z.infer<typeof stepUpEmailConfirmSchema>;

export const stepUpEmailConfirmResponseSchema = z.object({
  confirmed: z.literal(true),
});
export type StepUpEmailConfirmResponseWire = z.infer<typeof stepUpEmailConfirmResponseSchema>;

/**
 * Why the Google window landed without confirming anything — a closed set, like `signInReasonSchema`,
 * and never a word of Google's own. `other_account` is a Google account that is not this Account's:
 * the window changes nothing then — no new session, no new Account. `signed_out` is a browser that no
 * longer holds the session the window was opened for.
 */
export const stepUpWindowReasonSchema = z.enum([
  "google_cancelled",
  "google_failed",
  "rate_limited",
  "other_account",
  "signed_out",
]);
export type StepUpWindowReason = z.infer<typeof stepUpWindowReasonSchema>;
