import { ManifestVersionRepository } from "../vault/manifest-version.repository.js";
import { CredentialsRepository } from "./credentials.repository.js";
import { Inject, Injectable, Logger } from "@nestjs/common";
import { createHash } from "node:crypto";
import { ConfigService } from "../../platform/config/config.service.js";
import { ApiError } from "../../platform/http/api-error.js";
import { safeErrorForLog } from "../../platform/http/safe-error.js";
import { AccountPlanService } from "../billing/access.service.js";
import { acquireBillingAccountLock } from "../billing/unscoped/billing.repository.js";
import { SlackArchiveRepository } from "./slack-archive.repository.js";
import { AnalyticsService } from "../../platform/analytics/analytics.js";
import type { Database, DbExecutor } from "../../platform/db/database.js";
import { DatabaseService } from "../../platform/db/database.module.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { vaultIdFor } from "../../platform/db/scope/vault-owned.js";
import { ReconnectNotices } from "../identity/reconnect-notices.service.js";
import { accountIdOfVault, captureForVault } from "../identity/vault-account.js";
import { ReconciliationService } from "../vault/reconciliation.service.js";
import { type ConnectionState, InvalidConnectionTransition, requireTransition } from "./connection-state.js";
import { type ConnectionNameAtConnect, ConnectionsRepository } from "./connections.repository.js";
import { PROVIDER_ACCOUNT_UNIQUE_INDEX_NAMES, type ConnectionRow } from "./connections.table.js";
import type { OAuthStatePurpose } from "./oauth-states.table.js";
import { CREDENTIAL_CIPHER, type CredentialCipher, CredentialDecryptionError } from "./credential-cipher.js";
import { type AttachCredentialInput, CredentialStore } from "./credential-store.js";
import { PushEndpointsRepository } from "./push-endpoints.repository.js";
import { PUSH_ACCOUNT_UNIQUE_INDEX_NAMES } from "./push-endpoints.table.js";
import { ReceivedContentStore } from "./received-content.store.js";
import { type SourceCredential, SourceCredentialError } from "./source-credential.js";
import { newUuidV7 } from "../../platform/db/uuid.js";
import { PushRegistrationRejected } from "../ingestion/source-plugin.js";
import { PushRegistrationsRepository } from "./push-registrations.repository.js";
import { PushRegistrationsUnscopedRepository } from "./unscoped/push-registrations.repository.js";
import { type PushRegistrationRow } from "./push-registrations.table.js";
import { pushRegistrationPayloadSchema, type PushRegistrationPayload } from "./push-registration.js";

/**
 * **The Connection state machine**.
 *
 * A service over repositories and a transaction, in the shape `reconciliation.service.ts` set: the
 * transitions are here, the SQL is in the repositories, and nothing about this file knows what a
 * Source is. The state machine is what calls it, and inventing one
 * inside `modules/vault/` would have meant the layer that does not own the machine writing it.
 *
 * ## The three properties this class exists to hold
 *
 * 1. **A Connection outlives its Credential.** A dead token moves the Connection to
 *    `needs_reconnect`; the row, its id, its config and its Manifest slice are untouched.
 * 2. **Reconnect moves no file on disk.** `reconnect` writes the credential attachment, the state,
 *    and — for a `disconnected` row taking two edges  — the saved position it clears on
 *    the way through. It touches `manifest_files` through no code path at all. That is not a promise
 *    about care; there is no repository in this class that can write a Manifest row.
 * 3. **A Connection that *holds* a provider account refuses a different one, always.** Captured at
 *    authorization, compared on every reconnect, and the comparison is also a database predicate
 *    (`bindProviderAccount` binds only over `is null`) so two concurrent reconnects cannot both win.
 *    ⚠ **The qualifier is not a weakening of the rule; it is the rule stated correctly**, and the
 *    docblock said *"always"* while two rows in this schema could hold none: one that never bound
 *    (a first connect, and an abandoned reconnect the sweep returned to `disconnected`), and a
 *    **tombstone whose hold `releaseProviderAccount` gave to a live Connection**. Both
 *    take the *not yet bound* branch and bind whoever authorizes, and both may: neither has a file,
 *    a credential or — since `forgetReadPosition` — a saved position that belonged to the old
 *    account, so there is no first account for a second one's contents to pour into. That is the
 *    harm `ProviderAccountMismatch` exists to prevent, and it is a harm about *paths in the Vault*
 *    rather than about a column's history. What such a row does keep is its display name and its
 *    `config` — a selection of ids that belonged to the released mailbox — which the next read
 *    reports as unresolvable rather than silently mixing.
 * 4. **An account a live Connection already holds is refused; one only a dead row holds is
 *    reclaimed**. The unique index is not partial, so a `disconnected` row goes on
 *    occupying `(vault_id, source_type, provider_account_id)` after its files are purged — see
 *    `#bindProviderAccount`, which is the whole of the rule and the reason the callback answers a
 *    redirect rather than a 500.
 *
 * ## `disconnected` is the only transition that touches files, and it always does
 *
 * Unconditionally: the prototype's
 * `deleteExportedData !== false` opt-out does not survive, so there is no flag parameter on
 * `disconnect` and none should be added. The Buffer expiry and the version bump are one
 * transaction inside `purgeConnection`.
 *
 * This class was written with no caller for `completeConnect` and `reconnect`, because there was
 * nothing to complete a flow against. There is now:
 * [`oauth-flow.service.ts`](./oauth-flow.service.ts) mints the `state` record, exchanges the code and
 * calls these two methods — and **nothing about this class moved to accommodate it**, which is what
 * the seam was for.
 */

/** Thrown when a reconnect lands on a different mailbox. Named so a caller answers 409, not 500. */
export class ProviderAccountMismatch extends Error {
  readonly expected: string;
  readonly actual: string;

  constructor(connectionId: string, expected: string, actual: string) {
    super(
      `connection ${connectionId} is bound to provider account ${expected}; authorizing ${actual} is a new ` +
        "Connection, not a reconnect — a second account's contents would otherwise pour into the first " +
        "account's paths in the Vault",
    );
    this.name = "ProviderAccountMismatch";
    this.expected = expected;
    this.actual = actual;
  }
}

/**
 * ⚠⚠ **Thrown when a reconnect lands on the right account but the wrong principal inside it**.
 *
 * The sibling of `ProviderAccountMismatch`, and it exists because a credential can be **narrower
 * than the account it names**. Where the provider's account identity is a workspace rather than a
 * person, a colleague's token answers the *same* `provider_account_id` and a *different* owner. same Connection, swapped
 * credential, no file moved. The next read then enumerates a different visible corpus, because that
 * person sees different private containers, and a container the new token cannot see is
 * indistinguishable from one that was deleted. Reconciliation retires it and the archive leaves the
 * person's disk.
 *
 * ⚠ **It carries no values, and that is the whole of its shape.** `ProviderAccountMismatch` names
 * both accounts because an account is a fact the person authorized and the screen already shows;
 * `credential_owner_id` is *never displayed and never logged*, and an error whose
 * message quotes it is a log line one `logger.warn(cause.message)` away.
 */
export class CredentialOwnerMismatch extends Error {
  constructor(connectionId: string) {
    super(
      `connection ${connectionId} holds a credential belonging to a different principal inside the same provider ` +
        "account; installing this one would change the visible corpus underneath an existing archive",
    );
    this.name = "CredentialOwnerMismatch";
  }
}

/**
 * ⚠ **Thrown when the account that authorized is already held by a *live* Connection of this Source
 * in this Vault**. Named so a caller answers a redirect carrying `already_connected`,
 * not a framework 500.
 *
 * *Live* is the whole of the distinction, and it is decided in `#bindProviderAccount` below rather
 * than here: a `disconnected` holder is a tombstone and is released, because it has no card
 *  and refusing would leave the person with nothing to press. A `connecting`,
 * `active` or `needs_reconnect` holder is a card on the Sources screen and a *Reconnect* button, so
 * the refusal has somewhere to send them.
 *
 * It names the holder's id for the log and not for the wire: the return carries a reason and
 * nothing else, and the SPA already knows its own Connections.
 *
 * ⚠ **`heldBy` is `undefined` when the winner is not knowable, and that is not a nicety.** The
 * losing arm is the `23505` one: the transaction is aborted, nothing further may be read on it, and
 * the id of the row that won is genuinely unavailable. It used to be filled with `current.id` — *the
 * loser's own id* — so the operator's log line named the Connection that failed as the Connection
 * already holding the account, which is the one thing that cannot be true of it. An absent fact is
 * written as absent.
 */
export class ProviderAccountAlreadyConnected extends Error {
  readonly providerAccountId: string;
  /** The live Connection holding the account, when a read named one. `undefined` after a `23505`. */
  readonly heldBy: string | undefined;

  constructor(connectionId: string, providerAccountId: string, heldBy: string | undefined) {
    super(
      `connection ${connectionId} cannot bind provider account ${providerAccountId}: ` +
        `${heldBy === undefined ? "another connection" : `connection ${heldBy}`} in this vault already holds it ` +
        "for this Source, and it is not disconnected",
    );
    this.name = "ProviderAccountAlreadyConnected";
    this.providerAccountId = providerAccountId;
    this.heldBy = heldBy;
  }
}

