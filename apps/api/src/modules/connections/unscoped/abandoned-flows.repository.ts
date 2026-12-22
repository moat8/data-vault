import { and, eq, exists, inArray, isNotNull, isNull, lt, notExists, or, sql } from "drizzle-orm";
import type { DbExecutor } from "../../../platform/db/database.js";
import { vaults } from "../../identity/vaults.table.js";
import { connections } from "../connections.table.js";
import { oauthStates } from "../oauth-states.table.js";
import { pushRegistrations } from "../push-registrations.table.js";

/**
 * ⚠ **What an expired flow owes the Connection it abandoned**, written where cron can reach it: `unscoped/`, because
 * housekeeping runs across every Vault at once with no principal and therefore no `VaultScope`.
 *
 * The rule the two methods encode, stated once so neither has to restate it:
 *
 * > **A flow moves a Connection's state only when the move is reversible without inventing a
 * > transition.**
 *
 * | Flow started from | Connection during the flow | On expiry |
 * |---|---|---|
 * | nothing (a first connect) | created in `connecting` | **`deleteAbandonedConnect`** — hard-delete |
 * | `disconnected` | `beginReconnect` → `connecting` | **`revertToDisconnected`** — already legal |
 * | `needs_reconnect` | stays `needs_reconnect` | nothing to repair |
 * | `active` (re-authorizing for a scope change) | stays `active` | nothing; the live credential was never touched |
 *
 * The bottom two rows are why `ConnectionLifecycleService.beginReconnect` is narrowed to
 * `disconnected`: with that narrowing `connecting` means exactly one thing — *a
 * Connection that has never held a credential* — and no new transition is needed anywhere. The
 * alternative, moving every re-authorization to `connecting`, would need a `connecting →
 * needs_reconnect` edge that `connection-state.ts` excludes on purpose plus a `previous_state`
 * column to know where to go back to.
 *
 * ## Why the first connect is deleted rather than moved to `disconnected`
 *
 * It never held a credential, so it never wrote a Manifest row — and `purgeConnection`'s
 * `manifest_version` bump would therefore be **pure churn on every Device** for an abandoned click.
 * A `disconnected` row would also sit in the user's Connections list forever, saying nothing.
 *
 * Both methods are safe to run without a scope because neither takes a caller-supplied vault: they
 * are handed the id of a row the sweep just read out of `oauth_states`, and each carries its own
 * `state` predicate so a Connection that moved between the read and the write is left alone.
 *
 * ## ⚠ Why both repairs also re-check `oauth_states.used_at`, in SQL
 *
 * The sweep decides from the rows `claimExpired` returned, and `record.usedAt` in that result is a
 * **snapshot**. Between the read and the repair, a callback can arrive and burn the row — and with a
 * single clock that window looks unreachable, because a row is only claimed once `expires_at` has
 * passed and a callback can only burn one while `expires_at > now()`. **cron and api are separate
 * processes**, so there is not a single clock: a cron whose clock runs ahead claims a row
 * the api still considers live, and `deleteAbandonedConnect` then hard-deletes a Connection whose
 * callback is mid-exchange — after the burn, before `completeConnect`, when the row is still
 * `connecting` and its own `state = 'connecting'` guard therefore does not help.
 *
 * So the predicate the repairs need is not *"was it unused when we looked"* but *"is it unused
 * now"*, and the only place that question has one answer is the statement itself. The `exists`
 * clause below is that, and it needs no lock: one statement, one snapshot, and the burn is itself a
 * conditional update on the same row.
 */
/** What `deleteAbandonedConnect` removed: the Source and the Account the funnel names it by. */
export interface AbandonedConnect {
  readonly sourceType: string;
  readonly accountId: string;
}

export class AbandonedFlowsRepository {
  readonly #db: DbExecutor;

  constructor(db: DbExecutor) {
    this.#db = db;
  }

  /**
   * Hard-deletes a Connection that is **still** `connecting` and whose flow is **still** unspent.
   *
   * The `state = 'connecting'` predicate is the first guard, not a filter: a callback that landed
   * while the sweep was running has already moved the row to `active`, and deleting it then would
   * delete a working Connection. The `oauth_states` predicate is the second, and it covers the
   * window the first cannot — see the header. `manifest_files.connection_id` is `on delete no
   * action`, so a row that somehow *had* exported files would make this statement fail loudly rather
   * than silently strand a Manifest, which is the direction we want the mistake to point.
   *
   * Answers the deleted row's Source and its Vault's Account, for the funnel's `abandoned`
   *  — read in the same statement, as the sweep has no scope to ask with.
   */
  async deleteAbandonedConnect(
    connectionId: string,
    stateId: string,
    db: DbExecutor = this.#db,
  ): Promise<AbandonedConnect | undefined> {
    const rows = await db
      .delete(connections)
      .where(and(eq(connections.id, connectionId), eq(connections.state, "connecting"), unspentFlow(db, stateId)))
      .returning({
        sourceType: connections.sourceType,
        accountId: sql<string>`(select ${vaults.accountId} from ${vaults} where ${vaults.id} = ${connections.vaultId})`,
      });
    return rows[0];
  }

