import { AccountPlanService } from "../billing/access.service.js";
import { Optional } from "@nestjs/common";
import { Injectable, Logger } from "@nestjs/common";
import { AnalyticsService } from "../../platform/analytics/analytics.js";
import { ConfigService } from "../../platform/config/config.service.js";
import { DatabaseService } from "../../platform/db/database.module.js";
import { QueueService } from "../../platform/queue/queue.module.js";
import { safeErrorForLog } from "../../platform/http/safe-error.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import type { ConnectionScope } from "../../platform/db/scope/connection-scope.js";
import type { FileFilters } from "../../platform/db/scope/file-filter.js";
import { type DeviceDeliveryReport, DeliveriesRepository } from "./deliveries.repository.js";
import { ManifestFilesRepository } from "./manifest-files.repository.js";
import { DevicesRepository } from "../identity/devices.repository.js";
import { captureForVault } from "../identity/vault-account.js";
import { NoSuchVault, VaultFreshnessRepository } from "./vault-freshness.repository.js";
import { preparationKeys, preparationSyncKey, type PreparationUnit, unitKeyOf } from "./preparation-queue.js";
import { preparationJobId } from "./refresh-jobs.js";
import { type RefreshState, RefreshQueue } from "./refresh-queue.js";
import { isWarm, warmUntil, warmWindowMs } from "./warmth.js";

/**
 * **The pulse's server half**.
 *
 * The shipped client already fixes this contract in both directions —
 * `packages/contract/src/pulse.ts` says what crosses the wire and
 * `packages/client-core/src/pulse/loop.ts` shows exactly which fields a Device acts on. **This
 * matches it; it does not design it.** Three of the four answers below exist because the loop reads
 * them, and the fourth (`manifest_version`) exists because the next request needs to send it back.
 *
 * ## What the loop actually does with each field
 *
 * | Field | What the Device does |
 * |---|---|
 * | `status` | `behind` → runs a sync; `up_to_date` → stamps freshness and does no work at all |
 * | `pulse_interval_seconds` | sleeps that long before pulsing again |
 * | `refresh.state` | `running` **and** a `retry_after_seconds` → waits that instead of the interval |
 * | `retry_after_seconds` | read in that one branch and nowhere else |
 *
 * The whole `refresh` object and `retry_after_seconds` are **deprecated**. They stay on the wire, byte-compatible, until backlog 16 removes them.
 *
 * ## The three things this must never become
 *
 * 1. **A scheduler.** A pulse is the only trigger for reading a Source. Nothing here
 *    compares a clock against "the last refresh" to decide whether to enqueue one — that
 *    temptation is exactly the cron this system decided not to have.
 * 2. **A second source of truth for warmth.** Warm is `last_pulse_at` within 3× the named interval,
 *    computed on read [`warmth.ts`].
 * 3. **A listing.** The whole point of the change poll is that "am I behind?" is answered by one
 *    integer comparison, without reading the Manifest it exists to avoid reading.
 */

/**
 * How much longer than one interval a Device waits when it pulsed into a running refresh. The
 * point of the number is that the Device does **not** pulse over work already in flight: a value
 * shorter than the interval would make a refresh *increase* pulse traffic, which is backwards.
 */
const REFRESH_IN_FLIGHT_GRACE_SECONDS = 15;

export interface PulseRequest {
  readonly resolvedVersion?: string | undefined;
  /** What the Device believes the Manifest's version is. `null` from a Vault it has never synced. */
  readonly manifestVersion: string | null;
  /**
   * **What the Device wrote in the pass it has just finished** [T6], if it reported one. A client
   * that predates the field sends nothing, and nothing is what the board renders as *"not
   * confirmed"* — which is not the same as zero delivered and must never collapse into it.
   */
  readonly lastSync?: DeviceDeliveryReport;
  /** Which Device is reporting. From the token, never from the body. */
  readonly deviceId?: string;
  /**
   * Which Connections this Device is subscribed to — from the token, like `deviceId`. Needed so the
   * delivery denominator is counted under the same rule that serves this Device its Manifest [T6].
   */
  readonly connections?: ConnectionScope;
  /** The Device's file filters, from the token, so the denominator matches its Manifest too. */
  readonly fileFilters?: FileFilters;
}

