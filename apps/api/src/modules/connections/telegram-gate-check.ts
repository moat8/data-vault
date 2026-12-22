import { Injectable, Logger } from "@nestjs/common";
import { DatabaseService } from "../../platform/db/database.module.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { errorClassOf, sqlStateOf } from "../../platform/db/sqlstate.js";
import { authorizerFor } from "../ingestion/credential-authorizer.js";
import type { SourceOutcome } from "../ingestion/source-outcome.js";
import type { SourcePlugin } from "../ingestion/source-plugin.js";
import { SourceRegistry } from "../ingestion/source-registry.js";
import { SourceRuntime } from "../ingestion/source-runtime.js";
import type { SourceSession } from "../ingestion/source-session.js";
import { type CheckAnswer, type Membership, type PairedRef, firstVerdict } from "../ingestion/sources/telegram/admission.js";
import { withAdmissionEvidence } from "../ingestion/sources/telegram/document.js";
import {
  type MigratedChat,
  type TelegramGroupCalls,
  chatMigratedLink,
  followingMigration,
  leaveOutcomeOf,
} from "../ingestion/sources/telegram/membership.js";
import { telegramGroupCallsOf } from "../ingestion/sources/telegram/telegram.js";
import { ConnectionLifecycleService } from "./connection-lifecycle.service.js";
import { CredentialStore } from "./credential-store.js";
import { ReceivedContentStore } from "./received-content.store.js";
import type { PushEndpointOwner } from "./unscoped/push-endpoints.repository.js";
import type { ClaimedCheck, GateBotLock, TelegramGateWriter } from "./telegram-store.repository.js";
import type { TelegramLeaveOutcome } from "./telegram-store.table.js";

/**
 * ⚠⚠ **The one way Telegram's webhook reaches Telegram: a stranger's group, checked at once, and left
 * only on proof**.
 *
 * The webhook's store transaction stores a new group's messages **held** and, when the group needs a
 * first verdict, **claims the check** — at most once a minute per group — and commits. Only then, and
 * only for the delivery that claimed it, does {@link TelegramGateCheck.check} run, **outside any
 * transaction**:
 *
 * 1. **The Credential, through the route-session door** — `CredentialStore.open` and
 *    `SourceRuntime.openSession`, the door the connect probe, browse and the disconnect use — on the
 *    **same Telegram budget** under the **bot id**, a read's key, **never waiting for a token**
 *    (`waitForBudget: false`): Telegram is waiting for the webhook's answer.
 * 2. **`getChatMember`** for the group's current chat id and the paired account, five seconds at most.
 *    A `ChatMigrated` answer records the link it names and, when that names the same group, asks once
 *    more on the new id — with the same repeat for `leaveChat` below, the only way to a third
 *    call. A group in its migration wait is never claimed, so never reaches here.
 * 3. **The verdict, in its own transaction**, compare-and-set on what the claim left, under the bot row's
 *    share lock (a signal, a re-pairing or the switch landing in between wins): member-like → collected,
 *    its held messages released; **not a member → refused, its held messages deleted**.
 * 4. **Only after that refusal committed, `leaveChat`**, and its outcome in one more short transaction:
 *    `left` (a `403` too; a `ChatMigrated` followed once) or `failed`, which the read owes again — a
 *    `429` or `401` on it reacting as on the check.
 *
 * ⚠ **Any failure leaves the group `pending / check_failed`, and never refuses, never leaves**: a `429`,
 * a `5xx`, a network failure, a timeout, an empty budget, a `400` or `403`, an answer that does not read,
 * a failure of the verdict's transaction. The delivery's answer is still `200` — its message is already
 * stored — so **nothing here ever throws**. A **`401`** also moves the Connection to `needs_reconnect`
 * through the marker a read's `401` uses: the store's transaction never writes the Connection row.
 * A **`429`** pauses the bot's bucket for Telegram's retry-after, as a read's throttle does, so the next
 * group's check does not call into the same refusal.
 *
 * ⚠ **The structural rule**: nothing else on the webhook's path — its controller,
 * its service, the update reader — imports the runtime, the transport, a session or the Bot API calls;
 * `test/telegram-webhook-reaches-telegram-once.test.ts` is the red build that keeps it so.
 *
 * ## ⚠ What it never logs
 *
 * No chat or user id, no reason Telegram wrote, no token. A failed check is one warning with the
 * Connection id and the outcome's kind; the reason is sealed in the group's document.
 */

/**
 * **A claimed check, and whom it asks about**. a re-pairing while Telegram is asked voids the answer.
 */
export interface GateClaim extends PushEndpointOwner {
  readonly botId: number;
  readonly paired: PairedRef;
  readonly pairedAt: Date;
  readonly check: ClaimedCheck;
}

