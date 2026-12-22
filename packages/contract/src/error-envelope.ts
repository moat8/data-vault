import { z } from "zod";

/**
 * `{ error, message, details }`.
 *
 *  It lived in
 * `apps/api/src/platform/http/error-envelope.ts` until now for one stated reason: no client
 * branched on a code, so the union had no second reader and the ticket that created it was
 * forbidden from touching this package. Both halves of that reason are now spent — the dashboard
 * SPA is a second reader that branches on `error` and never renders `message`,
 * so the union *is* its vocabulary of failures. This file is the definition; `apps/api` imports it.
 *
 * **This is the whole contract of a failure.** `message` is human-facing and carries no internals,
 * which makes it much weaker than "useful to this person". Anything a sentence needs to
 * interpolate is a *declared* key of `details` (below), never a substring of `message`.
 *
 * Adding a member is a wire change.
 */
export const apiErrorCodeSchema = z.enum([
  "source_operations_unavailable",
  "idempotency_key_reused",
  "provider_permissions_missing",
  "provider_permissions_unknown",
  "connection_needs_reconnect",
  "connection_blocked",
  "provider_unavailable",
  "provider_sync_token_expired",
  "unsupported_media_type",
  "validation_failed",
  "unauthorized",
  "device_cleanup_required",
  "device_cleanup_unsupported",
  "forbidden",
  "not_found",
  "method_not_allowed",
  // A `413` from a body parser, which answered `internal_error` until it had a code.
  "payload_too_large",
  "request_failed",
  "internal_error",
  // The `426` version floor. It is a member of the union rather than
  // a bare status because the client branches on it — `426` alone is what a proxy might also answer,
  // and the desktop turns *this code* into its blocking update prompt.
  "client_too_old",
  // The Delivery Buffer has no bytes for a file the Manifest lists.
  // A `503` with `Retry-After`, and deliberately **not** `410 content_purged`: `410 Gone` means
  // permanently removed, so a client is right to stop asking — the content is absent, not gone, and
  // the prototype conflated the two into one status a client branched on (`cli/moat8.js:814`).
  "content_unavailable",
  // Over 100 MiB. Its own code because the file is *listed* — a Device must be
  // able to tell "we will never deliver this" from "not right now", and from "we never saw it".
  "file_too_large",
  // `409` from `POST /api/dashboard/vault/ssh-key/regenerate` while the
  // Vault still holds its old key: two slots, no queue. The SPA's answer is *retire the old key first*,
  // which is a sentence of its own — not a Connection refusal, because the key is the Vault's.
  "previous_key_exists",
  // *Confirm it is you* — the step-up refusal. The status stays
  // `403` and `details.step_up_path` is unchanged; what changes is that the SPA can tell this apart
  // from a plain refusal by reading one field. It was `forbidden` until the dashboard existed, which
  // left "your session is too old to do this" and "you may not do this at all" sharing a code and
  // separable only by sniffing `details` for a key — a client branching on the *presence* of an
  // optional field is a contract nobody wrote down. It is the step-up flow's own signal.
  "step_up_required",
  // A `429` with `Retry-After`, and `details.retry_after_seconds` beside it.
  // Its own member rather than a bare status for the reason `client_too_old` is one: `429` is what
  // any proxy, CDN or WAF in front of this server may also answer, and the client's sentence for it
  // — *wait, then try the same Setup code again* — is only true when **this** server sent it. It is
  // also the one refusal on the enrollment path that is neither the code's fault nor permanent, so a
  // client that could not tell it from `unauthorized` would tell somebody to go and mint a new code
  // for no reason.
  "rate_limited",
  // Sign-in by email. All three `confirm` codes need a
  // token in hand, so none of them tells a stranger whether an address has an Account.
  "invalid_token",
  "link_expired",
  "link_used",
  "email_sign_in_unavailable",
  // A step-up link opened in a browser other than the one that asked
  // for it. The link is bound to that browser's session, so it is not spent — opened where it was
  // asked for, it still works.
  "step_up_other_session",
  "platform_access_required",
  "billing_source_occupied",
  "billing_checkout_pending",
  "billing_operation_unresolved",
  "billing_identity_conflict",
  "billing_provider_unavailable",
  "billing_checkout_refused",
  "connection_limit_reached",
  "connection_selection_stale",
  "connection_tariff_paused",
  // A `409` from the guard, before any handler: the tab named a
  // Vault other than its Session's, or wrote without naming one once the Account owns two. The SPA
  // reads the session again and shows the Session's Vault rather than a sentence.
  "vault_switched",
  // One authorization per Account and application, pinned to the Vault it was given
  // in: approving the same application from another Vault is a `409`.
  "application_connected_elsewhere",
  // The Vault routes: a name with nothing left after trimming or
  // over 64 characters (`400`), a name this Account already uses in any case (`409`), a Vault that is
  // not this Account's (`404`), a create past `VAULT_LIMIT` (`409`), a delete of Main — the
  // oldest Vault, the one every sign-in opens (`409`) — and a delete of a Vault still finishing
  // something: a Source connecting, a file arriving, a push registration unsettled (`409`, retry).
  "invalid_vault_name",
  "vault_name_taken",
  "vault_not_found",
  "vault_limit_reached",
  "vault_is_main",
  "vault_busy",
  "device_scope_unsupported",
]);

export type ApiErrorCode = z.infer<typeof apiErrorCodeSchema>;

