import {
  FAN_OUT_QUEUE,
  PREPARE_QUEUE,
  REFRESH_EXPERIMENTAL_QUEUE,
  REFRESH_LONG_QUEUE,
  REFRESH_QUEUE,
} from "../queue/queue-names.js";

/**
 * The label allowlists: what `MetricsService` accepts for `kind` and `task`, and what the series
 * budget in `test/metrics-service.test.ts` is computed from.
 *
 * Literal copies rather than imports of `modules/vault/refresh-jobs.ts` and
 * `modules/housekeeping/housekeeping.jobs.ts`, because `platform/` does not import `modules/`
 * [`queue.module.ts`, `principal.ts`]. The same test asserts the copies equal their originals, so
 * a fifth chore or a third kind cannot drift past this file without a red build.
 */
export const REFRESH_KINDS = ["vault-refresh", "connection-read", "preparation"] as const;

export const HOUSEKEEPING_TASKS = [
  "expired-source-operation-attempts",
  "expired-provider-state",
  "pending-push-registrations",
  "buffer-retention-sweep",
  "expired-sessions",
  "expired-setup-codes",
  "expired-oauth-states",
  "expired-email-sign-in-tokens",
  "expired-deliveries",
  "expired-held-messages",
  "loops-payment-announcements",
  "loops-lifecycle-emails",
] as const;

/**
 * The five queues `RefreshConsumer` consumes  — an import rather than
 * a literal copy, unlike the two lists above: `queue-names.ts` is `platform/`, same as this file, so
 * there is no layering rule to copy around. `housekeeping` is a sixth BullMQ queue but a different
 * consumer's, with its own metrics already; queue depth and wait are scoped to these five.
 */
export const REFRESH_QUEUES = [
  FAN_OUT_QUEUE,
  REFRESH_QUEUE,
  REFRESH_LONG_QUEUE,
  REFRESH_EXPERIMENTAL_QUEUE,
  PREPARE_QUEUE,
] as const;
