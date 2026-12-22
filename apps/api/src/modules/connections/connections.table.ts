import { boolean, date, integer, jsonb, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { bytea, idColumn, stateColumn, timestampColumns, vaultIdColumn } from "../../platform/db/columns.js";
import { vaults } from "../identity/vaults.table.js";
import type { ConnectionState } from "./connection-state.js";

/**
 * The one display-only fact behind *"Google Drive is being read in full every time — the saved
 * position was lost on 3 August; this costs quota but loses nothing"*. Read by
 * `GET /api/dashboard/connections/:id/config` to derive `sync_mode_reason: "cursor_lost"`, and cleared by
 * `recordReadPosition` the moment a cursor is stored again — so the display fact stops being true
 * exactly when it stops being true.
 *
 * **Three writers, and each one nulls `cursor` in the same statement**, because a `cursor_reset`
 * standing beside a stored position would be a display fact contradicting the row it describes:
 *
 * - `ConnectionsRepository.recordCursorReset` — the **runtime**, at the moment it discards a cursor
 *   mid-read [`SourceRuntime.#recordCursorReset`]. This is the writer this comment claimed before
 *   it had one: until that method existed the only writers were the two connect-path widenings
 *   below, so a `cursorInvalid` — **Calendar's `410 fullSyncRequired` against an expired
 *   `syncToken`** is the live example, now that Drive has no change feed and no cursor to lose
 *   [wave 6] — left no trace at all and `GET /api/dashboard/connections/:id/config` reported
 *   `incremental` about a Connection that had just been forced into a full crawl.
 * - `recordAuthorization` and `updateConfig` — the **connect path's** two widenings, where a caller
 *   has compared the new aperture against the stored one and decided the position no longer covers
 *   it. Both write the reason only when they clear the column.
 *
 * ⚠ **Two statements clear `cursor` and write *no* reason, and the asymmetry is deliberate**: `forgetReadPosition` (the purge — a `disconnect`, and the `beginReconnect` that follows
 * one) and `releaseProviderAccount` (a tombstone yielding its mailbox). Both null `cursor_reset`
 * beside `cursor` rather than stamping it, because this pair is a display fact **about a position**
 * — *"the saved position was lost on 3 August; this costs quota but loses nothing"* — and after a
 * purge there is no corpus for it to have lost nothing from. The truthful line for such a row is the
 * one it gets: `never_read` [`connections-view.ts`].
 *
 * ⚠ **The runtime's writer skips a census Source, and the view ignores the column for one**. A census Source's cursor is a *quiescence token* —
 * a note that the corpus had not changed — rather than a position, so discarding it costs one extra
 * listing and nothing else, and the sentence at the top of this comment would be false about it. The
 * two widenings above still stamp the column for every Source, because they still null `cursor` and
 * that is what makes the next read re-list; `connections-view.ts` answers `census` ahead of
 * `cursor_lost` so the display fact never becomes that sentence.
 *
 * Declared beside the column rather than in a module file of its own, because it has exactly one
 * home and one reader. `at` is an ISO-8601 instant inside a `jsonb` document, **not** a
 * `timestamptz`: this pair is never a predicate, never joined on and never indexed, which is what
 * makes a document column the right choice for it rather than the lazy one. `backend-core` built
 * `last_refresh_error` with no reader, and a fact nobody can observe is a fact nobody will fix.
 */
export interface CursorReset {
  readonly at: string;
  readonly reason: string;
}

/**
 * A **Connection** — what the user means by "my Gmail is connected": a stable id, the
 * selections made inside the Source, and the paths its files occupy in the Vault. It is the unit
 * reconciliation replaces and the unit disconnection purges, and it is what `manifest_files.
 * connection_id` has been pointing at, unconstrained, since L3.
 *
 * ## The foreign key this table finally gives `manifest_files`, and the action it must not have
 *
 * `manifest_files.connection_id` has been `uuid NOT NULL` with no `REFERENCES`, waiting for this table. A
 * Device would read an unchanged version over a Manifest that had lost rows and conclude nothing
 * had changed. The purge that is allowed to delete those rows is
 * `ReconciliationService.purgeConnection`, which deletes, expires the now-unreferenced Buffer
 * objects and bumps the version in **one** transaction.
 *
 * A Connection row is therefore never hard-deleted while it has Manifest rows: `disconnected` is a
 * state, and the purge runs before the state is written.
 *
 * "Reconnect must land on the same provider account… If the user authorizes a different mailbox,
 * that is a *new Connection*, not a reconnect, and the attempt is refused." That guard needs the
 * account identity captured at authorization to be somewhere it can be compared, so it is a column
 * here rather than a key inside `config` — `config` is the plugin's, validated by the plugin's
 * `configSchema`, and a security guard reading a field out of a plugin-owned bag would be a guard a
 * plugin could redefine. It is nullable because a Connection in `connecting` has not been to the
 * provider yet.
 *
 * The unique index over `(vault_id, source_type, provider_account_id)` is the same rule stated to
 * the database: one Connection per Source per provider account. Postgres treats NULLs as distinct,
 * so any number of half-finished `connecting` rows coexist, which is correct — they are attempts,
 * not grants.
 *
 * ## `config` is `jsonb` and the plugin owns its shape
 *
 * One `z.object({...})` per Source drives validation, the TypeScript type and the connect form. Nothing in this table or its repository parses it; the registry does, at
 * the edge, so a Source's configuration cannot be half-validated in two places.
 *
 * Drive's in-Source selection lives **inside** that bag, as `config.selection`  —
 * no column and no table, which is also why it survives a reconnect for free: `reconnect` writes
 * the credential and the state and nothing else.
 *
 * ## Where a cursor lives — five columns, and one predicate governing two things
 *
 * `SourceRuntime.read` has returned a cursor since L4 and nothing stored it, so every `incremental`
 * Source was a full crawl on every pulse. Migration 0008 ends that with four nullable columns —
 * `cursor`, `last_full_read_at`, `granted_scopes`, `cursor_reset`  — plus
 * `force_full_next_read`. A cursor lives **here and not on `credentials`**: a
 * change-log token is a fact about the corpus and where we have read to in it, not about the token
 * that was presented, and `CredentialStore.attach` replaces the credential row on every reconnect —
 * so a 7-day development expiry would otherwise force a full Drive crawl every week, which is the
 * quota burn the columns exist to prevent, arriving weekly instead of hourly.
 *
 * **The law that decides when a cursor dies is one sentence**: *anything that widens what a
 * Connection may see invalidates its cursor; nothing that narrows it does*. A
 * change feed announces changes, not newly-visible things, so a widened aperture exposes a corpus no
 * `changes.list` will ever mention. Narrowing risks only stale rows, which the next full read
 * reconciles away — and never a deletion, because an incremental read's coverage already forbids
 * one. A change of *ours* to what a Source enumerates clears the cursor by a one-line
 * `update connections set cursor = null where source_type = '…'` in that deploy's migration; a
 * `cursorEpoch` plugin slot was rejected as an obligation every plugin author must remember, where a
 * forgotten migration line is visible in the same diff as the change that needed it.
 *
 * ## `last_read_at` and `last_read_failed_at` — two timestamps, and the whole of what a person is
 * told about a read
 *
 * The only other live freshness column in this codebase is `vaults.last_pulse_at`, which is per-Vault;
 * the Vault-wide `last_refresh_at` / `last_refresh_error` could not say *which* Source could not be
 * read, and nothing writes them since. These two are the smallest thing that can, and the dashboard's second
 * card line is a pure function of them and nothing else: `failed > read` says we tried and could
 * not, `read` alone says when, neither says never. So
 * *"Last read …"* means *the Source was checked for new content then*.
 *
 * So a stale `last_read_at` is the *normal* state of a laptop closed for the
 * weekend. One timestamp cannot separate *nobody asked* from *we asked and could not*, and
 * collapsing those two is the silently-dead sync this product exists to prevent.
 *
 * A
 * classification enum (the Source Runtime's eight outcomes differ only in what *we* do next). and a
 * `consecutive_failures` counter (the runtime has already spent its backoff before it returns
 * `failed`. so a counter would only delay telling a person about a real breakage).
 */
/**
 * **One Connection per Source per provider account, in one Vault** — the uniqueness rule, as the
 * name Postgres puts in the error when it is broken.
 *
 * `ConnectionLifecycleService` catches a `23505` and turns it into a user-visible refusal, and it
 * matches on this exact index. A catch that accepted any unique violation would swallow the next
 * constraint this table grows and answer *that account is already connected* about something else
 * entirely — so the predicate names one index, and the index name has one definition.
 *
 * A partial index would let
 * two rows in a Vault claim one mailbox the moment one of them is revived.
 */
export const PROVIDER_ACCOUNT_UNIQUE_INDEX = "connections_vault_id_source_type_provider_account_id_key";

/**
 * ⚠ **The same index, under both names Postgres can know it by** — what a `23505` must be matched
 * against, and the reason it is a list of two rather than the constant above.
 *
 * A migrated database calls it what `0004_connections_and_credentials.sql` calls it. **A cloned one
 * does not**: the integration harness builds each test file's schema with
 * `CREATE TABLE … (LIKE … INCLUDING ALL)`, which copies the index and lets Postgres *regenerate* its
 * name from the table and columns — `…_key` becomes `…_idx`
 * [`test/support/database.ts`'s `cloneSchema`, which already warns *"assert on `indexdef`, never on
 * the index name"*]. Both names denote one index over one column triple; neither can appear on any
 * other constraint of this table, because the columns are in the name.
 *
 * Written down here rather than worked around in the test, because the alternative is worse in both
 * directions: a predicate that matched only the migrated name would be **untestable** — the arm
 * would be dead in every integration schema there is — and one that dropped the name and accepted
 * any unique violation on `connections` would answer *that account is already connected* about the
 * next constraint this table grows.
 */
export const PROVIDER_ACCOUNT_UNIQUE_INDEX_NAMES: readonly string[] = [
  PROVIDER_ACCOUNT_UNIQUE_INDEX,
  "connections_vault_id_source_type_provider_account_id_idx",
];

export const connections = pgTable(
  "connections",
  {
    id: idColumn(),
    vaultId: vaultIdColumn().references(() => vaults.id, { onDelete: "cascade" }),
    /** The plugin's catalog key (`gmail`, `tldv`, `fixture`). Resolved through the Source registry. */
    sourceType: text("source_type").notNull(),
    /**
     * ⚠⚠ **The readable half of a Vault path segment. Written once, at connect, and never again**.
     *
     * This is `display_name`'s folder half, renamed in place by migration `0028` so every byte
     * survived. It is **not** a title and is rendered on no screen: what a person reads is
     * `account_label` below, over the Source type's name from the registry.
     *
     * Two Sources put it in a path and nobody else has a use for it:
     *
     * ```
     * tldv/<path_name>__<first 12 hex of the key fingerprint>/<yyyy>/<mm>/…
     * linear|notion/<path_name>__<provider account id>/<kind>/…
     * jira/<path_name>__<provider account id>/<site>/<project>/…
     * ```
     *
     * ⚠ **Frozen because a Manifest addresses a file by identity.** A write here after the first
     * one moves every file the Connection ever landed into a second folder, on every Device. That
     * is why a rename route may change `account_label` and must never touch this column — the
     * whole point of splitting the two.
     *
     * `null` for every Source whose paths do not carry it, which is all of them but those four. For
     * those four it is the account's name, or — where the account names none — the Source type's own
     * (`notion/Notion__<id>/…`), so a folder is never nameless; a reconnect may fill a `null` one and
     * move no other. The type's name never reaches `account_label`.
     */
    pathName: text("path_name"),
    /**
     * **The account as a person knows it** — the Notion workspace's name, the Slack workspace's,
     * `<db> @ <host>`, or the name the person typed where the provider has none.
     *
     * Written at connect from `ProviderAccount.accountName ?? the typed name`, and **rewritten at
     * every reconnect**, so a workspace renamed at the provider catches up. Nothing reads it as a
     * guard — reconnect identity is `provider_account_id` and is untouched by this — so it is free
     * to follow reality in a way {@link pathName} is not.
     *
     * `null` when there is genuinely nothing to say: a Connection still `connecting`, or a Source
     * that names no account and was asked for no name. The card then shows the type alone.
     */
    accountLabel: text("account_label"),
    /** The Source's own configuration, validated by that plugin's `configSchema` and by nothing else. */
    config: jsonb("config").$type<Record<string, unknown>>().notNull(),
    /** Last admitted OCR output revision; NULL is legacy/off, and requires configured OCR plus an admitted pass to retry. */
    converterOcrRevision: text("converter_ocr_revision"),
    /** One of four. `text` + a Zod union, never a pg enum. */
    state: stateColumn("state").$type<ConnectionState>(),
    tariffPaused: boolean("tariff_paused").notNull().default(false),
    /**
     * The provider-side account this grant belongs to — a mailbox address, a workspace id, whatever
     * the provider's own identity is. `null` until the flow reaches the provider.
     */
    providerAccountId: text("provider_account_id"),
    /**
     * ⚠ **The principal the stored credential acts as inside that account — the reconnect guard's
     * second input, and it has no other reader**.
     *
     * `provider_account_id` above is enough while a credential **is** the account, which is true of
     * every Source shipped: a Google credential is the mailbox. A pasted user token is the first
     * credential that is **narrower** than the account it names. one workspace, one person inside
     * it.
     *
     * ⚠⚠ **What it prevents is a deletion, not a mix-up.** Where the account identity is a workspace,
     * a colleague's narrower token answers the *same* account and a *different* owner, so §3 as
     * written accepts it as an ordinary reconnect: same Connection, swapped credential, no file
     * moved. The next read then enumerates a **different visible corpus**, a private container the
     * new token cannot see is indistinguishable from one that was deleted, and reconciliation
     * retires the archive off the person's disk. With this column the reconnect is refused with
     * nothing written and no read run.
     *
     * **A column and not a key inside `config`**, for `provider_account_id`'s own reason: a security
     * guard reading a field out of a plugin-owned bag is a guard the plugin could redefine. That
     * argument is about guard *inputs* and says nothing about how many there may be.
     *
     * ⚠ **Read by the reconnect guard and by nothing else.** Never displayed, never logged, never a
     * path segment, never a budget key — `test/credential-owner-is-not-visible.test.ts` asserts the
     * absence rather than trusting it. `null` for every Source that has no principal below its
     * account, which is all of them today, and the `null` is *declared* by the plugin rather than
     * defaulted [`ProviderAccount`].
     *
     * Written once, where the account is bound, in the same transaction. `releaseProviderAccount`
     * nulls **both** columns together, or a released tombstone would carry a live owner beside a
     * null account the guard skips.
     */
    credentialOwnerId: text("credential_owner_id"),
    /** When a credential was last attached. `null` while `connecting`, and after a disconnect. */
    connectedAt: timestamp("connected_at", { withTimezone: true }),
    /**
     * Where the last completed read left off — **opaque, and nothing outside the plugin parses it**. `null` means the next read is full.
     *
     * `text` and not `jsonb`, because the shape belongs to the Source: Drive serialises a
     * `driveId → token` map (the empty key is the user's own change log; a shared drive that appears
     * with no token forces a full crawl of that drive alone), Gmail a `historyId`, Calendar a
     * `syncToken`. `jsonb` would have the database assert a shape we have promised not to know, and
     * a `historyId` is not JSON. A `connection_cursors` table was rejected for the opposite reason:
     * one row per Connection, same lifecycle, same cascade — a join for nothing.
     *
     * Written **last, and inside the reconcile transaction**. Never before the
     * Manifest: a cursor durable ahead of the rows it describes means the next read starts after
     * objects whose files never landed, and no later read ever mentions them again. That ordering is
     * the entire defence, which is why it is stated on the column and not only in the service.
     */
    cursor: text("cursor"),
    /** Only normalized guide fields, sealed; replaced with the revision in the landing transaction. */
    instructionCatalogSealed: bytea("instruction_catalog_sealed"),
    instructionCatalogRevision: text("instruction_catalog_revision"),
    /**
     * When a read last came back with `full-connection` coverage — **not "when the mode was full"**, and the distinction is the whole column. A full-mode read that a
     * `forbidden` skip downgraded to `incremental` coverage did not see everything, and
     * `ReconciliationService` already refuses to delete from it; stamping this on *mode* would
     * restart the periodic-full timer for a read that was not full, so a Connection with one
     * permanently unreadable folder would never again perform a deletion-capable read and would
     * accumulate files the user deleted at the provider, forever and invisibly.
     *
     * So one predicate governs both halves: `full-connection` coverage is what lets reconciliation
     * delete, and it is what this field records. They cannot drift, because they are this field.
     *
     * ⚠ **It no longer schedules anything.** `RefreshService` read it against
     * `enumeration.fullEveryMs` to force a periodic full re-read; the field and the reader are both
     * deleted, so what is left here is a **display and diagnostic**
     * fact — *when did this Connection last know its whole corpus* — plus the input to whatever a
     * census Source's read decides. `null` = never, which needs no special case either way.
     */
    lastFullReadAt: timestamp("last_full_read_at", { withTimezone: true }),
    /**
     * What the provider actually granted, from the token response's `scope`.
     * Granular consent means the request is not the grant, so a Connection whose granted scopes do
     * not cover its Source must not go `active`. the next authorization is compared against this set, and
     * a granted set that is not a subset of it is a widening, which clears the cursor. `null` until
     * a flow has completed. This is the reason it is a column and not a fact only the flow sees.
     */
    grantedScopes: jsonb("granted_scopes").$type<string[]>(),
    /** Source-proven capability facts for this attachment only; null means unknown. */
    operationCapabilities: jsonb("operation_capabilities").$type<Record<string, boolean>>(),
    /** `{at, reason}` or `null` — see `CursorReset` above. Display only; never a predicate. */
    cursorReset: jsonb("cursor_reset").$type<CursorReset>(),
    /**
     * *"The write deletes nothing"*. Narrowing an in-Source selection sets this;
     * the next read enumerates the narrowed selection, and reconciliation removes what did not come
     * back. The point is that removing a user's files never
     * gains a **second** code path.
     *
     * Except, for a `pushOnly` Source, its own received content, through the
     * session's received-content adapter, which has no member that writes a Connection row. it names an outcome and the runtime reacts [`errors.ts`, which is
     * authoritative on this]. so it has no way to write this column; and recording no cursor would
     * not do it either, because `recordReadPosition` deliberately treats `cursor. undefined` as
     * *this read recorded none* and leaves the stored position alone. It used to throw an error that
     * classified `cursorInvalid`, so the runtime discarded the position and re-crawled *within the
     * same read*; **the census answers it without asking anything**. A folder
     * that moves or is renamed changes the membership and the path of every file beneath it while
     * touching none of their timestamps — which a change feed cannot report and which is why the
     * escalation existed — and a census recomputes membership from scratch on every pulse and folds
     * the path into each object's `version`, so the files that actually moved come back and nothing
     * else does. One corpus re-export replaced by a version diff.
     *
     * So this column has exactly **one** writer: `ConnectionsRepository.updateConfig`, behind
     * `PUT /api/dashboard/connections/:id/config`.
     *
     * It is **not** a cursor reset — narrowing does not invalidate a stored cursor: for a Source that
     * holds a change-feed position it is still a valid position for the subtree that remains, and for
     * a census Source the cursor is a quiescence token that says nothing about aperture at all. What
     * is needed is not a forgotten position but a *complete* read, because only a complete read may
     * delete. Cleared on the same `full-connection` coverage that stamps `last_full_read_at`, for the
     * same reason.
     *
     * The one `not null` of the five, and it needs no backfill: `false` is the true answer for every
     * row that exists, so the default *is* the backfill.
     */
    forceFullNextRead: boolean("force_full_next_read").notNull().default(false),
    /**
     * When a **pass** of **this** Connection last landed — the bytes are in the Buffer and
     * reconciliation has seen the enumeration. `null` until the first one.
     *
     * ⚠ **A pass, never an addressed read**. A `prepareUnit` fetch of named objects writes neither this column nor the next:
     * both are what the fourteenth slot's floor is measured from, and a repair that moved them
     * postponed the next pass of the whole Connection. A `wholeConnection` repair *is* a pass and
     * writes both like one.
     */
    lastReadAt: timestamp("last_read_at", { withTimezone: true }),
    /** When a pass of this Connection last came back `failed`. `null` until the first one. */
    lastReadFailedAt: timestamp("last_read_failed_at", { withTimezone: true }),
    /**
     * **Why the last read failed, as one closed word** — `throttled`, `credentialStale`,
     * `forbidden` and the rest of `READ_FAILURE_KINDS` [`@moat8/contract`'s `analytics.ts`]. Written beside
     * `last_read_failed_at`, cleared by the next read that lands, and the only thing about a
     * failure that leaves the log: the provider's prose stays in the log line where it was.
     *
     * A board reads this to tell "Gmail is holding us on quota" from "the token was revoked",
     * which are different actions; `last_read_failed_at` alone said only that something failed.
     * `text`, not an enum, like every other state word in this schema.
     */
    lastReadOutcome: text("last_read_outcome"),
    /**
     * **How long the last completed pass took, in milliseconds**. `null` until one has completed; written by `RefreshService.#land`
     * for a whole-Connection read and **never** for an addressed one, which is not a pass — nor for a
     * pass the body budget cut short, whose duration is the budget's.
     *
     * Its one reader is the fourteenth port slot's gate: `max(floorMs, passMultiple × this)`. A
     * Source declaring `passMultiple: 0` never reads it at all.
     *
     * ⚠ **This is not a scheduler. this is a fact about a read that already
     * finished. read only by a gate that **declines** work and can
     * never demand any. Nothing here wakes up.
     *
     * **It is not derivable from what was already stored.** Only a pass's *start* is persisted
     * (`last_read_at` is stamped with the job's clock, deliberately), so two consecutive stamps give
     * the gap *between* passes and never the length of *one* — which is the quantity a multiple has
     * to multiply.
     */
    lastPassMs: integer("last_pass_ms"),
    /**
     * ⚠⚠ **How far back this Connection's archive actually reaches — a date, and never a diagnosis**. `null` until a read has measured one, and
     * `null` for ever on every Source for which the question has no answer, which is all of them but
     * Slack.
     *
     * A person configures twelve months, Slack's free
     * plan serves ninety days, and their agent then answers *"there is nothing in Slack about that"*
     * about a conversation that exists. So the card says the date the archive starts at, and the
     * person can see that it is deliberately short rather than broken.
     *
     * **A `date` and not a timestamp**, because the quantity is a whole UTC day: the Source's day
     * boundary is UTC by construction and a floor that carried an hour would invite a reader to
     * compare it against a local clock.
     *
     * ⚠ **Recomputed every pass and memoised nowhere.** It is written by `RefreshService.#land` from
     * `SourceReadOutcome.watermark`, at most once per read and **only when it changes** — about once
     * a day per Connection, which is nothing like the ~300 ticks per read that made a progress column
     * refused. *Rejected: a never-reset minimum* (the prototype's `reachedBackTo`), which
     * goes on claiming the Vault reaches back to a day it retired three months ago. What is reported
     * is what is held **now**; the deepest point ever reached is a fact about a log, not about a Vault.
     *
     * ⚠ **It is allowed to move in both directions and neither is an event.** A workspace that
     * upgrades its plan simply starts serving older history, the census names days it never named, and
     * this date drops by months with no configuration change behind it. A downgrade is the mirror.
     * Nothing memoises either floor, which is exactly why neither needs one.
     */
    coverageFrom: date("coverage_from"),
    /**
     * ⚠ **The notices this Connection's Source raised, as keys, and never their words**.
     *
     * A notice is something the person should fix outside Moat8 while the Connection keeps working —
     * Telegram's one is `privacy_mode_on`. The plugin declares each key's words; a session raises a
     * declared key; the Connection view resolves the words **at read time**, so a copy change reaches
     * every stored notice at once and no row ever holds a sentence.
     *
     * Three writers, one rule each:
     * - **the connect transaction** sets what the connect probe raised (`createAndConnect`, and the
     *   token replacement's `reconnect`);
     * - **every read that lands replaces it** with what that read raised, in the same statement that
     *   stamps `last_read_at` (`recordReadLanded`) — so a notice clears itself once its cause is gone;
     *   a failed read leaves it alone, because a read that could not look has nothing to say;
     * - **disconnect clears it**, in its transaction.
     *
     * `text[]` and not a `jsonb`: a set of short keys, `{}` for every Source that has none.
     */
    notices: text("notices").array().notNull().default([]),
    ...timestampColumns(),
  },
  (table) => [
    uniqueIndex(PROVIDER_ACCOUNT_UNIQUE_INDEX).on(table.vaultId, table.sourceType, table.providerAccountId),
  ],
);

export type ConnectionRow = typeof connections.$inferSelect;