export interface PulseAnswer {
  readonly status: "behind" | "up_to_date";
  readonly manifestVersion: string;
  readonly refresh: {
    readonly state: RefreshState;
    readonly reused: boolean;
    /** Deprecated on the wire and always `null` [`packages/contract/src/pulse.ts`]. */
    readonly lastRefreshAt: null;
  };
  readonly pulseIntervalSeconds: number;
  readonly retryAfterSeconds: number | null;
}

/** What the server knows about a Vault's warmth, as a value a test can assert over. */
export interface Warmth {
  readonly warm: boolean;
  readonly lastPulseAt: Date | null;
  /** When warmth runs out, or `null` for a Vault no Device has ever pulsed. */
  readonly until: Date | null;
}

@Injectable()
export class PulseService {
  readonly #database: DatabaseService;
  readonly #config: ConfigService;
  readonly #refresh: RefreshQueue;
  readonly #analytics: AnalyticsService;
  readonly #logger = new Logger(PulseService.name);

  constructor(database: DatabaseService, config: ConfigService, refresh: RefreshQueue, analytics: AnalyticsService,
    private readonly queues: QueueService, @Optional() private readonly access?: AccountPlanService) {
    this.#database = database;
    this.#config = config;
    this.#refresh = refresh;
    this.#analytics = analytics;
  }

  /** The interval this server names. On the wire in every answer, so the fleet is steerable. */
  get intervalSeconds(): number {
    return this.#config.config.pulseIntervalSeconds;
  }

