import { OauthService } from "../platform/oauth.service.js";
import { SourceOperationAttemptsSweepRepository } from "../platform/unscoped/source-operation-attempts-sweep.repository.js";
import { EXPIRED_SOURCE_OPERATION_ATTEMPTS } from "./housekeeping.jobs.js";
import { EXPIRED_PROVIDER_STATE } from "./housekeeping.jobs.js";
import { Injectable, Logger } from "@nestjs/common";
import { PaymentAnnouncementsService } from "../billing/payment-announcements.service.js";
import { ConnectService } from "../connections/connect.service.js";
import { AbandonedFlowsService } from "../connections/abandoned-flows.service.js";
import { HeldMessagesSweepService } from "../connections/held-messages-sweep.service.js";
import { DatabaseService } from "../../platform/db/database.module.js";
import { EmailSignInTokensRepository } from "../identity/unscoped/email-sign-in-tokens.repository.js";
import { MetricsService } from "../../platform/metrics/metrics.service.js";
import { SessionsRepository } from "../identity/unscoped/sessions.repository.js";
import { SetupCodeCredentialsRepository } from "../identity/unscoped/setup-code-credentials.repository.js";
import { DeliveryBufferService } from "../vault/delivery-buffer.service.js";
import { DeliveriesSweepRepository } from "../vault/unscoped/deliveries-sweep.repository.js";
import {
  BUFFER_RETENTION_SWEEP,
  DELIVERY_RETENTION_DAYS,
  EXPIRED_DELIVERIES,
  EXPIRED_EMAIL_SIGN_IN_TOKENS,
  EXPIRED_HELD_MESSAGES,
  EXPIRED_OAUTH_STATES,
  EXPIRED_SESSIONS,
  EXPIRED_SETUP_CODES,
  HOUSEKEEPING_BATCH_LIMIT,
  LOOPS_LIFECYCLE_EMAILS,
  LOOPS_PAYMENT_ANNOUNCEMENTS,
  PENDING_PUSH_REGISTRATIONS,
} from "./housekeeping.jobs.js";
import { LifecycleEmailsService } from "./lifecycle-emails.service.js";

/** One day, so the retention window reads in days where it is written [T6]. */
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Runs one housekeeping chore by name [`housekeeping.jobs.ts`].
 *
 * **None of these has a `VaultScope`, and none can have one**.
 * They run across every Vault at once with no principal, which is the third meaning of "unscoped":
 * not a tenant-free table, but a background job with no caller. Each one reaches its rows through a
 * repository under `unscoped/`, and none of those takes a caller-supplied vault — which is what
 * keeps the invariant honest rather than merely unbroken.
 *
 * Every chore takes `now` rather than reading the clock, so a test can run one against a moment of
 * its choosing instead of against `Date.now()`.
 */

export interface HousekeepingResult {
  readonly job: string;
  /** Rows or objects this run reclaimed. Zero is the healthy steady state. */
  readonly collected: number;
}

@Injectable()
export class HousekeepingService {
  readonly #logger = new Logger(HousekeepingService.name);
  readonly #database: DatabaseService;
  readonly #buffer: DeliveryBufferService;
  readonly #abandonedFlows: AbandonedFlowsService;
  readonly #heldMessages: HeldMessagesSweepService;
  readonly #metrics: MetricsService;

  constructor(
    database: DatabaseService,
    buffer: DeliveryBufferService,
    abandonedFlows: AbandonedFlowsService,
    heldMessages: HeldMessagesSweepService,
    metrics: MetricsService,
    private readonly connect: ConnectService,
    private readonly oauth: OauthService,
    private readonly payments: PaymentAnnouncementsService,
    private readonly lifecycleEmails: LifecycleEmailsService,
  ) {
    this.#database = database;
    this.#buffer = buffer;
    this.#abandonedFlows = abandonedFlows;
    this.#heldMessages = heldMessages;
    this.#metrics = metrics;
  }