  /**
   * **The compensating delete for a `POST /api/dashboard/connections` whose flow never started** — no `state` row
   * exists, so there is none to check.
   *
   * A separate method rather than an optional argument, because the two are different claims. The
   * sweep says *"this flow expired unspent"*; this says *"this flow was never written"*, and a
   * caller that could pass `undefined` for the state id would be able to spell the sweep's claim
   * without its evidence. `ConnectService.create` is its only caller and reports its own failure
   * loudly [`connect.service.ts`'s `compensateUnstartedConnect`].
   */
  async deleteUnstartedConnect(connectionId: string, db: DbExecutor = this.#db): Promise<boolean> {
    const rows = await db
      .delete(connections)
      .where(and(eq(connections.id, connectionId), eq(connections.state, "connecting")))
      .returning({ id: connections.id });
    return rows.length > 0;
  }

  /** Puts a re-authorization that started from `disconnected` back where it started. */
  async revertToDisconnected(
    connectionId: string,
    stateId: string,
    at: Date,
    db: DbExecutor = this.#db,
  ): Promise<boolean> {
    const rows = await db
      .update(connections)
      .set({ state: "disconnected", updatedAt: at })
      .where(and(eq(connections.id, connectionId), eq(connections.state, "connecting"), unspentFlow(db, stateId)))
      .returning({ id: connections.id });
    return rows.length > 0;
  }

  /**
   * ⚠ **The orphans: `connecting` for over an hour with no `state` row pointing at them**.
   *
   * Everything above walks `oauth_states`, so a Connection that lost its record without its repair
   * — rows from before 2026-08-07, a callback that threw past the burn, a refused flow whose repair
   * failed — was a row no sweep would ever find. These two statements find them from the other
   * side, by the header's own table: a first connect is deleted, a reconnect from `disconnected`
   * goes back there.
   *
   * **Which is which is `granted_scopes` and `provider_account_id`, not the Vault folder column.**
   * That one is `null` for every Source but four even after a connect that worked, so it cannot tell
   * a first connect from a revived tombstone. `granted_scopes` is written at every callback that completed
   * and nulled by nothing; `provider_account_id` is bound at the same moment and nulled only by
   * `releaseProviderAccount`. Both still `null` is a row that never completed: nothing to purge, so
   * delete it. Either one set is a row that once held a credential: back to `disconnected`.
   *
   * Every predicate is in the statement itself — state, age, the missing record — so a callback or
   * a new flow landing between the pick and the write leaves the row alone. The hour is far past
   * the 10-minute flow, so no live callback can be caught.
   */
  async deleteOrphanedConnects(before: Date, limit: number): Promise<readonly AbandonedConnect[]> {
    return this.#db
      .delete(connections)
      .where(and(orphaned(before), neverCompleted, inArray(connections.id, this.#pick(before, neverCompleted, limit))))
      .returning({
        sourceType: connections.sourceType,
        accountId: sql<string>`(select ${vaults.accountId} from ${vaults} where ${vaults.id} = ${connections.vaultId})`,
      });
  }

  /** The other half of {@link deleteOrphanedConnects}: a reconnect's orphan returns to `disconnected`. */
  async revertOrphanedReconnects(before: Date, at: Date, limit: number): Promise<number> {
    const onceCompleted = or(isNotNull(connections.grantedScopes), isNotNull(connections.providerAccountId));
    const rows = await this.#db
      .update(connections)
      .set({ state: "disconnected", updatedAt: at })
      .where(and(orphaned(before), onceCompleted, inArray(connections.id, this.#pick(before, onceCompleted, limit))))
      .returning({ id: connections.id });
    return rows.length;
  }

  /** At most `limit` orphan ids, so one run is bounded like every other chore's. */
  #pick(before: Date, kind: ReturnType<typeof and>, limit: number) {
    return this.#db
      .select({ id: connections.id })
      .from(connections)
      .where(and(orphaned(before), kind))
      .limit(limit);
  }
}

/** Never reached the end of a callback: no grant recorded, no account bound. */
const neverCompleted = and(isNull(connections.grantedScopes), isNull(connections.providerAccountId));

/** `connecting`, untouched since `before`, and no `state` row — spent or not — pointing at it. */
function orphaned(before: Date) {
  return and(
    eq(connections.state, "connecting"),
    lt(connections.updatedAt, before),
    notExists(sql`(select 1 from ${oauthStates} where ${oauthStates.connectionId} = ${connections.id})`),
    notExists(sql`(select 1 from ${pushRegistrations} where ${pushRegistrations.connectionId} = ${connections.id})`),
  );
}

/** *This `state` row is still unburned* — evaluated in the same statement as the repair it guards. */
function unspentFlow(db: DbExecutor, stateId: string) {
  return exists(
    db
      .select({ one: oauthStates.id })
      .from(oauthStates)
      .where(and(eq(oauthStates.id, stateId), isNull(oauthStates.usedAt))),
  );
}
