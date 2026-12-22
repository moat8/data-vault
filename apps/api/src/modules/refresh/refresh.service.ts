import { isSavedHtmlPath } from "../../platform/file-content/html-file-policy.js";
import { SourceWorkPolicy, SourceWorkBlocked } from "../billing/source-work-policy.js";
import { AccountPlanService } from "../billing/access.service.js";
import { ConfigService } from "../../platform/config/config.service.js";
import { SlackArchiveService } from "../ingestion/sources/slack/archive.service.js";
import { SlackArchiveRepository } from "../connections/slack-archive.repository.js";
import { prepareSlackArchive, planSlackArchive } from "../ingestion/sources/slack/archive-planning.js";
import { slackHorizonFloorMs, utcDayOf } from "../ingestion/sources/slack/horizon.js";
import type { LandingGuard } from "../vault/reconciliation.service.js";
import { Optional } from "@nestjs/common";
import { Injectable, Logger } from "@nestjs/common";
import { AnalyticsService } from "../../platform/analytics/analytics.js";
import { DatabaseService } from "../../platform/db/database.module.js";
import { REFRESH_EXPERIMENTAL_QUEUE, REFRESH_LONG_QUEUE, REFRESH_QUEUE, type ReadLane } from "../../platform/queue/queue-names.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { ALL_CONNECTIONS } from "../../platform/db/scope/connection-scope.js";
import type { ReadFailureKind } from "../vault/enumeration.js";
import { funnelSourceOf } from "../connections/connect-funnel.js";
import { ConnectionsRepository } from "../connections/connections.repository.js";
import { InstructionCatalogStore } from "../connections/instruction-catalog.store.js";
import { captureForVault } from "../identity/vault-account.js";
import type { ConnectionRow } from "../connections/connections.table.js";
import type { ExportedFile } from "../export/exporter.js";
import { SourceCatalog } from "../ingestion/source-catalog.js";
import { SourceRegistry } from "../ingestion/source-registry.js";
import { ConnectionNoLongerLive, SourceRuntime, type SourceReadOutcome } from "../ingestion/source-runtime.js";
import { DeliveryBufferService } from "../vault/delivery-buffer.service.js";
import { MAX_DOWNLOADABLE_BYTES } from "../vault/file-delivery.service.js";
import type { PreparationUnit } from "../vault/preparation-queue.js";
import { PulseService } from "../vault/pulse.service.js";
import { RefreshQueue } from "../vault/refresh-queue.js";
import type { EnumeratedObject, FileMembership } from "../vault/enumeration.js";
import { ReconciliationService, type ReadPosition, type ReconciliationOutcome, type RowsAsFound } from "../vault/reconciliation.service.js";
import { ManifestFilesRepository, objectIdentityKey } from "../vault/manifest-files.repository.js";
import { VaultFreshnessRepository } from "../vault/vault-freshness.repository.js";
import { InstructionsService } from "../vault/instructions.service.js";
import { InstructionsUnavailable } from "../vault/instructions.js";
import { OcrRevisionService } from "./ocr-revision.service.js";

/**
 * **What the `fan-out` and `refresh` jobs actually do**. The fan-out lists
 * a Vault's active Connections, drops the ones inside their read interval, and enqueues one read per
 * remaining Connection; that read goes through the Source Runtime, puts the bytes in the Delivery
 * Buffer, and hands the read to reconciliation.
 *
 * ## The seam that was a stub is the seam that is now the path
 *
 *  Which is what the seam was for.
 *
 * ## The order inside one Connection's read, which is a decision
 *
 * **Bytes first, Manifest second.** Both orders are recoverable and they fail differently:
 *
 * - Buffer, then reconcile — a crash between them leaves buffered objects nothing references, and
 *   the retention sweep collects them. Nobody notices.
 * - Reconcile, then buffer — a crash between them leaves Manifest rows whose content is absent, so
 *   every Device that syncs before the next refresh downloads, misses, and reports the miss. The
 *   cost lands on the user's next sync rather than on a background job.
 *
 * So: store, then reconcile. It also means that by the moment `manifest_version` bumps, the content
 * the new version describes is already there — which is the state the Device API assumes.
 *
 * **And third, the cursor**, inside the reconcile transaction rather than after
 * it. A cursor durable ahead of the rows it describes is silent data loss of the exact kind a
 * cursor exists to prevent: the next read starts after objects whose files never landed, and no
 * later read ever mentions them again. Buffer, Manifest, cursor — and the ordering is the whole
 * defence.
 *
 * ## A file over the cap is listed and not stored
 *
 * The Manifest keeps the row **with its size**, the Buffer never sees the bytes, and the download
 * answers `file_too_large`. Silently omitting the row would leave a person unable to tell an
 * oversized file from one we never saw.
 *
 * ## A failed read is one Connection's failure, and it ends there
 *
 * `SourceRuntime.read` never throws for something a provider did — it returns a `failed`
 * `EnumerationResult`, whose stored objects the runtime has already landed as its tail, upsert-only; reconciliation writes nothing more from it. `#land` turns that into a
 * `SourceReadFailed`, and **`readConnection` catches it**: the failure is stamped on
 * `connections.last_read_failed_at` and the job completes with a `failed` verdict.
 *
 * Every Connection is its own job now, so a sibling cannot be starved by
 * it at all — not by a Source's failure and not by ours. Before the dashboard effort one Vault job
 * read every Connection in a loop with no `try`, so the first broken Connection ended the whole
 * Vault's read; the loop is gone, and with it the whole class of that defect.
 *
 * ## What still fails the job
 *
 * Anything that is **ours**: an unknown `sourceType`, a config that does not match its own schema,
 * a Connection that is not readable, the database, the Buffer, reconciliation. That fails **this
 * Connection's** job, once: there is no retry ladder, and the next pulse is the retry.
 *
 * A failed job therefore means exactly *our infrastructure failed*. Its record is the consumer's log
 * line and the `refreshAttempt` metric — an **operator's** signal: it holds a Connection id and a
 * provider's own words, and the Dashboard API never sees it. There is no
 * column for it: nothing writes `vaults.last_refresh_error`.
 *
 * **No backoff of our own for a failed read, and no counter.** The retry is the next pulse, at
 * both levels.
 *
 * ## What is deliberately absent, and the one clock that is not
 *
 * No clock decides **whether** to refresh. This class is only ever called *because* a job exists,
 * and a job only ever exists because a Device pulsed or reported a miss  — or because a
 * person just connected a Connection, whose one first read is enqueued at once and read even while
 * the Vault is cold. Every other read of a cold Vault is not made at all, which is
 * demand-gating stated as code.
 *
 * `#mustReadInFull` is not a counter-example: it decides **how** a read that demand already asked
 * for is performed, never that one happens. Nothing here wakes up.
 *
 * ⚠ **And now something here declines**. `#flooredByInterval` is
 * the fourteenth port slot read at its one call site — **the fan-out**,: a Source declares how often it is willing to be read, and a Connection inside that interval is
 * never enqueued. It is still not a clock. `RefreshService` holds no table of
 * source types either: it reads one declaration and takes one `max`.
 */