  async run(job: string, now: Date): Promise<HousekeepingResult> {
    let collected: number;
    let failed: number;
    try {
      ({ collected, failed } = await this.#collect(job, now));
    } catch (error) {
      this.#metrics.housekeepingRun(job, "failed", 0, 0);
      throw error;
    }
    // The metric sees what the return value hides: a sweep whose deletes partly failed still
    // returns `collected`, and `partial` is how that run is told apart from a healthy zero.
    this.#metrics.housekeepingRun(job, failed > 0 ? "partial" : "ok", collected, failed);
    if (collected > 0) this.#logger.log(`${job} reclaimed ${collected}`);
    return { job, collected };
  }

  async #collect(job: string, now: Date): Promise<{ collected: number; failed: number }> {
    switch (job) {
      case EXPIRED_SOURCE_OPERATION_ATTEMPTS: return {collected: await new SourceOperationAttemptsSweepRepository(this.#database.db).sweep(now, HOUSEKEEPING_BATCH_LIMIT), failed: 0};
      case EXPIRED_PROVIDER_STATE: return {collected: await this.oauth.store.sweep(now, HOUSEKEEPING_BATCH_LIMIT), failed: 0};
      case PENDING_PUSH_REGISTRATIONS:
        return this.connect.recoverPushRegistrations(now, Math.min(HOUSEKEEPING_BATCH_LIMIT, 20));
      case BUFFER_RETENTION_SWEEP: {
        // Storage first, rows second — the ordering that keeps `buffer_objects` a superset of the
        // bucket. It lives in `DeliveryBufferService.sweep`, not here.
        const report = await this.#buffer.sweep(now, { limit: HOUSEKEEPING_BATCH_LIMIT });
        if (report.failed > 0) {
          this.#logger.warn(
            `${report.failed} buffer object(s) survived their storage delete; their rows remain and the next ` +
              "sweep retries them",
          );
        }
        return { collected: report.collected, failed: report.failed };
      }
      case EXPIRED_SESSIONS: {
        const sessions = new SessionsRepository(this.#database.db);
        return { collected: await sessions.deleteExpired(now, HOUSEKEEPING_BATCH_LIMIT), failed: 0 };
      }
      case EXPIRED_SETUP_CODES: {
        const setupCodes = new SetupCodeCredentialsRepository(this.#database.db);
        return { collected: await setupCodes.deleteExpired(now, HOUSEKEEPING_BATCH_LIMIT), failed: 0 };
      }
      case EXPIRED_EMAIL_SIGN_IN_TOKENS: {
        const tokens = new EmailSignInTokensRepository(this.#database.db);
        return { collected: await tokens.deleteExpired(now, HOUSEKEEPING_BATCH_LIMIT), failed: 0 };
      }
      case EXPIRED_DELIVERIES: {
        // Age only. A confirmation belonging to a removed Vault or a revoked Device is already
        // gone by then — the foreign keys cascade at the moment of the removal [T6].
        const before = new Date(now.getTime() - DELIVERY_RETENTION_DAYS * DAY_MS);
        const sweep = new DeliveriesSweepRepository(this.#database.db);
        return { collected: await sweep.deleteReceivedBefore(before, HOUSEKEEPING_BATCH_LIMIT), failed: 0 };
      }
      case EXPIRED_OAUTH_STATES:
        // ⚠ Unlike its two neighbours this chore **repairs** as well as reclaims: an abandoned flow
        // leaves a Connection behind, and the person who abandoned it is by definition not coming
        // back to tidy up. Which repair is `AbandonedFlowsService`'s, not this switch's
        //  — the same split the Buffer's sweep already has.
        return { collected: await this.#abandonedFlows.sweep(now, { limit: HOUSEKEEPING_BATCH_LIMIT }), failed: 0 };
      case EXPIRED_HELD_MESSAGES:
        // A promise, not a reclaim: a Telegram group's held messages are deleted unread once their
        // three days are up, and the group records when. The rule and
        // its lock order are `HeldMessagesSweepService`'s, beside the store it sweeps.
        return { collected: await this.#heldMessages.sweep(now, { limit: HOUSEKEEPING_BATCH_LIMIT }), failed: 0 };
      case LOOPS_PAYMENT_ANNOUNCEMENTS:
        // A delivery, not a reclaim: what is owed and when it is stamped is the billing module's
        // [`billing/payment-announcements.service.ts`].
        return this.payments.sweep(now, { limit: HOUSEKEEPING_BATCH_LIMIT });
      case LOOPS_LIFECYCLE_EMAILS: {
        // A delivery too: who is owed which reminder or plan email, and when it is recorded, is
        // `LifecycleEmailsService`'s. What it sent is this run's `collected`.
        const { sent, failed } = await this.lifecycleEmails.sweep(now, { limit: HOUSEKEEPING_BATCH_LIMIT });
        return { collected: sent, failed };
      }
      default:
        // Fail closed. A job name Redis is holding that this build does not know is a deploy that
        // rolled back past a scheduler it registered, and silently succeeding would hide it.
        throw new Error(`no housekeeping job named ${JSON.stringify(job)} — cron's list is housekeeping.jobs.ts`);
    }
  }
}