/**
 * ⚠⚠ **Thrown when a push Source's account is already live in another Vault**. The provider delivers to one place, so two archives cannot share it.
 *
 * It carries **nothing about the other Vault** — not its id, not the holding Connection's — because
 * the person connecting has no business learning that it exists beyond this refusal. The per-Vault
 * index runs first in the same transaction, so a live holder in *this* Vault is already
 * `ProviderAccountAlreadyConnected` and never reaches here. A *disconnected* holder never does either:
 * the disconnect deletes the push-endpoint row.
 */
export class ProviderAccountConnectedElsewhere extends Error {
  constructor(connectionId: string) {
    super(
      `connection ${connectionId} cannot hold its provider account: a live connection in another vault already ` +
        "receives that account's deliveries, and the provider delivers to one place only",
    );
    this.name = "ProviderAccountConnectedElsewhere";
  }
}

/** Thrown when a Connection id resolves to nothing **in this scope**. Never says which. */
export class NoSuchConnection extends Error {
  constructor(connectionId: string) {
    super(`no connection ${connectionId} in this vault`);
    this.name = "NoSuchConnection";
  }
}

export class ConnectionLimitReached extends ApiError {
  constructor(plan: Awaited<ReturnType<AccountPlanService["summary"]>>) {
    super(409, "connection_limit_reached", "The current plan's Connection limit has been reached", {
      plan: plan.plan,
      connection_limit: plan.connection_limit,
      connection_usage: plan.connection_usage,
      connections_path: "/app/",
      billing_path: "/app/billing",
    });
  }
}

export { ConnectionTariffPaused } from "../billing/access.service.js";

/** Thrown when a row moved between the read and the write. The caller retries or reports. */
export class ConnectionChangedUnderneath extends Error {
  constructor(connectionId: string, expected: ConnectionState) {
    super(`connection ${connectionId} was no longer ${expected} when the transition was written`);
    this.name = "ConnectionChangedUnderneath";
  }
}

/** Postgres `unique_violation`, as `identity/sign-in.service.ts` already names it. */
const UNIQUE_VIOLATION = "23505";

/**
 * ⚠ **A `23505` from the provider-account index, and from that index alone**.
 *
 * Two things this is deliberately narrow about, because a wider predicate is how a real defect gets
 * reported as a tidy refusal:
 *
 * - **It names one index.** `connections` may grow another unique index tomorrow; a catch that
 *   accepted any `unique_violation` would answer *that account is already connected* about it, and
 *   the person would be told to reconnect a Source that has nothing to do with the failure. It is
 *   *two* names for that one index, and `PROVIDER_ACCOUNT_UNIQUE_INDEX_NAMES` says why: a cloned
 *   test schema carries the same index under the name Postgres regenerates for it.
 * - **It walks the `cause` chain.** Drizzle ≥ 0.44 wraps a driver error in a `DrizzleQueryError`, so
 *   the pg fields — `code`, and `constraint`, which carries the *index* name for a unique violation
 *   — are one or more levels down. Reading only the top level is how this stopped being caught at
 *   all; the chain is walked with a depth bound so a self-referential `cause` cannot spin.
 *
 * Exported for one reason: **both of those claims are about a driver error nobody can construct by
 * hand**, and the arm they guard is only reachable by two callbacks racing. So
 * `test/integration/connection-lifecycle.test.ts` provokes a genuine violation from a real Postgres
 * and holds this predicate against it, rather than against a shape somebody typed out — the same
 * argument `compensateUnstartedConnect` is a free function for.
 */
export function isProviderAccountCollision(error: unknown): boolean {
  return isUniqueViolationOn(error, PROVIDER_ACCOUNT_UNIQUE_INDEX_NAMES);
}

/**
 * ⚠ **A `23505` from the push-endpoint row's server-wide account index, and from that index alone**
 *  — `isProviderAccountCollision`'s twin, narrow for its two reasons: one
 * named index (under both names a migrated and a cloned schema give it), and the `cause` chain walked.
 * Any other unique violation on that table — the secret hash — is a real `500`.
 */
export function isPushAccountCollision(error: unknown): boolean {
  return isUniqueViolationOn(error, PUSH_ACCOUNT_UNIQUE_INDEX_NAMES);
}

function isUniqueViolationOn(error: unknown, indexNames: readonly string[]): boolean {
  for (let candidate = error, depth = 0; candidate !== undefined && candidate !== null && depth < 8; depth += 1) {
    if (typeof candidate !== "object") return false;
    const fields = candidate as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (fields.code === UNIQUE_VIOLATION && typeof fields.constraint === "string" && indexNames.includes(fields.constraint)) {
      return true;
    }
    candidate = fields.cause;
  }
  return false;
}

export interface BeginConnectInput {
  readonly sourceType: string;
  /**
   * **The name the person typed on the connect form, or `null`**.
   *
   * The *last* candidate for `account_label`: where the provider names the account, that name wins
   * and this is `null` because the form never asked. It is all a redirect create can know — the
   * account itself is not known until the callback — so a row starts with this and catches up there.
   */
  readonly typedName: string | null;
  readonly config: Record<string, unknown>;
}

/**
 * ⚠ **What a *first* connect adds: the account's name, and where that name is allowed to go**.
 *
 * Its own interface rather than two more fields on {@link CompleteConnectInput}, because the
 * `connecting → active` of a first connect is where both columns are first known. A **reconnect**
 * carries it too, and there the folder half can only fill a folder
 * still `null` — the repository's `coalesce` — never move one.
 */
export interface NameAtConnectInput {
  /**
   * **The provider's own readable name for the account, or `null`** — `ProviderAccount.accountName`,
   * as the tenth slot answered it.
   *
   * It wins over the name a person typed, and it is written to `account_label` rather than computed
   * and dropped, which is what the OAuth callback used to do with a Notion workspace's name. `null`
   * where the provider has no name to give (tl;dv, Fathom) or where the account already *is*
   * readable (a mailbox).
   */
  readonly accountName: string | null;
  /**
   * **This Source's Vault folders carry that name**, so it is frozen onto the row — the plugin's
   * `display.accountNameInPaths`, through `nameEntersPathFor`: `false`, or the Source type's
   * own name to freeze when the account has none (see `ConnectionNameAtConnect`).
   *
   * From the caller rather than a lookup, because this service knows no plugins and is not being given
   * a registry to hold one Source-shaped question.
   */
  readonly nameEntersPath: ConnectionNameAtConnect["entersPath"];
}

export interface CompleteConnectInput {
  /** The provider's own identity for the account authorized — a mailbox, a workspace id. */
  readonly providerAccountId: string;
  /**
   * ⚠ **The principal the credential acts as inside that account, or `null`** — the second half of
   * the tenth slot's answer.
   *
   * Required rather than optional, and `null` rather than absent, for the reason the slot itself is:
   * an optional field makes *"forgot"* and *"decided not to"* the same diff, and here the forgetting
   * silently disables a guard whose absence costs a person their private archives.
   *
   * It is written where the account is bound, in the same transaction, and read by the reconnect
   * guard and by nothing else.
   */
  readonly credentialOwnerId: string | null;
  readonly credential: AttachCredentialInput;
  /**
   * **What the provider actually granted**, from the token response's `scope` and
   * never from what we asked for. Omitted by a caller with no OAuth flow behind it — an `apiKey`
   * Source grants nothing, and writing `[]` would say *"granted nothing"* rather than *"the question
   * does not apply"*.
   *
   * It is an input to this method rather than a write of its own because it belongs to the same
   * fact as the credential and the transition. the previously stored set, read inside that transaction, to compare against.
   */
  readonly grantedScopes?: readonly string[];
  /**
   * **The notices the connect probe raised**, written with the move to `active` in place of whatever
   * the row held. Omitted by a path whose probe raises
   * none it could be asked about (the OAuth callback), which leaves the stored set alone.
   */
  readonly notices?: readonly string[];
}

/**
 * **The whole of a create-by-paste**, and it is `BeginConnectInput` and `CompleteConnectInput` in one
 * object because with no redirect there is no moment between them.
 */
export interface CreateAndConnectInput extends BeginConnectInput, CompleteConnectInput, NameAtConnectInput {
  /**
   * ⚠ **Minted by the caller before the probe ran**  — see {@link
   * ConnectionLifecycleService.createAndConnect}. The row carries this id, and so did the
   * connection-scoped budget bucket the probe spent from.
   */
  readonly connectionId: string;
  /**
   * **A push Source's registration, or absent for every other Source**. The lifecycle learns *"a push registration"*, never *"Telegram"*.
   */
  readonly push?: PushRegistration;
}

/**
 * **A reconnect's input** — `CompleteConnectInput`, plus a push Source's registration when it comes by
 * the token route. Absent on the OAuth callback
 * and for every Source that is not push.
 */
export interface ReconnectInput extends CompleteConnectInput, NameAtConnectInput {
  /**
   * **The provider's own readable name for the account, or `null`** — the same fact
   * `NameAtConnectInput.accountName` carries at connect, asked again because a workspace can rename
   * itself between one authorization and the next.
   *
   * `null` means *the provider answered no name this time either* and leaves `account_label` as it
   * was — never a null-out — so a Source that never names an account is unaffected and a provider
   * outage on this one call does not blank a label that was already good.
   *
   * The repository writes that column through `coalesce`, so a folder already
   * named keeps every byte, and one still `null`. a Connection no read could place a file for. is
   * healed by the reconnect a person would try first.
   */
  readonly accountName: string | null;
  readonly push?: PushRegistration;
}

