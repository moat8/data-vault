/**
 * **Cron's list, exhaustively — "housekeeping" is not a specification**.
 *
 * Twelve chores, and one more entry that is deliberately **nothing**:
 *
 * 1. **The Delivery Buffer's retention sweep**. It deletes storage before rows, so the table stays a superset of the bucket.
 * 2. **Expired `sessions`** — the 14-day absolute expiry already denies on read, so this reclaims
 *    rows rather than enforcing anything.
 * 3. **Expired `setup_codes`** — same: redemption already refuses an expired code.
 * 4. **Expired `oauth_states`**  — and this one is **not** merely reclaiming rows. The
 *    burn already refuses an expired `state`, so the table would be safe if it grew forever; what
 *    this chore is *for* is the other half — **an abandoned flow leaves a Connection behind**, and
 *    only a sweep can repair it, because the user who abandoned it is by definition not coming back.
 *    See `unscoped/abandoned-flows.repository.ts` for which repair, and why *a flow moves a
 *    Connection's state only when the move is reversible*.
 * 5. **Expired `email_sign_in_tokens`**  — reclaiming, like the two
 *    above it. A row is the statement *"this magic link was spent"*, and it refuses a replay only
 *    while the link could still be opened; past the token's own `exp` the seal check answers
 *    `410 link_expired` from the payload before this table is reached
 *    [`email-sign-in-token.ts`], so the row refuses nothing from that moment on.
 * 6. **Expired `deliveries`**  — a Device's delivery confirmation older than the window every
 *    board reads answers no question anybody asks. Reclaiming, like 2, 3 and 5.
 * 7. **Expired held Telegram messages**  — what a
 *    group sent while it had no verdict, kept sealed and unrendered for three days so a verdict can
 *    still release it, and then deleted unread. **Not a reclaim: a promise.** Otherwise only a
 *    verdict ends the wait, and a group may never get one; no read can do it either (no pulse, no
 *    read).  See
 *    `connections/held-messages-sweep.service.ts`.
 *
 * 8. **Pending push registrations**  — resumes uncertain registration/cleanup
 *    through the existing durable operation, retaining owner consent and provider uncertainty.
 * 9. **Payment announcements to Loops**
 *    — sends the Pro-active notice once per Account, at its first trial or payment. Not a reclaim: a delivery
 *    that must not run inside the billing transaction it reports. See
 *    `billing/payment-announcements.service.ts`.
 * 10. **Expired Platform provider state**  — reclaiming expired opaque
 *    credentials and consumed-token evidence after their own expiry already denies them.
 * 11. **Lifecycle emails to Loops**  — the setup reminders (a Source ten minutes after
 *    signup; a Device an hour after the first connector was added) and the plan emails (the Free
 *    limit; updates stopped, and its one reminder), each sent once and recorded in
 *    `account_email_notices`. Not a reclaim: a delivery, deciding whom to mail and when from
 *    Accounts, Connections, Devices and the plan at once, one sweep at a time across replicas under a
 *    session advisory try-lock. See `housekeeping/lifecycle-emails.service.ts`.
 *
 * 12. **Expired Source operation attempts** — bounded metadata-only30day retention, without provider calls.
 *
 * And an entry that is deliberately **nothing**: **nothing for warmth.** Cold is `last_pulse_at`
 * compared on read [`warmth.ts`]; a job that flipped a flag would be a second source of truth for a
 * comparison, and it would be wrong for as long as the job was behind.
 *
 * The list is **data, and it is here rather than spread across `@Cron` decorators**, so "what does
 * cron run?" is answered by one array a test can assert over — which is the only way "exactly twelve,
 * and nothing for warmth" can be a property rather than a promise. Another chore is a decision:
 * it goes through a ticket, as the fourth to the seventh did
 * [`test/integration/refresh-and-cron.test.ts`].
 */

