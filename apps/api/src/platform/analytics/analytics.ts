import { createHash, randomUUID } from "node:crypto";
import { safeErrorForLog, type SafeErrorLog } from "../http/safe-error.js";
import { Inject, Injectable, Logger, type OnApplicationShutdown } from "@nestjs/common";
import { ANALYTICS_EVENTS, type AnalyticsEventName, type AnalyticsEventProperties } from "@moat8/contract";
import type { PosthogConfig } from "../config/config.schema.js";
import { ConfigService } from "../config/config.service.js";

/**
 * Who an event is about: an Account, or nobody yet (a refused sign-in, a signed-out download). A caller that holds only a Vault sends through `captureForVault`, which looks its Account up.
 */
export type AnalyticsSubject = { readonly accountId: string } | "anonymous";

/**
 * **Which Accounts have objected to product analytics**. A port:
 * the answer is a column of `accounts`, which `platform/` does not read, so `app.module.ts` binds the
 * implementation (`modules/identity`) through `AnalyticsModule.forRoot`.
 */
export interface AnalyticsObjections {
  /** The ids among these whose Account has objected. Rejects when it cannot tell. */
  objectedAmong(accountIds: readonly string[]): Promise<ReadonlySet<string>>;
}

export const ANALYTICS_OBJECTIONS = "moat8:analytics-objections";

/** An anonymous event's `distinct_id` starts with this; no Account id does, since every one is a UUID. */
const ANONYMOUS_PREFIX = "anon-";

export interface CaptureOptions {
  /** When the fact happened, when that is not now — a worker reporting the read it just landed. */
  readonly at?: Date;
  /**
   * A business key for a once-only milestone (`<connectionId>` for a first read). The event's `uuid`
   * is derived from it, so a re-send of the same fact — same key, same `at` — is a duplicate PostHog
   * drops.
   */
  readonly onceKey?: string;
}

/** One event as PostHog's `/batch/` endpoint reads it. */
interface QueuedEvent {
  readonly event: AnalyticsEventName;
  readonly distinct_id: string;
  readonly timestamp: string;
  readonly uuid: string;
  readonly properties: Readonly<Record<string, unknown>>;
}

/** Sent as soon as this many are waiting; otherwise on the timer. */
const FLUSH_AT = 20;
const FLUSH_INTERVAL_MS = 10_000;
/** A failed batch's one more try comes on its own clock, not with whatever is captured next. */
const RETRY_AFTER_MS = 30_000;
/** Queued and retry-pending together: analytics must never be why a process grows. */
const MAX_HELD = 1_000;
const REQUEST_TIMEOUT_MS = 5_000;
const SHUTDOWN_FLUSH_TIMEOUT_MS = 5_000;
/** The same warning at most this often: an outage stays visible without flooding the log. */
const WARN_EVERY_MS = 10 * 60_000;
/** The UUIDv5 namespace of once-only event ids. Fixed forever: changing it re-sends every milestone. */
const ONCE_NAMESPACE = Buffer.from("b85bfa21aee348d399559cb0972fc201", "hex");

/**
 * **Product analytics, sent from this process to PostHog**.
 *
 * - **Off unless configured, and off means nothing happens.** Without `POSTHOG_KEY` every call
 *   returns at its first line — no queue, no timer, no request.
 * - **Telemetry never decides product behaviour.** `capture` never throws and never awaits: it
 *   validates, queues and returns. A PostHog that is down costs a log line, never a request or a job.
 * - **The allowlist is here, not at the call sites.** Every event is parsed against its strict
 *   schema in `@moat8/contract`'s catalogue; what does not parse is dropped whole.
 * - **An objection is checked here too, before every batch**: the
 *   events of an Account that has objected are dropped, including those queued before it objected.
 *   When the check cannot answer, nothing is sent — the batch waits for its one more try like a
 *   batch PostHog did not take. Anonymous events are about nobody and are not checked.
 *
 * Batches of 20 or every 10 s to `/batch/`; a `5xx` or network failure gets one more try on its own
 * timer, a `4xx` none. Shutdown flushes with a bound, and runs after `QueueModule` has drained
 * BullMQ and before `DatabaseModule` closes the pool the objection check reads — see `app.module.ts`
 * for the import order that guarantees both.
 * Delivery is best-effort: a process that dies loses what it held. No `posthog-node` — one `POST`
 * is all this needs.
 */
@Injectable()
export class AnalyticsService implements OnApplicationShutdown {
  readonly #logger = new Logger(AnalyticsService.name);
  readonly #config: PosthogConfig | undefined;
  #queue: QueuedEvent[] = [];
  /** Failed once, waiting for their one more try. */
  #retry: QueuedEvent[] = [];
  #flushTimer: NodeJS.Timeout | undefined;
  #retryTimer: NodeJS.Timeout | undefined;
  #inFlight: Promise<void> | undefined;
  #closed = false;
  readonly #lastWarned = new Map<string, number>();
  readonly #objections: AnalyticsObjections;

  constructor(config: ConfigService, @Inject(ANALYTICS_OBJECTIONS) objections: AnalyticsObjections) {
    this.#config = config.config.posthog;
    this.#objections = objections;
  }

