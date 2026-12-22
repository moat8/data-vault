import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Injectable, Logger, type OnApplicationShutdown } from "@nestjs/common";
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "@prometheus-io/client";
import { ConfigService } from "../config/config.service.js";
import { QueueService } from "../queue/queue.module.js";
import { HOUSEKEEPING_TASKS, REFRESH_KINDS, REFRESH_QUEUES } from "./metrics.labels.js";

import type { RefusalReason, ConverterUnavailableCause } from "../converter/index.js";

export type BillingMetricKind = "checkout" | "webhook" | "reconciliation" | "manual" | "deletion" | "financial" | "ownership" | "provider_budget";
export type BillingMetricOutcome = "success" | "pending" | "unresolved" | "refused" | "failure";

export type ProcessRole = "api" | "admin" | "worker" | "cron";
/**
 * One `failed`, not `failed_retry` / `failed_final`: every job runs one attempt, so "will it be retried" has one answer and is not a label.
 */
export type RefreshAttemptOutcome = "refreshed" | "skipped_cold" | "skipped_blocked" | "failed";
export type HousekeepingOutcome = "ok" | "partial" | "failed";
export type PulseOutcome = "accepted" | "refused" | "failed";
/**
 * What became of a delivery report riding a pulse [T6]. `rejected` is a report the schema refused
 * whole: the numbers reach the delivered share a manager reads, so a malformed one is counted and
 * dropped rather than clamped into something that looks right.
 */
export type DeliveryReportOutcome = "accepted" | "rejected";
/**
 * What `POST /api/device/prepare` answered per path. Counted by the controller, one
 * increment per path in the report, so "not delivered" on the board decomposes into "the Buffer had
 * it", "it was queued for a fetch", "the Source refuses it" and "the Manifest no longer has it".
 */
export type PrepareOutcome = "available" | "queued" | "gone" | "unretrievable";
export type FileServeOutcome =
  | "served"
  | "stream_broken"
  | "not_in_manifest"
  | "not_deliverable"
  | "too_large"
  | "not_buffered"
  | "open_failed";

/**
 * What became of one delivery a push Source's provider made to its webhook: `stored`, `held` (kept sealed for a group with no verdict yet), `dropped` (by the
 * owner gate), `ignored` (a type or chat deliberately not kept), `unparseable`, `not_found` (every
 * `404` — a bad or unknown secret, a Connection that no longer receives) and `failed` (a `500`,
 * which the provider retries). ⚠ **No Connection label, ever**: the edge log names no Connection
 * either, and a series per Connection would be an inventory of them. A `413` from the raw body
 * reader never reaches the handler and is the edge log's.
 */
export type PushDeliveryOutcome = "stored" | "held" | "dropped" | "ignored" | "unparseable" | "not_found" | "failed";
/**
 * The fan-out's per-Connection outcome. Named `…Label` because
 * `refresh.service.ts` already exports a `FanOutOutcome` — that one is the whole job's return value,
 * this one is one label value on the counter it feeds.
 */
export type FanOutOutcomeLabel = "enqueued" | "floored" | "coalesced";
const FAN_OUT_OUTCOME_LABELS: readonly FanOutOutcomeLabel[] = ["enqueued", "floored", "coalesced"];
/** `getJobCounts`'s own words for the two states a backlog is made of. */
export type QueueDepthState = "waiting" | "active";

const REFRESH_KIND_SET: ReadonlySet<string> = new Set<string>(REFRESH_KINDS);
const HOUSEKEEPING_TASK_SET: ReadonlySet<string> = new Set<string>(HOUSEKEEPING_TASKS);
const REFRESH_QUEUE_SET: ReadonlySet<string> = new Set<string>(REFRESH_QUEUES);
/**
 * Attempt time is the worker's `process()` — queue wait is not in it. The two sub-second buckets
 * are for `failed`: a failure of ours (an unknown Source type, say) fails in milliseconds, and
 * without them it would share a bucket with a healthy four-second refresh.
 *
 * Reused as-is for `m8r_queue_enqueue_to_start_seconds`: the wait this histogram is
 * missing is the same order of magnitude as the attempt itself — sub-second when a slot is free,
 * hours under a backlog — and a second bucket list chosen by feel would be a second thing to
 * maintain in step with no reason. A wait past the top bucket still lands in `+Inf`.
 */
const ATTEMPT_SECONDS_BUCKETS = [0.5, 1, 5, 30, 120, 600, 3600];

