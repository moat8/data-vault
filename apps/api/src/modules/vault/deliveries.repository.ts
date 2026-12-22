import { and, eq, inArray, max, ne, sql } from "drizzle-orm";
import type { DbExecutor } from "../../platform/db/database.js";
import { ownedByVault, vaultIdFor } from "../../platform/db/scope/vault-owned.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../platform/db/uuid.js";
import { deliveries } from "./deliveries.table.js";

/**
 * What the **Device** said about the pass it finished [T6]. Counts only, and every one of them is
 * the Device's word — including `listed`, which is why it is not the denominator.
 */
export type DeviceDeliveryReport = Omit<DeliveryReport, "serverListed" | "serverTotal">;

/** The row as it is stored: the Device's account plus the one number this server counted itself. */
export interface DeliveryReport {
  readonly manifestVersion: string;
  readonly listed: number;
  /** Counted by this server, not sent by the Device. See `deliveries.table.ts`. */
  readonly serverListed: number;
  /** The same count with refusals included — see `deliveries.table.ts`. */
  readonly serverTotal: number;
  readonly written: number;
  readonly present: number;
  readonly missing: number;
  readonly failed: number;
  readonly tooLarge: number;
  /** The Device's own clock. Stored for a reader; never used to place the row in time. */
  readonly finishedAt: Date | null;
}

/**
 * **Confirmations of delivery, per Vault**.
 *
 * The one writer is the pulse: a Device reports the pass it has just finished, and the report rides
 * the call it was already making. No route was added for it — this surface deliberately does not
 * grow its list of client-supplied identifiers [`pulse.controller.ts`].
 *
 * The one scoped reader is the wizard's last step, through the Devices screen's read, and what it
 * reads is a time, never a count.
 */
export class DeliveriesRepository {
  readonly #db: DbExecutor;

  constructor(db: DbExecutor) {
    this.#db = db;
  }

  /**
   * Records one pass, or updates the one already recorded for that Manifest version.
   *
   * ⚠ **The conflict target is `(device_id, manifest_version)`, and both halves are ours.** The
   * Manifest version is a counter this server issues, so the number of rows a Device can create is
   * bounded by how often *we* change the Manifest — not by how often it calls, and not by what its
   * clock says. A Device that reports the same version twice updates its own row.
   *
   * `received_at` is left to its default on insert and refreshed on update, because the delivered
   * share over a day is measured on our clock and would be steerable from outside on theirs.
   *
   * Answers whether the row was **inserted** — a Manifest version this Device had not reported yet —
   * rather than updated (`xmax = 0` holds only for a row this statement created). Free: it rides the
   * `RETURNING` of the one statement.
   */
  async record(scope: VaultScope, deviceId: string, report: DeliveryReport, now: Date): Promise<{ inserted: boolean }> {
    const rows = await this.#db
      .insert(deliveries)
      .values({
        id: newUuidV7(),
        vaultId: vaultIdFor(scope),
        deviceId,
        manifestVersion: report.manifestVersion,
        listed: report.listed,
        serverListed: report.serverListed,
        serverTotal: report.serverTotal,
        written: report.written,
        present: report.present,
        missing: report.missing,
        failed: report.failed,
        tooLarge: report.tooLarge,
        finishedAt: report.finishedAt,
        receivedAt: now,
      })
      .onConflictDoUpdate({
        target: [deliveries.deviceId, deliveries.manifestVersion],
        set: {
          listed: report.listed,
          serverListed: report.serverListed,
          serverTotal: report.serverTotal,
          written: report.written,
          present: report.present,
          missing: report.missing,
          failed: report.failed,
          tooLarge: report.tooLarge,
          finishedAt: report.finishedAt,
          receivedAt: now,
          updatedAt: now,
        },
      })
      .returning({ inserted: sql<boolean>`(xmax = 0)` });
    return { inserted: rows[0]?.inserted === true };
  }

  /**
   * **Whether this Device reported files on its disk for any other Manifest version** — what decides
   * the `device_files_delivered` milestone. Asked only when `record` inserted a row with
   * files, never on a plain pulse. Rows age out after thirty days [`housekeeping.jobs.ts`], so a Device
   * silent for longer reads as "never" again; the funnel counts people, so that second event is inert.
   */
  async deliveredBefore(scope: VaultScope, deviceId: string, manifestVersion: string): Promise<boolean> {
    const rows = await this.#db
      .select({ one: sql`1` })
      .from(deliveries)
      .where(
        and(
          ownedByVault(deliveries, scope),
          eq(deliveries.deviceId, deviceId),
          ne(deliveries.manifestVersion, manifestVersion),
          sql`${deliveries.written} + ${deliveries.present} > 0`,
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  /**
   * **When each Device last said files were on its disk**  — the newest
   * `received_at` among its reports whose pass wrote something or found something already there.
   *
   * It is what lets `/start` stop saying *You are set up* at the moment a Device is enrolled: an
   * enrolled Device has delivered nothing yet, and until this the web could not tell the two apart.
   *
   * - **A time, not a count.** The counts stay where the board reads them. A screen that only has to
   *   know *has anything arrived* is not handed how much.
   * - **Our clock.** `received_at`, never the Device's `finished_at`, for the reason `record`
   *   gives.
   * - **The newest, not the first.** `EXPIRED_DELIVERIES` removes reports after
   *   `DELIVERY_RETENTION_DAYS`, so a first-ever time would vanish from under a Device that has been
   *   delivering for longer than that. A running Device keeps refreshing its newest row, so the newest
   *   time is the one that stays true. A Device switched off for longer than the window reads `null`
   *   again, which is as much as this server can know about what it holds now.
   *
   * Only the given Devices are read, so the query rides the `(device_id, manifest_version)` index;
   * the tenant predicate stays in the `where`, so another Vault's Device id reads nothing.
   */
  async filesConfirmedAt(scope: VaultScope, deviceIds: readonly string[]): Promise<ReadonlyMap<string, Date>> {
    if (deviceIds.length === 0) return new Map();
    const rows = await this.#db
      .select({ deviceId: deliveries.deviceId, at: max(deliveries.receivedAt) })
      .from(deliveries)
      .where(
        and(
          ownedByVault(deliveries, scope),
          inArray(deliveries.deviceId, [...deviceIds]),
          sql`${deliveries.written} + ${deliveries.present} > 0`,
        ),
      )
      .groupBy(deliveries.deviceId);
    const confirmed = new Map<string, Date>();
    for (const row of rows) if (row.at !== null) confirmed.set(row.deviceId, row.at);
    return confirmed;
  }
}