  /** Queues one event. Returns before anything is sent, and never throws. */
  capture<E extends AnalyticsEventName>(
    event: E,
    subject: AnalyticsSubject,
    properties: AnalyticsEventProperties<E>,
    options: CaptureOptions = {},
  ): void {
    if (this.#config === undefined || this.#closed) return;
    if (typeof event !== "string" || !Object.hasOwn(ANALYTICS_EVENTS, event)) {
      this.#warn("unknown", "unknown event dropped — it does not match the catalogue");
      return;
    }
    try {
      const parsed = ANALYTICS_EVENTS[event].safeParse(properties);
      if (!parsed.success) {
        this.#warn(`${event}:invalid`, `${event} dropped — it does not match the catalogue`);
        return;
      }
      const anonymous = subject === "anonymous";
      this.#enqueue({
        event,
        distinct_id: anonymous ? `${ANONYMOUS_PREFIX}${randomUUID()}` : subject.accountId,
        timestamp: (options.at ?? new Date()).toISOString(),
        uuid:
          options.onceKey === undefined
            ? randomUUID()
            : onceUuid(event, anonymous ? "anonymous" : subject.accountId, options.onceKey),
        properties: {
          ...parsed.data,
          $lib: "moat8-api",
          // No GeoIP from our server's own address, and no person for somebody who is nobody yet.
          $geoip_disable: true,
          ...(anonymous ? { $process_person_profile: false } : {}),
        },
      });
    } catch (error) {
      this.#warn(event, safeErrorForLog(error));
    }
  }

  /** Sends everything queued now. Never rejects; resolves when the send has settled. */
  async flush(): Promise<void> {
    while (this.#inFlight) await this.#inFlight;
    clearTimeout(this.#flushTimer);
    this.#flushTimer = undefined;
    await this.#run(this.#queue.splice(0), true);
  }

  async onApplicationShutdown(): Promise<void> {
    this.#closed = true;
    if (this.#config === undefined) return;
    const drain = async (): Promise<void> => {
      await this.#sendRetries();
      await this.flush();
    };
    // Bounded: a PostHog that does not answer must not hold a deploy's SIGTERM hostage.
    await Promise.race([drain(), new Promise((resolve) => setTimeout(resolve, SHUTDOWN_FLUSH_TIMEOUT_MS).unref())]);
  }

  #enqueue(event: QueuedEvent): void {
    if (this.#queue.length + this.#retry.length >= MAX_HELD) {
      this.#warn("full", `more than ${MAX_HELD} events are waiting — new ones are being dropped`);
      return;
    }
    this.#queue.push(event);
    // Exactly at the mark: a flush already waiting on one in flight takes whatever has piled up.
    if (this.#queue.length === FLUSH_AT) {
      void this.flush();
      return;
    }
    // `unref`: a queue with something in it is not a reason for a process to stay alive.
    this.#flushTimer ??= setTimeout(() => {
      this.#flushTimer = undefined;
      void this.flush();
    }, FLUSH_INTERVAL_MS).unref();
  }

  async #sendRetries(): Promise<void> {
    while (this.#inFlight) await this.#inFlight;
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    await this.#run(this.#retry.splice(0), false);
  }

  /** One request at a time; callers wait out `#inFlight` first. */
  #run(events: QueuedEvent[], retryable: boolean): Promise<void> {
    if (events.length === 0) return Promise.resolve();
    this.#inFlight = this.#send(events, retryable).finally(() => {
      this.#inFlight = undefined;
    });
    return this.#inFlight;
  }

  async #send(events: QueuedEvent[], retryable: boolean): Promise<void> {
    const config = this.#config;
    if (config === undefined) return;
    try {
      events = await this.#withoutObjections(events);
      if (events.length === 0) return;
      const response = await fetch(`${config.host}/batch/`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ api_key: config.key, batch: events }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      await response.body?.cancel();
      if (response.ok) return;
      // A 4xx is a batch PostHog will refuse again — retrying it would only delay the next one.
      if (response.status < 500) {
        this.#warn(`send:${response.status}`, `PostHog refused a batch with ${response.status}; it was dropped`);
        return;
      }
      this.#warn("send", `PostHog answered ${response.status}`);
    } catch (error) {
      this.#warn("send", safeErrorForLog(error));
    }
    if (!retryable || this.#closed) return;
    const room = MAX_HELD - this.#queue.length - this.#retry.length;
    this.#retry.push(...events.slice(0, Math.max(room, 0)));
    this.#retryTimer ??= setTimeout(() => {
      this.#retryTimer = undefined;
      void this.#sendRetries();
    }, RETRY_AFTER_MS).unref();
  }

  /**
   * The batch without the events of Accounts that have objected.
   * Asked of the database every time, never remembered: an objection made a second ago counts. A
   * check that fails throws into `#send`'s catch, so the batch is held for its one more try and not
   * sent unchecked.
   */
  async #withoutObjections(events: QueuedEvent[]): Promise<QueuedEvent[]> {
    const accounts = [
      ...new Set(events.filter((e) => !e.distinct_id.startsWith(ANONYMOUS_PREFIX)).map((e) => e.distinct_id)),
    ];
    if (accounts.length === 0) return events;
    let objected: ReadonlySet<string>;
    try {
      objected = await this.#objections.objectedAmong(accounts);
    } catch (error) {
      throw new Error("could not check objections, so nothing was sent", { cause: error });
    }
    if (objected.size === 0) return events;
    return events.filter((e) => !objected.has(e.distinct_id.toLowerCase()));
  }

  #warn(key: string, reason: string | SafeErrorLog): void {
    const now = Date.now();
    const last = this.#lastWarned.get(key);
    if (last !== undefined && now - last < WARN_EVERY_MS) return;
    this.#lastWarned.set(key, now);
    this.#logger.warn(typeof reason === "string" ? `analytics: ${reason}` : { operation: "analytics_failed", stage: key, ...reason });
  }
}

/**
 * A stable RFC 9562 version-5 UUID for a once-only milestone, over event, Account and business key.
 * No key needed: the inputs are ours and random already. PostHog drops an event whose `uuid` does not
 * parse, hence the version and variant bits.
 */
function onceUuid(event: string, subjectId: string, onceKey: string): string {
  const bytes = createHash("sha1").update(ONCE_NAMESPACE).update(`${event}:${subjectId}:${onceKey}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
