import { ALL_CONNECTIONS, type ConnectionScope } from "../../platform/db/scope/connection-scope.js";
import { type SQL, and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { DbExecutor } from "../../platform/db/database.js";
import { ownedByVault, vaultIdFor } from "../../platform/db/scope/vault-owned.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import type { ReadFailureKind } from "../vault/enumeration.js";
import { newUuidV7 } from "../../platform/db/uuid.js";
import type { ConnectionState } from "./connection-state.js";
import { type ConnectionRow, type CursorReset, connections } from "./connections.table.js";

/**
 * The `connections` table's rows. **Every method takes the scope first**; there is no overload without one and no `vaultId` parameter
 * anywhere, which `test/scope-first-parameter.test.ts` re-checks over the whole tree.
 *
 * The state *machine* is not here — it is `connection-lifecycle.service.ts`, over these methods and
 * a transaction. The split is the same one `manifest-files.repository.ts` and
 * `reconciliation.service.ts` already draw, and for the same reason: a transition that also has to
 * purge a Manifest slice and bump a version is a policy over several tables, and a repository that
 * knew about that would be the god-file this architecture exists to avoid.
 *
 * `updateState` therefore takes the state it expects to find. That is not optimistic locking for
 * its own sake: two workers deciding "this Connection is broken" concurrently must not both write,
 * and a transition validated against a row read a moment ago is a transition validated against
 * nothing.
 */

/**
 * ⚠ **A position can only be *lost* by a Connection that had one**.
 *
 * The two connect-path widenings below null the cursor unconditionally — correctly: that is what
 * makes the next read re-enumerate rather than trust a token issued for a narrower aperture. What
 * they must not do unconditionally is stamp the **display fact** beside it. `cursor_reset` is a
 * sentence shown to a person — *"the saved position was lost on 3 August"* — and
 * `toConnectionView` returns it whatever the reason says, so a Connection that has never held a
 * cursor (a first connect, a Source that stores none, a row a disconnect already cleared) was being
 * told it had lost something it never had.
 *
 * So the stamp is a `case` rather than a value, evaluated by Postgres against the **old** row inside
 * the same statement — no second round trip, and no window in which a concurrent read could store a
 * cursor between the question and the write. With no position to lose, whatever `cursor_reset`
 * already said stays: a **true** earlier discard [`recordCursorReset`] is not made false by a
 * widening that took nothing.
 */
function cursorResetIfThereWasOne(reset: CursorReset): SQL {
  return sql`case when ${connections.cursor} is null then ${connections.cursorReset} else ${JSON.stringify(reset)}::jsonb end`;
}

/**
 * ⚠⚠ **What a Connection's two name columns are written from, and the only vocabulary any caller
 * above this file has for them**.
 *
 * One fact — *the account, as a person reads it* — with two homes and two lifetimes, so it arrives as
 * one value plus the question that decides the second home. The columns themselves are this file's
 * business and nobody else's; `test/path-name-is-only-a-path.test.ts` is what keeps it that way.
 *
 * - **`label`** goes to `account_label` and is free to follow a rename.
 * - **`entersPath`** is the Source's declaration (`display.accountNameInPaths`, through
 *   `nameEntersPathFor`): when it is set the same value is **frozen** into the folder column, because
 *   that Source's Vault paths read it — and where there is no label, its `orElse`, the Source type's
 *   own name, is frozen instead, because a folder with no name is a Connection no read can place a
 *   file for. When it is `false` the folder column stays `null`, which is every Source but four.
 *
 * `null` for `label` is *there is genuinely nothing to say*: a Connection still `connecting`, or a
 * Source that names no account and was asked for no name.
 */
export interface ConnectionNameAtConnect {
  readonly label: string | null;
  readonly entersPath: false | { readonly orElse: string };
}

/**
 * The two columns, from the one fact. At `create` the folder column is written outright; at connect
 * it is written through a `coalesce` — see {@link ConnectionsRepository.updateState}.
 */
function nameColumns(name: ConnectionNameAtConnect): { accountLabel: string | null; pathName: string | null } {
  return { accountLabel: name.label, pathName: name.entersPath === false ? null : (name.label ?? name.entersPath.orElse) };
}

export interface CreateConnectionInput {
  /**
   * ⚠ **The row's id, when the caller already minted one**.
   *
   * The pasted-token create asks the provider who a credential belongs to **before** it writes
   * anything, and that call meters against a connection-scoped budget bucket — so the id exists
   * before the insert and this row has to carry the same one. Every other caller omits it and gets
   * the UUIDv7 below, which is what it always did.
   */
  readonly id?: string;
  readonly sourceType: string;
  /** The account as a person reads it — see {@link ConnectionNameAtConnect}. */
  readonly name: ConnectionNameAtConnect;
  readonly config: Record<string, unknown>;
  readonly state: ConnectionState;
  /** `undefined` until the flow has been to the provider — see `connections.table.ts`. */
  readonly providerAccountId?: string;
}

export class ConnectionsRepository {
  /** Disabling OCR changes no rendering proofs or cursor; the next enable must admit a revision again. */
  async forgetOcrRevision(scope: VaultScope, connectionId: string): Promise<ConnectionRow> {
    const [row] = await this.#db.update(connections).set({ converterOcrRevision: null })
      .where(and(ownedByVault(connections, scope), eq(connections.id, connectionId))).returning();
    if (!row) throw new Error("OCR revision subject disappeared");
    return row;
  }
  /** Caller holds the Connection lock; no source selection, identity or delivery bytes change. */
  async admitOcrRevision(scope: VaultScope, connectionId: string, revision: string): Promise<ConnectionRow> {
    const [row] = await this.#db.update(connections).set({ converterOcrRevision: revision, cursor: null })
      .where(and(ownedByVault(connections, scope), eq(connections.id, connectionId))).returning();
    if (!row) throw new Error("OCR revision subject disappeared");
    return row;
  }
  readonly #db: DbExecutor;

  constructor(db: DbExecutor) {
    this.#db = db;
  }

  async create(scope: VaultScope, input: CreateConnectionInput): Promise<ConnectionRow> {
    const rows = await this.#db
      .insert(connections)
      .values({
        id: input.id ?? newUuidV7(),
        vaultId: vaultIdFor(scope),
        sourceType: input.sourceType,
        ...nameColumns(input.name),
        config: input.config,
        state: input.state,
        providerAccountId: input.providerAccountId ?? null,
      })
      .returning();
    const row = rows[0];
    if (!row) throw new Error("connections.create wrote no row");
    return row;
  }

  /**
   * ⚠ **Removes a Connection whose first connect never completed** — `create`'s undo, and the only
   * `delete` in this file.
   *
   * `state = 'connecting'` is the whole guard and it is a guard rather than a filter: after
   * `beginReconnect` that state also belongs to a Connection the user *had* connected, so the
   * predicate that makes this safe is the caller's — only a flow whose `purpose` is `connect` created
   * the row it is deleting, and a `reauthorize` flow's Connection is returned to `disconnected`
   * instead [`ConnectionLifecycleService.abandonRefusedFlow`]. A callback that landed while this ran
   * has already moved the row to `active`, matches nothing, and gets a `false` rather than losing a
   * working Connection.
   *
   * `manifest_files.connection_id` is `on delete no action`, so a row that somehow *had* exported
   * files makes this statement fail loudly instead of silently stranding a Manifest — the direction
   * we want the mistake to point. `oauth_states.connection_id` is `on delete cascade`, so the burned
   * record of the flow that failed goes with it and the sweep has one fewer row to collect.
   *
   * The scoped twin of `unscoped/abandoned-flows.repository.ts`'s `deleteAbandonedConnect` and
   * `deleteUnstartedConnect`, which say the same thing about a flow that **expired** and one that was
   * **never written** — cron has no principal and therefore no scope, and this caller has
   * one and must not be able to forget it.
   */
  async deleteUnfinishedConnect(scope: VaultScope, connectionId: string): Promise<boolean> {
    const rows = await this.#db
      .delete(connections)
      .where(
        and(
          ownedByVault(connections, scope),
          eq(connections.id, connectionId),
          eq(connections.state, "connecting" satisfies ConnectionState),
        ),
      )
      .returning({ id: connections.id });
    return rows.length > 0;
  }

  async findById(scope: VaultScope, connectionId: string): Promise<ConnectionRow | undefined> {
    const rows = await this.#db
      .select()
      .from(connections)
      .where(and(ownedByVault(connections, scope), eq(connections.id, connectionId)))
      .limit(1);
    return rows[0];
  }

  /**
   * ⚠⚠ **The row lock a disconnect takes before it touches anything**.
   *
   * A
   * disconnect and a landing read are two transactions that write the same Connection's Manifest
   * slice, and under READ COMMITTED nothing else makes their interleavings unreachable. A plain
   * `select` inside a transaction does not stop the other one committing underneath it, and a
   * predicate carried on each write statement does not either — the loser can commit after the
   * winner's last statement and before its `commit`. Only mutual exclusion on **one** row does.
   *
   * **Lock order is always `connections` first**, in both transactions, which is why there is no
   * deadlock to reason about: `disconnect` takes it here and `reconcile` takes it in
   * {@link lockIfLive}, and neither takes any other row lock before it.
   *
   * It is a lock and **not** a guard: it says nothing about the state, because a disconnect is
   * legal from three of the four and `requireTransition` is where that is decided. Its caller must
   * be inside a transaction — a lock taken in autocommit is released by the next statement, which
   * would leave the sentence above true of nothing.
   */
  async lockById(scope: VaultScope, connectionId: string): Promise<ConnectionRow | undefined> {
    const rows = await this.#db
      .select()
      .from(connections)
      .where(and(ownedByVault(connections, scope), eq(connections.id, connectionId)))
      .limit(1)
      .for("update");
    return rows[0];
  }

  /**
   * ⚠⚠ **The row lock *and* the episode predicate a landing read takes as one statement**
   *  — `ReconciliationService.reconcile`'s first statement, and the only thing
   * standing between a read that succeeded while somebody pressed *Disconnect* and a Manifest slice
   * for a Connection that no longer holds one.
   *
   * **The episode is `connections.connected_at`**, which is already the value that names *this
   * attachment*: every path to `active` writes it (`completeConnect`, `reconnect`) and every path
   * out of it nulls it (`disconnect`, `abandonRefusedFlow`). A read only ever starts from `active`,
   * so the value a reader carries is never null; a disconnect has nulled the column by the time this
   * runs, and a *reconnect* has written a **different** one — which is the case no state check can
   * see, because the row is `active` again and says nothing about which attachment the read belonged
   * to. Nothing writes the column mid-read: not `markNeedsReconnect` (its
   * `updateState` passes no `connectedAt`), not `recordCursorReset`, not a credential renewal.
   *
   * **`for update` and the predicate are one statement, and that ordering is the point.** Postgres
   * locks the row and then re-checks the qualification against the version it locked, so a read that
   * arrives while a disconnect is open **waits**, sees the committed `disconnected` row, matches
   * nothing, and answers `undefined` — without a second round trip and without a window between the
   * check and the writes it guards.
   *
   * ⚠ **The column is only ever written from a JavaScript `Date`** — `updateState`'s `connectedAt`,
   * and there is no `defaultNow()` on it and no SQL that sets it. That is what makes an equality
   * comparison safe: `timestamptz` keeps microseconds and `pg` hands a millisecond `Date` back, so a
   * value written by a `now()` would never equal the value a reader read. A default or a migration
   * that set this column in SQL would therefore refuse **every** landing read, silently.
   *
   * `active` is where a read starts, and
   * `needs_reconnect` is where the runtime may have moved it *during* the read. the Manifest was
   * not touched, the episode did not change, and the objects it exported are true. `connecting` and
   * `disconnected` are refused, and would be refused by the episode alone.
   */
  async lockIfLive(
    scope: VaultScope,
    connectionId: string,
    episode: Date | null,
  ): Promise<ConnectionRow | undefined> {
    // A caller with no episode is refused without a statement, which is what the predicate would
    // have answered anyway: SQL's `connected_at = null` is `unknown`, so it matches no row, live or
    // otherwise. The guard fails closed by the semantics of the comparison rather than by anybody
    // remembering a null check — this line only says so a round trip earlier. No production caller
    // reaches it: a read starts from `active`, and `active` has an episode.
    if (episode === null) return undefined;
    const rows = await this.#db
      .select()
      .from(connections)
      .where(
        and(
          ownedByVault(connections, scope),
          eq(connections.id, connectionId),
          inArray(connections.state, ["active", "needs_reconnect"] satisfies ConnectionState[]),
          eq(connections.connectedAt, episode),
        ),
      )
      .limit(1)
      .for("update");
    return rows[0];
  }

  /**
   * The uniqueness rule of `connections.table.ts`, as a query: one Connection per Source per
   * provider account.
   *
   * ⚠ **It is asked at the callback and nowhere earlier, and that is forced rather than chosen.**
   * `POST /api/dashboard/connections` cannot ask it: it runs **before** the browser has been to
   * Google, so there is no provider account to look up — that identity arrives from the
   * `providerAccount` slot at the
   * callback, which is the whole reason the slot exists. So a person who connects the
   * same Google account to the same Source twice gets a second consent trip and an answer at the
   * *second* callback, after they have granted.
   *
   * Its one caller is `ConnectionLifecycleService`'s bind, which asks **who holds this account**
   * before writing — because the two possible holders want opposite answers: a
   * `disconnected` row is a tombstone to release, and a live one is a refusal
   * (`ProviderAccountAlreadyConnected`). The unique index over
   * `(vault_id, source_type, provider_account_id)` is still underneath both, and still the only
   * thing that makes two concurrent callbacks safe — this read is a *decision*, not a lock.
   */
  async findByProviderAccount(
    scope: VaultScope,
    sourceType: string,
    providerAccountId: string,
  ): Promise<ConnectionRow | undefined> {
    const rows = await this.#db
      .select()
      .from(connections)
      .where(
        and(
          ownedByVault(connections, scope),
          eq(connections.sourceType, sourceType),
          eq(connections.providerAccountId, providerAccountId),
        ),
      )
      .limit(1);
    return rows[0];
  }

  /** Bounded metadata for instruction invalidation; no credentials or provider content. */
  async instructionInputs(scope: VaultScope, connectionScope: ConnectionScope): Promise<(Pick<ConnectionRow, "id" | "sourceType" | "config" | "accountLabel" | "pathName" | "providerAccountId"> & { catalogRevision: string | null })[]> {
    return this.#db.select({
      id: connections.id, sourceType: connections.sourceType, config: connections.config,
      accountLabel: connections.accountLabel, pathName: connections.pathName, providerAccountId: connections.providerAccountId,
      catalogRevision: connections.instructionCatalogRevision,
    }).from(connections).where(and(ownedByVault(connections, scope),
      connectionScope === ALL_CONNECTIONS ? undefined : inArray(connections.id, connectionScope),
    )).orderBy(asc(connections.id)).limit(1025);
  }

  /** Caller holds lockIfLive for the read's attachment episode. */
  async saveInstructionCatalog(scope: VaultScope, connectionId: string, catalog: { readonly revision: string; readonly sealed: Uint8Array } | undefined): Promise<void> {
    await this.#db.update(connections).set({
      instructionCatalogRevision: catalog?.revision ?? null, instructionCatalogSealed: catalog?.sealed ?? null, updatedAt: new Date(),
    }).where(and(ownedByVault(connections, scope), eq(connections.id, connectionId)));
  }

  async instructionCatalog(scope: VaultScope, connectionId: string): Promise<Uint8Array | undefined> {
    const [row] = await this.#db.select({ sealed: connections.instructionCatalogSealed }).from(connections)
      .where(and(ownedByVault(connections, scope), eq(connections.id, connectionId))).limit(1);
    return row?.sealed ?? undefined;
  }

  async list(scope: VaultScope): Promise<ConnectionRow[]> {
    return this.#db
      .select()
      .from(connections)
      .where(ownedByVault(connections, scope))
      // `id` breaks a tie on `created_at`, so the Sources screen's order — and the help assistant's
      // "Gmail 2", which is numbered in it — is the same on every read [assistant-status.ts].
      .orderBy(asc(connections.createdAt), asc(connections.id));
  }

  /** Every Connection id of one Vault, and nothing else — what the dashboard asks the queue about. */
  async listIds(scope: VaultScope): Promise<string[]> {
    const rows = await this.#db.select({ id: connections.id }).from(connections).where(ownedByVault(connections, scope));
    return rows.map((row) => row.id);
  }

  /**
   * Writes a state, **only** over the state the caller had already validated the transition from.
   * Returns `undefined` when the row moved underneath — the caller re-reads and decides, rather
   * than this method guessing which of two concurrent transitions should win.
   *
   * ⚠ **It moves a state and it binds nothing**, and the missing parameter is the fix rather than an
   * omission. `changes` used to carry a `providerAccountId` that **no caller anywhere ever passed**,
   * and it was the one write in this file that could raise an uncaught `23505` from the
   * provider-account index — on the callback path, where the only `catch` for that violation guards
   * `bindProviderAccount` [`connection-lifecycle.service.ts`, `isProviderAccountCollision`]. From a statement nobody had thought of as a bind.
   *
   * So the bind has exactly one home. and one caller that knows how to answer a collision. A transition is not a
   * bind, and this signature is now what says so.
   *
   * ## ⚠ `name` is written with the move that makes a Connection live, and the folder half cannot move
   *
   * A redirect create knows the account only at the callback, so that is where a Connection's name is
   * first known and where it is written — with the transition, as `notices` already is. The label is written outright; the folder half is
   * written through `coalesce`, so a row that already has one keeps it whatever a later caller says.
   * That is the whole promise of the column, expressed as a statement rather than as a comment: a
   * second value there would move every file the Connection ever landed, on every Device.
   */
  async updateState(
    scope: VaultScope,
    connectionId: string,
    expected: ConnectionState,
    next: ConnectionState,
    changes: {
      readonly connectedAt?: Date | null;
      /** The Connection's notices, replaced with the move — a connect's probe set, or `[]` at disconnect. */
      readonly notices?: readonly string[];
      /** The account as a person reads it, now that it is known — see {@link ConnectionNameAtConnect}. */
      readonly name?: ConnectionNameAtConnect;
    } = {},
    expectedEpisode?: Date | null,
  ): Promise<ConnectionRow | undefined> {
    const named = changes.name === undefined ? undefined : nameColumns(changes.name);
    const rows = await this.#db
      .update(connections)
      .set({
        state: next,
        updatedAt: new Date(),
        ...(changes.connectedAt === undefined ? {} : { connectedAt: changes.connectedAt }),
        ...(changes.notices === undefined ? {} : { notices: [...changes.notices] }),
        ...(named === undefined
          ? {}
          : {
              accountLabel: named.accountLabel,
              ...(named.pathName === null ? {} : { pathName: sql`coalesce(${connections.pathName}, ${named.pathName})` }),
            }),
      })
      .where(
        and(ownedByVault(connections, scope), eq(connections.id, connectionId), eq(connections.state, expected), expectedEpisode === undefined ? undefined : expectedEpisode === null ? isNull(connections.connectedAt) : eq(connections.connectedAt, expectedEpisode)),
      )
      .returning();
    return rows[0];
  }

  /**
   * **A pass of this Connection landed**. Called from `RefreshService.#land`
   * once the Buffer holds the bytes and reconciliation has seen the enumeration — not when the read
   * was *started*, because a timestamp that moved on an attempt would make the failure line
   * unreachable.
   *
   * It writes the pass's two facts — when it began and how long it took — and reads none. In
   * particular it does **not** clear `last_read_failed_at`: the dashboard's line is `failed > read`,
   * so a later success is expressed by moving `last_read_at` past the failure rather than by erasing
   * the fact that one happened.
   *
   * ⚠ **No state predicate, and the reason is now the caller's rather than this method's**. It used to be *"a Connection disconnected while its read was in flight is a row
   * with no card, so refusing the stamp would buy nothing"*. after one, the row has a card again, and a
   * stamp here would tell the person *"last read. a moment ago"* over a Manifest that read was
   * refused permission to fill. `RefreshService.#land` therefore calls this only when
   * reconciliation was **not** refused, so the stamp cannot outlive the episode it describes; this
   * write stays unconditional, over the row its caller has just decided about under a lock.
   *
   * ⚠⚠ **An addressed read never calls this, nor `recordReadFailed`**. It was
   * half of it. The fetch still moved `last_read_at` on the same call, and that is the column the
   * fourteenth slot's floor is measured from — so every repair restarted the interval for the whole
   * Connection. Now the caller decides *pass or not* before it gets here (`RefreshService`'s
   * `Landing`), and every call here is a pass.
   *
   * ⚠ **`passMs` is `undefined` for a pass the body budget cut short, and then `last_pass_ms` keeps
   * what it had**. That pass lasted as long as the budget, not the corpus,
   * and the floor multiplies this column — so it is withheld, which is the column's own *"the last
   * **completed** pass"*. `last_read_at` is still written: the pass began, landed, and is floored.
   */
  async recordReadLanded(
    scope: VaultScope,
    connectionId: string,
    at: Date,
    passMs: number | undefined,
    /**
     * The notices the pass raised, written **in place of** the stored ones. A pass that lands always carries its set (`[]` when it raised none); `undefined` — what
     * `SourceReadOutcome` says for a read that is not a landed pass — leaves the stored ones alone.
     */
    notices: readonly string[] | undefined,
  ): Promise<void> {
    await this.#db
      .update(connections)
      // A read that landed clears the last failure's word: the explanation belongs to an episode,
      // and the episode is over. `last_read_failed_at` is deliberately left alone — "when did it
      // last fail" is history, "why is it failing" is state.
      .set({
        lastReadAt: at,
        ...(passMs === undefined ? {} : { lastPassMs: passMs }),
        lastReadOutcome: null,
        ...(notices === undefined ? {} : { notices: [...notices] }),
        updatedAt: at,
      })
      .where(and(ownedByVault(connections, scope), eq(connections.id, connectionId)));
  }

  /**
   * **How far back this Connection's archive reaches, written only when it moved**.
   *
   * ⚠⚠ **The `is distinct from` is the whole method.** The date is recomputed on every pass and is
   * the *same* date on almost all of them, so an unconditional write would be a fresh MVCC tuple per
   * pulse on the row `reconcile` locks with `select … for update` — which is the argument that
   * refused a progress column outright. Written this way it is about one write a day per
   * Connection: the predicate is what makes *at most once per read and only when it changes* a
   * property of the statement rather than a promise made by its caller. `is distinct from` and not
   * `<>`, because the column is `null` until the first measurement and `null <> '2026-06-11'` is not
   * `true`, it is `null` — so a plain inequality would never write the first value at all.
   *
   * Called from `RefreshService.#land` on the same branch as {@link recordReadLanded} and only for a
   * read that observed a floor; a read that observed none leaves the stored value alone, which is
   * *nothing was measured* and never *the floor moved up*.
   */
  async recordCoverageFrom(scope: VaultScope, connectionId: string, from: string | null, at: Date): Promise<void> {
    await this.#db
      .update(connections)
      .set({ coverageFrom: from, updatedAt: at })
      .where(
        and(
          ownedByVault(connections, scope),
          eq(connections.id, connectionId),
          sql`${connections.coverageFrom} is distinct from ${from}`,
        ),
      );
  }

  /**
   * **A pass of this Connection came back `failed`**. The mirror of
   * `recordReadLanded`, written where `SourceReadFailed` is raised — for a pass only,: a failed addressed read raises it too and writes nothing here.
   *
   * One failed read is enough for the person to be told; there is no counter here and none is
   * coming. The Source Runtime has already exhausted its own backoff before it
   * answers `failed`, and the next pulse clears the line within the pulse interval if the failure
   * was transient.
   */
  async recordReadFailed(scope: VaultScope, connectionId: string, at: Date, outcome: ReadFailureKind): Promise<void> {
    await this.#db
      .update(connections)
      .set({ lastReadFailedAt: at, lastReadOutcome: outcome, updatedAt: at })
      .where(and(ownedByVault(connections, scope), eq(connections.id, connectionId)));
  }

  /**
   * Binds a Connection to the provider account the authorization landed on — **once**.
   *
   * The `is null` in the predicate is the guard, not a convenience.
   * A Connection that already carries an account is refused here, and the service turns that into
   * the user-visible refusal.
   *
   * ⚠ **`credentialOwnerId` is bound in the same statement and is the guard's second input**. `null` where the provider has no
   * principal below the account — which is every Source shipped today, each of them *declaring* the
   * `null` rather than omitting it. The predicate stays `provider_account_id is null` and does not
   * grow a clause: the account is what a Connection is bound *by*, and the owner is a fact recorded
   * beside it.
   */
  async bindProviderAccount(
    scope: VaultScope,
    connectionId: string,
    providerAccountId: string,
    credentialOwnerId: string | null,
  ): Promise<ConnectionRow | undefined> {
    const rows = await this.#db
      .update(connections)
      // ⚠ **Both columns, one statement**. The owner is a
      // guard input about *this* account, so a row carrying one without the other would be a guard
      // comparing against a fact that belongs to nothing. It is a required parameter for the same
      // reason the slot's `credentialOwner` is required with an explicit `null`.
      .set({ providerAccountId, credentialOwnerId, updatedAt: new Date() })
      .where(
        and(
          ownedByVault(connections, scope),
          eq(connections.id, connectionId),
          isNull(connections.providerAccountId),
        ),
      )
      .returning();
    return rows[0];
  }

  /**
   * ⚠ **Releases a dead row's hold on a provider account**  — the tombstone half of the
   * rule `bindProviderAccount` enforces, and the only statement in this file that *un*-binds.
   *
   * `disconnect` leaves `provider_account_id` on the row it kills — for display, so
   * `GET /api/dashboard/connections/:id/config` can still say whose mailbox this was — and that is wrong
   * for the Vault, because the unique index is not partial and therefore lets a purged,
   * credential-less row block the ordinary *disconnect, then connect again* path for ever. ⚠ **This method is where that display fact is given up**, deliberately and not
   * as a side effect: an account is worth more to a Connection that can reach it than to a tombstone
   * that cannot, so the tombstone stops being able to say whose mailbox its purged files came from.
   * The sentence used to sit here justifying *keeping* the column, on the one statement that
   * removes it.
   *
   * ⚠ **It gives up the row's credential owner in the same statement too**. See the
   * comment on the `set` below: the two identity columns are one fact, and half of it left behind is
   * a fact about an account this row no longer holds.
   *
   * ⚠ **It gives up the row's saved position in the same statement, and that clause is load-bearing**
   * [F2 meeting F8]. A released tombstone still holds none of the things a `disconnected` row cannot
   * use — no files, no credential — but it *may still be reauthorized*, and with its account released
   * it takes the *not yet bound* branch and binds whichever account authorizes next. A `cursor` left
   * on it would be a position issued for the mailbox it has just yielded, handed to a **different**
   * mailbox's first read: for a census Source that is a quiescence token compared for equality
   * against a provider that never issued it (one wasted listing), and for a change-feed Source it is
   * a read that starts part-way through somebody else's corpus and never mentions the rest. The
   * purge already clears it [`ConnectionLifecycleService.disconnect`]; this clause is what makes the
   * claim unconditional for a row disconnected before that write existed.
   *
   * **The predicate is the whole guard, and every clause of it is load-bearing.** `state =
   * 'disconnected'` is what makes this incapable of touching a Connection anybody can see: a row
   * that came alive between the caller's read and this write matches nothing and the caller is told
   * so by a zero-row answer. `provider_account_id = $account` is the same protection against the
   * other direction — a row that was released and re-bound to something else in the window is not
   * this method's business. *a flow
   * moves a Connection's state only when the move is reversible*. the dead row stays
   * `disconnected`, and all it loses is a value it can no longer use.
   */
  async releaseProviderAccount(
    scope: VaultScope,
    connectionId: string,
    providerAccountId: string,
  ): Promise<ConnectionRow | undefined> {
    const rows = await this.#db
      .update(connections)
      // ⚠ **Both identity columns, together**. A tombstone that kept a live
      // `credential_owner_id` beside a null `provider_account_id` would carry an owner the guard
      // skips — it compares the owner only for a Connection whose account it recognised — and the
      // next authorization to reach this row takes the *not yet bound* branch and binds whatever
      // account it likes. The stale owner would then be a fact about a mailbox this row has yielded.
      .set({
        providerAccountId: null,
        credentialOwnerId: null,
        cursor: null,
        cursorReset: null,
        instructionCatalogRevision: null,
        instructionCatalogSealed: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          ownedByVault(connections, scope),
          eq(connections.id, connectionId),
          eq(connections.state, "disconnected" satisfies ConnectionState),
          eq(connections.providerAccountId, providerAccountId),
        ),
      )
      .returning();
    return rows[0];
  }

  /**
   * **What the provider actually granted, and what that does to the cursor**.
   *
   * Written at the callback, in the same transaction as the credential attachment and the state
   * transition, because the three are one fact: *this authorization landed, granting these scopes.*
   * A `granted_scopes` durable ahead of the credential it describes would be a Connection whose
   * stored grant belongs to a token that was never attached.
   *
   * *anything that widens what a Connection may
   * see invalidates its cursor; nothing that narrows it does.* A change feed announces changes, not
   * newly-visible things, so a widened aperture exposes a corpus no `changes.list` will ever mention.
   * The caller decides *whether* it widened by comparing against the stored set; this writes the
   * consequence, and writes `cursor_reset` beside it so `GET /api/dashboard/connections/:id/config`
   * can say **why** the next read is full rather than leaving a user to wonder about the quota — but only for a
   * Connection that had a position to lose [`cursorResetIfThereWasOne`].
   */
  async recordAuthorization(
    scope: VaultScope,
    connectionId: string,
    changes: {
      readonly grantedScopes: readonly string[] | null;
      readonly invalidateCursor: boolean;
      /** Display copy for `cursor_reset.reason`. Ignored unless the cursor is being cleared. */
      readonly cursorResetReason?: string;
      readonly at: Date;
    },
  ): Promise<ConnectionRow | undefined> {
    const rows = await this.#db
      .update(connections)
      .set({
        grantedScopes: changes.grantedScopes === null ? null : [...changes.grantedScopes],
        operationCapabilities: null,
        updatedAt: changes.at,
        ...(changes.invalidateCursor
          ? {
              cursor: null,
              cursorReset: cursorResetIfThereWasOne({
                at: changes.at.toISOString(),
                reason: changes.cursorResetReason ?? "the authorization widened this Connection",
              }),
            }
          : {}),
      })
      .where(and(ownedByVault(connections, scope), eq(connections.id, connectionId)))
      .returning();
    return rows[0];
  }

  /** Caller locks and verifies the captured attachment before persisting provider evidence. */
  async recordOperationEvidence(scope: VaultScope, connectionId: string, evidence: {
    readonly grantedScopes?: readonly string[];
    readonly capabilities?: Readonly<Record<string, boolean>>;
  }): Promise<void> {
    await this.#db.update(connections).set({
      ...(evidence.grantedScopes === undefined ? {} : {grantedScopes: [...evidence.grantedScopes]}),
      ...(evidence.capabilities === undefined ? {} : {operationCapabilities: sql`coalesce(${connections.operationCapabilities}, '{}'::jsonb) || ${JSON.stringify(evidence.capabilities)}::jsonb`}),
      updatedAt: new Date(),
    }).where(and(ownedByVault(connections, scope), eq(connections.id, connectionId)));
  }

  async clearOperationCapabilities(scope: VaultScope, connectionId: string): Promise<void> {
    await this.#db.update(connections).set({operationCapabilities: null, updatedAt: new Date()})
      .where(and(ownedByVault(connections, scope), eq(connections.id, connectionId)));
  }

  /**
   * **A config write, and the flag that makes it take effect**.
   *
   * `PUT /api/dashboard/connections/:id/config` replaces the whole bag. a partial merge into a `jsonb` document
   * whose shape the server does not know is ambiguity nobody can resolve later. and sets
   * `force_full_next_read` **when the caller says so**, because **the write deletes nothing**. The point is that removing a user's files never gains a second code path.
   *
   * ⚠ **Only when told, and never cleared here**. The caller
   * decides from the Source's declaration: a `pushOnly` read never has full coverage, so the flag —
   * which only a full-coverage read clears — would stay set for ever. `false` leaves the column as it
   * is rather than writing `false`: a save does not cancel a full read something else still owes.
   *
   * `invalidateCursor` is the other half of the same law the callback obeys: narrowing leaves the
   * cursor a valid position in the change log for the subtree that remains, and only a **widening**
   * clears it. The *display* fact beside the clear is conditional on there having been a position at
   * all [`cursorResetIfThereWasOne`]: a write that stamps `force_full_next_read` is reported on the
   * wire as `selection_changed`, and *"the saved position was lost"* about a Connection that never
   * held one is a second, contradictory sentence on the same card.
   */
  async updateConfig(
    scope: VaultScope,
    connectionId: string,
    config: Record<string, unknown>,
    changes: {
      readonly forceFullNextRead: boolean;
      readonly clearForceFull?: boolean;
      readonly invalidateCursor: boolean;
      readonly cursorResetReason?: string;
      readonly at: Date;
    },
  ): Promise<ConnectionRow | undefined> {
    const rows = await this.#db
      .update(connections)
      .set({
        config,
        ...(changes.forceFullNextRead ? { forceFullNextRead: true } : changes.clearForceFull ? { forceFullNextRead: false } : {}),
        updatedAt: changes.at,
        ...(changes.invalidateCursor
          ? {
              cursor: null,
              cursorReset: cursorResetIfThereWasOne({
                at: changes.at.toISOString(),
                reason: changes.cursorResetReason ?? "the selection widened",
              }),
            }
          : {}),
      })
      .where(and(ownedByVault(connections, scope), eq(connections.id, connectionId)))
      .returning();
    return rows[0];
  }

  /**
   * ⚠ **The runtime discarded a cursor**  — the third and last writer of
   * `cursor_reset`, and the one `connections.table.ts` names.
   *
   * That column's own comment says the fact is *"written by the runtime at the moment it discards a
   * cursor"*, and until this method existed the only writers were the two **connect-path** widenings
   * above. So the events that actually discard a cursor mid-read — a stored position the plugin
   * cannot parse, a `400` on a change-log poll, Drive's subtree-membership escalation — left no
   * trace at all, and `GET /api/dashboard/connections/:id/config` answered
   * `sync_mode_reason: "incremental"` about a Connection that had just been forced into a full
   * crawl. *A fact nobody can observe is a fact nobody will fix.*
   *
   * **It nulls `cursor` in the same statement**, which is the difference between this and the two
   * above: they invalidate a position the caller has decided is no longer wide enough, while this
   * one records a discard that has *already happened* in memory. Writing the reason without
   * clearing the column would leave the row claiming a position the runtime has thrown away, and a
   * read that then failed would hand the same unusable cursor to the next one for ever.
   *
   * `SourceRuntime.#recordCursorReset` is the only caller, and it treats a `undefined` answer — the
   * Connection left this Vault mid-read — as nothing to do.
   */
  async recordCursorReset(
    scope: VaultScope,
    connectionId: string,
    reset: { readonly reason: string; readonly at: Date },
  ): Promise<ConnectionRow | undefined> {
    const rows = await this.#db
      .update(connections)
      .set({
        cursor: null,
        cursorReset: { at: reset.at.toISOString(), reason: reset.reason } satisfies CursorReset,
        updatedAt: reset.at,
      })
      .where(and(ownedByVault(connections, scope), eq(connections.id, connectionId)))
      .returning();
    return rows[0];
  }

  /**
   * ⚠⚠ **The Manifest was purged, so the position that described it is purged with it**.
   *
   * The fourth and last writer of `cursor`, and the only one whose subject is the *corpus on disk*
   * rather than the aperture or the read. `recordReadPosition` stores a position **after** the
   * Manifest rows it describes, because a cursor ahead of the Manifest means the next read starts
   * past objects whose files never landed. `disconnect` deletes every one of those rows. The same
   * sentence therefore obliges this statement: a position that survives the Manifest it was written
   * behind is exactly the forbidden state, arrived at from the other end.
   *
   * ⚠ **The failure it prevents, which was live on this branch.** `disconnected → connecting →
   * active` is a legal path and `connection-state.ts` describes it as *"the files were deleted and
   * will be re-exported"*. For a **census** Source that was simply false: the stored cursor is a
   * quiescence token  — a value compared for equality against the provider's current
   * state, whose only power is to let a read decline to enumerate at all — so a mailbox that had not
   * moved since the disconnect made the first read after the reconnect `incremental`, the equality
   * held, and the census was **declined**. No listing, no diff, not one file, `last_read_failed_at`
   * null and a dashboard card saying everything is fine. It repaired itself only when unrelated mail
   * arrived, which for an archive mailbox is never — and `fullEveryMs`, the 24-hour backstop that
   * had been hiding it, was deleted in the same branch that added the Source needing it. A change-feed Source fails the same way one step later: the first read after the
   * reconnect asks for *what changed since* a position whose objects are all gone from the Manifest,
   * and everything that did not change is never mentioned again.
   *
   * **The saved position and guide catalog die with the purged corpus.** `cursor_reset` goes too, because
   * it is a display fact *about* a position (*"the saved position was lost on 3 August"*) and must
   * not outlive its subject — the same rule `recordReadPosition` obeys when it clears the column on
   * storing a cursor. `force_full_next_read` is **not** set: a null cursor already answers `full` for
   * every enumerating Source (`SourceRuntime`'s `#initialMode`), and that flag's meaning on the wire
   * is `sync_mode_reason: "selection_changed"` [`connections-view.ts`] — *"you narrowed the
   * selection"* about a Connection nobody narrowed. `last_full_read_at` stays: it records what
   * happened, and a disconnect does not un-happen it.
   *
   * No state predicate and no returned row, for `recordReadLanded`'s reason: both callers have just
   * read the row, a Connection that left the Vault in between is nothing to do, and adding a race to
   * a write that has none buys nothing.
   */
  async forgetReadPosition(scope: VaultScope, connectionId: string, at: Date): Promise<void> {
    await this.#db
      .update(connections)
      .set({ cursor: null, cursorReset: null, instructionCatalogRevision: null, instructionCatalogSealed: null, updatedAt: at })
      .where(and(ownedByVault(connections, scope), eq(connections.id, connectionId)));
  }

  /**
   * ⚠ **Where a read leaves off, written last**.
   *
   * The two methods above are the *connect* path's — a cursor dying because an aperture widened.
   * This is the **read** path's, and it is the only place a cursor is ever stored. Its one caller is
   * `ReconciliationService.reconcile`, which calls it as the final statement of the transaction that
   * replaced the Manifest slice, so that the cursor is durable **after** the rows it describes and
   * never before them: a cursor ahead of the Manifest means the next read starts past objects whose
   * files never landed, and no later read ever mentions them again. That ordering is the entire
   * defence, which is why the method exists rather than a `set cursor = …` in the service.
   *
   * **`fullCoverage` is the caller's deletion gate, handed over verbatim** — not a second reading of
   * the enumeration. `last_full_read_at` therefore stamps on exactly the reads that were allowed to
   * delete, which is what makes the clock that *schedules* a deletion-capable read and the predicate
   * that *permits* one incapable of drifting: they are one boolean and one column. Stamping on "the
   * mode was full" instead would restart the timer for a read a `forbidden` skip had downgraded, and
   * a Connection with one permanently unreadable folder would never delete again, invisibly.
   *
   * `force_full_next_read` clears on the same flag and for the same reason: what a narrowed
   * selection needed was a **complete** read, and this is the read that was one.
   *
   * Three things it deliberately does not do:
   *
   * - **It does not null a cursor.** `cursor: undefined` means *this read recorded none* — an
   *   `alwaysFull` Source records none on every read — and clearing the stored position then would
   *   turn every full read into a permanent full crawl. Invalidation has its own two callers above.
   * - **It does not write when there is nothing to write.** An addressed read (`prepare: byObject`)
   *   records no cursor and never reaches full coverage, so it produces no statement at all rather
   *   than an `updated_at` touch per repaired file.
   * - **It does not check the state, because its caller's transaction has**. This
   *   used to say the check was unnecessary — a Connection the same read moved to `needs_reconnect`
   *   never gets here, since `SourceRuntime` returns `cursor: undefined` on that path and
   *   reconciliation refuses a failed read before opening a transaction — which answered the wrong
   *   question: the Connection this write can land on wrongly is one that was **disconnected** or
   *   **reconnected** while the read ran, and no predicate here could see the second. `reconcile`
   *   now opens with `lockIfLive`, so by the time this statement runs the row is locked and is
   *   still the attachment episode the read began under.
   *
   * `cursor_reset` is cleared whenever a cursor is stored  — the display fact is
   * *"the saved position was lost"*, and it stops being true the moment there is one again.
   */
  async recordReadPosition(
    scope: VaultScope,
    connectionId: string,
    changes: {
      /** What the read recorded, or `undefined` when it recorded none. Never `null`. */
      readonly cursor: string | undefined;
      /** The caller's own `refusal === undefined` — the read both completed and covered the whole Connection. */
      readonly fullCoverage: boolean;
      readonly at: Date;
    },
  ): Promise<ConnectionRow | undefined> {
    const cursor = changes.cursor;
    if (cursor === undefined && !changes.fullCoverage) return undefined;
    const rows = await this.#db
      .update(connections)
      .set({
        updatedAt: changes.at,
        ...(cursor === undefined ? {} : { cursor, cursorReset: null }),
        ...(changes.fullCoverage ? { lastFullReadAt: changes.at, forceFullNextRead: false } : {}),
      })
      .where(and(ownedByVault(connections, scope), eq(connections.id, connectionId)))
      .returning();
    return rows[0];
  }
}