function allowlisted(value: string, allowed: ReadonlySet<string>): string {
  return allowed.has(value) ? value : "unknown";
}

interface Instruments {
  readonly billingOperations: Counter<"kind" | "outcome">;
  readonly billingUnresolvedAge: Gauge;
  readonly billingReconciliationAge: Gauge;
  readonly billingPendingDeletions: Gauge;
  readonly registry: Registry;
  readonly refreshAttempts: Counter<"kind" | "outcome">;
  readonly refreshAttemptSeconds: Histogram<"kind">;
  readonly refreshReads: Counter<"result">;
  readonly housekeepingRuns: Counter<"task" | "outcome">;
  readonly housekeepingCollected: Counter<"task">;
  readonly housekeepingFailed: Counter<"task">;
  readonly housekeepingLastCompleted: Gauge<"task">;
  readonly pulses: Counter<"outcome">;
  readonly deliveryReports: Counter<"outcome">;
  readonly prepares: Counter<"outcome">;
  readonly fileServes: Counter<"outcome">;
  readonly pushDeliveries: Counter<"outcome">;
  readonly queueDepth: Gauge<"queue" | "state">;
  readonly enqueueToStartSeconds: Histogram<"queue">;
  readonly fanOutOutcomes: Counter<"outcome">;
  readonly converterCalls: Histogram<"outcome">;
  readonly converterUnavailable: Counter<"cause">;
}

/**
 * `queues` is `undefined` for the five test files that construct `MetricsService` with only a
 * `ConfigService` — `m8r_queue_depth` then registers with nothing to collect and reports no series,
 * which is the same "instrument that never observed anything" every other gauge here starts as. In
 * the running process Nest always supplies it: `QueueModule` is `@Global()` and in `AppModule`'s
 * `imports` beside `MetricsModule`, so the constructor parameter is never actually optional there.
 */