/**
 * Thrown when a Connection's read came back `failed`. Named, and carrying the Connection, so the
 * message a person eventually finds on the Vault says which Connection could not be read and why.
 */
export class SourceReadFailed extends Error {
  readonly connectionId: string;
  /** The closed word for why — what the Connection row keeps, while the prose stays in `message`. */
  readonly kind: ReadFailureKind;

  constructor(connectionId: string, sourceType: string, reason: string, kind: ReadFailureKind) {
    super(`connection ${connectionId} (${sourceType}) could not be read: ${reason}`);
    this.name = "SourceReadFailed";
    this.connectionId = connectionId;
    this.kind = kind;
  }
}

/**
 * **What `#land` is landing, and the only thing that decides whether the Connection's read stamps
 * move**.
 *
 * A `pass` is the refresh loop's read and carries its own start so its duration can be measured.
 * An `addressed` read repairs saved objects; nothing about it is recorded on the Connection, and it
 * carries the rows it must still find when it lands (`RowsAsFound`). A union rather than an optional
 * start: `passStartedMs === undefined` used to be the whole of this distinction, and it hid that the
 * timestamps moved on the same call.
 */
type Landing =
  | { readonly kind: "pass"; readonly startedMs: number; readonly validateLanding?: LandingGuard["validate"] }
  | { readonly kind: "addressed"; readonly rowsAsFound: RowsAsFound; readonly guard: LandingGuard };

/** The Vault went cold. No Source was touched, and nothing was recorded. */
export interface SkippedCold {
  readonly kind: "skipped-cold";
  readonly lastPulseAt: Date | null;
}

/**
 * **One Connection's verdict** — a read's, or a preparation's.
 *
 * `failed` is a Source that could not be read, which is not a job failure: the job completes, and
 * the failure is on the Connection's own stamp. `skipped-inactive` is a Connection that was deleted
 * or stopped being `active` while its job waited: there is nothing to read and nothing to report as
 * broken.
 */
export type ReadOutcome =
  | SkippedCold
  | { readonly kind: "skipped-inactive" }
  | { readonly kind: "read" }
  | { readonly kind: "failed"; readonly deferPreparation?: true };

/**
 * What the fan-out decided, before it enqueues anything. Connection ids, in arrival order. `long` is
 * the part of `due` whose Source declares `longReads`, and so rides `refresh-long`; `experimental` the part whose Source is experimental, and so rides
 * `refresh-experimental`. The two never overlap.
 */
export type FanOutPlan =
  | SkippedCold
  | {
      readonly kind: "due";
      readonly due: readonly string[];
      readonly long: readonly string[];
      readonly experimental: readonly string[];
      readonly floored: readonly string[];
    };

/**
 * **The fan-out's outcome**: which Connections it asked a read for, and which the interval declined.
 * A floored Connection is **not** an attempt — it wrote no timestamp, no Manifest row and no cursor,
 * and it has no job. `enqueued` includes a Connection whose read was already
 * in flight and was joined rather than created — `coalesced` is that subset, named for the metric it
 * feeds: every id in `coalesced` is also in `enqueued`, and `enqueued.length -
 * coalesced.length` is how many reads this fan-out actually created.
 */
export type FanOutOutcome =
  | SkippedCold
  | {
      readonly kind: "fanned-out";
      readonly enqueued: readonly string[];
      readonly coalesced: readonly string[];
      readonly skippedByInterval: readonly string[];
    };

export type RefreshOutcome = ReadOutcome | FanOutOutcome | { readonly kind: "skipped-blocked" };

@Injectable()
export class RefreshService {
  readonly #logger = new Logger(RefreshService.name);
  readonly #database: DatabaseService;
  readonly #pulse: PulseService;
  readonly #registry: SourceRegistry;
  readonly #runtime: SourceRuntime;
  readonly #reconciliation: ReconciliationService;
  readonly #buffer: DeliveryBufferService;
  readonly #queue: RefreshQueue;
  readonly #catalog: SourceCatalog;
  readonly #analytics: AnalyticsService;
  readonly #instructionCatalogs: InstructionCatalogStore;

  constructor(
    database: DatabaseService,
    pulse: PulseService,
    registry: SourceRegistry,
    runtime: SourceRuntime,
    reconciliation: ReconciliationService,
    buffer: DeliveryBufferService,
    queue: RefreshQueue,
    catalog: SourceCatalog,
    analytics: AnalyticsService,
    instructionCatalogs: InstructionCatalogStore,
    @Optional() private readonly access?: AccountPlanService,
    @Optional() private readonly sourceWork?: SourceWorkPolicy,
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly archive?: SlackArchiveService,
    @Optional() private readonly ocrRevision?: OcrRevisionService,
  ) {
    this.#database = database;
    this.#analytics = analytics;
    this.#instructionCatalogs = instructionCatalogs;
    this.#pulse = pulse;
    this.#registry = registry;
    this.#runtime = runtime;
    this.#reconciliation = reconciliation;
    this.#buffer = buffer;
    this.#queue = queue;
    this.#catalog = catalog;
    if (config?.config.converterOcrSocketPath && ocrRevision === undefined) {
      throw new Error("OCR output revision admission is not configured");
    }
  }