/**
 * A push registration runs between short Account-first commits, under a provider-account session
 * lock. Sealed recovery authority survives an uncertain response; no SQL transaction spans provider I/O.
 */
export interface PushRegistration {
  readonly endpoint: string;
  /** Temporary secrets are persisted only in an authenticated, encrypted recovery document. */
  readonly secret: string;
  readonly token: string;
  /** SHA-256 of the webhook secret; plaintext is held only in memory or the sealed recovery payload. */
  readonly secretSha256: string;
  /** The account's readable name as the probe answered it — a bot's username, which its store keeps. */
  readonly accountName: string | null;
  /** The provider write, outside SQL transactions; retry uses the stored candidate. */
  readonly register: (availabilityExecutor?: DbExecutor, candidate?: PushRegistrationPayload) => Promise<void>;
  readonly cleanup: (candidate?: PushRegistrationPayload, preservePendingUpdates?: boolean) => Promise<void>;
}

/**
 * What `abandonRefusedFlow` did — and therefore whether the Connection still has a card. `left-where-it-was` is the *good* answer for a re-authorization: an
 * `active` Connection whose flow was refused keeps its live credential and its files.
 */
export type RefusedFlowEnding = "removed" | "returned-to-disconnected" | "left-where-it-was";

export interface DisconnectOutcome {
  readonly pendingPushRegistration: boolean;
  readonly connection: ConnectionRow;
  /** Manifest rows hard-deleted. Zero is a legitimate answer for a Connection that exported nothing. */
  readonly deletedFiles: number;
  /** The version **after** the purge. Always bumped, including for a Connection with no files. */
  readonly manifestVersion: bigint;
  /**
   * ⚠ **The credential the transaction deleted, in memory only, and only when asked for** — a push
   * Source's disconnect undoes its delivery with it after commit. Never
   * stored, never logged; absent when not asked for or when the Connection held none.
   */
  readonly credential?: SourceCredential;
}

export const pushRegistrationLock = (sourceType: string, providerAccountId: string): string => `push-registration:${sourceType}:${providerAccountId}`;

function samePushEpisode(connection: ConnectionRow, attempt: PushRegistrationRow): boolean {
  const receiving = attempt.expectedState === "active" || attempt.expectedState === "needs_reconnect";
  return (receiving ? connection.state === "active" || connection.state === "needs_reconnect" : connection.state === attempt.expectedState)
    && connection.connectedAt?.getTime() === attempt.expectedConnectedAt?.getTime();
}

@Injectable()
export class ConnectionLifecycleService {
  readonly #logger = new Logger(ConnectionLifecycleService.name);
  readonly #database: DatabaseService;
  readonly #reconciliation: ReconciliationService;
  readonly #credentials: CredentialStore;
  readonly #received: ReceivedContentStore;
  readonly #analytics: AnalyticsService;
  readonly #reconnectNotices: ReconnectNotices;

  constructor(
    database: DatabaseService,
    reconciliation: ReconciliationService,
    credentials: CredentialStore,
    received: ReceivedContentStore,
    analytics: AnalyticsService,
    private readonly config: ConfigService,
    private readonly plans: AccountPlanService,
    @Inject(CREDENTIAL_CIPHER) private readonly cipher: CredentialCipher,
    reconnectNotices: ReconnectNotices,
  ) {
    this.#analytics = analytics;
    this.#reconnectNotices = reconnectNotices;
    this.#database = database;
    this.#reconciliation = reconciliation;
    this.#credentials = credentials;
    this.#received = received;
  }