function buildInstruments(queues: QueueService | undefined, warnOnce: (instrument: string, error: unknown) => void): Instruments {
  const registry = new Registry();
  const registers = [registry];
  return {
    registry,
    billingOperations: new Counter({
      name: "m8r_billing_operations_total", help: "Billing operations by bounded operation kind and outcome",
      labelNames: ["kind", "outcome"], registers,
    }),
    billingUnresolvedAge: new Gauge({ name: "m8r_billing_unresolved_age_seconds", help: "Age of the oldest unresolved billing operation", registers }),
    billingReconciliationAge: new Gauge({ name: "m8r_billing_reconciliation_age_seconds", help: "Age of the least recently reconciled billing Account", registers }),
    billingPendingDeletions: new Gauge({ name: "m8r_billing_pending_deletions", help: "Account deletions awaiting verified charge cessation", registers }),
    refreshAttempts: new Counter({
      name: "m8r_refresh_attempts_total",
      help:
        "Refresh queue attempts by job kind and how the attempt ended (one attempt per job)",
      labelNames: ["kind", "outcome"],
      registers,
    }),
    refreshAttemptSeconds: new Histogram({
      name: "m8r_refresh_attempt_seconds",
      help: "Wall time of one refresh attempt inside the worker, excluding queue wait",
      labelNames: ["kind"],
      buckets: ATTEMPT_SECONDS_BUCKETS,
      registers,
    }),
    refreshReads: new Counter({
      name: "m8r_refresh_reads_total",
      help:
        "Connections read by refreshed attempts, by result; a refreshed attempt can still fail every read",
      labelNames: ["result"],
      registers,
    }),
    housekeepingRuns: new Counter({
      name: "m8r_housekeeping_runs_total",
      help:
        "Housekeeping runs by task (the housekeeping job name; `job` is Prometheus's own label); " +
        "partial = the run completed but some deletes failed and will be retried",
      labelNames: ["task", "outcome"],
      registers,
    }),
    housekeepingCollected: new Counter({
      name: "m8r_housekeeping_collected_total",
      help: "Rows or objects reclaimed by housekeeping, by task",
      labelNames: ["task"],
      registers,
    }),
    housekeepingFailed: new Counter({
      name: "m8r_housekeeping_failed_total",
      help: "Deletes that failed inside a housekeeping run and were left for the next one, by task",
      labelNames: ["task"],
      registers,
    }),
    housekeepingLastCompleted: new Gauge({
      name: "m8r_housekeeping_last_completed_timestamp_seconds",
      help:
        "Unix time the task last ran to completion, and partial counts as completed: the run finished " +
        "its sweep and left some deletes for the next one, so persistent partials show in " +
        "m8r_housekeeping_failed_total, not here. The age of this is the stalled-sweep signal; " +
        "cron seeds it with its boot time, so a task that never completed ages from boot",
      labelNames: ["task"],
      registers,
    }),
    pulses: new Counter({
      name: "m8r_pulses_total",
      help:
        "Device pulses that reached the handler: accepted; refused (a 4xx the contract answers with, " +
        "such as a stale manifest version); failed (this server did not answer). Rejections before " +
        "the handler (auth, validation) are in the edge log",
      labelNames: ["outcome"],
      registers,
    }),
    deliveryReports: new Counter({
      name: "m8r_delivery_reports_total",
      help:
        "Delivery confirmations a Device sent with its pulse: accepted; rejected (the report did not " +
        "satisfy the contract and was dropped whole). Absence of reports is not zero delivered",
      labelNames: ["outcome"],
      registers,
    }),
    prepares: new Counter({
      name: "m8r_prepare_total",
      help:
        "Paths a Device asked to be prepared, by the answer each got: available (the Buffer had it); " +
        "queued (a fetch was enqueued or joined); gone (no Manifest row any more); unretrievable (the " +
        "Source refuses it). One increment per path, not per request",
      labelNames: ["outcome"],
      registers,
    }),
    fileServes: new Counter({
      name: "m8r_file_serves_total",
      help: "Device file downloads that reached the handler, by outcome",
      labelNames: ["outcome"],
      registers,
    }),
    pushDeliveries: new Counter({
      name: "m8r_push_deliveries_total",
      help:
        "Deliveries a push Source's provider (Telegram) made to its webhook, by outcome: stored; held " +
        "(no verdict on the group yet); dropped (by the owner gate); ignored (a type or chat not kept); " +
        "unparseable; not_found (every 404); failed (a 500, which the provider retries). No Connection label",
      labelNames: ["outcome"],
      registers,
    }),
    /**
     * **Collected on scrape, not pushed**: `getJobCounts` is Redis's own
     * count, and BullMQ gives no event to push from that would not itself require polling — a gauge
     * `set` on every enqueue and dequeue would still have to be reconciled against reality
     * eventually, so reading it fresh each `/metrics` GET is both cheaper (four round trips only
     * when somebody is scraping) and never drifts from what Redis actually holds.
     */
    queueDepth: new Gauge({
      name: "m8r_queue_depth",
      help:
        "Jobs on a lane right now, by queue and state: waiting (not yet picked up) or active (a " +
        "worker has it). Collected from Redis at scrape time via getJobCounts, so it is exact rather " +
        "than a running total this process kept",
      labelNames: ["queue", "state"],
      registers,
      collect(): Promise<void> {
        return collectQueueDepth(this, queues, warnOnce);
      },
    }),
    enqueueToStartSeconds: new Histogram({
      name: "m8r_queue_enqueue_to_start_seconds",
      help:
        "Time from a job landing on its queue to a worker starting it, by queue — the wait " +
        "m8r_refresh_attempt_seconds deliberately excludes. Labelled by the queue the job actually " +
        "ran on (job.queueName), not by its kind: a connection-read on refresh-long is not refresh",
      labelNames: ["queue"],
      buckets: ATTEMPT_SECONDS_BUCKETS,
      registers,
    }),
    converterCalls: new Histogram({
      name: "converter_call_seconds",
      help: "Converter wall time including waiting for a child",
      labelNames: ["outcome"],
      buckets: [0.1, 0.5, 1, 5, 30, 120],
      registers,
    }),
    converterUnavailable: new Counter({
      name: "converter_unavailable_total",
      help: "Converter infrastructure failures by cause",
      labelNames: ["cause"],
      registers,
    }),
    fanOutOutcomes: new Counter({
      name: "m8r_fan_out_outcomes_total",
      help:
        "What the fan-out did with each of a Vault's Connections: enqueued (a read job created); " +
        "coalesced (a read already in flight was joined instead); floored (the Source's read " +
        "interval declined it — no job at all). Aggregate; no Vault or Connection label",
      labelNames: ["outcome"],
      registers,
    }),
  };
}

/**
 * The gauge's `collect` body, out of the object literal so its `this` (the `Gauge` prom-client binds
 * it to) does not have to be typed inline. One failed queue does not stop the others: each is its
 * own try, so a Redis blip on `prepare` still leaves `fan-out`'s depth in the same scrape.
 */
