import { Injectable, Logger } from "@nestjs/common";
import { AnalyticsService } from "../../platform/analytics/analytics.js";
import { DatabaseService } from "../../platform/db/database.module.js";
import { SourceRegistry } from "../ingestion/source-registry.js";
import { captureConnect, funnelSourceOf } from "./connect-funnel.js";
import { type AbandonedConnect, AbandonedFlowsRepository } from "./unscoped/abandoned-flows.repository.js";
import { OAuthStatesUnscopedRepository } from "./unscoped/oauth-states.repository.js";

/**
 * **What happens to a flow nobody finished**.
 *
 * Cron's fourth chore [`housekeeping.jobs.ts`], and it is here rather than in
 * `HousekeepingService` for the reason the Buffer's sweep is in `DeliveryBufferService`: the rule it
 * enforces belongs beside the thing it is about, and housekeeping's job is to run chores on a
 * schedule rather than to know what a Connection state means.
 *
 * ## The rule, and the reason it is a rule rather than a cleanup
 *
 * > **A flow moves a Connection's state only when the move is reversible without inventing a
 * > transition.**
 *
 * A person who closes a consent screen has told us nothing about their Connection — least of all
 * that they want it broken. So an `active` Connection re-authorizing for a scope change is left
 * `active` with its live credential, a `needs_reconnect` one is left exactly where it was, and only
 * the two flows that genuinely created or moved something are undone. The full table is on
 * [`unscoped/abandoned-flows.repository.ts`](./unscoped/abandoned-flows.repository.ts).
 *
 * ## Ordering: repair, then delete the record
 *
 * The `state` row is deleted **after** its Connection has been repaired, in the same transaction.
 * The other order would let a crash between them strand a `connecting` Connection with no record
 * pointing at it — and a Connection with no record is a row the walk of `oauth_states` never finds
 * again; only the orphan pass below does, an hour later. A row deleted twice is a no-op.
 *
 * ## A burned record is swept too, and repairs nothing
 *
 * `used_at` is what tells the two apart. A successful connect leaves a spent row behind, and
 * collecting it is the only thing that keeps the table from growing with every connect that worked —
 * but its Connection is `active` and must not be touched, which the `state = 'connecting'` predicate
 * on both repairs enforces anyway. Two guards for one fact, deliberately: the sweep's own check
 * makes the intent readable, and the SQL predicate makes it true under a race.
 *
 * ## ⚠ And the readable guard is a snapshot, which is why the SQL one grew a second clause
 *
 * `record.usedAt` below is read from what `claimExpired` returned. Under one clock the window
 * between that read and the repair is unreachable — a row is claimed only after `expires_at`, and
 * burned only before it. **cron and api are separate processes**, so there is no one
 * clock: a cron running ahead claims a row the api still considers live, and the repair then lands
 * on a Connection whose callback is between the burn and `completeConnect` — still `connecting`, so
 * the first guard waves it through, and hard-deleted mid-exchange. Both repairs therefore re-check
 * `oauth_states.used_at` **inside their own statement**, and are handed `record.id` to do it with
 * [`unscoped/abandoned-flows.repository.ts`].
 *
 * ## And then the orphans, which no record points at
 *
 * The walk above cannot see a `connecting` Connection whose record is already gone. So each run
 * ends by collecting those too, once they are {@link ORPHAN_AGE_MS} old, by the same table.
 */
/** Far past the 10-minute flow, so no live callback is ever caught. */
export const ORPHAN_AGE_MS = 60 * 60 * 1000;

@Injectable()
export class AbandonedFlowsService {
  readonly #logger = new Logger(AbandonedFlowsService.name);
  readonly #database: DatabaseService;
  readonly #registry: SourceRegistry;
  readonly #analytics: AnalyticsService;

  constructor(database: DatabaseService, registry: SourceRegistry, analytics: AnalyticsService) {
    this.#database = database;
    this.#registry = registry;
    this.#analytics = analytics;
  }

  /**
   * Returns how many `oauth_states` rows and orphaned Connections were collected. Zero is the
   * healthy steady state.
   */
  async sweep(now: Date, options: { readonly limit: number }): Promise<number> {
    const states = new OAuthStatesUnscopedRepository(this.#database.db);
    const expired = await states.claimExpired(now, options.limit);

    let collected = 0;
    for (const record of expired) {
      let abandoned: AbandonedConnect | undefined;
      await this.#database.db.transaction(async (tx) => {
        const flows = new AbandonedFlowsRepository(tx);

        if (record.usedAt === null) {
          if (record.purpose === "connect") {
            // Never held a credential, so it never wrote a Manifest row — `purgeConnection`'s version
            // bump would be pure churn on every Device for an abandoned click.
            abandoned = await flows.deleteAbandonedConnect(record.connectionId, record.id, tx);
            if (abandoned) {
              this.#logger.log(`removed connection ${record.connectionId}, whose first connect was never completed`);
            }
          } else {
            // Only a flow that started from `disconnected` is in `connecting` at all, and the
            // predicate inside is what says so: an `active` or `needs_reconnect` Connection
            // re-authorizing was never moved, so this matches nothing and correctly does nothing.
            const reverted = await flows.revertToDisconnected(record.connectionId, record.id, now, tx);
            if (reverted) {
              this.#logger.log(`connection ${record.connectionId} returned to disconnected after an abandoned reconnect`);
            }
          }
        }

        await new OAuthStatesUnscopedRepository(tx).deleteRow(record.id, tx);
      });
      // After the commit, so a rolled-back sweep sends nothing. A
      // first connect only: an abandoned repair sends nothing, so a `reauthorize` started with no
      // ending is a gap in the funnel by decision, not built here.
      if (abandoned) this.#captureAbandoned(abandoned);
      collected += 1;
    }
    return collected + (await this.#sweepOrphans(now, options.limit));
  }

  async #sweepOrphans(now: Date, limit: number): Promise<number> {
    const flows = new AbandonedFlowsRepository(this.#database.db);
    const before = new Date(now.getTime() - ORPHAN_AGE_MS);
    const deleted = await flows.deleteOrphanedConnects(before, limit);
    const reverted = await flows.revertOrphanedReconnects(before, now, limit);
    if (deleted.length + reverted > 0) {
      this.#logger.log(
        `collected ${deleted.length + reverted} connecting connection(s) that no state record pointed at ` +
          `(${deleted.length} deleted, ${reverted} returned to disconnected)`,
      );
    }
    for (const one of deleted) this.#captureAbandoned(one);
    return deleted.length + reverted;
  }

  #captureAbandoned(abandoned: AbandonedConnect): void {
    const source = funnelSourceOf(this.#registry, abandoned.sourceType);
    captureConnect(this.#analytics, this.#database.db, abandoned.accountId, source, "connect_failed", "connect", {
      reason: "abandoned",
      detail: "none",
    });
  }
}