/**
 * Two calls of five seconds, and the one repeat a `ChatMigrated` allows: the whole pair's bound,
 * covering the waits the per-request timeout does not (a provider slot), so a delivery's answer can never
 * wait longer than this on Telegram.
 */
const GATE_PAIR_DEADLINE_MS = 15_000;

/** What `getChatMember` came to: the membership and the chat id it was answered for, or the error that ended the asking. */
type Asked =
  | { readonly kind: "answered"; readonly membership: Membership; readonly chatId: number }
  | { readonly kind: "failed"; readonly error: unknown };

@Injectable()
export class TelegramGateCheck {
  readonly #logger = new Logger("TelegramGateCheck");
  readonly #database: DatabaseService;
  readonly #registry: SourceRegistry;
  readonly #runtime: SourceRuntime;
  readonly #credentials: CredentialStore;
  readonly #lifecycle: ConnectionLifecycleService;
  readonly #received: ReceivedContentStore;

  constructor(
    database: DatabaseService,
    registry: SourceRegistry,
    runtime: SourceRuntime,
    credentials: CredentialStore,
    lifecycle: ConnectionLifecycleService,
    received: ReceivedContentStore,
  ) {
    this.#database = database;
    this.#registry = registry;
    this.#runtime = runtime;
    this.#credentials = credentials;
    this.#lifecycle = lifecycle;
    this.#received = received;
  }