export const BUFFER_RETENTION_SWEEP = "buffer-retention-sweep";
export const EXPIRED_PROVIDER_STATE = "expired-provider-state";
export const EXPIRED_SOURCE_OPERATION_ATTEMPTS = "expired-source-operation-attempts";
export const EXPIRED_SESSIONS = "expired-sessions";
export const EXPIRED_SETUP_CODES = "expired-setup-codes";
export const EXPIRED_OAUTH_STATES = "expired-oauth-states";
export const EXPIRED_EMAIL_SIGN_IN_TOKENS = "expired-email-sign-in-tokens";
export const EXPIRED_DELIVERIES = "expired-deliveries";
export const EXPIRED_HELD_MESSAGES = "expired-held-messages";
export const PENDING_PUSH_REGISTRATIONS = "pending-push-registrations";
export const LOOPS_PAYMENT_ANNOUNCEMENTS = "loops-payment-announcements";
export const LOOPS_LIFECYCLE_EMAILS = "loops-lifecycle-emails";

export interface HousekeepingJob {
  readonly name: string;
  /** How often it runs, in milliseconds. */
  readonly everyMs: number;
}

const ONE_MINUTE_MS = 60 * 1000;
const FIVE_MINUTES_MS = 5 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;

export const HOUSEKEEPING_JOBS: readonly HousekeepingJob[] = [
  {name: EXPIRED_SOURCE_OPERATION_ATTEMPTS, everyMs: ONE_HOUR_MS},
  {name: EXPIRED_PROVIDER_STATE, everyMs: ONE_HOUR_MS},
  { name: PENDING_PUSH_REGISTRATIONS, everyMs: FIVE_MINUTES_MS },
  // The Buffer's window is the shortest of the three clocks (an hour at the floor), so its sweep
  // runs on the shortest interval: content that outlived its window by 55 minutes is content the
  // retention promise did not keep.
  { name: BUFFER_RETENTION_SWEEP, everyMs: FIVE_MINUTES_MS },
  // Both of these reclaim rows that are already inert. Hourly is not a tuned number; it is "often
  // enough that the tables do not grow without bound, rare enough to be invisible".
  { name: EXPIRED_SESSIONS, everyMs: ONE_HOUR_MS },
  { name: EXPIRED_SETUP_CODES, everyMs: ONE_HOUR_MS },
  // **Five minutes, and not hourly like its two neighbours** — because this one repairs rather than
  // reclaims. A `state` record lives ten minutes, and until it is swept the
  // Connection an abandoned first connect left behind sits in the user's list saying `connecting`
  // with nothing happening. An hour of that is an hour of a screen that looks broken; five minutes
  // is one interval past the flow's own lifetime, which is as soon as the repair is *correct*.
  { name: EXPIRED_OAUTH_STATES, everyMs: FIVE_MINUTES_MS },
  // Hourly, with the two reclaims above and not with the repair beside it: nobody is waiting on this
  // delete. A spent link's row is inert the moment the token's fifteen minutes are up, and one row
  // per completed sign-in is a rate an hour cannot fall behind.
  { name: EXPIRED_EMAIL_SIGN_IN_TOKENS, everyMs: ONE_HOUR_MS },
  // Hourly, with the other reclaims. A delivery confirmation is inert the moment it falls out of
  // the window every board reads, and nothing waits on the delete [T6].
  { name: EXPIRED_DELIVERIES, everyMs: ONE_HOUR_MS },
  // Hourly. A held message's three days are a promise to delete, and an hour late on a
  // three-day clock is a rounding the group list's date cannot even show.
  { name: EXPIRED_HELD_MESSAGES, everyMs: ONE_HOUR_MS },
  // Every minute: the person who just paid is the one waiting for this mail.
  { name: LOOPS_PAYMENT_ANNOUNCEMENTS, everyMs: ONE_MINUTE_MS },
  // Every minute: the reminders' windows open ten minutes after signup and an hour after the first
  // connector was added, and a run a minute late is the most any of them should wait.
  { name: LOOPS_LIFECYCLE_EMAILS, everyMs: ONE_MINUTE_MS },
];

/**
 * How long a delivery confirmation is worth keeping.
 *
 * Thirty days is not a tuned number: it is "a month of history for a board that reads a day",
 * which is long enough to answer *"was this Vault delivering last week?"* and short enough that the
 * table is never the reason anybody looks at disk. Rights-based deletion does not wait for it —
 * that is the foreign keys' job, and it is immediate.
 */
export const DELIVERY_RETENTION_DAYS = 30;

/** One run's bound, for every chore. A background task may not monopolise the request path's pool. */
export const HOUSEKEEPING_BATCH_LIMIT = 500;