  async pulse(scope: VaultScope, request: PulseRequest, now: Date): Promise<PulseAnswer> {
    await this.access?.assertVault(scope.vaultId);
    // The stamp and the read are one statement [`vault-freshness.repository.ts`].
    const freshness = await new VaultFreshnessRepository(this.#database.db).stampPulse(scope, now);
    // The Device's own "last pulse", for its details row.
    if (request.deviceId !== undefined) {
      await new DevicesRepository(this.#database.db).stampPulse(scope, request.deviceId, now);
    }

    // **The demand signal**, and the only trigger there is. Coalescing lives in the queue's job id,
    // so ten Devices on one Vault produce one job and nine of them are told they joined it.
    const refresh = await this.#refresh.request(scope);
    // Only a pulse can open the short-lived sync window. An old request cannot revive it on replay.
    if (this.queues.isConfigured) {
      await this.queues.client.set(this.#syncKey(scope), "1", "PXAT", now.getTime() + warmWindowMs(this.intervalSeconds));
    }

    // ⚠ **After the stamp and the refresh, never before them.** A report is a statement about a
    // pass that already happened; warmth and the demand signal are the Device's reason for calling
    // and do not wait on bookkeeping. A failure to record still fails this call: dropping a
    // confirmation silently would leave the board on "not confirmed" while the Device believes it
    // was told [T6].
    if (request.lastSync && request.deviceId !== undefined && request.connections !== undefined) {
      // ⚠ **The denominator is counted here, not taken from the report.** What the Device sends is
      // how much of the Manifest it managed to page through; a paginator that stopped early would
      // otherwise report a hundred per cent of a smaller whole [T6, `countVisibleForDevice`].
      const manifest = new ManifestFilesRepository(this.#database.db);
      // Two numbers in one pass: what the server could fetch and what it found at all. The
      // difference is what the Source refused, and it is what separates the two ratios on the board.
      const [serverListed, serverTotal] = await Promise.all([
        manifest.countVisibleForDevice(scope, request.connections, request.fileFilters),
        manifest.countAllForDevice(scope, request.connections, request.fileFilters),
      ]);
      const deliveries = new DeliveriesRepository(this.#database.db);
      const { inserted } = await deliveries.record(
        scope,
        request.deviceId,
        { ...request.lastSync, serverListed, serverTotal },
        now,
      );
      // "Files are on this Device's disk" — written by this pass or already there. Checked only for a
      // new Manifest version's row, never on a plain pulse, and off this call's path.
      if (inserted && request.lastSync.written + request.lastSync.present > 0) {
        this.#reportFirstFiles(deliveries, scope, request.deviceId, request.lastSync.manifestVersion, now);
      }
    }

    const manifestVersion = request.resolvedVersion ?? String(freshness.manifestVersion);
    return {
      // One equality comparison, never an ordering: the counter beats a hash because a
      // hash would cost a scan of the very thing this exists to avoid reading.
      status: manifestVersion === request.manifestVersion ? "up_to_date" : "behind",
      manifestVersion,
      refresh: {
        state: refresh.state,
        reused: refresh.reused,
        // Always `null`: nothing writes `vaults.last_refresh_at` and the field stays on the wire only so an
        // unmodified Device still parses the pulse.
        lastRefreshAt: null,
      },
      pulseIntervalSeconds: this.intervalSeconds,
      // **Only while a refresh is running**, because that is the sole branch the loop reads it in
      // [`loop.ts`]. Anything else would be a number nobody acts on.
      retryAfterSeconds:
        refresh.state === "running" ? this.intervalSeconds + REFRESH_IN_FLIGHT_GRACE_SECONDS : null,
    };
  }

  /**
   * `device_files_delivered`, the first time a Device reports files on its disk. Not
   * awaited and never throws: a failed check is a log line, never a failed pulse. The once-key is the
   * Device, with this report's own clock as `at`.
   */
  #reportFirstFiles(
    deliveries: DeliveriesRepository,
    scope: VaultScope,
    deviceId: string,
    manifestVersion: string,
    now: Date,
  ): void {
    deliveries.deliveredBefore(scope, deviceId, manifestVersion).then(
      (before) => {
        if (!before) {
          captureForVault(this.#analytics, this.#database.db, scope, "device_files_delivered", {}, { at: now, onceKey: deviceId });
        }
      },
      (cause: unknown) =>
        this.#logger.warn({ operation: "device_files_delivered_not_checked", ...safeErrorForLog(cause) }),
    );
  }

  #syncKey(scope: VaultScope): string {
    return preparationSyncKey(this.queues.prefix, scope.vaultId);
  }

  // The Device doesn't pulse while paging the Manifest or downloading files. A GET can keep
  // the sync alive but never renews demand for queued work.
  // GT cannot create a key, resurrect an expired session or shorten a newer deadline.
  // Don't hold a Manifest response open on Redis failover. Queue writes use the same ordered client.
  continueSync(scope: VaultScope): void {
    if (!this.queues.isConfigured || this.queues.client.status !== "ready") return;
    const until = Date.now() + warmWindowMs(this.intervalSeconds);
    void this.queues.client.pexpireat(this.#syncKey(scope), until, "GT").catch((error: unknown) =>
      this.#logger.warn({ operation: "prepare_sync_not_extended", ...safeErrorForLog(error) }));
  }

  async permitsPreparation(scope: VaultScope, unit: PreparationUnit, now: Date): Promise<boolean> {
    if (!this.queues.isConfigured) return false;
    const jobId = preparationJobId(scope.vaultId, unitKeyOf(unit));
    const { demand } = preparationKeys(this.queues.prefix, jobId);
    const [syncUntil, demandUntil] = await Promise.all([
      this.queues.client.pexpiretime(this.#syncKey(scope)),
      this.queues.client.pexpiretime(demand),
    ]);
    return Math.min(syncUntil, demandUntil) >= now.getTime();
  }

  /**
   * Warmth, computed on read and **with no job involved**. `now` is a parameter and not
   * a `new Date()` so that "warmth expires purely by the passage of time" is provable by passing a
   * later clock rather than by waiting.
   */
  async warmth(scope: VaultScope, now: Date): Promise<Warmth> {
    const freshness = await new VaultFreshnessRepository(this.#database.db).read(scope);
    if (!freshness) throw new NoSuchVault(scope.vaultId);
    const lastPulseAt = freshness.lastPulseAt;
    return {
      lastPulseAt,
      warm: isWarm(lastPulseAt, now, this.intervalSeconds),
      until: warmUntil(lastPulseAt, this.intervalSeconds),
    };
  }
}