async function collectQueueDepth(
  gauge: Gauge<"queue" | "state">,
  queues: QueueService | undefined,
  warnOnce: (instrument: string, error: unknown) => void,
): Promise<void> {
  if (!queues?.isConfigured) return;
  for (const queue of REFRESH_QUEUES) {
    try {
      const counts = await queues.queue(queue).getJobCounts("waiting", "active");
      gauge.set({ queue, state: "waiting" }, counts.waiting ?? 0);
      gauge.set({ queue, state: "active" }, counts.active ?? 0);
    } catch (error) {
      warnOnce("queueDepth", error);
    }
  }
}

/**
 * Process metrics for Prometheus, on a listener of their own.
 *
 * **Off unless `METRICS_PORT` is set — and off means nothing exists**: no registry, no
 * instruments, no runtime collectors, no timers, no socket. Every method below is a no-op then, so
 * a deployment without the variable runs the code it ran before this module existed. That is the
 * whole of the promise to the frozen production contour, and `test/metrics-service.test.ts` counts
 * registries, collectors and servers to hold it.
 *
 * **With a port, the instruments exist from construction; the listener and the runtime collectors
 * only from `listen()`.** migrate, seed and openapi build the same module graph and never call it,
 * so they count into instruments nobody scrapes and start no event-loop monitor and no GC observer
 * — process-wide handles a one-shot command should not be holding on its way out.
 *
 * **Not a Nest route.** `/metrics` is served by a plain `http.Server` that only the entrypoint that
 * calls `listen(role)` starts — api, admin, worker and cron each do, and
 * `test/metrics-entrypoints.test.ts` holds the table — so the route inventory
 * `test/route-invariants.test.ts` guards is untouched, the two application contexts without an
 * HTTP server get the same exposition, and the port stays inside the container: compose does not
 * publish it and the edge never proxies it.
 *
 * **Telemetry never decides product behaviour.** Every instrument method catches what the client
 * library throws (a counter refusing a negative, say) and logs it once; a job does not fail, and a
 * job's own error is not replaced, because of a metric.
 *
 * **Label values are allowlisted here, not at the call sites** [`metrics.labels.ts`]. A job name or
 * a refresh kind comes out of Redis as a string; anything not on the list becomes `unknown` rather
 * than a fresh series.
 *
 * **On the dependency.** `@prometheus-io/client` (prom-client's successor — prom-client is
 * deprecated in its favour and pulls the same tree) hard-depends on `@opentelemetry/api`, so the
 * runtime image now carries that API. It changes nothing in `drizzle-orm@0.45.2`, which lists it
 * as an optional peer: its `tracing.js` declares `let otel` and never assigns it — the API is never
 * loaded — so `startActiveSpan` calls its callback and nothing else, with or without the package on
 * disk. And no SDK is registered here either way, so the API's own tracer would be a no-op even if
 * something did load it.
 */
@Injectable()
export class MetricsService implements OnApplicationShutdown {
  readonly #logger = new Logger(MetricsService.name);
  readonly #port: number | undefined;
  readonly #host: string | undefined;
  readonly #instruments: Instruments | undefined;
  /** Instruments that already threw once, so a broken one is a line in the log and not a flood. */
  readonly #warned = new Set<string>();
  /** The one bind, in flight or done: concurrent `listen()` calls share it instead of each binding. */
  #listening: Promise<AddressInfo | undefined> | undefined;
  #server: Server | undefined;
  #closed = false;

  constructor(config: ConfigService, queues?: QueueService) {
    this.#port = config.config.metricsPort;
    this.#host = config.config.metricsHost;
    this.#instruments =
      this.#port === undefined ? undefined : buildInstruments(queues, (instrument, error) => this.#warnOnce(instrument, error));
  }

  /** Test seam: the tests assert on it; production code never asks. */
  get isEnabled(): boolean {
    return this.#instruments !== undefined;
  }

  get address(): AddressInfo | undefined {
    const address = this.#server?.address();
    return address && typeof address !== "string" ? address : undefined;
  }