  /** **Checks one claimed group, and never throws** — the delivery is answered `200` whatever happens here. */
  async check(scope: VaultScope, claim: GateClaim): Promise<void> {
    try {
      await this.#check(scope, claim);
    } catch (error) {
      // Ours, not Telegram's: a transaction that failed, a Credential that would not open, a bug. The
      // group is left `pending / check_failed` if the database lets us say so — never refused, never left
      // — and claimed again after a minute; the message is already stored.
      this.#logger.error(
        `connection ${claim.connectionId}: a group's first check stopped (${errorClassOf(error)}, SQLSTATE ${sqlStateOf(error) ?? "none"})`,
      );
      await this.#inGate(scope, claim, "share", (gate) => gate.markCheckFailed(claim.check)).catch(() => undefined);
    }
  }

  async #check(scope: VaultScope, claim: GateClaim): Promise<void> {
    const plugin = this.#registry.has(claim.sourceType) ? this.#registry.require(claim.sourceType) : undefined;
    const calls = plugin === undefined ? undefined : telegramGroupCallsOf(plugin);
    if (plugin === undefined || calls === undefined) {
      throw new Error("no owner-gate calls are registered for the Connection's Source");
    }
    const credential = await this.#credentials.open(scope, claim.connectionId);
    if (credential === undefined) throw new Error("the Connection has no Credential to ask Telegram with");

    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), GATE_PAIR_DEADLINE_MS);
    try {
      const session = this.#runtime.openSession({
        defensive: true,
        connectionId: claim.connectionId,
        scope,
        budgetIdentity: { kind: "identified", providerAccount: String(claim.botId), credentialOwner: null },
        plugin,
        access: authorizerFor(plugin.authKind, credential),
        signal: controller.signal,
        waitForBudget: false,
      });

      const asked = await this.#ask(scope, claim, calls, session);
      if (asked.kind === "failed") {
        await this.#failed(scope, claim, plugin, asked.error);
        return;
      }
      const refusedAt = await this.#settle(scope, claim, asked);
      if (refusedAt === null) return;

      // ⚠⚠ Leave only on proof: the refusal is committed, and it came from an answered "not a member".
      const outcome = await this.#leave(scope, claim, plugin, calls, session, asked.chatId);
      await this.#inGate(scope, claim, "share", (gate) => gate.recordLeave(claim.check.groupId, refusedAt, outcome, new Date()));
    } finally {
      clearTimeout(deadline);
      controller.abort();
    }
  }

  /**
   * `getChatMember`, following a `ChatMigrated` once  (`followingMigration`, the read's gate pass's
   * rule too): the link it names is recorded first — folding a new group that never rendered into this one
   * — and only when the new id then names the same group is the call repeated, on it. A link naming another
   * group. is not proof of anything. the check failed, and nothing is refused.
   */
  async #ask(scope: VaultScope, claim: GateClaim, calls: TelegramGroupCalls, session: SourceSession): Promise<Asked> {
    const asked = await followingMigration(
      claim.check.currentChatId,
      (chatId) => calls.getChatMember(session, chatId, claim.paired.userId),
      (migrated) => this.#link(scope, claim, migrated),
    );
    return asked.kind === "answered"
      ? { kind: "answered", membership: asked.value, chatId: asked.chatId }
      : { kind: "failed", error: asked.error };
  }

  /**
   * Records a `ChatMigrated` link under the bot row's update lock, through the link's one method — which
   * folds a waiting new group into this one; a Connection gone meanwhile names no group of it.
   */
  async #link(scope: VaultScope, claim: GateClaim, migrated: MigratedChat): Promise<{ readonly sameGroup: boolean }> {
    const link = chatMigratedLink(migrated);
    return (await this.#inGate(scope, claim, "update", (gate) => gate.linkMigration(claim.check.groupId, link))) ?? { sameGroup: false };
  }

  /**
   * A failed check, as the plugin's classifier names it: the bot-wide reactions first — so a verdict
   * transaction that breaks cannot swallow them — then `pending / check_failed` with the reason sealed.
   */
  async #failed(scope: VaultScope, claim: GateClaim, plugin: SourcePlugin, error: unknown): Promise<void> {
    const outcome = await this.#react(scope, claim, plugin, error);
    this.#logger.warn(`connection ${claim.connectionId}: a group's first check failed (${outcome.kind}); it will be asked again`);
    await this.#settle(scope, claim, { kind: "failed", reason: outcome.reason });
  }

  /**
   * **`leaveChat` for a group this check refused**, and how it went: `left` when Telegram said so or answered `403` (the bot is already out); a
   * `ChatMigrated` is followed once — the link recorded, then the leave repeated on
   * the new id when it names the same group, and `left` when it names another, whose own verdict stands
   * (the old chat no longer exists); anything else `failed`, owed again by the read, after the same
   * bot-wide reactions a failed check has.
   */
  async #leave(
    scope: VaultScope,
    claim: GateClaim,
    plugin: SourcePlugin,
    calls: TelegramGroupCalls,
    session: SourceSession,
    chatId: number,
  ): Promise<TelegramLeaveOutcome> {
    const left = await followingMigration(
      chatId,
      (id) => calls.leaveChat(session, id),
      (migrated) => this.#link(scope, claim, migrated),
    );
    return left.kind === "failed" ? this.#leaveFailed(scope, claim, plugin, left.error) : "left";
  }

  async #leaveFailed(scope: VaultScope, claim: GateClaim, plugin: SourcePlugin, error: unknown): Promise<TelegramLeaveOutcome> {
    const outcome = leaveOutcomeOf(error);
    if (outcome === "failed") {
      const reacted = await this.#react(scope, claim, plugin, error);
      this.#logger.warn(`connection ${claim.connectionId}: the bot could not leave a refused group (${reacted.kind}); the read owes it`);
    }
    return outcome;
  }

  /**
   * **What a failed call means beyond its group**, as the plugin's classifier names it: a `429` pauses the
   * bot's bucket for Telegram's retry-after, as a read's throttle does; a `401` moves the Connection to
   * `needs_reconnect` through the marker a read's `401` uses (C4) — both after the store committed, never
   * in the store's transaction. Answers the outcome.
   */
  async #react(scope: VaultScope, claim: GateClaim, plugin: SourcePlugin, error: unknown): Promise<SourceOutcome> {
    const outcome = plugin.errorClassifier(error);
    if (outcome.kind === "throttled") {
      await this.#runtime.pauseAfterThrottle(plugin, { kind: "identified", providerAccount: String(claim.botId), credentialOwner: null }, outcome.retryAfterMs);
    } else if (outcome.kind === "credentialStale") {
      await this.#lifecycle.markNeedsReconnect(scope, claim.connectionId, outcome.reason, plugin.experimental);
    }
    return outcome;
  }

  /**
   * The verdict, in its own transaction, compare-and-set on the claim. Answers the refusal's evidence time
   * when this call refused the group — the one case a leave follows — and `null` otherwise.
   */
  async #settle(scope: VaultScope, claim: GateClaim, answer: CheckAnswer): Promise<Date | null> {
    const verdict = firstVerdict(answer, { at: new Date(), paired: claim.paired, admissionAt: claim.check.snapshot.admissionAt });
    const { change } = verdict;
    const settled = await this.#inGate(scope, claim, "share", (gate) =>
      gate.settleFirstCheck(claim.check, claim.pairedAt, {
        write: change,
        held: verdict.held,
        revise: (opened) => withAdmissionEvidence(opened, change),
      }),
    );
    return settled === true && verdict.leave ? (change.admission?.at ?? null) : null;
  }

  /** One short transaction through the store's gate door; `undefined` when the Connection no longer receives. */
  async #inGate<T>(
    scope: VaultScope,
    claim: GateClaim,
    botLock: GateBotLock,
    write: (gate: TelegramGateWriter) => Promise<T>,
  ): Promise<T | undefined> {
    return this.#database.db.transaction(async (tx) => {
      const gate = await this.#received.gate(scope, claim.connectionId, tx, botLock);
      return gate === undefined ? undefined : write(gate);
    });
  }
}
