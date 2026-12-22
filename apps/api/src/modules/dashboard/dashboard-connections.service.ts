import { SlackHistoryService, type ArchiveStatusView } from "./slack-history.service.js";
import { Inject, Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "../../platform/config/config.service.js";
import { DatabaseService } from "../../platform/db/database.module.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { ApiError } from "../../platform/http/api-error.js";
import { safeErrorForLog } from "../../platform/http/safe-error.js";
import { isUuid } from "../../platform/db/uuid.js";
import { vaultIdFor } from "../../platform/db/scope/vault-owned.js";
import { ConnectionsRepository } from "../connections/connections.repository.js";
import type { ConnectionRow } from "../connections/connections.table.js";
import { horizonDaysOf, horizonFloorMs } from "../ingestion/horizon.js";
import {
  READ_PROGRESS,
  type ReadProgressRecord,
  type ReadProgressStore,
  progressForCard,
} from "../ingestion/read-progress.js";
import { isAccountReadable } from "../ingestion/source-plugin.js";
import { isBastionRoute } from "../ingestion/transport.js";
import { SourceRegistry } from "../ingestion/source-registry.js";
import { ManifestFilesRepository } from "../vault/manifest-files.repository.js";
import { RefreshQueue, type RefreshState } from "../vault/refresh-queue.js";
import { VaultFreshnessRepository } from "../vault/vault-freshness.repository.js";
import { type VaultLine, rankVaultLine } from "./vault-line.js";

/**
 * **The Sources screen** — `GET /api/dashboard/connections` and `GET /api/dashboard/connections/:id`.
 *
 * The whole `/` screen is one call, not a Vault read plus N Connection reads. That also removes the client-side join that would have to agree
 * with §1.3's precedence — the ranking lives in `vault-line.ts`, on the server, once.
 *
 * ## Four reads, and not one write
 *
 * These reads write
 * nothing, above all not `vaults.last_pulse_at`. That is a property of what this class calls —
 * `ConnectionsRepository.list`, `ManifestFilesRepository.countByConnection` and
 * `VaultFreshnessRepository.read` are all `select`s, and warmth is *computed* on read rather than
 * maintained by anything [`warmth.ts`]. `test/no-state-changing-get.test.ts` walks the call graph
 * from every `@Get` handler and proves it rather than trusting this paragraph.
 *
 * The fourth read is not a row at all: `RefreshQueue.statesFor` is one look per Connection at the
 * `read <connectionId>` job BullMQ already holds, issued in one tick, and it is the whole of
 * `reading`. **`statesFor` is the port's read-only half and `request` is its demand signal**
 * (`vault/refresh-queue.ts`).
 *
 * ## What never leaves here
 *
 * Why a refresh job failed. `connection <uuid> (<source_type>) could not be read. <reason>`, an id
 * plus a provider's own words. There is no column to read it from any more, and nothing below takes it.
 */

/** One card, in the camelCase a handler returns. */
export interface DashboardConnection {
  readonly id: string;
  readonly sourceType: string;
  readonly sourceName: string;
  readonly accountLabel: string | null;
  /** Reaches its database through an SSH bastion [contract, `dashboardConnectionSchema.via_bastion`]. */
  readonly viaBastion: boolean;
  readonly state: "active" | "needs_reconnect";
  readonly tariffPaused: boolean;
  readonly lastReadAt: string | null;
  readonly lastReadFailedAt: string | null;
  readonly fileCount: number;
  /**
   * A read of **this** Connection is queued or running  — the presence of its own `read <connectionId>` job.
   */
  readonly reading: boolean;
  /**
   * **What the read now covering this Connection has got through**. `null` unless both gates hold — see
   * `#activity` and `#progressFor`.
   *
   * Gated on this Connection's own `reading`, so a percentage under one card is never another
   * Source's. A Connection with `reading: true` and no progress is *waiting for a slot*, which is the
   * truth and is rendered as today's card.
   */
  readonly readProgress: {
    readonly phase: "listing" | "fetching";
    readonly done: number | null;
    readonly of: number | null;
    readonly requests: number;
    readonly movedAt: string;
  } | null;
  /**
   * **How short this Connection's archive is, when it is shorter than was asked for**.
   *
   * `null` on all four of the ways there is nothing to say: the Source measures no floor, no read has
   * measured one yet, the Connection declares no horizon to compare against, or the archive starts
   * where the setting asks it to. See {@link DashboardConnectionsService.#coverageFor}.
   */
  readonly coverage: { readonly from: string; readonly requested: string } | null;
  readonly archiveReach?: string | null;
  readonly archiveStatus?: ArchiveStatusView;
}

/** The two halves of *is anything happening*, taken from one moment so they cannot disagree. */
interface VaultActivity {
  /** Per Connection id; an id absent here is not in flight. */
  readonly reading: ReadonlyMap<string, RefreshState>;
  readonly progress: ReadonlyMap<string, ReadProgressRecord>;
}

/** `queued` and `running` are both in flight; a Connection with no job at all is `idle`. */
function inFlight(state: RefreshState | undefined): boolean {
  return (state ?? "idle") !== "idle";
}

export interface DashboardVault {
  readonly line: VaultLine;
  readonly pollIntervalSeconds: number;
}

export interface DashboardConnectionsScreen {
  readonly vault: DashboardVault;
  readonly connections: readonly DashboardConnection[];
}

/**
 * `disconnected` has no card  — the Source returns to the catalog as not connected, and
 * the row survives only so its Manifest slice can be purged in order. Filtering here rather than in
 * the SPA is what makes the wire's two-member state enum true by construction.
 *
 * ⚠ **Nor does `connecting`**. The row
 * is the server's — the `state` record points at it, the verifier is sealed to its id — and the
 * person, who is on the provider's page meanwhile, comes back to a Connection already `active` or
 * already gone. The only one who ever saw its card had left, and to them it looked connected.
 */
function isVisible(row: ConnectionRow): row is ConnectionRow & { state: DashboardConnection["state"] } {
  return row.state === "active" || row.state === "needs_reconnect";
}

@Injectable()
export class DashboardConnectionsService {
  readonly #database: DatabaseService;
  readonly #config: ConfigService;
  readonly #refresh: RefreshQueue;
  readonly #progress: ReadProgressStore;
  readonly #registry: SourceRegistry;
  readonly #logger = new Logger(DashboardConnectionsService.name);

  constructor(
    database: DatabaseService,
    config: ConfigService,
    refresh: RefreshQueue,
    @Inject(READ_PROGRESS) progress: ReadProgressStore,
    registry: SourceRegistry,
    private readonly history: SlackHistoryService,
  ) {
    this.#database = database;
    this.#config = config;
    this.#refresh = refresh;
    this.#progress = progress;
    this.#registry = registry;
  }

  async screen(scope: VaultScope, now: Date): Promise<DashboardConnectionsScreen> {
    const db = this.#database.db;
    const [rows, fileCounts, freshness, activity] = await Promise.all([
      new ConnectionsRepository(db).list(scope),
      new ManifestFilesRepository(db).countByConnection(scope),
      new VaultFreshnessRepository(db).read(scope),
      this.#activity(scope),
    ]);

    const visible = rows.filter(isVisible);
    const line = rankVaultLine({
      // The type, not the account — and the same function the card uses, so the line and the card
      // cannot name one Connection two ways.
      connections: visible.map((row) => ({
        state: row.state,
        sourceType: row.sourceType,
        sourceName: connectionName(row, this.#registry).sourceName,
        lastReadAt: row.lastReadAt,
        lastReadFailedAt: row.lastReadFailedAt,
      })),
      lastPulseAt: freshness?.lastPulseAt ?? null,
      pulseIntervalSeconds: this.#config.config.pulseIntervalSeconds,
      now,
    });

    return {
      vault: {
        line,
        // Served rather than hardcoded in the SPA, and taken from the same number the Device API's
        // `pulse_interval_seconds` comes from, so a fleet and a dashboard slow down together. The data cannot change faster: a refresh runs only when a Device pulses.
        pollIntervalSeconds: this.#config.config.pulseIntervalSeconds,
      },
      connections: await Promise.all(visible.map(async (row) => ({ ...this.#card(row, fileCounts, activity, now),
        archiveStatus: await this.history.forConnection(scope, row, now) }))),
    };
  }

  /**
   * One Connection.
   *
   * A `disconnected` or `connecting` row answers `404` by the same code path an unknown id does, and
   * so does another Vault's id — the scope is in the `where`, so the second is not a branch here at
   * all. The first is: a Connection with no card has no screen either, and the wire has deliberately
   * no member to describe it with [contract, `dashboardConnectionStateSchema`].
   *
   * Its config schema is **absent** rather than `null`: the descriptor vocabulary it is
   * derived from is §7.2's and lands with the catalog in pass 2, and a `null` would be a promise
   * that the shape is known and empty.
   */
  async connection(scope: VaultScope, connectionId: string): Promise<DashboardConnection> {
    // Checked before it reaches SQL: `where id = 'not-a-uuid'` is a Postgres type error, which would
    // answer 500 to what is simply a request for something that does not exist.
    if (!isUuid(connectionId)) throw noSuchConnection();

    const db = this.#database.db;
    const row = await new ConnectionsRepository(db).findById(scope, connectionId);
    if (!row || !isVisible(row)) throw noSuchConnection();

    // The queue is asked *after* the 404s, so an id that has no card costs no Redis round trip —
    // and by the same method the collection uses, so the two screens cannot disagree about whether
    // a read is running. One id: one job looked up, and no `SELECT` of the rest.
    const [fileCounts, activity] = await Promise.all([
      new ManifestFilesRepository(db).countByConnection(scope),
      this.#activity(scope, [connectionId]),
    ]);
    const now = new Date();
    return { ...this.#card(row, fileCounts, activity, now), archiveStatus: await this.history.forConnection(scope, row, now) };
  }

  /**
   * **Both halves of *is anything happening*, read from one moment**.
   *
   * `reading` comes from job presence and from nothing else, per Connection: the presence of each `read <connectionId>` job. `queued` and `running` are both *in flight*, which is the line
   * `platform/queue/coalescing.ts` already draws ("a finished job is not work in flight, which is
   * `idle`"); a Connection waiting behind its lane's slots [`refresh.consumer.ts`] can sit queued for
   * minutes, and a card calling that idle is the same lie in a smaller size.
   *
   * ⚠ **The ids are this method's own `SELECT id`**, not the rows the screen lists beside it: sequenced
   * after `ConnectionsRepository.list` it would add a round trip to a polled screen, and as the one
   * source for both screens it keeps them answering by one method. The detail screen passes its one
   * id and reads no list at all.
   *
   * The progress map is the second half and is **the first gate's own partner**: one `HGETALL` for
   * the whole Vault, taken here rather than per card, so the bit and the numbers cannot disagree
   * about the moment they describe.
   *
   * **Infrastructure we cannot see answers "nothing is happening" rather than failing the screen.**
   * The Sources screen is otherwise made of rows, it is polled every `pollIntervalSeconds`, and a Redis blip that blanked it would trade a whole screen for one bit and one line.
   * The failure is logged rather than swallowed, because "nobody can see the queue" is an operator's
   * fact — and a boot with no `REDIS_URL`, which is only possible in development
   * [`config.schema.ts`], lands here too instead of taking the dashboard down with it.
   */
  async #activity(scope: VaultScope, ids?: readonly string[]): Promise<VaultActivity> {
    let reading: ReadonlyMap<string, RefreshState> = new Map();
    try {
      const connectionIds = ids ?? (await new ConnectionsRepository(this.#database.db).listIds(scope));
      reading = await this.#refresh.statesFor(scope, connectionIds);
    } catch (error) {
      this.#logger.warn({ operation: "read_job_presence_unavailable", ...safeErrorForLog(error) });
    }

    // Not asked for at all when no Connection is in flight: gate 1 has already failed on every card,
    // and a round trip that cannot change an answer is a round trip a polled screen should not make.
    if (![...reading.values()].some(inFlight)) return { reading, progress: new Map() };

    try {
      return { reading, progress: await this.#progress.read(vaultIdFor(scope)) };
    } catch (error) {
      this.#logger.warn({ operation: "read_progress_unavailable", ...safeErrorForLog(error) });
      return { reading, progress: new Map() };
    }
  }

  /**
   * **The two gates, and neither can produce a durable lie**.
   *
   * 1. A read job exists for **this** Connection — otherwise nothing is reading it at all, and a
   *    field left behind by a worker that crashed, was killed or simply finished says nothing.
   * 2. The field's **own** moved-at is inside `max(90 s, 2 × the pulse interval)` — otherwise this
   *    Connection's count is not moving, which is what a wedged read, a very long throttle and a
   *    field belonging to a Connection that already finished all look like.
   *
   * Either fails and the record is `null`, which the card renders as *this Connection has nothing to
   * report* — the truth, and self-healing the moment the count moves again.
   *
   * ⚠ **A heartbeat is refused on the writing side**, which is what makes gate 2 mean anything: a
   * write happens only when a number moved, so the field's freshness *is* evidence of movement
   * rather than evidence that a process is alive. This is the whole difference between this record
   * and the prototype's durable `status = 'syncing'`, which cost nine Connections between 11 hours
   * and 6 days of in-flight claim and 3 305 live artifacts.
   */
  #progressFor(record: ReadProgressRecord | undefined, now: Date): DashboardConnection["readProgress"] {
    return progressForCard(record, now, this.#config.config.pulseIntervalSeconds);
  }

  #card(
    row: ConnectionRow & { state: DashboardConnection["state"] },
    fileCounts: Map<string, number>,
    activity: VaultActivity,
    now: Date,
  ): DashboardConnection {
    const plugin = this.#registry.has(row.sourceType) ? this.#registry.require(row.sourceType) : undefined;
    const reading = inFlight(activity.reading.get(row.id));
    return {
      id: row.id,
      sourceType: row.sourceType,
      ...connectionName(row, this.#registry),
      // From the route the server itself wrote, and only for a database login: any other Source's
      // account is a mailbox, a team id or a fingerprint, and the question is not asked of it.
      viaBastion: plugin?.authKind.kind === "directConn" && isBastionRoute(row.providerAccountId),
      state: row.state,
      tariffPaused: this.#config.config.billingEnforcementEnabled && row.tariffPaused,
      lastReadAt: row.lastReadAt?.toISOString() ?? null,
      lastReadFailedAt: row.lastReadFailedAt?.toISOString() ?? null,
      // A Connection absent from the map has no Manifest rows [`countByConnection`], which is zero.
      fileCount: fileCounts.get(row.id) ?? 0,
      reading,
      // Only when both gates hold, and both are this Connection's.
      readProgress: reading ? this.#progressFor(activity.progress.get(row.id), now) : null,
      // A date and never a diagnosis, and only when the two floors genuinely differ.
      coverage: plugin?.enumeration.kind === "census" && plugin.enumeration.bounded !== undefined ? null : this.#coverageFor(row, now),
      ...(plugin?.enumeration.kind === "census" && plugin.enumeration.bounded !== undefined ? { archiveReach: row.coverageFrom } : {}),
    };
  }

  /**
   * Where the archive starts, against where it
   * was asked to start.**.
   *
   * Both halves are needed and only one of them is stored. `connections.coverage_from` is what the
   * last read **measured** — the oldest UTC day its census named anywhere in the Connection — and the
   * horizon floor is **recomputed here, from the config and this request's own clock**, because it
   * slides: a floor stored beside the measurement would be a day stale by the next morning and would
   * make the card say a Connection is short by exactly the amount the calendar moved.
   *
   * ⚠ **The tolerance is a day, and it is what stops a true sentence being a nuisance.** The observed
   * floor is snapped **up** to a whole UTC day; the configured floor is snapped **down** to one; and
   * the read that measured the first sampled its clock at some point during a pass. On a paid
   * workspace holding more history than the horizon, the two land within hours of each other, and
   * without the tolerance the card would announce a shortfall of one day, for ever, on every healthy
   * Connection there is.
   *
   * ⚠ **Nothing here knows what a Slack channel is**, and it must not. It reads the reserved config
   * key through `ingestion/horizon.ts`, exactly as the connect path's widening law does. A Connection whose config declares no horizon has nothing to be short *of*, and
   * answers `null`.
   */
  #coverageFor(row: ConnectionRow, now: Date): DashboardConnection["coverage"] {
    return coverageForCard(row, now);
  }
}

/**
 * **What a Connection is called, on every screen that names one**  —
 * the card, `/sources/:id` and `/account` all take this pair, so one Connection has one name.
 *
 * - `sourceName` is the plugin's own name from the registry, never a row's value. The column, else `provider_account_id` where the plugin
 *   declares it readable, else `null`. never `""`, and never the Vault folder column.
 *
 * ⚠ **A `source_type` this build does not register fails closed**: it has declared nothing, so its
 * `provider_account_id` is not readable, and a machine key cannot reach a screen through the miss.
 */
/** A Source's display name, or its type when no plugin is registered for it — one rule, two screens and the assistant. */
export function sourceDisplayName(sourceType: string, registry: SourceRegistry): string {
  return registry.has(sourceType) ? registry.require(sourceType).display.name : sourceType;
}

export function connectionName(
  row: Pick<ConnectionRow, "sourceType" | "accountLabel" | "providerAccountId">,
  registry: SourceRegistry,
): { readonly sourceName: string; readonly accountLabel: string | null } {
  const plugin = registry.has(row.sourceType) ? registry.require(row.sourceType) : undefined;
  const sourceName = sourceDisplayName(row.sourceType, registry);
  const readable = plugin !== undefined && isAccountReadable(plugin.display);
  const label = row.accountLabel !== null && row.accountLabel !== "" ? row.accountLabel : null;
  return {
    sourceName,
    accountLabel: label ?? (readable ? row.providerAccountId : null),
  };
}

/** The tolerance on the two floors' comparison — see {@link coverageForCard} for what it absorbs. */
const ONE_DAY_MS = 86_400_000;

/**
 * The comparison itself, module-level and pure for `vault-line.ts`'s reason: it is the whole of what
 * a person is told, it is decided from two numbers, and a test should be able to state it without
 * booting a server. See `DashboardConnectionsService.#coverageFor` for the argument.
 */
export function coverageForCard(
  row: Pick<ConnectionRow, "config" | "coverageFrom">,
  now: Date,
): DashboardConnection["coverage"] {
  const from = row.coverageFrom;
  const days = horizonDaysOf(row.config);
  if (from === null || days === undefined) return null;

  const requestedMs = horizonFloorMs(now.getTime(), days);
  const fromMs = Date.parse(`${from}T00:00:00.000Z`);
  if (Number.isNaN(fromMs) || fromMs - requestedMs <= ONE_DAY_MS) return null;

  return { from, requested: new Date(requestedMs).toISOString().slice(0, 10) };
}

/** One sentence for every miss, so an unknown id, a foreign one and a disconnected one are one answer. */
export function noSuchConnection(): ApiError {
  return new ApiError(404, "not_found", "No such source");
}