export const errorEnvelopeSchema = z.object({
  error: apiErrorCodeSchema,
  // Human-facing, never internals — no exception text, no SQL, no file paths.
  message: z.string(),
  // Anything extra lives here, never as a sibling of `error`.
  details: z.record(z.string(), z.unknown()).optional(),
});

export type ErrorEnvelope = z.infer<typeof errorEnvelopeSchema>;

/**
 * The `details` of a `step_up_required` refusal.
 *
 * The SPA sends the browser
 * there. Loose rather than strict — the guard also sends `reauthenticated_within_ms`, which the SPA
 * has no sentence for today and which must not become a parse failure the day it does.
 *
 * The path is served rather than hardcoded in the SPA so that the one route that performs a step-up
 * is named in one place [`step-up.operations.ts`'s `STEP_UP_PATH`]. It is deliberately *not* a
 * `return_to`.
 */
export const stepUpRequiredDetailsSchema = z.looseObject({
  step_up_path: z.string().min(1),
  /**
   * The two doors that confirm without leaving the page. Optional
   * because a server from before them sends neither, and then the SPA falls back to the full-page
   * redirect above — which still works, just without keeping the form.
   */
  window_path: z.string().min(1).optional(),
  email_path: z.string().min(1).optional(),
  /** Whether this Account has a Google identity: without one, Google is not offered at all. */
  google_linked: z.boolean().optional(),
  /** How this session was signed in: that door is offered first. */
  sign_in_method: z.enum(["google", "email"]).nullable().optional(),
});

export type StepUpRequiredDetails = z.infer<typeof stepUpRequiredDetailsSchema>;

/**
 * The `details` of a `rate_limited` refusal.
 *
 * Declared for the reason `stepUpRequiredDetailsSchema` is: a sentence may interpolate only from
 * *declared* keys, and "try again in 40 seconds" is the whole difference
 * between a refusal a person can act on and one they can only stare at. It repeats the `Retry-After`
 * header rather than replacing it — the header is what a transport honours automatically, this is
 * what a human-facing sentence can read without parsing headers.
 *
 * Loose, so a later field is not a parse failure. Seconds and not milliseconds, because that is
 * what the header beside it carries and two units for one fact is how they drift apart.
 */
export const rateLimitedDetailsSchema = z.looseObject({
  retry_after_seconds: z.number().int().positive(),
});

export type RateLimitedDetails = z.infer<typeof rateLimitedDetailsSchema>;

/**
 * The `details` of a `409` refusing a **horizon narrowing**.
 *
 * ⚠⚠ **The one refusal in this system whose sentence the client renders verbatim**, and the key is
 * declared here so that it can. `ApiFailure` does not even carry it. and has the SPA author a sentence per code. That
 * rule is right everywhere else and wrong here: this warning is about **files that will be deleted
 * and cannot be brought back**, the route is what enforces the deletion, and *"one author, and it is
 * the route"* is the whole property the gate was kept for. A second author is a second wording, and
 * the wording is what the confirmation actually protects.
 *
 * So the sentence travels as a declared key rather than as `message`, which keeps both rules intact:
 * `details` is never rendered raw, and what a screen renders came through a schema.
 *
 * Loose, so a later field is not a parse failure.
 */
export const horizonNarrowingDetailsSchema = z.looseObject({
  narrowing_warning: z.string().min(1),
});

export type HorizonNarrowingDetails = z.infer<typeof horizonNarrowingDetailsSchema>;

/**
 * The `details` of a `409 token_missing_scopes`.
 *
 * ⚠ **The second refusal whose text the client renders**, and it is the same exception as
 * `horizonNarrowingDetailsSchema`'s, bought by the same argument read the other way round: the SPA
 * **cannot** author this half of the sentence. The names of the missing permissions belong to the
 * provider, and a route — or a screen — that knew them would be the runtime learning what one
 * provider is. So the Source names them and the screen renders the list beneath its own
 * sentence, which stays the SPA's.
 *
 * It is one string and not an array: what is missing is the Source's own way of saying so, and a
 * structured list would be a shape every Source then has to fit.
 *
 * Loose, so a later field is not a parse failure.
 */
export const missingGrantsDetailsSchema = z.looseObject({
  missing: z.string().min(1),
});

export type MissingGrantsDetails = z.infer<typeof missingGrantsDetailsSchema>;

/**
 * The `details` of a `409 webhook_in_use_requires_confirmation`.
 *
 * ⚠ **The third refusal whose sentence the client renders verbatim**, bought by
 * `horizonNarrowingDetailsSchema`'s argument: connecting takes every delivery away from another
 * service, the route is what enforces the confirmation, and so the route is the one author of the
 * warning. The screen draws it with *Connect anyway*, which re-sends the same request with
 * `confirm_webhook_takeover`.
 *
 * `webhook_host` is the other service's **host alone** — its path may be somebody's secret, so it
 * reaches no answer — or `null` when its address could not be parsed. The warning already says it;
 * the host travels on its own for a screen that wants to show it apart from the sentence.
 *
 * Loose, so a later field is not a parse failure.
 */
export const webhookTakeoverDetailsSchema = z.looseObject({
  webhook_host: z.string().nullable(),
  takeover_warning: z.string().min(1),
});

export type WebhookTakeoverDetails = z.infer<typeof webhookTakeoverDetailsSchema>;