  /**
   * Starts the listener; resolves once bound, rejects on a bind error such as EADDRINUSE. Repeated
   * and concurrent calls share the first bind. After shutdown it resolves `undefined` and binds
   * nothing, so a SIGTERM landing between `installShutdownHandler` and this call cannot leave a
   * listener behind that nothing will close.
   */
  listen(role: ProcessRole): Promise<AddressInfo | undefined> {
    const instruments = this.#instruments;
    if (!instruments || this.#closed) return Promise.resolve(undefined);
    this.#listening ??= this.#bind(instruments, role);
    return this.#listening;
  }

  async onApplicationShutdown(): Promise<void> {
    this.#closed = true;
    // A bind still in flight is waited for, so the server it produces is the one closed below.
    await this.#listening?.catch(() => undefined);
    const server = this.#server;
    this.#server = undefined;
    if (!server) return;
    // Stop accepting first, then drop what is still open — Node's own order for
    // `closeAllConnections`; the reverse leaves a gap a scrape can connect into. Never rejects:
    // `app.close()` runs the database pool's and BullMQ's shutdown after this one, and an
    // `ERR_SERVER_NOT_RUNNING` from a socket already gone is no reason to skip them.
    await new Promise<void>((resolve) => {
      server.close((error) => {
        if (error) this.#logger.warn(`metrics listener did not close cleanly: ${error.message}`);
        resolve();
      });
      server.closeAllConnections();
    });
  }

  /** Test seam: the exposition without a socket, empty when disabled. `#serve` is the real path. */
  render(): Promise<string> {
    return this.#instruments?.registry.metrics() ?? Promise.resolve("");
  }

  refreshAttempt(kind: string, outcome: RefreshAttemptOutcome, seconds: number): void {
    this.#record("refreshAttempt", (instruments) => {
      const known = allowlisted(kind, REFRESH_KIND_SET);
      instruments.refreshAttempts.inc({ kind: known, outcome });
      instruments.refreshAttemptSeconds.observe({ kind: known }, seconds);
    });
  }

  /** Both clamped at zero: they are another module's arithmetic, and a counter refuses a negative. */
  refreshReads(ok: number, failed: number): void {
    this.#record("refreshReads", (instruments) => {
      instruments.refreshReads.inc({ result: "ok" }, Math.max(0, ok));
      instruments.refreshReads.inc({ result: "failed" }, Math.max(0, failed));
    });
  }

  housekeepingRun(task: string, outcome: HousekeepingOutcome, collected: number, failed: number): void {
    this.#record("housekeepingRun", (instruments) => {
      const known = allowlisted(task, HOUSEKEEPING_TASK_SET);
      instruments.housekeepingRuns.inc({ task: known, outcome });
      instruments.housekeepingCollected.inc({ task: known }, collected);
      instruments.housekeepingFailed.inc({ task: known }, failed);
      // The clock is read here, at completion, not from the `now` the scheduler handed the run: a
      // sweep that took a minute would otherwise report a completion a minute older than it is.
      if (outcome === "failed") return;
      instruments.housekeepingLastCompleted.set({ task: known }, Date.now() / 1000);
    });
  }

  billingOutcome(kind: BillingMetricKind, outcome: BillingMetricOutcome): void {
    this.#record("billingOutcome", (instruments) => instruments.billingOperations.inc({ kind, outcome }));
  }

  billingBacklog(unresolvedAgeSeconds: number, reconciliationAgeSeconds: number, pendingDeletionCount: number): void {
    const nonnegative = (value: number): number => Number.isFinite(value) ? Math.max(0, value) : 0;
    this.#record("billingBacklog", (instruments) => {
      instruments.billingUnresolvedAge.set(nonnegative(unresolvedAgeSeconds));
      instruments.billingReconciliationAge.set(nonnegative(reconciliationAgeSeconds));
      instruments.billingPendingDeletions.set(nonnegative(pendingDeletionCount));
    });
  }



  pulse(outcome: PulseOutcome): void {
    this.#record("pulse", (instruments) => instruments.pulses.inc({ outcome }));
  }

  deliveryReport(outcome: DeliveryReportOutcome): void {
    this.#record("deliveryReport", (instruments) => instruments.deliveryReports.inc({ outcome }));
  }

  prepare(outcome: PrepareOutcome): void {
    this.#record("prepare", (instruments) => instruments.prepares.inc({ outcome }));
  }

  fileServe(outcome: FileServeOutcome): void {
    this.#record("fileServe", (instruments) => instruments.fileServes.inc({ outcome }));
  }

  pushDelivery(outcome: PushDeliveryOutcome): void {
    this.#record("pushDelivery", (instruments) => instruments.pushDeliveries.inc({ outcome }));
  }

  /**
   * The wait before a worker picked this job up. `queue` is
   * `job.queueName`, read by the caller, not the job's kind — `connection-read` rides `refresh` or
   * `refresh-long` and only the queue it actually landed on says which.
   */
  enqueueToStart(queue: string, seconds: number): void {
    this.#record("enqueueToStart", (instruments) => {
      const known = allowlisted(queue, REFRESH_QUEUE_SET);
      instruments.enqueueToStartSeconds.observe({ queue: known }, Math.max(0, seconds));
    });
  }

  /**
   * One fan-out's verdicts, as counts rather than one call per Connection: the fan-out
   * has already computed the three numbers (`FanOutOutcome`), so this is the batch they were for.
   * Each clamped at zero for the reason `refreshReads` is: another module's arithmetic, not this
   * counter's to refuse.
   */
  fanOutOutcome(counts: Readonly<Record<FanOutOutcomeLabel, number>>): void {
    this.#record("fanOutOutcome", (instruments) => {
      for (const outcome of FAN_OUT_OUTCOME_LABELS) {
        instruments.fanOutOutcomes.inc({ outcome }, Math.max(0, counts[outcome]));
      }
    });
  }

  converterCall(outcome: RefusalReason | "converted" | "unavailable", seconds: number): void {
    this.#record("converterCall", (instruments) => instruments.converterCalls.observe({ outcome }, seconds));
  }

  converterUnavailable(cause: ConverterUnavailableCause): void {
    this.#record("converterUnavailable", (instruments) => instruments.converterUnavailable.inc({ cause }));
  }

  async #bind(instruments: Instruments, role: ProcessRole): Promise<AddressInfo | undefined> {
    const server = createServer((request, response) => {
      void this.#serve(instruments.registry, request, response);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      const onListening = (): void => {
        server.off("error", reject);
        resolve();
      };
      if (this.#host === undefined) server.listen(this.#port, onListening);
      else server.listen(this.#port, this.#host, onListening);
    });
    // Permanent, because a bound server with no `error` listener turns a later one (EMFILE on
    // accept, say) into an unhandled event — the exporter would take the process down with it.
    server.on("error", (error) => this.#logger.warn(`metrics listener: ${error.message}`));
    this.#server = server;

    // Only now, on a successful bind: the runtime collectors hold process-wide handles (an
    // event-loop delay monitor, a GC PerformanceObserver) that nothing scrapes until here.
    collectDefaultMetrics({ register: instruments.registry });
    instruments.registry.setDefaultLabels({ process: role });
    if (role === "cron") {
      // The stalled-sweep alert is the age of `last_completed`, and a task that has not completed
      // since boot has no series to age. Seeded with the boot time, "never completed since boot"
      // ages from boot instead of being invisible for exactly as long as it matters.
      this.#record("housekeepingSeed", () => {
        const bootSeconds = Date.now() / 1000;
        for (const task of HOUSEKEEPING_TASKS) {
          instruments.housekeepingLastCompleted.set({ task }, bootSeconds);
        }
      });
    }
    this.#logger.log(`metrics for ${role} on :${this.address?.port}`);
    return this.address;
  }

  #record(instrument: string, record: (instruments: Instruments) => void): void {
    const instruments = this.#instruments;
    if (!instruments) return;
    try {
      record(instruments);
    } catch (error) {
      this.#warnOnce(instrument, error);
    }
  }

  /**
   * The one-line-not-a-flood warning, shared by `#record`'s synchronous catch and `queueDepth`'s
   * `collect()`  — the latter runs outside any call this class's own methods make, so it
   * cannot reach into `#record` and instead is handed this directly by `buildInstruments`.
   */
  #warnOnce(instrument: string, error: unknown): void {
    if (this.#warned.has(instrument)) return;
    this.#warned.add(instrument);
    const reason = error instanceof Error ? error.message : String(error);
    this.#logger.warn(`${instrument} not recorded: ${reason}`);
  }

  async #serve(registry: Registry, request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== "GET" || (request.url ?? "").split("?")[0] !== "/metrics") {
      response.statusCode = 404;
      response.end();
      return;
    }
    try {
      const body = await registry.metrics();
      response.statusCode = 200;
      response.setHeader("content-type", registry.contentType);
      response.end(body);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.#logger.warn(`could not render metrics: ${reason}`);
      response.statusCode = 500;
      response.end();
    }
  }
}