  /**
   * Starts a flow. The row exists from this moment, in `connecting`, with no provider account.
   *
   * ⚠ **And with no folder name**, whatever the Source: the account
   * is not known until the callback, so that is where a path-carrying Source's name is written, once.
   * Nothing reads a path in between — the Connection has never held a credential and no read can
   * run — and a name written here from a person's typing would be a folder chosen before we knew
   * whether the provider had a better name for the same account.
   */
  async beginConnect(scope: VaultScope, input: BeginConnectInput): Promise<ConnectionRow> {
    return new ConnectionsRepository(this.#database.db).create(scope, {
      sourceType: input.sourceType,
      config: input.config,
      name: { label: input.typedName, entersPath: false },
      state: "connecting",
    });
  }

  /**
   * `connecting → active`. Binds the provider account **once** and attaches the first credential.
   *
   * The bind and the transition are one transaction.
   *
   * ⚠ **This is where a redirect-connected Connection is named**. It is the first moment the account is known, so it is the moment the provider's name
   * for it can win over the name the person typed — a Notion workspace's `workspace_name` used to be
   * computed at this exact point and thrown away, leaving the card holding the string `Notion`. The
   * row's own label is the typed name `beginConnect` wrote, and it stands when the provider names
   * nothing.
   */
  async completeConnect(
    scope: VaultScope,
    connectionId: string,
    input: CompleteConnectInput & NameAtConnectInput,
  ): Promise<ConnectionRow> {
    return this.#withAccountLock(scope, async (tx, accountId) => {
      await this.plans.assertAccount(accountId, tx);
      const repository = new ConnectionsRepository(tx);
      const current = await repository.lockById(scope, connectionId);
      if (!current) throw new NoSuchConnection(connectionId);
      await this.#assertNoPendingPushRegistration(scope, connectionId, tx);
      requireTransition(current.state, "active");
      await this.#admit(accountId, tx);

      if (current.providerAccountId !== null && current.providerAccountId !== input.providerAccountId) {
        throw new ProviderAccountMismatch(connectionId, current.providerAccountId, input.providerAccountId);
      }
      if (current.providerAccountId === null) {
        await this.#bindProviderAccount(repository, scope, current, input);
      }

      const attached = await this.#credentials.attach(scope, connectionId, input.credential, tx);
      if (!attached) throw new NoSuchConnection(connectionId);
      await this.#recordAuthorization(repository, scope, current, input);

      const moved = await repository.updateState(scope, connectionId, current.state, "active", {
        connectedAt: new Date(),
        // The provider's name for the account, else the one the person typed and this row already holds.
        name: { label: input.accountName ?? current.accountLabel, entersPath: input.nameEntersPath },
      });
      if (!moved) throw new ConnectionChangedUnderneath(connectionId, current.state);
      return moved;
    });
  }

  /**
   * ⚠⚠ **A Connection created and connected in one transaction, for a Source with no redirect**
   *  — the one method the second creation path added.
   *
   * `beginConnect` writes a `connecting` row **first** because the OAuth `state` record has to point
   * at a Connection. With no redirect there is no `state` record, no PKCE verifier, no
   * per-flow cookie, no ten-minute window and no browser to bind — so nothing needs a row to exist
   * early, and `compensateUnstartedConnect` has nothing to compensate. It stays where it is, for the
   * OAuth path, and this method never reaches it.
   *
   * ## The four writes, and why the first of them is not `active`
   *
   * `create(connecting)` → bind the provider account → attach the sealed credential →
   * `connecting → active`. *Rejected: creating an `active` row directly.* The development seed
   * already refused it — *"seeding an `active` row directly would skip the state machine and produce
   * a Connection no production path can produce"* — and it stays refused. `connecting → active` is
   * the machine's own edge; here it simply lives for the width of one transaction and is **never
   * observable**. The state table needs no new row, and the abandoned-flow sweep is correctly not
   * involved, because it walks `oauth_states` and there is nothing there.
   *
   * ⚠ **The id is the caller's, minted before the probe**. The route asks the provider
   * who a pasted credential belongs to *before* anything is written, and that call meters against a
   * connection-scoped bucket — so the id has to exist before the insert, and the row has to carry the
   * same one. Required rather than defaulted: a method that minted its own would silently meter the
   * probe against a Connection that is not the one being written.
   *
   * **The development seed is the second caller**, and it is the one that closes a crash gap rather
   * than avoiding one: its `beginConnect` + `completeConnect` pair could be interrupted between the
   * two, leaving a `connecting` Fixture row no sweep would ever find.
   */
  async createAndConnect(scope: VaultScope, input: CreateAndConnectInput): Promise<ConnectionRow> {
    if (input.push) return this.#beginPushRegistration(scope, input, "connect");
    return this.#withAccountLock(scope, async (tx, accountId) => {
      await this.plans.assertAccount(accountId, tx);
      const repository = new ConnectionsRepository(tx);
      await this.#admit(accountId, tx);
      const created = await repository.create(scope, {
        id: input.connectionId,
        sourceType: input.sourceType,
        config: input.config,
        // With no redirect the account is known before the insert, so both name columns are written
        // here — one statement, and the folder half never written again.
        name: { label: input.accountName ?? input.typedName, entersPath: input.nameEntersPath },
        state: "connecting",
      });

      // Through `#bindProviderAccount` like every other bind, so *reclaim from the dead, refuse the
      // living*  is one rule with one implementation — a second creation path that wrote
      // the column itself would be the second place a `23505` could become a framework 500.
      await this.#bindProviderAccount(repository, scope, created, input);

      const attached = await this.#credentials.attach(scope, created.id, input.credential, tx);
      if (!attached) throw new NoSuchConnection(created.id);
      await this.#recordAuthorization(repository, scope, created, input);


      // Through the machine, from the state the row was written in. A first connect grants no scopes
      // to widen and holds no cursor to lose, so `#recordAuthorization` above is a no-op for it.
      requireTransition(created.state, "active");
      const moved = await repository.updateState(scope, created.id, created.state, "active", {
        connectedAt: new Date(),
        // The probe's notices, in the move that makes the Connection live  — so the bot's page shows privacy mode the moment the connect answers.
        ...(input.notices === undefined ? {} : { notices: input.notices }),
      });
      if (!moved) throw new ConnectionChangedUnderneath(created.id, created.state);

      return moved;
    });
  }

  /**
   * **The push half of a connect, and of a revival**: the row that makes this Connection its account's one holder on the server, then the store it
   * receives into, with a freshly minted data key.
   */
  async #startPush(
    tx: DbExecutor,
    scope: VaultScope,
    connection: ConnectionRow,
    providerAccountId: string,
    push: PushRegistration,
  ): Promise<void> {
    await this.#holdPushEndpoint(tx, scope, connection, providerAccountId, push);
    const receiving = await this.#received.startReceiving(
      scope,
      { connectionId: connection.id, account: providerAccountId, accountName: push.accountName },
      tx,
    );
    if (!receiving) throw new NoSuchConnection(connection.id);
  }

  /**
   * **The push-endpoint row, written or given its new secret** — one upsert for a connect, a
   * replacement and a revival alike.
   *
   * ⚠ Concurrent connects of one account **serialise on the endpoint row's unique index**: the loser's
   * insert waits for the winner's commit and then fails here, before it ever reaches the provider. A
   * collision on that index is another Vault's live holder — this Vault's was refused by the per-Vault
   * index one bind earlier, and a disconnected holder has no row left to collide with. A
   * live replacement updates its own row and cannot collide.
   */
  async #holdPushEndpoint(
    tx: DbExecutor,
    scope: VaultScope,
    connection: ConnectionRow,
    providerAccountId: string,
    push: PushRegistration,
  ): Promise<void> {
    let inScope: boolean;
    try {
      inScope = await new PushEndpointsRepository(tx).upsert(scope, {
        connectionId: connection.id,
        sourceType: connection.sourceType,
        providerAccountId,
        secretSha256: push.secretSha256,
        registeredAt: new Date(),
      });
    } catch (cause) {
      if (isPushAccountCollision(cause)) throw new ProviderAccountConnectedElsewhere(connection.id);
      throw cause;
    }
    if (!inScope) throw new NoSuchConnection(connection.id);
  }

  /**
   * **Reconnect: swap the attachment, move nothing else**.
   *
   * Same Connection id, same config, same paths, same Manifest rows — and the refusal when the
   * authorization landed on a different provider account. The integration test for this counts
   * `manifest_files` rows and their ids before and after, because "moves no file" is a claim about
   * rows and not about intent.
   *
   * ⚠ **`account_label` catches up here too**. A reconnect
   * hears from the provider again, so a renamed Notion workspace is not stuck showing the name it had
   * at connect — the label is rewritten from `input.accountName`, the frozen folder column is not
   * touched by this method at all, and *"moves no file"* above is unaffected because the folder was
   * never one of the two things this write can move.
   *
   * ## ⚠ Two guard inputs, and the second is the one that prevents a deletion
   *
   * The account is compared, as it always was. The **owner** is compared beside it, and only for a
   * Connection whose account this authorization *matched* — a row that has bound no account has
   * nothing to compare and takes the *not yet bound* branch below. See {@link CredentialOwnerMismatch}
   * for what the second comparison prevents; it is not a mix-up, it is an archive leaving somebody's
   * disk. This is the **only** reader of `credential_owner_id` in the system.
   *
   * ## ⚠ `reviveFromDisconnected`, and why it is asked for rather than assumed
   *
   * The pasted-token reconnect has no redirect and therefore **no earlier moment to park the row
   * in**: `reauthorize` moves a `disconnected` Connection to `connecting` before the browser leaves,
   * so by callback time the OAuth path's row is already `connecting` here. With no flow there is no
   * *before*, so that path asks for `disconnected → connecting → active` as two legal edges inside
   * this one transaction — `disconnected → active` is not a legal edge and is not being added.
   *
   * ⚠⚠ **The OAuth path must not get it, and that is the whole reason this is a parameter.** A row
   * that is `disconnected` when a callback lands is one the person disconnected *while the consent
   * screen was open* — their files have just been purged — and reviving it would resurrect a
   * Connection they had ended, from a redirect they could no longer stop. That path answers
   * `InvalidConnectionTransition`, which its caller turns into a landing, and
   * `test/integration/connect-path.test.ts` holds it.
   *
   * ## ⚠⚠ A push registration, when the token route brings one
   *
   * Under the lock `attach` takes, the push-endpoint row gets the fresh secret's hash — the only write
   * a live replacement makes to what the Source receives into, so the archive and its data key survive
   * — and a revival writes the row and the store back, with a new data key, exactly as a connect does.
   * Registration runs outside SQL transactions, followed by atomic admission and credential/hash
   * replacement. Uncertain responses retain sealed recovery authority and leave the old attachment.
   */
  async reconnect(
    scope: VaultScope,
    connectionId: string,
    input: ReconnectInput,
    options: { readonly reviveFromDisconnected?: boolean; readonly expectedAttachment?: import("./oauth-states.table.js").OAuthAttachmentSnapshot; readonly beforeAttach?: () => void } = {},
  ): Promise<ConnectionRow> {
    if (input.push) {
      const current = await this.find(scope, connectionId);
      if (!current) throw new NoSuchConnection(connectionId);
      return this.#beginPushRegistration(scope, {
        ...input, connectionId, sourceType: current.sourceType, config: current.config, typedName: null,
      }, options.reviveFromDisconnected ? "revive" : "repair");
    }
    return this.#commitReconnect(scope, connectionId, input, options);
  }

  async #commitReconnect(
    scope: VaultScope,
    connectionId: string,
    input: ReconnectInput,
    options: {readonly reviveFromDisconnected?: boolean; readonly expectedAttachment?: import("./oauth-states.table.js").OAuthAttachmentSnapshot; readonly beforeAttach?: () => void},
    db: Database = this.#database.db,
    attempt?: PushRegistrationRow,
  ): Promise<ConnectionRow> {
    return this.#withAccountLock(scope, async (tx, accountId) => {
      await this.plans.assertAccount(accountId, tx);
      const repository = new ConnectionsRepository(tx);
      const current = await repository.lockById(scope, connectionId);
      if (!current) throw new NoSuchConnection(connectionId);
      if (options.expectedAttachment) {
        const expected = options.expectedAttachment;
        const attached = await new CredentialsRepository(tx).attachmentIdentity(scope, connectionId);
        if (current.connectedAt?.toISOString() !== expected.connectedAt || current.providerAccountId !== expected.providerAccountId || current.credentialOwnerId !== expected.credentialOwnerId || attached?.id !== expected.credentialId || attached.oauthClientId !== expected.oauthClientId || (input.credential.oauthClientId ?? null) !== expected.oauthClientId) throw new ConnectionChangedUnderneath(connectionId, current.state);
      }
      if (!attempt) await this.#assertNoPendingPushRegistration(scope, connectionId, tx);
      if (attempt && !samePushEpisode(current, attempt)) throw new ConnectionChangedUnderneath(connectionId, current.state);
      if (current.tariffPaused) await this.plans.assertConnectionSettings(scope.vaultId, current.id, tx);

      if (current.providerAccountId !== null && current.providerAccountId !== input.providerAccountId) {
        throw new ProviderAccountMismatch(connectionId, current.providerAccountId, input.providerAccountId);
      }
      // ⚠ The second guard input. Asked only where the account matched,
      // which is what the column's own docblock says: an owner beside a null account is a fact about
      // nothing, and a released tombstone carries neither.
      if (current.providerAccountId !== null && current.credentialOwnerId !== input.credentialOwnerId) {
        throw new CredentialOwnerMismatch(connectionId);
      }

      // The `disconnected` arm — see the header. `from` is what the final write's predicate is
      // against, so it moves with the row rather than being read again.
      let from = current.state;
      const revived = from === "disconnected" && options.reviveFromDisconnected === true;
      if (revived) {
        requireTransition(from, "connecting");
        await repository.forgetReadPosition(scope, connectionId, new Date());
        const parked = await repository.updateState(scope, connectionId, from, "connecting");
        if (!parked) throw new ConnectionChangedUnderneath(connectionId, from);
        from = "connecting";
      }

      // **An `active` Connection re-authorizing stays `active`**: a scope change never
      // parks a working Connection in `connecting`, so there is no move to validate here — the write
      // below is a credential swap, and its `where state = 'active'` predicate is still the guard
      // against a row that changed underneath. `active → active` is deliberately **not** added to
      // `connection-state.ts`'s table: a state machine whose table admits self-loops stops answering
      // "which moves are legal" by reading one value [`test/connection-state.test.ts`].
      if (from !== "active") requireTransition(from, "active");
      if (current.state === "connecting" || current.state === "disconnected") await this.#admit(accountId, tx);

      if (current.providerAccountId === null) {
        // Reachable, and not only through a first connect: a Connection whose flow was abandoned and
        // swept back to `disconnected` never bound an account, so its *reauthorize* is a bind and
        // can collide exactly as a connect can. One method, so neither path can be the
        // one that still answers 500.
        await this.#bindProviderAccount(repository, scope, current, input);
      }

      // ⚠ `attach` takes the Connection's for-update lock, so from here to the commit a replacement
      // serialises with a disconnect and with the webhook's for-share store.
      options.beforeAttach?.();
      const attached = await this.#credentials.attach(scope, connectionId, input.credential, tx);
      if (!attached) throw new NoSuchConnection(connectionId);
      await this.#recordAuthorization(repository, scope, current, input);

      // ⚠⚠ **A push Source's delivery, under the lock**. A live replacement
      // gives its endpoint row the fresh secret's hash and writes nothing else of the store, so **the
      // archive and its data key survive the swap**. A revival is a connect again: the row its disconnect
      // deleted is written back — a live holder in another Vault is `connected_in_another_vault` — and so
      // is the store, with a **new** data key; the old one died with the archive.
      if (input.push) {
        if (revived) await this.#startPush(tx, scope, current, input.providerAccountId, input.push);
        else await this.#holdPushEndpoint(tx, scope, current, input.providerAccountId, input.push);
      }

      const moved = await repository.updateState(scope, connectionId, from, "active", {
        connectedAt: new Date(),
        // A replaced token's probe re-judges the notices.
        ...(input.notices === undefined ? {} : { notices: input.notices }),
        // ⚠ **The label refreshes; a named folder never does**.
        // The provider's name if it answered one this time, else the label already on the row —
        // silence is not news. The folder half is written through `coalesce`, so it lands only on a
        // row whose folder is still `null`  and moves no other.
        name: { label: input.accountName ?? current.accountLabel, entersPath: input.nameEntersPath },
      });
      if (!moved) throw new ConnectionChangedUnderneath(connectionId, from);
      await new SlackArchiveRepository(tx).invalidateSnapshot(scope, connectionId, moved.config, moved.connectedAt, new Date(), true);

      // Final admission and deletion of temporary recovery secrets are one commit.
      if (attempt) await new PushRegistrationsRepository(tx).remove(scope, attempt.id);
      return moved;
    }, db);
  }

  /**
   * **`disconnected → connecting`, and from nowhere else**.
   *
   * It was `* → connecting` when this class was written with no flow to call it. *a flow moves a
   * Connection's state only when the move is reversible without inventing a transition.* A
   * re-authorization of an `active` Connection (a scope change) or of a `needs_reconnect` one leaves
   * the row **exactly where it was** for the duration of the flow. so an expired `state` record has
   * nothing to repair, and the live credential of an `active` Connection is never at risk from a
   * consent screen somebody closed.
   *
   * What that buys is that `connecting` now means exactly one thing: **a Connection that has never
   * held a credential.** The alternative — moving every re-authorization to `connecting` — needs a
   * `connecting → needs_reconnect` edge that `connection-state.ts` excludes on purpose, plus a
   * `previous_state` column to know where to go back to on expiry. Rejected for both.
   *
   * `connection-state.ts`'s table still declares `active → connecting` and `needs_reconnect →
   * connecting`, and that is not dead vocabulary: it is what makes the *narrowing* a policy of this
   * method rather than a hole in the machine, and it is the edge a future flow that genuinely must
   * park a Connection would use.
   *
   * ⚠ **It clears the saved position too, and the second clear is not redundant**. `disconnect`
   * is where a purge and its cursor die together, and it is the write that *proves* the rule; this
   * one is what makes the rule true of rows that write never touched — **every Connection
   * disconnected before it existed**, which is now the whole of the list. Such a read
   * now takes the Connection's lock, finds the episode it began under is over, and writes no
   * cursor at all. Keep the call — it costs one statement and it still repairs history — but it is
   * a repair of the past, not a mitigation of a live race. It runs before the transition: a crash
   * between them leaves a `disconnected` row with no position, which is exactly what a
   * `disconnected` row should have.
   */
  async beginReconnect(scope: VaultScope, connectionId: string): Promise<ConnectionRow> {
    return this.#withAccountLock(scope, async (tx, accountId) => {
      await this.plans.assertAccount(accountId, tx);
      const repository = new ConnectionsRepository(tx);
      const current = await repository.lockById(scope, connectionId);
      if (!current) throw new NoSuchConnection(connectionId);
      await this.#assertNoPendingPushRegistration(scope, connectionId, tx);
      if (current.state !== "disconnected") {
        throw new InvalidConnectionTransition(current.state, "connecting");
      }
      requireTransition(current.state, "connecting");
      await repository.forgetReadPosition(scope, connectionId, new Date());
      const moved = await repository.updateState(scope, connectionId, current.state, "connecting");
      if (!moved) throw new ConnectionChangedUnderneath(connectionId, current.state);
      return moved;
    });
  }

  /**
   * ⚠ **`active → needs_reconnect`, and the Source Runtime is its only writer**.
   *
   * That is enforced the way this codebase enforces the other "only one importer" rules — by a test
   * that greps `src/` (`test/source-credential.test.ts`) rather than by this sentence. Any other
   * caller would mean some component deciding a Connection is broken from evidence the runtime's outcome
   * vocabulary did not produce.
   *
   * ⚠ **One caller besides the runtime, and it is not a second writer of that kind**: the Telegram webhook's owner-gate
   * check, on a `401` that the plugin's own classifier names `credentialStale` exactly as a read's is,
   * after the store committed. The evidence is the outcome vocabulary's, which is the rule's point.
   *
   * **The exported files stay on disk and reads of the Source stop**. Nothing here
   * touches the Manifest, and nothing should.
   *
   * `experimental` is the Source's mark, for `source_needs_reconnect`: this module cannot
   * read `SourceRegistry`, and every caller holds the plugin.
   *
   * **The Account is emailed "A source needs to be reconnected"**  —
   * on the move only, so a Connection that stays broken is told once and never reminded. A new break
   * after a repair is told again, unless the Account was sent that notice in the last 24 hours (the
   * flapping guard). A service notice: it goes whatever the tips-and-offers choice. Fire and forget,
   * after the move committed: the notice never rejects, and neither its lookups nor Loops delay or
   * fail the transition.
   */
  async markNeedsReconnect(
    scope: VaultScope,
    connectionId: string,
    _reason: string,
    experimental: boolean,
    expectedEpisode?: Date | null,
    expectedCredentialRevision?: string,
  ): Promise<ConnectionRow> {
    const moved = await this.#database.db.transaction(async tx => {
      const repository = new ConnectionsRepository(tx);
      const current = await repository.lockById(scope, connectionId);
      if (!current) throw new NoSuchConnection(connectionId);
      if (expectedEpisode !== undefined && current.connectedAt?.getTime() !== expectedEpisode?.getTime()) throw new ConnectionChangedUnderneath(connectionId, current.state);
      if (expectedCredentialRevision !== undefined && (await new CredentialsRepository(tx).attachmentIdentity(scope, connectionId))?.revision !== expectedCredentialRevision) throw new ConnectionChangedUnderneath(connectionId, current.state);
      if (current.state === "needs_reconnect") return undefined;
      requireTransition(current.state, "needs_reconnect");
      const changed = await repository.updateState(scope, connectionId, current.state, "needs_reconnect", {}, expectedEpisode);
      if (!changed) throw new ConnectionChangedUnderneath(connectionId, current.state);
      return changed;
    });
    if (!moved) return this.#require(new ConnectionsRepository(this.#database.db), scope, connectionId);
    this.#logger.warn({ operation: "connection_needs_reconnect", vault_id: scope.vaultId, connection_id: connectionId, source_type: moved.sourceType });
    // The move only — an already-broken Connection returned above; Source-owned reason text is private.
    captureForVault(this.#analytics, this.#database.db, scope, "source_needs_reconnect", {
      source_type: moved.sourceType,
      experimental,
    });
    // The person is told too, for the same move. Never rejects, so `void` loses nothing.
    void this.#reconnectNotices.connectionNeedsReconnect(scope, new Date());
    return moved;
  }

  /**
   * `* → disconnected`, **and it hard-deletes**.
   *
   * ⚠⚠ **One transaction, four writes, same order**. It was four writes in three
   * transactions plus a statement, which meant three windows in which a concurrent read could
   * observe a half-disconnected Connection — and one of them defeats every state-based check anybody
   * could write: between the purge and the state write the Manifest is already empty and the row
   * still says `active`. *"we do not revoke, so
   * the confirmation must tell the person where **they** can"*), so the four database writes commit
   * together or not at all.
   *
   * The order is unchanged and still argued from the crash it survives, which only got safer: a
   * crash now leaves the Connection **wholly untouched** — files present, state `active`, visible
   * and retryable — instead of leaving files gone and the state saying `active`. The reverse order
   * would leave a `disconnected` Connection whose files are still on a Device's disk with a Manifest
   * that still lists them, which nothing would ever come back to fix.
   *
   * ⚠ **The row lock is the first statement, and it is what makes the ordering *unreachable* rather
   * than merely narrow** [`ConnectionsRepository.lockById`]. `ReconciliationService.reconcile` opens
   * with the same lock on the same row, so a read landing while this runs waits here and then finds
   * the episode it belonged to is over. Without it, one transaction would only have narrowed the
   * three windows into one.
   *
   * ⚠ **The saved position dies with the rows it described**, in the same order and for the same
   * reason [F2, `ConnectionsRepository.forgetReadPosition`, which carries the argument]. The short
   * form: a cursor is a claim that everything before it is already in the Manifest, the purge is
   * what makes that claim false, and for a census Source the claim is *whether to enumerate at all*
   * — so a Connection reconnected onto an unchanged mailbox declined to read and left the Vault
   * empty with nothing failing.
   *
   * ## ⚠⚠ A push Source's archive dies in the same transaction
   *
   * After the Manifest purge come two deletes that remove nothing for any other Source, so neither asks
   * which Source this is: **everything the received-content store kept** (messages, groups, chat ids,
   * and the bot row with its data key), and **the push-endpoint row** — from which point the webhook's
   * old secret matches nothing and the account is free to be connected in any Vault. A delivery that
   * took the Connection for share first commits before this lock is granted, and is deleted here with
   * the rest; one that arrives while this holds the lock finds the Connection `disconnected` and is
   * `404`. Nothing is ever committed after the purge.
   *
   * `holdCredential` is how a push Source's caller undoes its delivery at the provider **after
   * commit**: the credential is read under the lock — the one this transaction deletes, never one a
   * concurrent replacement already replaced — and handed back in memory. The provider call itself is the
   * caller's, outside this transaction; there is still no network I/O in here.
   *
   * The Connection's notices are cleared by the same move to `disconnected`: a disconnected Connection warns about nothing.
   */
  async disconnect(
    scope: VaultScope,
    connectionId: string,
    options: { readonly holdCredential?: boolean } = {},
  ): Promise<DisconnectOutcome> {
    return this.#withAccountLock(scope, async (tx, accountId) => {
      const result = await this.plans.settlePlanTransition(accountId, tx, async () => {
        const repository = new ConnectionsRepository(tx);
        const current = await repository.lockById(scope, connectionId);
        if (!current) throw new NoSuchConnection(connectionId);
        requireTransition(current.state, "disconnected");
        const pendingPushRegistration = await new PushRegistrationsRepository(tx).forConnection(scope, connectionId);

        // ⚠ Under the lock, before the delete: the credential this transaction is about to remove. A
        // replacement that committed first has already swapped it — its `attach` takes this same lock.
        const credential = options.holdCredential === true ? await this.#heldCredential(scope, connectionId, tx) : undefined;

        const purged = await this.#reconciliation.purgeConnection(scope, connectionId, tx);
        // What a push Source kept, and the row its provider delivers through. Both delete zero rows for
        // every other Source, so neither is asked about the Source first.
        await this.#received.purge(scope, connectionId, tx);
        await new SlackArchiveRepository(tx).purge(scope, connectionId);
        await new PushEndpointsRepository(tx).deleteByConnection(scope, connectionId);
        await repository.forgetReadPosition(scope, connectionId, new Date());
        await this.#credentials.detach(scope, connectionId, tx);

        const moved = await repository.updateState(scope, connectionId, current.state, "disconnected", {
          connectedAt: null,
          // A disconnected Connection warns about nothing: whatever its Source raised was about a
          // Connection that is gone, and a revival's probe raises afresh.
          notices: [],
        });
        if (!moved) throw new ConnectionChangedUnderneath(connectionId, current.state);

        return {
          pendingPushRegistration: pendingPushRegistration !== undefined,
          connection: moved,
          deletedFiles: purged.deleted,
          manifestVersion: purged.manifestVersion,
          ...(credential === undefined ? {} : { credential }),
        };
      }, (outcome) => outcome.deletedFiles > 0 ? scope.vaultId : undefined);
      return {...result, manifestVersion: (await new ManifestVersionRepository(tx).current(scope))!};
    });
  }

  /**
   * **The credential a disconnect is about to delete, opened — or `undefined`**. A credential that will not open costs the caller only its after-commit call, never
   * the disconnect: the person is removing the Source, and an unreadable secret must not be what stops
   * them. Said once, with the error's class and never its message.
   *
   * ⚠ Only the two failures of *opening* are caught — the cipher refusing the sealed bytes, and a secret
   * no credential can be minted around. Anything else (the database) is a real failure of the
   * transaction and still throws, so the disconnect rolls back rather than carrying on over an aborted
   * transaction.
   */
  async #heldCredential(scope: VaultScope, connectionId: string, tx: DbExecutor): Promise<SourceCredential | undefined> {
    try {
      return await this.#credentials.open(scope, connectionId, tx);
    } catch (cause) {
      if (!(cause instanceof CredentialDecryptionError || cause instanceof SourceCredentialError)) throw cause;
      this.#logger.warn({ operation: "disconnect_credential_unavailable", vault_id: scope.vaultId, connection_id: connectionId, ...safeErrorForLog(cause) });
      return undefined;
    }
  }

  /**
   * ⚠⚠ **A flow that will never complete, ended now instead of never**.
   *
   * ## The hole this closes
   *
   * `AbandonedFlowsService.sweep` repairs a Connection only when its `oauth_states` row is **unused**
   * — that is what tells an abandoned flow from a completed one. `OauthFlowService.complete` burns
   * the record *first*, before anything is judged, because a `state` that survived a failure is a
   * `state` an attacker could retry against. So **every refusal after the burn left its Connection
   * with no repairer at all**: a first connect sat in `connecting` for ever, and the sweep then
   * deleted the one row that could have found it. `isVisible` is `state !== "disconnected"`, so the person was left with a permanent *Connecting…* card and no button,
   * because the SPA offers *Reconnect* on `needs_reconnect` and on nothing else. The class of failure
   * is as old as the callback. `insufficient_scopes`, `different_account`, a closed consent screen.
   *
   * ## It invents no policy, and that is why it is one method rather than four `catch` arms
   *
   * A refused callback **is** an abandoned flow — one whose ending we learned about immediately
   * instead of ten minutes later — so it owes its Connection exactly what expiry owes it, and the
   * sweep's table is the authority:
   *
   * | Flow started from | On refusal |
   * |---|---|
   * | nothing (`purpose: connect`) | **hard-deleted** — it never held a credential, so it never wrote a Manifest row and `purgeConnection`'s version bump would be churn on every Device for a click |
   * | `disconnected` (`purpose: reauthorize`) | **back to `disconnected`** — a transition the table already declares |
   * | `active` or `needs_reconnect` | **nothing** — the flow never moved it, and a consent screen a person closed must cost them nothing |
   *
   * The third row is the one the law protects and it is decided by the state rather than by the
   * purpose: `beginReconnect` is narrowed to `disconnected`, so `connecting` means *a Connection that
   * has never held a credential* and a row in any other state is one this flow never touched.
   *
   * ⚠ **Every write of `completeConnect` and `reconnect` is inside one transaction**, so a refusal
   * raised from either leaves the row exactly as this method finds it — no account bound, no
   * credential attached, no state moved. That is what makes deleting safe here rather than merely
   * tidy.
   *
   * The ending is returned rather than logged because the caller needs it: a Connection that no
   * longer has a card must not be named in the landing URL the browser is sent to
   * [`oauth-flow.service.ts`].
   */
  async abandonRefusedFlow(
    scope: VaultScope,
    connectionId: string,
    purpose: OAuthStatePurpose,
  ): Promise<RefusedFlowEnding> {
    const repository = new ConnectionsRepository(this.#database.db);
    const current = await repository.findById(scope, connectionId);
    // Gone already — swept, or disconnected in another tab while the person was at the consent
    // screen. Nothing to end.
    if (!current || current.state !== "connecting") return "left-where-it-was";

    if (purpose === "connect") {
      const removed = await repository.deleteUnfinishedConnect(scope, connectionId);
      if (!removed) return "left-where-it-was";
      this.#logger.log(`connection ${connectionId} was removed: its first connect was refused`);
      return "removed";
    }

    // Through the machine like every other state write in this class, even though the row's state is
    // already known: `connection-state.ts`'s table is the machine only while nothing writes a state
    // without asking it [`test/connection-state.test.ts`].
    requireTransition(current.state, "disconnected");
    const moved = await repository.updateState(scope, connectionId, current.state, "disconnected", {
      connectedAt: null,
    });
    if (!moved) return "left-where-it-was";
    this.#logger.log(`connection ${connectionId} returned to disconnected after a refused reconnect`);
    return "returned-to-disconnected";
  }

  async find(scope: VaultScope, connectionId: string): Promise<ConnectionRow | undefined> {
    return new ConnectionsRepository(this.#database.db).findById(scope, connectionId);
  }

  /** Operator repair retains the admitted place and attachment episode, including at a full cap. */
  async revive(scope: VaultScope, connectionId: string, episode: Date | null): Promise<ConnectionRow> {
    return this.#withAccountLock(scope, async (tx, accountId) => {
      await this.plans.assertAccount(accountId, tx);
      const repository = new ConnectionsRepository(tx);
      const current = await repository.lockById(scope, connectionId);
      if (!current) throw new NoSuchConnection(connectionId);
      await this.#assertNoPendingPushRegistration(scope, connectionId, tx);
      if (current.tariffPaused) await this.plans.assertConnectionSettings(scope.vaultId, current.id, tx);
      if (current.connectedAt?.getTime() !== episode?.getTime()) throw new ConnectionChangedUnderneath(connectionId, "needs_reconnect");
      requireTransition(current.state, "active");
      if (current.state !== "needs_reconnect") throw new ConnectionChangedUnderneath(connectionId, "needs_reconnect");
      const moved = await repository.updateState(scope, connectionId, "needs_reconnect", "active");
      if (!moved) throw new ConnectionChangedUnderneath(connectionId, "needs_reconnect");
      return moved;
    });
  }

  async #beginPushRegistration(scope: VaultScope, input: CreateAndConnectInput, purpose: PushRegistrationRow["purpose"]): Promise<ConnectionRow> {
    const push = input.push!;
    const payload = pushRegistrationPayloadSchema.parse({...input, operationId: newUuidV7(), endpoint: push.endpoint, secret: push.secret, token: push.token});
    const sealed = await this.cipher.encrypt(JSON.stringify(payload), {connectionId: input.connectionId, purpose: "push-registration"});
    return this.#database.withSessionAdvisoryLock(pushRegistrationLock(input.sourceType, input.providerAccountId), async (db) => {
      const pending = await new PushRegistrationsUnscopedRepository(db).findProvider(input.sourceType, input.providerAccountId);
      if (pending) {
        if (pending.vaultId !== vaultIdFor(scope)) throw new ProviderAccountConnectedElsewhere(input.connectionId);
        if (purpose !== "connect" && pending.connectionId !== input.connectionId) throw new ProviderAccountAlreadyConnected(input.connectionId, input.providerAccountId, pending.connectionId);
        if (purpose === "connect" && pending.purpose === "repair") throw new ProviderAccountAlreadyConnected(input.connectionId, input.providerAccountId, pending.connectionId);
        const saved = await this.#openPushRegistration(pending);
        if (saved.credentialOwnerId !== input.credentialOwnerId) throw new CredentialOwnerMismatch(pending.connectionId);
        const retry = {...saved, token: input.push!.token, credential: input.credential};
        const sealedRetry = await this.cipher.encrypt(JSON.stringify(retry), {connectionId: pending.connectionId, purpose: "push-registration"});
        await this.#withAccountLock(scope, async (tx, accountId) => {
          await this.plans.assertAccount(accountId, tx);
          await new PushRegistrationsRepository(tx).replacePayload(scope, pending.id, sealedRetry);
        }, db);
        if (pending.phase === "cleanup") {
          await this.#cleanupPushRegistration(scope, pending, push, db, retry);
          throw new ApiError(503, "request_failed", "The previous registration was cleaned up. Try connecting again.");
        }
        return this.#finishPushRegistration(scope, pending, retry, push, db);
      }
      const attempt = await this.#withAccountLock(scope, async (tx, accountId) => {
        await this.plans.assertAccount(accountId, tx);
        const repository = new ConnectionsRepository(tx);
        let current: ConnectionRow;
        if (purpose === "connect") {
          await this.#admit(accountId, tx);
          current = await repository.create(scope, {id: input.connectionId, sourceType: input.sourceType, config: input.config,
            name: {label: input.accountName ?? input.typedName, entersPath: input.nameEntersPath}, state: "connecting"});
        } else {
          const found = await repository.lockById(scope, input.connectionId);
          if (!found) throw new NoSuchConnection(input.connectionId);
          current = found;
          if (current.tariffPaused) await this.plans.assertConnectionSettings(scope.vaultId, current.id, tx);
          if (current.providerAccountId !== null && current.providerAccountId !== input.providerAccountId) throw new ProviderAccountMismatch(current.id, current.providerAccountId, input.providerAccountId);
          if (current.providerAccountId !== null && current.credentialOwnerId !== input.credentialOwnerId) throw new CredentialOwnerMismatch(current.id);
          if (purpose === "revive") {
            requireTransition(current.state, "connecting");
            await this.#admit(accountId, tx);
            const parked = await repository.updateState(scope, current.id, "disconnected", "connecting");
            if (!parked) throw new ConnectionChangedUnderneath(current.id, "disconnected");
            current = parked;
          } else if (current.state !== "active" && current.state !== "needs_reconnect") {
            throw new InvalidConnectionTransition(current.state, "active");
          }
        }
        const holder = await repository.findByProviderAccount(scope, input.sourceType, input.providerAccountId);
        if (holder && holder.id !== current.id && holder.state !== "disconnected") throw new ProviderAccountAlreadyConnected(current.id, input.providerAccountId, holder.id);
        if (purpose !== "repair") await this.#startPush(tx, scope, current, input.providerAccountId, push);
        return new PushRegistrationsRepository(tx).create(scope, {
          id: payload.operationId, connectionId: current.id, sourceType: input.sourceType, providerAccountId: input.providerAccountId,
          purpose, expectedState: current.state, expectedConnectedAt: current.connectedAt,
          candidateSecretSha256: push.secretSha256, payloadEncrypted: sealed, phase: "registering", retryAt: new Date(Date.now() + 60_000),
        });
      }, db);
      return this.#finishPushRegistration(scope, attempt, payload, push, db, true);
    });
  }

  /** Recovery repeats the same sealed candidate; a matching provider URL cannot prove its secret. */
  async recoverPushRegistration(
    scope: VaultScope, id: string,
    remote: {register: (payload: PushRegistrationPayload, db: DbExecutor) => Promise<void>; cleanup: (payload: PushRegistrationPayload, preservePendingUpdates: boolean) => Promise<void>},
  ): Promise<ConnectionRow | undefined> {
    const snapshot = await new PushRegistrationsRepository(this.#database.db).find(scope, id);
    if (!snapshot) return undefined;
    return this.#database.withSessionAdvisoryLock(pushRegistrationLock(snapshot.sourceType, snapshot.providerAccountId), async (db) => {
      const attempt = await new PushRegistrationsRepository(db).find(scope, id);
      if (!attempt) return undefined;
      const current = await new ConnectionsRepository(db).findById(scope, attempt.connectionId);
      if (!current) throw new NoSuchConnection(attempt.connectionId);
      if (!attempt.payloadEncrypted) throw new Error("unsettled push registration has no sealed recovery data");
      const payload = await this.#openPushRegistration(attempt);
      const push: PushRegistration = {endpoint: payload.endpoint, secret: payload.secret, token: payload.token, accountName: payload.accountName,
        secretSha256: createHash("sha256").update(payload.secret).digest("hex"), register: () => remote.register(payload, db), cleanup: (_candidate, preserve = true) => remote.cleanup(payload, preserve)};
      if (attempt.phase === "cleanup" || !samePushEpisode(current, attempt)) {
        await this.#cleanupPushRegistration(scope, attempt, push, db, payload);
        return undefined;
      }
      const connection = await this.#finishPushRegistration(scope, attempt, payload, push, db);
      return connection;
    });
  }

  async deferPushRegistration(scope: VaultScope, id: string): Promise<void> {
    await this.#withAccountLock(scope, (tx) => new PushRegistrationsRepository(tx).defer(scope, id, new Date()));
  }

  async #finishPushRegistration(scope: VaultScope, attempt: PushRegistrationRow, payload: PushRegistrationPayload, push: PushRegistration, db: Database, firstTry = false): Promise<ConnectionRow> {
    push = {...push, secret: payload.secret, token: payload.token, secretSha256: createHash("sha256").update(payload.secret).digest("hex"), accountName: payload.accountName};
    try {
      await this.#withAccountLock(scope, async (tx, accountId) => {
        await this.plans.assertAccount(accountId, tx);
        const current = await new ConnectionsRepository(tx).lockById(scope, attempt.connectionId);
        if (!current || !samePushEpisode(current, attempt)) throw new ConnectionChangedUnderneath(attempt.connectionId, "connecting");
        if (current.providerAccountId !== null && current.providerAccountId !== payload.providerAccountId) throw new ProviderAccountMismatch(current.id, current.providerAccountId, payload.providerAccountId);
        if (current.providerAccountId !== null && current.credentialOwnerId !== payload.credentialOwnerId) throw new CredentialOwnerMismatch(current.id);
        if (current.tariffPaused) await this.plans.assertConnectionSettings(scope.vaultId, current.id, tx);
        if (current.state === "connecting") await this.#admit(accountId, tx);
      }, db);
    } catch (cause) {
      return this.#refusePushRegistration(scope, attempt, payload, push, db, cause);
    }
    try { await push.register(db, payload); }
    catch (cause) {
      if (firstTry && cause instanceof PushRegistrationRejected) {
        if (!await this.#discardPushRegistration(scope, attempt, db, true)) {
          return this.#refusePushRegistration(scope, attempt, payload, push, db, cause.cause);
        }
        throw cause.cause;
      }
      await this.#withAccountLock(scope, (tx) => new PushRegistrationsRepository(tx).mark(scope, attempt.id, "registering"), db);
      // A rejected retry says nothing about whether the earlier uncertain write was applied.
      throw cause instanceof PushRegistrationRejected ? cause.cause : cause;
    }
    try {
      return await this.#commitReconnect(scope, attempt.connectionId, {...payload, push}, {}, db, attempt);
    } catch (cause) {
      return this.#refusePushRegistration(scope, attempt, payload, push, db, cause);
    }
  }

  async #refusePushRegistration(scope: VaultScope, attempt: PushRegistrationRow, payload: PushRegistrationPayload, push: PushRegistration, db: Database, cause: unknown): Promise<never> {
    const current = await new ConnectionsRepository(db).findById(scope, attempt.connectionId);
    // A still-admitted archive keeps both receipt secrets during recovery; never unregister it.
    if (attempt.purpose === "repair" && current && samePushEpisode(current, attempt)) throw cause;
    await this.#withAccountLock(scope, (tx) => new PushRegistrationsRepository(tx).mark(scope, attempt.id, "cleanup"), db);
    try { await this.#cleanupPushRegistration(scope, attempt, push, db, payload); }
    catch (error) {this.#logger.warn({ operation: "push_registration_cleanup_pending", registration_id: attempt.id, ...safeErrorForLog(error) });}
    throw cause;
  }

  async #openPushRegistration(attempt: PushRegistrationRow): Promise<PushRegistrationPayload> {
    const payload = pushRegistrationPayloadSchema.parse(JSON.parse(await this.cipher.decrypt(attempt.payloadEncrypted, {connectionId: attempt.connectionId, purpose: "push-registration"})));
    if (payload.operationId !== attempt.id || payload.connectionId !== attempt.connectionId || payload.sourceType !== attempt.sourceType
      || payload.providerAccountId !== attempt.providerAccountId || createHash("sha256").update(payload.secret).digest("hex") !== attempt.candidateSecretSha256) {
      throw new Error("push registration recovery data does not match its owned operation");
    }
    return payload;
  }

  async #cleanupPushRegistration(scope: VaultScope, attempt: PushRegistrationRow, push: PushRegistration, db: Database, payload: PushRegistrationPayload): Promise<void> {
    const current = await new ConnectionsRepository(db).findById(scope, attempt.connectionId);
    if (current && (current.state === "active" || current.state === "needs_reconnect") && !samePushEpisode(current, attempt)) {
      // A later admitted episode owns provider cleanup; an older operation cannot unregister it.
      await this.#discardPushRegistration(scope, attempt, db);
      return;
    }
    // The durable disconnected row records explicit destructive intent; quota compensation keeps queued data.
    const preserved = current?.state !== "disconnected";
    await push.cleanup(payload, preserved);
    if (!await this.#discardPushRegistration(scope, attempt, db, preserved)) {
      // Disconnect is monotonic while pending; keep authority until its destructive cleanup completes.
      await push.cleanup(payload, false);
      await this.#discardPushRegistration(scope, attempt, db);
    }
  }

  async #discardPushRegistration(scope: VaultScope, attempt: PushRegistrationRow, db: Database, preserved = false): Promise<boolean> {
    return this.#withAccountLock(scope, async (tx) => {
      const repository = new ConnectionsRepository(tx);
      const current = await repository.lockById(scope, attempt.connectionId);
      if (preserved && current?.state === "disconnected") return false;
      await new PushRegistrationsRepository(tx).remove(scope, attempt.id);
      if (attempt.purpose === "repair" || !current || !samePushEpisode(current, attempt)) return true;
      await this.#received.purge(scope, current.id, tx);
      await new PushEndpointsRepository(tx).deleteByConnection(scope, current.id);
      if (attempt.purpose === "connect") await repository.deleteUnfinishedConnect(scope, current.id);
      else await repository.updateState(scope, current.id, "connecting", "disconnected");
      return true;
    }, db);
  }

  async #withAccountLock<T>(scope: VaultScope, work: (tx: DbExecutor, accountId: string) => Promise<T>, db: Database = this.#database.db): Promise<T> {
    const accountId = await accountIdOfVault(db, scope);
    if (!accountId) throw new ApiError(404, "not_found", "No such Vault");
    return db.transaction(async (tx) => {
      if (this.config.config.billingEnabled) await acquireBillingAccountLock(tx, accountId);
      return work(tx, accountId);
    });
  }

  async #admit(accountId: string, tx: DbExecutor): Promise<void> {
    if (!this.config.config.billingEnforcementEnabled) return;
    const plan = await this.plans.summary(accountId, tx);
    if (plan.connection_limit !== null && plan.connection_usage >= plan.connection_limit) {
      throw new ConnectionLimitReached(plan);
    }
  }

  async #assertNoPendingPushRegistration(scope: VaultScope, connectionId: string, tx: DbExecutor): Promise<void> {
    if (await new PushRegistrationsRepository(tx).forConnection(scope, connectionId)) {
      throw new ApiError(503, "request_failed", "Push registration recovery must settle before another authorization", {retry_after_seconds: 60});
    }
  }

  async list(scope: VaultScope): Promise<ConnectionRow[]> {
    return new ConnectionsRepository(this.#database.db).list(scope);
  }

  /**
   * ⚠ **Binds the account, and decides what happens when this Vault already holds it**.
   *
   * The write underneath is one `update … where provider_account_id is null`, and the unique index
   * `(vault_id, source_type, provider_account_id)` is not partial — so a **`disconnected`** row,
   * whose files are purged and whose credential is deleted, goes on occupying the triple and turns
   * *disconnect, then connect the same account again* into a `23505` at the callback. That was a
   * framework 500 on a URL carrying an authorization code, with the `state` already burned and a
   * live refresh token already issued.
   *
   * ## Reclaim from the dead, refuse the living
   *
   * - A **`disconnected`** holder is a tombstone: its `provider_account_id` names an account it can
   *   no longer reach, and the row itself has **no card** — `GET /api/dashboard/connections` filters it out and
   *   `GET /api/dashboard/connections/:id` answers 404 for it. Refusing the connect would
   *   therefore leave a person with no route back to that account at all, since the only control
   *   that reaches a disconnected row is on a screen that does not exist. *a flow moves a Connection's state only when the move is reversible*. nothing about the tombstone becomes harder to reason about, it simply stops claiming a
   *   mailbox.
   * - A **live** holder (`connecting`, `active`, `needs_reconnect`) is refused, because that row is
   *   on the screen and the person has somewhere to go. Reclaiming it would silently
   *   split one account across two Connections' paths, which is the same harm
   *   `ProviderAccountMismatch` exists to prevent, from the other side.
   *
   * ## The read decides; the index is still what makes it safe
   *
   * `findByProviderAccount` is a plain `select` inside the caller's transaction and takes no lock,
   * so two callbacks for one account can both pass it. The `catch` below is what makes that a
   * refusal rather than a 500 — and it matches **one named index**
   * [{@link PROVIDER_ACCOUNT_UNIQUE_INDEX_NAMES}] rather than any `23505`, so the next constraint this
   * table grows fails loudly instead of being reported as *already connected*.
   */
  async #bindProviderAccount(
    repository: ConnectionsRepository,
    scope: VaultScope,
    current: ConnectionRow,
    identity: Pick<CompleteConnectInput, "providerAccountId" | "credentialOwnerId">,
  ): Promise<void> {
    const { providerAccountId } = identity;
    const holder = await repository.findByProviderAccount(scope, current.sourceType, providerAccountId);
    if (holder && holder.id !== current.id) {
      if (holder.state !== "disconnected") {
        throw new ProviderAccountAlreadyConnected(current.id, providerAccountId, holder.id);
      }
      const released = await repository.releaseProviderAccount(scope, holder.id, providerAccountId);
      // Zero rows means the tombstone stopped being one between the read and the write — it was
      // reauthorized in another tab, or another callback released and re-bound it. Either way the
      // account is now somebody else's, and the honest answer is the same refusal.
      if (!released) throw new ProviderAccountAlreadyConnected(current.id, providerAccountId, holder.id);
      // Two ids and no address: an operator needs to know *which rows*, and a mailbox in a log line
      // is a fact about a person that nothing here needs.
      this.#logger.log(
        `connection ${holder.id} is disconnected and released its provider account to connection ${current.id}, ` +
          "which is connecting to the same account",
      );
    }

    let bound: ConnectionRow | undefined;
    try {
      // ⚠ **The owner is written here and nowhere else**: it is a fact about *this*
      // binding, so it travels with it into the one statement that binds, inside the one transaction
      // that also attaches the credential and moves the state.
      bound = await repository.bindProviderAccount(scope, current.id, providerAccountId, identity.credentialOwnerId);
    } catch (cause) {
      // The race the read above cannot close: another flow committed this same account between our
      // select and our update. `heldBy` is not knowable here — the transaction is aborted and
      // nothing further may be read on it — so it is `undefined` rather than the loser's own id,
      // which is what it used to be and which made the operator's log name the wrong Connection.
      if (!isProviderAccountCollision(cause)) throw cause;
      throw new ProviderAccountAlreadyConnected(current.id, providerAccountId, undefined);
    }
    if (!bound) throw new ConnectionChangedUnderneath(current.id, current.state);
  }

  /**
   * **The granted scopes, and the one thing they can do to a cursor**.
   *
   * Inside the caller's transaction, over the row the caller already read — so the comparison is
   * against the set this Connection actually held rather than against one re-read a moment later.
   *
   * The law, and it is one sentence: *anything that widens what a Connection may see invalidates its
   * cursor; nothing that narrows it does.* A change feed announces changes, not newly-visible things,
   * so a widened grant exposes a corpus no incremental read would ever mention; a narrowed one risks
   * only stale rows, which the next full read reconciles away — and never a deletion, because an
   * incremental read's coverage already forbids one.
   *
   * A first connect has `granted_scopes` null and therefore widens nothing: there is no aperture to
   * have widened, and the cursor is null in any case.
   */
  async #recordAuthorization(
    repository: ConnectionsRepository,
    scope: VaultScope,
    current: ConnectionRow,
    input: CompleteConnectInput,
  ): Promise<void> {
    const granted = input.grantedScopes ?? null;
    const held = current.grantedScopes;
    const widened = held !== null && granted !== null && granted.some((one) => !held.includes(one));
    await repository.recordAuthorization(scope, current.id, {
      grantedScopes: granted,
      invalidateCursor: widened,
      cursorResetReason:
        "the re-authorization granted a scope this Connection did not hold, so the saved position " +
        "cannot see everything it may now read",
      at: new Date(),
    });
  }

  async #require(
    repository: ConnectionsRepository,
    scope: VaultScope,
    connectionId: string,
  ): Promise<ConnectionRow> {
    const row = await repository.findById(scope, connectionId);
    if (!row) throw new NoSuchConnection(connectionId);
    return row;
  }
}