  async #admit(scope: VaultScope, connectionId?: string): Promise<void> {
    if (this.sourceWork) await this.sourceWork.assertAllowed(scope, connectionId);
    else await this.access?.assertVault(scope.vaultId);
  }

  /**
   * **The fan-out** — the job under the Vault's bare id. It lists, floors
   * and enqueues, and it reads nothing: no Source Runtime, no provider.
   *
   * ⚠ **Here and not in the pulse handler**: the handler cannot reach `SourceRegistry` to evaluate a
   * floor (`VaultModule` sits below `IngestionModule`), and ten Devices listing Connections cannot
   * share the `SELECT` the way one coalesced job does.
   *
   * ⚠ **The order is arrival order, deliberately** — `ConnectionsRepository.list`'s `created_at asc`. No `priority`: BullMQ drains its unprioritised `wait` list entirely
   * before it looks at the prioritized set, so a band on the child with none on this job would be
   * *children last, always*. Any proposal to rank starts by giving every job on the queue a band.
   * The enqueues are sequential for the same reason: in parallel the order would be the network's.
   */
  async fanOut(scope: VaultScope, now: Date): Promise<FanOutOutcome> {
    await this.#admit(scope);
    const plan = await this.plan(scope, now);
    if (plan.kind === "skipped-cold") return plan;
    // `reused` [`coalescing.ts`] is the honest report of whether this call created the read or
    // found one already in flight — the fan-out counter's `coalesced`.
    const coalesced: string[] = [];
    const enqueued: string[] = [];
    for (const connectionId of plan.due) {
      try { await this.#admit(scope, connectionId); }
      catch (error) {if (error instanceof SourceWorkBlocked) continue; throw error;}
      const lane = plan.experimental.includes(connectionId)
        ? REFRESH_EXPERIMENTAL_QUEUE
        : plan.long.includes(connectionId)
          ? REFRESH_LONG_QUEUE
          : REFRESH_QUEUE;
      const report = await this.#queue.requestRead(scope, connectionId, lane);
      enqueued.push(connectionId);
      if (report.reused) coalesced.push(connectionId);
    }
    for (const connection of await new ConnectionsRepository(this.#database.db).list(scope)) {
      if (connection.state !== "active") continue;
      const plugin = this.#registry.find(connection.sourceType);
      if (plugin?.enumeration.kind !== "census" || plugin.enumeration.bounded === undefined) continue;
      const operation = await new SlackArchiveRepository(this.#database.db).pending(scope, connection.id);
      if (operation !== undefined) {
        try { await this.#admit(scope, connection.id); }
        catch (error) { if (error instanceof SourceWorkBlocked) continue; throw error; }
        await this.#queue.enqueueArchive(scope, connection.id, operation.id);
      }
    }
    return { kind: "fanned-out", enqueued, coalesced, skippedByInterval: plan.floored };
  }

  /**
   * The fan-out's decision without its enqueues: which active Connections are due, and which the
   * interval declines. Public because it is also how a test reads a whole Vault in line.
   *
   * **Warmth is checked here and again in every read**: here so a cold
   * Vault enqueues nothing, and in the read because the read is what touches a provider and may start
   * much later than this. The floor is evaluated **only** here, which is safe because the interval is
   * measured from a pass's **start**: waiting in the queue only lengthens the gap, so a Connection
   * cannot become "too early" after it was due.
   */
  async plan(scope: VaultScope, now: Date): Promise<FanOutPlan> {
    const warmth = await this.#pulse.warmth(scope, now);
    if (!warmth.warm) {
      // Not an error and not a retry: the demand that justified this job has expired, and the next
      // pulse is what asks again.
      this.#logger.log(`vault ${scope.vaultId} went cold before its fan-out ran; enqueuing no read`);
      return { kind: "skipped-cold", lastPulseAt: warmth.lastPulseAt };
    }

    const due: string[] = [];
    const long: string[] = [];
    const experimental: string[] = [];
    const floored: string[] = [];
    for (const connection of await new ConnectionsRepository(this.#database.db).list(scope)) {
      if (connection.state !== "active") continue;
      // **A switched-off experimental Source's Connection is not due, quietly**. Folded into `floored` rather than a bucket of its own: both mean the identical thing
      // to this method — no job, no timestamp, no Manifest row, no failure — and the operator's own
      // switch is exactly the kind of "not now" a floor already is. Checked first, and cheaply: it is
      // a set lookup with no clock involved, unlike the interval below.
      if (this.#catalog.isSwitchedOff(connection.sourceType)) {
        floored.push(connection.id);
        continue;
      }
      // **A floored Connection gets no job at all**, so queue depth means work rather than pending
      // refusals — and it writes nothing: the two columns the next fan-out compares must still say
      // when the last real attempt was.
      if (this.#flooredByInterval(connection, now)) {
        floored.push(connection.id);
        continue;
      }
      due.push(connection.id);
      const lane = this.#laneOf(connection.sourceType);
      if (lane === REFRESH_EXPERIMENTAL_QUEUE) experimental.push(connection.id);
      else if (lane === REFRESH_LONG_QUEUE) long.push(connection.id);
    }
    return { kind: "due", due, long, experimental, floored };
  }

  /**
   * The read lane for a Source. A Source this build cannot resolve reads
   * on `refresh`, and fails there as ours. Experimental first: an
   * unverified Source's read never rides a verified lane.
   */
  #laneOf(sourceType: string): ReadLane {
    const plugin = this.#registry.find(sourceType);
    if (plugin?.experimental) return REFRESH_EXPERIMENTAL_QUEUE;
    if (plugin?.longReads) return REFRESH_LONG_QUEUE;
    return REFRESH_QUEUE;
  }

  /**
   * **A just-connected Connection's first read, enqueued at once**. Called by the connect path once `completeConnect` or `createAndConnect`
   * has committed — never by a `reconnect`, whose Connection already has a read position and whose
   * next read is the next pulse's.
   *
   * The job carries `afterConnect`, so `readConnection` reads it even on a cold Vault: a person who
   * just connected a Source should not wait for a Device to come online to see it read. Its id is the
   * ordinary `read <connectionId>`, so a pulse's read joins it rather than racing it. Everything else
   * the fan-out would decide still holds: a switched-off Source is not read, and the lane is the
   * fan-out's. No interval check: a Connection that was never read is never floored. A `pushOnly`
   * Source is skipped (below).
   *
   * ⚠ **Best-effort, and it never throws.** The Connection is already `active` when this runs; a
   * Redis that refused the enqueue costs the person only the wait until the first pulse, and a connect
   * that answered an error over a committed Connection would be the worse lie.
   */
  async requestReadAfterConnect(scope: VaultScope, connection: { readonly id: string; readonly sourceType: string }): Promise<void> {
    if (this.#catalog.isSwitchedOff(connection.sourceType)) return;
    // ⚠ **Not a `pushOnly` Source**: at connect its store holds nothing,
    // so the read would render nothing — and would stamp the attempt its first pulse is floored from.
    // Its first file is the first pulse's, as a received message with no pulsing Device writes none.
    if (this.#registry.find(connection.sourceType)?.enumeration.kind === "pushOnly") return;
    try {
      await this.#queue.requestRead(scope, connection.id, this.#laneOf(connection.sourceType), { afterConnect: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#logger.warn(`the first read of connection ${connection.id} was not enqueued: ${message} — the first pulse reads it`);
    }
  }

  /**
   * **One Connection's read** — the job `read <connectionId>`. Its outcome
   * is this Connection's verdict and nothing else: another Connection's failure cannot reach it.
   *
   * Not gated by the interval: the fan-out already decided, and a read that waited in the queue is
   * only further from its last attempt.
   *
   * ⚠ **Not gated by warmth either when `afterConnect`** — the first read after connect has no pulse
   * behind it, and is the one read a cold Vault gets. The Connection must still be `active`.
   */
  async readConnection(
    scope: VaultScope,
    connectionId: string,
    now: Date,
    options: { readonly afterConnect?: boolean } = {},
  ): Promise<ReadOutcome> {
    await this.#admit(scope, connectionId);
    if (!options.afterConnect) {
      const warmth = await this.#pulse.warmth(scope, now);
      if (!warmth.warm) {
        this.#logger.log(`vault ${scope.vaultId} went cold before connection ${connectionId} was read; touching no Source`);
        return { kind: "skipped-cold", lastPulseAt: warmth.lastPulseAt };
      }
    }

    const connection = await new ConnectionsRepository(this.#database.db).findById(scope, connectionId);
    if (!connection || connection.state !== "active") return { kind: "skipped-inactive" };

    let outcome: ReadOutcome = { kind: "read" };
    try {
      await this.#enumerate(scope, connection, now);
    } catch (error) {
      // Ours (anything but a Source's failure) fails this job and nothing else [see the class docblock].
      if (!(error instanceof SourceReadFailed)) throw error;
      // The Source failed. `#land` has already stamped `last_read_failed_at`, which is the whole of
      // what a person is told.
      this.#logger.warn(`${error.message} — the next pulse is the retry`);
      outcome = { kind: "failed" };
    }

    return outcome;
  }

  async readArchive(scope: VaultScope, connectionId: string, operationId: string, now: Date): Promise<ReadOutcome> {
    await this.#admit(scope, connectionId);
    const warmth = await this.#pulse.warmth(scope, now);
    if (!warmth.warm) return { kind: "skipped-cold", lastPulseAt: warmth.lastPulseAt };
    const connection = await new ConnectionsRepository(this.#database.db).findById(scope, connectionId);
    const plugin = connection === undefined ? undefined : this.#registry.require(connection.sourceType);
    if (!connection || connection.state !== "active" || plugin?.enumeration.kind !== "census" || plugin.enumeration.bounded === undefined) return { kind: "skipped-inactive" };
    if (this.config === undefined) throw new Error("Slack archive configuration is not injected");
    await this.#database.db.transaction(async db => {
      const live = await new ConnectionsRepository(db).lockById(scope, connectionId);
      if (live !== undefined && live.state === "active") await prepareSlackArchive(scope, db, live, this.config!.config.slackArchiveDays, now);
    });
    const operation = await new SlackArchiveRepository(this.#database.db).operation(scope, connectionId, operationId);
    if (operation === undefined || operation.lifecycle === "completed" || operation.lifecycle === "cancelled") return { kind: "skipped-inactive" };
    if (operation.origin === "manual" && operation.catalogDiscovered === null) {
      // Join independently due recent work; its completed landing also advances this manual stage.
      if ((await this.#queue.statesFor(scope, [connectionId])).get(connectionId) !== "idle") return { kind: "read" };
      const recent = await this.readConnection(scope, connectionId, now);
      if (recent.kind === "failed") await this.#database.db.transaction(async db => {
        const live = await new ConnectionsRepository(db).lockById(scope, connectionId);
        if (live !== undefined) await new SlackArchiveRepository(db).interrupted(scope, operationId, now);
      });
      return recent;
    }
    if (this.archive === undefined) throw new Error("Slack archive reader is not configured");
    await this.#reconciliation.excludeSavedHtml(scope, connection);
    const result = await this.archive.readSlice(scope, connectionId, operationId, now);
    return { kind: result.kind === "interrupted" ? "failed" : "read" };
  }

  /**
   * ⚠⚠ **The floor, and the fact the whole design rests on**.
   *
   * `max(floorMs, passMultiple × the last completed pass's duration)`, compared against the **later**
   * of the two attempt stamps — and both of them are a **pass's**, because nothing else writes them
   * (the last composition below). Both halves are argued where they are declared
   * (`MinReadInterval`, in `source-plugin.ts`); what has to be said *here*, beside the predicate, is the fact the
   * arithmetic silently depends on:
   *
   * ⚠⚠ **`last_read_at` is stamped with the job's *start*, not with the moment the read finished**,
   * and that is deliberate — the two columns are compared, so they must come from one reading of one
   * clock (`#land`'s own comment). Because the stamp is the start, the effective cadence is
   * **`max(interval, pass duration)`** with no arithmetic and no second column: a pass that took
   * thirty minutes has already outrun a fifteen-minute floor by the time it lands, and a pass that
   * took four seconds waits out the rest. **If anybody ever "fixes" that stamp to mean *when the read
   * finished*, this cadence silently becomes `interval + pass duration`** and every portion of a long
   * backfill grows a floor-sized gap. It is written here rather than only on the column because the
   * change that breaks it will look like a correction.
   *
   * Four compositions, all deliberate:
   *
   * - **A never-attempted Connection has neither stamp**, so its first read always happens on the
   *   first pulse and the dashboard's `never_read` can never be caused by this gate.
   * - **The comparison includes the *failure* stamp.** Gated on `last_read_at` alone, a Connection
   *   that keeps failing would be retried on every pulse with no floor at all — and the read most
   *   likely to fail is a throttled one, so the floor would be absent exactly where it is most
   *   needed. *"No backoff of our own for a failed read; the retry is the next pulse"* becomes *the
   *   next pulse after the floor*.
   * - **A forced full read bypasses the floor.** `force_full_next_read`'s one writer is a person who
   *   narrowed a selection seconds ago, and making them wait would answer a question nobody asked.
   *   `prepareUnit` is not gated at all, for the same reason from the other end: a repair is a
   *   bounded fetch of named objects against a Device holding a file open, and this floor exists to
   *   stop a *pass* recurring.
   * - ⚠ **And an addressed read does not move the floor either**. Not gating a repair was only half of the rule: while
   *   `#land` stamped the addressed read too, every Buffer miss restarted this interval from zero
   *   for the whole Connection — ~6.7 h on a large Slack workspace — and a repair that kept failing
   *   could keep the census from ever running. So an addressed read stamps **neither** column
   *   (`Landing`), and what this predicate compares is always *when a pass last began*. A
   *   `wholeConnection` repair acquires in full but lands only its saved identities.
   *
   * ⚠ **A truncated pass is not exempted**, and the cost is accepted: a portion-boundary or
   * budget-truncated pass lands, so it is floored like any other. Exempting it would need a durable
   * *the last read was cut short* fact.
   * What it does **not** do is set the multiple: `#land` leaves `last_pass_ms` alone for it, because its duration is the budget's, so
   * the interval after a portion is the one the last *completed* pass earned, or `floorMs`.
   */
  #flooredByInterval(connection: ConnectionRow, now: Date): boolean {
    if (this.#mustReadInFull(connection)) return false;
    // A Source this build cannot resolve is due, not floored: its read fails as ours, in its own job,
    // rather than failing the fan-out and every sibling with it.
    const plugin = this.#registry.find(connection.sourceType);
    if (!plugin) return false;

    const { floorMs, passMultiple } = plugin.minReadInterval;
    // A zero pair is a gate that is arithmetically absent, and a zero multiple never reads the
    // stored duration — which is what makes `{floorMs: 0, passMultiple: 0}` exactly today's
    // behaviour for every Source that declares it rather than a fast path somebody has to maintain.
    const interval = Math.max(floorMs, passMultiple * (connection.lastPassMs ?? 0));
    if (interval <= 0) return false;

    const lastAttempt = [connection.lastReadAt, connection.lastReadFailedAt].reduce<Date | null>(
      (later, stamp) => (stamp !== null && (later === null || stamp > later) ? stamp : later),
      null,
    );
    if (lastAttempt === null) return false;

    return now.getTime() - lastAttempt.getTime() < interval;
  }

  /**
   * One unit of preparation — the object a Device reported as missed. It goes through
   * the same runtime because it is the same act: reading a Source. What differs is only how much of
   * one, and **the plugin's `prepare` declaration is what decides which** — which is the second half
   * of exit criterion 5.
   *
   * `byObject` fetches the one object and comes back with `addressed-object` coverage, so
   * reconciliation updates the rows and may never delete one: fetching three objects says nothing
   * about the other 1 797. `wholeConnection` has no addressed read to make, so the honest answer is
   * the full enumeration — which is exactly why the declaration exists rather than being inferred
   * from whether a `fetchObject` happens to be present.
   *
   * **A failed read is caught here too**, for the same reason as in `readConnection`: there is no
   * sibling to starve, but there is a failed-job signal (the consumer's log line and metric) whose
   * meaning would go back to being ambiguous if a repair that a provider refused failed the job. The Device's own
   * loop is the retry — the miss is reported again, and a new preparation is priced — which is "the
   * next pulse is the retry" wearing the repair path's clothes.
   *
   * ⚠ **The `byObject` arm stamps nothing, landed or failed**. `last_read_at` and `last_read_failed_at` are what the fourteenth
   * slot's floor is measured from and what the card's *"Last read …"* line says, and both mean *a
   * pass*: a repair that moved them restarted the floor for the whole Connection on every Buffer
   * miss, and told a person the Source had been checked for new content when one named object had
   * been fetched. The accepted cost is that a repair's **transient** failure (a throttle, the
   * network) is no longer on the card. A **dead credential** still is, because the runtime flips the
   * Connection to `needs_reconnect` on the addressed path itself [`SourceRuntime.#addressedBroken`],
   * and that write does not go through here. The `wholeConnection` arm also leaves pass stamps alone.
   */
  async prepareUnit(scope: VaultScope, unit: PreparationUnit, now: Date): Promise<ReadOutcome> {
    await this.#admit(scope, unit.connectionId);
    const warmth = await this.#pulse.warmth(scope, now);
    if (!warmth.warm && (!warmth.lastPulseAt || !(await this.#pulse.permitsPreparation(scope, unit, now)))) {
      this.#logger.log(`vault ${scope.vaultId} went cold before a preparation ran; touching no Source`);
      return { kind: "skipped-cold", lastPulseAt: warmth.lastPulseAt };
    }

    const connection = await new ConnectionsRepository(this.#database.db).findById(scope, unit.connectionId);
    // The Connection is gone, or was disconnected while the job waited. Its Manifest rows went with
    // it, so there is nothing to prepare and nothing to report as broken.
    if (!connection || connection.state !== "active") return { kind: "skipped-inactive" };

    const plugin = this.#registry.require(connection.sourceType);
    try {
      // A `byObject` Source's misses are always enqueued as object units [`PrepareService`]; the shape
      // check is the compiler's narrowing, and a connection unit reaching here is re-read as a pass.
      if (plugin.prepare === "byObject" && "sourceObjectId" in unit) {
        // ⚠⚠ **Before the read, never after it**: the rows the
        // repair must still find when it lands, so it can never replace a newer render a pass landed
        // while it was reading. See `RowsAsFound`.
        const rowsAsFound = await this.#reconciliation.rowsAsFound(scope, connection.id, unit);
        // A queued repair may outlive retirement; another kind of this object is not its file.
        if (!rowsAsFound.has(objectIdentityKey(unit)) || isSavedHtmlPath(rowsAsFound.get(objectIdentityKey(unit))!.path)) return { kind: "read" };
        const archiveState = connection.sourceType === "slack"
          ? await new SlackArchiveRepository(this.#database.db).state(scope, connection.id) : undefined;
        const guard: LandingGuard = { config: connection.config, converterOcrRevision: connection.converterOcrRevision ?? null, rows: new Map(rowsAsFound),
          ...(plugin.enumeration.kind === "census" && plugin.enumeration.bounded !== undefined
            ? { decodeParent: plugin.enumeration.bounded.decodeParent } : {}),
          ...(connection.sourceType === "slack" ? { validate: async (db) => {
            const current = await new SlackArchiveRepository(db).state(scope, connection.id);
            if (archiveState?.generation !== current?.generation || archiveState?.archiveDays !== current?.archiveDays) {
              throw new SourceReadFailed(connection.id, connection.sourceType, "Slack archive scope changed during Prepare", "internal");
            }
          } } : {}) };
        const outcome = await this.#runtime.readObjects(
          scope,
          connection.id,
          [{ sourceObjectId: unit.sourceObjectId, kind: unit.kind }],
          (file) => this.#store(scope, file),
          async (objects) => {
            // Only complete Entities admitted before suspension; preserve the repair's snapshot
            // guard and never infer disappearance or advance Connection progress.
            await this.#reconciliation.reconcile(scope, {
              connectionId: connection.id,
              result: {outcome: "completed", coverage: "addressed-object", objects: [...objects]},
            }, connection.connectedAt, undefined, rowsAsFound, guard);
          },
        );
        // `addressed`: a fetch of one named object is not a pass, so it writes none of what a pass
        // writes — not the duration the multiple is taken of, and not the two stamps the
        // floor is measured from. See `Landing`.
        await this.#land(scope, connection, outcome, now, { kind: "addressed", rowsAsFound, guard });
        const { result } = outcome.enumeration;
        if (result.outcome === "completed" && result.objects.length === 0 && outcome.skipped.length > 0) {
          return { kind: "failed", deferPreparation: true };
        }
      } else {
        const files = new ManifestFilesRepository(this.#database.db);
        const rowsAsFound = await files.comparableByIdentity(scope, connection.id,
          await files.identitiesByConnection(scope, connection.id, connection.sourceType));
        if (rowsAsFound.size === 0) return { kind: "read" };
        const guard: LandingGuard = { config: connection.config, rows: new Map(rowsAsFound) };
        // A full acquisition repairs known files; its discovery, ownership and cursor are not a Prepare result.
        const outcome = await this.#runtime.read(scope, {
          connectionId: connection.id,
          forceFull: true,
          store: async file => { if (rowsAsFound.has(objectIdentityKey(file.object))) await this.#store(scope, file); },
        });
        const result = outcome.enumeration.result;
        const excludedFiles = new Map((result.outcome === "completed" ? result.fileExclusions ?? [] : [])
          .flatMap(fact => fact.artifacts).map(ref => [objectIdentityKey(ref), ref]));
        await this.#land(scope, connection, { ...outcome, cursor: undefined, enumeration: {
          connectionId: connection.id,
          result: result.outcome === "failed" ? result : {
            outcome: "completed", coverage: "addressed-object",
            objects: [...result.objects.flatMap(object => {
              const saved = rowsAsFound.get(objectIdentityKey(object));
              return saved === undefined || isSavedHtmlPath(saved.path) ? [] : [{ ...object, path: saved.path }];
            }), ...[...excludedFiles].flatMap(([key, ref]) => {
              const saved = rowsAsFound.get(key);
              return saved === undefined || isSavedHtmlPath(saved.path) ? [] : [{ ...ref, path: saved.path, version: undefined,
                unretrievable: { code: "refused_by_source" as const, detail: "HTML files are excluded" } }];
            })],
          },
        } }, now, { kind: "addressed", rowsAsFound, guard });
      }
    } catch (error) {
      if (!(error instanceof SourceReadFailed)) throw error;
      this.#logger.warn(`${error.message} — the Device reports the miss again if it still wants the file`);
      return { kind: "failed" };
    }
    // ⚠ **A repair is never gated by the interval**: a person is waiting on a named
    // file, and the floor exists to stop a *pass* recurring.
    return { kind: "read" };
  }

  /**
   * A whole-Connection read: the Source Runtime's `read`, landed — **and the one place a stored
   * cursor becomes a read's starting point**.
   *
   * `connection.cursor` is `null` for a Connection that has never completed a read and for one whose
   * position was invalidated; `#initialMode` answers `full` to both without a rule anyone wrote.
   *
   * `#mustReadInFull` answers from the Connection's own flag. Repairs use a separate guarded landing.
   */
  async #enumerate(
    scope: VaultScope,
    connection: ConnectionRow,
    now: Date,
  ): Promise<void> {
    // ⚠ **Measured here rather than derived from `now`**. `now` is the *job's* clock, taken
    // before warmth and the row were read, and a caller may pass one it chose; a duration taken from
    // it would charge this Source for whatever preceded the pass. `Date.now()` twice around the pass
    // is the only honest reading, and it is a measurement rather than the comparison `#land`'s
    // single-clock rule is about.
    const startedMs = Date.now();
    await this.#reconciliation.excludeSavedHtml(scope, connection);
    const plugin = this.#registry.require(connection.sourceType);
    connection = await this.ocrRevision?.admit(scope, connection, now) ?? connection;
    const bounded = plugin.enumeration.kind === "census" && plugin.enumeration.bounded !== undefined;
    const policy = !bounded ? undefined : await this.#database.db.transaction(async db => {
      const live = await new ConnectionsRepository(db).lockById(scope, connection.id);
      if (live === undefined || live.state !== "active") throw new ConnectionNoLongerLive(connection.id);
      connection = live;
      if (this.config === undefined) throw new Error("Slack archive configuration is not injected");
      return prepareSlackArchive(scope, db, live, this.config.config.slackArchiveDays, now);
    });
    let outcome: SourceReadOutcome;
    try {
      outcome = await this.#runtime.read(scope, {
        connectionId: connection.id,
        cursor: connection.cursor ?? undefined,
        forceFull: this.#mustReadInFull(connection),
        ...(policy === undefined ? {} : { boundedPolicy: {
          nowMs: now.getTime(), archiveFloor: utcDayOf(slackHorizonFloorMs(now.getTime(), policy.state.archiveDays)), validateLanding: policy.validateLanding,
        } }),
        store: (file) => this.#store(scope, file),
        landPortion: (objects, memberships, guard, silentVersions, completions) => this.#landPortion(scope, connection, objects, now, memberships, guard, silentVersions, completions),
      });
    } catch (error) {
      // ⚠ **A portion found the Connection gone, and the read stopped there**. The same non-event as a final land refused `connection-is-no-longer-live` (see `#land`):
      // nothing stamped, one warning.
      if (!(error instanceof ConnectionNoLongerLive)) throw error;
      this.#logger.warn(`${error.message} — nothing stamped`);
      return;
    }
    await this.#land(scope, connection, outcome, now, { kind: "pass", startedMs, ...(policy === undefined ? {} : { validateLanding: policy.validateLanding }) });
  }

  /**
   * **One portion of a running read, or a failed read's tail**. Upserts and at most one bump — no delete, no cursor, no stamp; those stay
   * with `#land`, which still gets the whole pass. `false` tells the runtime to stop the read.
   */
  async #landPortion(scope: VaultScope, connection: ConnectionRow, objects: readonly EnumeratedObject[], at: Date, memberships?: readonly FileMembership[], guard?: LandingGuard, silentVersions?: readonly import("../vault/manifest-files.repository.js").ObjectIdentity[], completions?: readonly import("../vault/enumeration.js").ParentCompletion[]): Promise<boolean> {
    const applied = await this.#reconciliation.reconcilePortion(scope, connection.id, objects, connection.connectedAt, memberships, guard, silentVersions, completions);
    this.#firstData(scope, connection, applied, at);
    this.#logger.log(
      `connection ${connection.id} (${connection.sourceType}): a portion of ${objects.length} object(s), ` +
        `manifest_version ${applied.manifestVersion}` +
        (applied.refusal === "connection-is-no-longer-live" ? " (refused: connection-is-no-longer-live)" : ""),
    );
    return applied.refusal !== "connection-is-no-longer-live";
  }

  /**
   * The Vault's first Manifest version: a Device now has an answer to page. Only the bump
   * from nothing lands on 1, so this is once per Vault — a portion's now, as often as a final land's;
   * `onceKey` and `at` dedup a replay.
   */
  #firstData(scope: VaultScope, connection: ConnectionRow, applied: ReconciliationOutcome, at: Date): void {
    if (applied.versionBumped && applied.manifestVersion === 1n) {
      captureForVault(this.#analytics, this.#database.db, scope, "vault_first_data_ready", {}, {
        at,
        onceKey: connection.vaultId,
      });
    }
  }

  /**
   * ⚠⚠ **`RefreshService` holds no clock. This is what is left of the one it held**.
   *
   * Until this wave this predicate was *the clock*: it read `enumeration.fullEveryMs` against
   * `last_full_read_at` and forced a whole-corpus re-read every 24 hours for Drive. **The field is
   * gone and the reader went with it** — see `EnumerationDeclaration` for the ruling, whose short
   * form is that a periodic full re-download is insurance against our own bugs rather than a
   * mechanism, and whose one surviving job (repairing *our own* stale rendering) is answered by a
   * migration nulling `manifest_files.source_version` in the change that caused it. So this class no
   * longer schedules anything on time at all: a census Source re-lists on every read and needs no
   * clock, and a Source with no census re-reads in full when it is *told* to and not when a timer
   * fires.
   *
   * What is left is one flag, and it is `force_full_next_read` — set when a person **narrows** a
   * selection [`connections.repository.ts`], which is a request for a *complete* read: an
   * `alwaysFull` Source satisfies it on every read anyway, and any other kind only when told. It is
   * checked **for every declaration** for exactly that reason. ⚠ **The config write never sets the
   * flag on a `pushOnly` Connection**: such a read can never
   * reach `full-connection` coverage, so a flag set on one would never clear, and every pulse would
   * re-render the whole archive past the floor for ever. The same holds for an `experimental` Connection,
   * whose read never deletes. The flag is refused where it is written
   * (`ConnectService.updateConfig`, and the repository writes it only when told) rather than given a
   * second way of clearing here.
   *
   * It stays a named method rather than becoming a field read at its one call site, because
   * *"whether this read must cover the whole Connection"* is a decision with a name and a history,
   * and the next Source that wants a second input to it should have somewhere to put it.
   */
  #mustReadInFull(connection: ConnectionRow): boolean {
    return connection.forceFullNextRead;
  }

  /** The Source an analytics event names, as the connect funnel names it. */
  #sourceOf(connection: ConnectionRow): { source_type: string; experimental: boolean } {
    const { sourceType, experimental } = funnelSourceOf(this.#registry, connection.sourceType);
    return { source_type: sourceType, experimental };
  }

  /**
   * ⚠ **Where a read becomes durable state** — the Buffer, then the Manifest, then nothing else.
   *
   * This method holds no policy of its own. Whether the Manifest's slice may be *replaced* is
   * decided by the coverage the runtime derived from the plugin's `enumeration` declaration and
   * checked by `ReconciliationService`'s three gates; whether the bytes are stored at all is the
   * 100 MiB cap. This is the wiring between them, and the fact that it is this short is the point
   * of both seams.
   *
   * **It is also where the two Connection timestamps are written**  — **for a
   * pass, and for nothing else**.
   * Both ordinary and repair reads land here, so this method keeps their stamping rules together.
   *
   * ⚠ **An `addressed` read stamps neither column, and that reverses what this docblock used to
   * say.** It once argued the opposite — *"a stamp in `refreshVault` alone would leave a repair
   * invisible"* — and the visibility it bought was the defect: the floor is measured from these
   * stamps, so every Buffer miss postponed the next pass by a whole interval, and the card said
   * *"Last read a minute ago"* of a Connection whose census had not run for hours. The two columns
   * now mean one thing: *when a pass of this Connection last began*, and whether it landed.
   *
   * `at` is the job's clock, threaded from the caller rather than read here. The two columns are
   * *compared* (`failed > read`), so they must come from one reading of one clock; a `new Date()`
   * inside this method would be a second clock source in the only place the comparison is decided,
   * and untestable besides.
   */
  async #land(
    scope: VaultScope,
    connection: ConnectionRow,
    outcome: SourceReadOutcome,
    at: Date,
    landing: Landing,
  ): Promise<void> {
    // A failed read writes nothing more here, and the next pulse is the retry. What it stored the runtime has already landed as its tail, upsert-only; no delete, no cursor, no `last_read_at`. An object whose tail was refused (the
    // Connection went away) is one no Manifest row references.
    // Nothing unwinds them, deliberately: each carries its own `expires_at` and the sweep collects
    // it; keys are content-addressed, so a repeated failure does not grow the Buffer, and the next
    // pass finds them `available` and only reconfirms.
    if (outcome.enumeration.result.outcome === "failed") {
      // The stamp goes down *before* the throw, so the fact survives the caller's decision about
      // what to do with the error. For a pass it is the only durable trace of the attempt.
      //
      // ⚠ **A failed addressed read leaves no trace here, and still throws**. Stamped,
      // it floored the next pass from the repair — and the Device re-reports a miss that keeps
      // failing, so a throttled repair could hold the census off for ever. The throw is unchanged:
      // `prepareUnit`'s catch is what keeps a provider's refusal from failing the job.
      const { reason, kind } = outcome.enumeration.result;
      if (landing.kind === "pass") {
        if (landing.validateLanding === undefined) await new ConnectionsRepository(this.#database.db).recordReadFailed(scope, connection.id, at, kind);
        else await this.#database.db.transaction(async db => {
          const live = await new ConnectionsRepository(db).lockIfLive(scope, connection.id, connection.connectedAt);
          if (live === undefined) return;
          await landing.validateLanding?.(db, live);
          await new ConnectionsRepository(db).recordReadFailed(scope, connection.id, at, kind);
        });
        // Only a new failure: a Connection failing the same way every tick would otherwise send an
        // event per tick. A landed
        // read clears `last_read_outcome`, so the next failure after one is new. The kind, never
        // `reason` — that is the provider's text and stays in the log.
        if (connection.lastReadOutcome !== kind) {
          captureForVault(
            this.#analytics,
            this.#database.db,
            scope,
            "source_read_failed",
            { ...this.#sourceOf(connection), failure_kind: kind, is_first: connection.lastReadAt === null },
            { at },
          );
        }
      }
      throw new SourceReadFailed(connection.id, connection.sourceType, reason, kind);
    }

    // The third and last write, handed to the transaction that does the other two. Never before the Manifest, and never at all when the read failed — which the line above
    // has already made unreachable.
    //
    // ⚠ **`connection.connectedAt` is the attachment episode this read began under**:
    // the row `#enumerate` started from, travelling to the transaction that writes, where it is
    // compared under the Connection's lock. It is a required parameter and this method is its one
    // production caller.
    let catalog: ReadPosition["catalog"];
    if (landing.kind === "pass" && outcome.instructionCatalog !== undefined) {
      try {
        catalog = await this.#instructionCatalogs.seal(connection.id, outcome.instructionCatalog);
      } catch {
        this.#logger.warn(`connection ${connection.id}: instruction catalog preparation failed; retaining previous instructions while provider data reconciles`);
      }
    }
    const legacy = this.#registry.require(connection.sourceType).instructions?.legacyReadme?.(connection.providerAccountId);
    const applied = await this.#reconciliation.reconcile(
      scope,
      outcome.enumeration,
      connection.connectedAt,
      { cursor: outcome.cursor, at,
        guards: (db) => this.#runtime.landingGuards(scope, connection.id, connection.sourceType, db),
        ...(landing.kind !== "pass" || outcome.landingGuard?.decodeParent === undefined ? {} : {
          onCommit: async (db, live) => {
            await new ConnectionsRepository(db).recordReadLanded(scope, connection.id, at,
              outcome.bodyFetchTruncated ? undefined : Date.now() - landing.startedMs, outcome.notices);
            const evidence = outcome.enumeration.result.outcome === "completed" ? outcome.enumeration.result.boundedCensus : undefined;
            const archive = new SlackArchiveRepository(db);
            const pending = await archive.pending(scope, connection.id);
            if (evidence === undefined || outcome.bodyFetchTruncated || this.config === undefined) {
              if (pending?.origin === "manual" && pending.catalogDiscovered === null) await archive.interrupted(scope, pending.id, at);
              return;
            }
            if (pending?.origin === "manual" && pending.catalogDiscovered === null && evidence.catalog !== undefined) {
              if (this.archive === undefined) throw new Error("Slack archive reader is not configured");
              await this.archive.validate(scope, db, live, pending);
              for (const scanned of evidence.scopes) await archive.recordCoverage(scope, live.id, scanned.containerId, scanned.fromDay, scanned.throughDay, at);
              const publicConfig = this.#registry.require(live.sourceType).configSchema.parse(live.config) as { horizonDays: number };
              const historicalThrough = utcDayOf(slackHorizonFloorMs(at.getTime(), publicConfig.horizonDays) - 86_400_000);
              await archive.discoverCatalog(scope, pending, evidence.catalog, at, historicalThrough < pending.fromDay ? null : historicalThrough);
            } else await planSlackArchive(scope, db, live, evidence, this.config.config.slackArchiveDays, at);
          },
        }), ...(catalog === undefined ? {} : { catalog,
        validateReplacement: async (db) => {
          try { await new InstructionsService(this.#database, this.#registry, this.#instructionCatalogs).snapshot(scope, ALL_CONNECTIONS, {}, db); }
          catch (error) {
            if (error instanceof InstructionsUnavailable) this.#logger.warn(`connection ${connection.id}: complete replacement instructions unavailable; retaining previous catalog and README`);
            throw error;
          }
        },
      }),
        ...(legacy === undefined ? {} : { legacyInstructionObject: { sourceType: connection.sourceType, ...legacy } }) },
      landing.kind === "addressed" ? landing.rowsAsFound : undefined,
      landing.kind === "addressed" ? landing.guard : outcome.landingGuard,
    );
    this.#firstData(scope, connection, applied, at);

    // ⚠ **Nothing is stamped and nothing is warned about when the subject went away**. The person pressed *Disconnect* (or disconnected and reconnected) while this read was in
    // flight, so there is no Manifest slice for it: `last_read_at` would say *"last read: a moment
    // ago"* over a Vault this read was refused permission to fill, and the per-object skip warnings
    // would describe a corpus nobody is keeping. The one refusal line below replaces both.
    //
    // ⚠ **The bytes already stored stay in the Buffer and age out on the ordinary clock**, which is
    // a decision rather than an oversight: every row carries its own `expires_at` and the sweep
    // claims it **without consulting references** [`delivery-buffer.service.ts`], so an
    // unreferenced object is not a leak — it costs at most one retention window of storage.
    // Reclaiming it promptly was refused: an object's key is its content hash, so a hash this read
    // stored may be one a concurrently-running read of another Connection has stored and not yet
    // reconciled, and expiring it would trade an hour of storage for a Device miss on an unrelated
    // Source. The disconnect purge's `expireUnreferenced` takes only the hashes of the Manifest rows
    // it deleted, so it never reaches the bytes of a read that did not land either.
    if (applied.refusal !== "connection-is-no-longer-live") {
      // After reconciliation, never before it: `last_read_at` claims the read *landed*, and a stamp
      // written ahead of the Manifest would say so of a read that then failed to be written.
      // ⚠ **The timestamp and the duration are written on this branch and on no other**. A failed read threw above, a refused reconciliation does
      // not reach here, and an addressed read is not a pass: what is left is exactly *a pass that
      // completed*, which is the only thing the fourteenth slot's multiple may be taken of and the
      // only thing its floor may be measured from. The addressed read's own rows and bytes are
      // already written above; it is only the Connection's account of its passes that it leaves alone.
      if (landing.kind === "pass") {
        const repository = new ConnectionsRepository(this.#database.db);
        // ⚠ The notices ride on the same statement: *replaced at the end of
        // every successful read, in the write that stamps the read*. A pass carries `[]` when it raised
        // none, which is what clears a notice whose cause went away.
        //
        // ⚠ **A pass the body budget cut short writes no duration**: it
        // measured the budget, not the corpus, and `#flooredByInterval` would multiply it. The stored
        // one — or none, which leaves the floor at `floorMs` — stands until a pass completes.
        const passMs = outcome.bodyFetchTruncated ? undefined : Date.now() - landing.startedMs;
        if (outcome.landingGuard?.decodeParent === undefined) await repository.recordReadLanded(scope, connection.id, at, passMs, outcome.notices);
        // "This Source has data", once per Connection: `last_read_at` was null on the row this read
        // began from. Two reads racing to be first both see null; the `onceKey` and `at`
        // make the second a duplicate only when they share a clock, and the funnel counts people.
        if (connection.lastReadAt === null) {
          captureForVault(this.#analytics, this.#database.db, scope, "source_first_read_finished", this.#sourceOf(connection), {
            at,
            onceKey: connection.id,
          });
        }

        // ⚠ **How far back the archive reaches, on the same branch and for the same reason** — a read
        // that did not land may not move a fact the card renders. Its own statement rather than a column on the one above, because it is written **only
        // when it changed**: nearly every pass measures the same date, and an unconditional write
        // would put a dead tuple per pulse on the row reconciliation locks. A read whose Source has no
        // such quantity — every Source but Slack, and every addressed read by the runtime's own
        // contract — records nothing and this line does not run.
        if (outcome.watermark !== undefined && outcome.landingGuard?.decodeParent === undefined) {
          await repository.recordCoverageFrom(scope, connection.id, outcome.watermark, at);
        }
      }

      // ⚠ **The object by its kind and id, never by its `subject`**. A skip is seen by nobody but this line, so it has to say which object — *"skipped an
      // object"* left an operator nothing to look up. The id is an identifier every Source already
      // writes to the Manifest (for PostgreSQL it is the relation's name, accepted as a log subject);
      // a `subject` carries a title — a mail's subject line, a file's name — and stays out of the log.
      for (const item of outcome.skipped) {
        const which = item.ref === undefined ? "an object" : `${item.ref.kind} ${item.ref.sourceObjectId}`;
        this.#logger.warn(`connection ${connection.id}: skipped ${which} (${item.outcome.kind}): ${item.outcome.reason}`);
      }
    }

    const line =
      `connection ${connection.id} (${connection.sourceType}): ${outcome.enumeration.result.objects.length} object(s) read, ` +
      `${applied.upserted} upserted, ${applied.deleted} deleted, manifest_version ${applied.manifestVersion}` +
      (applied.superseded > 0 ? `, ${applied.superseded} left to the newer read that landed meanwhile` : "") +
      (applied.reconciled ? "" : ` (slice not replaced: ${applied.refusal})`);
    // ⚠ **`warn`, once, and it is not an error**. `SourceReadFailed` would stamp
    // `last_read_failed_at` and tell the person through the dashboard's `failed > read` line that
    // their Source is broken; nothing is broken — the provider answered and the person disconnected.
    // But it is not silence either: this read spent a full pass of somebody's quota, and
    // `prepareUnit`'s *"nothing to prepare and nothing to report as broken"* precedent covers a path
    // that spent nothing.
    if (applied.refusal === "connection-is-no-longer-live") this.#logger.warn(line);
    else this.#logger.log(line);
  }

  /**
   * One file's bytes, unless the cap says the Buffer must never hold them  —
   * **and unless the Buffer already holds exactly these bytes**.
   *
   * ⚠⚠ **Reconfirm when it is there, store otherwise.** This used to `store` unconditionally, which
   * is a row upsert *and* an object-store `put` of bytes that are byte-identical to the ones already
   * under that key — content-addressed keys make the second write provably a no-op in content and a
   * real one in cost. For an `alwaysFull` Source that is the whole corpus on every pulse: a 5 000
   * object Calendar Connection at a 45-second pulse is ~9.6 M object-store writes per day, per
   * Connection. This repository has already priced and refused exactly this trade at ~170 000 writes
   * per mailbox per day [`delivery-buffer.service.ts`, the sweep's own comment], and the Calendar
   * figure is ~56× that number. It was latent only because no `alwaysFull` Source had ever met a
   * real corpus.
   *
   * Both primitives already existed side by side: `available` checks the row **and** the bytes, and
   * `reconfirm` pushes `expires_at` out without rewriting anything — and `reconfirm`'s own comment
   * already named `store` as *"the moment the content was re-confirmed, in the strongest sense of
   * the word"*. A read that produced identical bytes **is** that moment; it just does not have to
   * pay for it twice. Nothing else in the system can tell the difference: the retention window moves
   * either way, and the compared column is a hash of bytes we produced.
   */
  async #store(scope: VaultScope, file: ExportedFile): Promise<void> {
    // ⚠ **There are no bytes at all**. The object was enumerated and
    // the provider would not hand over its content, so it lands as a Manifest row and nothing else.
    // No warning here: the runtime's own skip log already names it once per read, and this method
    // runs per file — a second line per pulse per oversized Doc is noise, not a fact.
    if (file.content === undefined) return;

    if (file.object.sizeBytes > MAX_DOWNLOADABLE_BYTES) {
      this.#logger.warn(
        `${file.object.path} is ${file.object.sizeBytes} bytes and stays in the Manifest unbuffered — the download ` +
          "answers file_too_large rather than a 503 nobody can clear",
      );
      return;
    }

    await this.#buffer.store(scope, file.object.contentHash, file.content);
  }
}
