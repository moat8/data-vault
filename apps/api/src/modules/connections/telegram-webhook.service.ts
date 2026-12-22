import { createHash } from "node:crypto";
import { Injectable, Logger } from "@nestjs/common";
import { TELEGRAM_WEBHOOK_PATH } from "@moat8/contract";
import { DatabaseService } from "../../platform/db/database.module.js";
import { mintVaultScopeForResolvedPrincipal } from "../../platform/db/scope/vault-scope.js";
import { safeErrorForLog } from "../../platform/http/safe-error.js";
import { ApiError } from "../../platform/http/api-error.js";
import { MetricsService, type PushDeliveryOutcome } from "../../platform/metrics/metrics.service.js";
import { pushDeliveryOf } from "../ingestion/source-plugin.js";
import { SourceRegistry } from "../ingestion/source-registry.js";
import {
  type AddedBy,
  CHECK_CLAIM_SPACING_MS,
  type PairedRef,
  groupLock,
  initialAdmission,
  migrationWaitUntil,
  needsFirstVerdict,
  planDelivery,
  signalNamesPaired,
} from "../ingestion/sources/telegram/admission.js";
import {
  addedByOf,
  migrationLink,
  namedTopicDocument,
  retitledGroupDocument,
  withAdmissionEvidence,
} from "../ingestion/sources/telegram/document.js";
import {
  type PrivateMessage,
  type SendMessageAnswer,
  pairedAccountDocument,
  pairingAttemptOf,
  pairingCodeSha256,
  privateReply,
  readPairedAccount,
} from "../ingestion/sources/telegram/pairing.js";
import {
  type GroupMembership,
  type GroupMessage,
  type TelegramUpdate,
  readTelegramUpdate,
} from "../ingestion/sources/telegram/update.js";
import { ReceivedContentStore } from "./received-content.store.js";
import { type GateClaim, TelegramGateCheck } from "./telegram-gate-check.js";
import type { GroupLock, ReceivedChat, TelegramStoreWriter } from "./telegram-store.repository.js";
import { type PushEndpointOwner, PushEndpointsUnscopedRepository } from "./unscoped/push-endpoints.repository.js";

/**
 * ⚠⚠ **What Telegram's webhook does with one delivery: store it, then acknowledge**.
 *
 * The prototype answered `200` even when storing failed, and those messages were gone for good: a bot
 * cannot fetch a message again. So here **the answer is `200` only after the store committed**, and a
 * store that fails answers `500` — Telegram retries, and the message lands once, deduplicated by its
 * identity. No queue, no worker, no new process: it runs in the api role on any replica.
 *
 * ## The order, and why each step sits where it does
 *
 * 1. **The secret header**, missing or not 43 base64url characters → `404`, touching no database.
 * 2. **Its SHA-256, looked up unscoped** on the push-endpoint row, among the source types that
 *    deliver to this path → the Connection and its Vault. No row → `404`.
 * 3. **A Vault scope for the `webhook-secret` principal.** Every query after this one is scoped.
 * 4. **Read the update.** Unparseable or deliberately ignored → `200`, and no transaction at all.
 * 5. The Connection locked for share where it may receive (else `404`. this is
 *    what stops a write committing after a disconnect's purge), the data key opened once, **a migration
 *    link** when the message is one of the pair that says the group became a supergroup. before its own
 *    row, since which group that row belongs to depends on it. the group
 *    found or created and locked, **the owner gate** (the free signals, what a pending group's next
 *    update decides, then store, hold or drop. or, for an edit, kept by the edit rule (the latest text by its edit time;
 *    an edit that changes nothing writes nothing); then a newly inserted title change's revision of the
 *    group's document; last, **the claim** of a first check when the group needs one. Commit.
 * 6. **The owner gate's check, when this delivery claimed it** — after the commit, outside any
 *    transaction, through `TelegramGateCheck`, the one way this path reaches Telegram. It never throws. → `200`.
 *
 * ## A private message: the bot's one reply, and pairing
 *
 * Nothing from a private chat is stored. Step 5's transaction still runs — the Connection locked for
 * share, the key opened — because two of the four replies are the database's to decide: a message that
 * is a pairing attempt is hashed and offered to **one conditional write** that burns the code and
 * records the paired account, sealed; then the paired account is read, in a statement of its own, to
 * tell *already linked* from the rest. The answer is `200` with one `sendMessage` in its body, to the
 * chat that just wrote — the only thing a receiving path may say back. An edited private
 * message is ignored and gets no reply.
 *
 * Every `404` is the house envelope, byte for byte what the router answers for a path that does not
 * exist, so a stranger cannot tell a wrong secret from a missing route or a disconnected Connection.
 *
 * ## ⚠ What it never logs
 *
 * The header, its hash, the body, any text, title or name, any chat or user id. A parse failure logs
 * the fixed update type and schema issue paths/codes; a failure logs the Connection id and the safe
 * error projection — never an arbitrary error name or message, which can quote provider values. The edge's
 * loggers delete the header too (`deploy/dev/edge/Caddyfile`), and the deploy's smoke step greps for it.
 *
 * ## What it counts
 *
 * Every delivery that reaches the handler moves `m8r_push_deliveries_total` once, by outcome — stored,
 * held, dropped, ignored, unparseable, not found, failed — with no Connection label. A `413` from the raw
 * body reader never reaches here. `held` and `dropped` are the owner gate's: a message stored held while
 * its group waits for a verdict, and one from a `refused` or `stopped` group, written nowhere.
 *
 * ⚠ **A private message counts `ignored`. whatever the bot answered** (decided. The paired account a pairing
 * records is the Owner's proof, not received content. Rejected: an eighth `replied` outcome, which
 * would reopen the spec's list and grow the series budget for a count the bot's own sends do not need
 * (one reply per private message is the rule, so the count is the private-message count). A private
 * delivery that fails its transaction is `failed`, and one to a Connection gone is `not_found`, as any.
 *
 * A group whose check failed is asked again at its next update (after the minute) or by the next read's
 * gate pass, which also re-checks groups with a
 * verdict and owes the leaves this path could not finish.
 */

/** The header Telegram carries the registered secret in [Bot API, *setWebhook*]. */
export const TELEGRAM_SECRET_HEADER = "x-telegram-bot-api-secret-token";

/**
 * The secret's grammar: 32 random bytes, base64url, 43 characters — what the connect path mints
 * (`connect.service.ts`). A header outside it cannot be one of ours, so it is refused before any query.
 */
const WEBHOOK_SECRET = /^[A-Za-z0-9_-]{43}$/;

/** What one delivery came to: the counted outcome, and the one reply its answer carries, if any. */
interface Handled {
  readonly outcome: PushDeliveryOutcome;
  readonly reply: SendMessageAnswer | null;
}

@Injectable()
export class TelegramWebhookService {
  readonly #logger = new Logger("TelegramWebhook");
  readonly #database: DatabaseService;
  readonly #registry: SourceRegistry;
  readonly #received: ReceivedContentStore;
  readonly #metrics: MetricsService;
  readonly #gateCheck: TelegramGateCheck;

  constructor(
    database: DatabaseService,
    registry: SourceRegistry,
    received: ReceivedContentStore,
    metrics: MetricsService,
    gateCheck: TelegramGateCheck,
  ) {
    this.#database = database;
    this.#registry = registry;
    this.#received = received;
    this.#metrics = metrics;
    this.#gateCheck = gateCheck;
  }

  /**
   * Handles one delivery. Resolves for every `200` — with the one `sendMessage` a private message is
   * answered with, or `null` for an empty answer; throws the house `404` or `500` as an `ApiError`,
   * which the wire filter answers without a stack. Every delivery that reaches here moves the outcome
   * counter exactly once — a `404` as `not_found`, anything else thrown as `failed`.
   */
  async receive(secretHeader: string | string[] | undefined, body: unknown): Promise<SendMessageAnswer | null> {
    let handled: Handled;
    try {
      handled = await this.#handle(secretHeader, body);
    } catch (error) {
      this.#metrics.pushDelivery(error instanceof ApiError && error.getStatus() === 404 ? "not_found" : "failed");
      throw error;
    }
    this.#metrics.pushDelivery(handled.outcome);
    return handled.reply;
  }

  async #handle(secretHeader: string | string[] | undefined, body: unknown): Promise<Handled> {
    // A repeated header reaches here folded into one value, `a, b` — Node joins a repeated custom
    // header with a comma and a space, which the grammar cannot match — so it is refused here too.
    if (typeof secretHeader !== "string" || !WEBHOOK_SECRET.test(secretHeader)) throw notFound();
    const secretSha256 = createHash("sha256").update(secretHeader).digest("hex");

    let owner: PushEndpointOwner | undefined;
    try {
      owner = await new PushEndpointsUnscopedRepository(this.#database.db).findBySecret(
        secretSha256,
        this.#sourceTypesDeliveringHere(),
      );
    } catch (error) {
      this.#logger.error({ operation: "telegram_secret_lookup_failed", ...safeErrorForLog(error) });
      throw failed();
    }
    if (owner === undefined) throw notFound();
    const connectionId = owner.connectionId;
    const scope = mintVaultScopeForResolvedPrincipal({ kind: "webhook-secret", vaultId: owner.vaultId });

    if (!(body instanceof Uint8Array)) {
      // The raw parser did not run — a wiring fault of ours, never Telegram's. Acknowledging it as an
      // unparseable update would lose a real message for good; a `500` keeps it at Telegram.
      this.#logger.error(`connection ${connectionId}: a delivery arrived without its raw body and is answered 500`);
      throw failed();
    }
    const update = readTelegramUpdate(body);
    if (update.kind === "unparseable") {
      const issues = update.issues.map((issue) => `${issue.path || "(root)"} ${issue.code}`).join(", ");
      // These paths contain only fixed schema keys and array indices, never keys from a provider map.
      this.#logger.warn(`an unparseable ${update.updateType ?? "update"} was acknowledged (${issues})`);
      return { outcome: "unparseable", reply: null };
    }
    if (update.kind === "ignored") return { outcome: "ignored", reply: null };

    // What the store transaction came to: `gone` is a Connection that no longer receives, answered `404`.
    let written: (Handled & { readonly claim: Claimed | null; readonly botId: number; readonly secondSupergroup?: true }) | "gone";
    try {
      written = await this.#database.db.transaction(async (tx) => {
        const writer = await this.#received.receive(scope, connectionId, tx);
        if (writer === undefined) return "gone";
        const authorized = await new PushEndpointsUnscopedRepository(tx).findBySecret(secretSha256, this.#sourceTypesDeliveringHere());
        if (authorized?.connectionId !== connectionId || authorized.vaultId !== owner.vaultId) return "gone";
        const { botId } = writer.gate();
        if (update.kind === "privateMessage") {
          // Answered, never stored — see the header for why it counts `ignored`.
          return { outcome: "ignored", reply: await answerPrivately(writer, update.message), claim: null, botId };
        }
        return { ...(await receiveInGroup(writer, update)), reply: null, botId };
      });
    } catch (error) {
      this.#logger.error({ operation: "telegram_delivery_store_failed", connection_id: connectionId, ...safeErrorForLog(error) });
      throw failed();
    }
    if (written === "gone") throw notFound();
    if (written.secondSupergroup === true) {
      // Telegram converts a group once; a link naming a second supergroup for it is ignored, and said so
      // with the Connection alone — never a chat id.
      this.#logger.warn(`connection ${connectionId}: a migration link naming a second supergroup for one group was ignored`);
    }

    // ⚠⚠ Committed. Only now, and only for the delivery that claimed it, is Telegram asked  —
    // through the one function that may reach it. It never throws: the answer is `200` whatever it meets.
    if (written.claim !== null) {
      await this.#gateCheck.check(scope, { ...owner, botId: written.botId, ...written.claim });
    }
    return { outcome: written.outcome, reply: written.reply };
  }

  /**
   * The source types whose delivery is this path — `telegram`, and a test's copy of it. So a future
   * push Source's secret can never be presented here, and the choice is the declaration's, never a
   * source-type string typed twice.
   */
  #sourceTypesDeliveringHere(): string[] {
    return this.#registry
      .list()
      .filter((plugin) => pushDeliveryOf(plugin.enumeration)?.endpointPath === TELEGRAM_WEBHOOK_PATH)
      .map((plugin) => plugin.sourceType);
  }
}

/**
 * ⚠⚠ **The bot's one reply to a private message, and the burn when it is a pairing attempt**. The code is hashed here and compared only in the database, by the one conditional write;
 * the paired account is read afterwards in a statement of its own, so a retried `/start` that waited
 * behind its own first delivery's burn is answered *already linked*. Nothing here is logged.
 */
async function answerPrivately(writer: TelegramStoreWriter, message: PrivateMessage): Promise<SendMessageAnswer> {
  const code = pairingAttemptOf(message, await writer.botUsername());
  const burned =
    code !== null &&
    message.from !== null &&
    (await writer.burnPairingCode({
      codeSha256: pairingCodeSha256(code),
      pairedAccount: pairedAccountDocument(message.from),
      at: new Date(),
    }));
  const paired = burned ? null : readPairedAccount(await writer.pairedAccount());
  return privateReply({ burned, senderIsPaired: paired !== null && message.from?.id === paired.userId }, message);
}

/**
 * ⚠⚠ **One update to a group, through the owner gate**.
 *
 * 1. **The paired account is opened after the Connection's lock and before the group's**, only for an
 *    update whose signal may name it — a membership change, a join or a leave. A `chat_member` about
 *    anyone else is ignored here, before any group is found or created: it writes nothing.
 * 2. ⚠ **A migration link, before anything else of the group**: one of the pair's service
 *    messages links the old and new chat ids through the store's one link method — the bot row locked as
 *    the link serialiser, then an attach, a fold of a new group that never rendered, or nothing.
 * 3. **The group, found or created with its initial admission. and, keyed by a supergroup id, its
 *    migration wait. `update` when `groupLock` says the gate needs it (the bot's
 *    membership, a member event naming the paired account, a migration link, a pending group whose next
 *    update may decide it) or when the message may revise the group's document (a title change, a
 *    topic's name that is news. A membership update from a
 *    converted group's old chat stops here: it writes nothing.
 * 4. **`planDelivery` decides**: the free signal — the converter's addition under a linked group's new id
 *    being only the bot's status — then what a pending group's next update decides with no call (an add
 *    queued before pairing, the switch off), then the message: stored, **held** (a pending group's, or a
 *    waiting one's), or dropped. A move into `collecting` releases the held messages in this transaction,
 *    unless the group waits for its link.
 * 5. **The writes**: the verdict on the group row, its evidence into the sealed document (unstamped),
 *    then the message row — held or not — and, when that row was written, its revision of the group's
 *    document. A dropped message revises nothing.
 *
 * 6. **The claim** of a first check, when the group still needs one — the check itself runs
 *    after the commit, in `TelegramGateCheck`. Never for a migration's own deliveries — the pair, or the
 *    converter's addition — which carry a verdict across and never make a first one.
 *
 * Answers the delivery's counted outcome — `stored`, `held` or `dropped` for a message by its decision
 * (a duplicate counts as its decision, as a duplicate always counted `stored`); a membership change
 * that was applied or recorded is `stored`; a member update about anyone else is `ignored` — and the
 * claim, when this delivery made one.
 */
async function receiveInGroup(
  writer: TelegramStoreWriter,
  update: Extract<TelegramUpdate, { readonly kind: "groupMessage" | "membership" }>,
): Promise<InGroup> {
  const { chat, message, at } = partsOf(update);
  const signal = chat.signal;
  const revision = message === null ? undefined : revisionOf(message);
  const { gateOn, pairedAt, connectionActive } = writer.gate();
  const now = new Date();
  const received: ReceivedChat = {
    chatId: chat.chatId,
    chatType: chat.chatType,
    isForum: chat.isForum,
    groupDocument: chat.groupDocument,
    initial: initialAdmission({ gateOn, paired: pairedAt !== null }),
    // ⚠ A group first heard from under a supergroup id waits ten minutes for its migration link.
    linkWaitUntil: migrationWaitUntil(chat.chatId, now),
  };

  let paired: PairedRef | null | undefined = signal === null ? undefined : readPairedAccount(await writer.pairedAccount());
  const namesPaired = signal !== null && signalNamesPaired(signal, paired ?? null);
  if (update.updateType === "chat_member" && !namesPaired) return { outcome: "ignored", claim: null };

  // ⚠⚠ **The migration link, before the service row is inserted**: which group
  // that row belongs to depends on it. In any order, any number of times: a retry, or the pair's second
  // message, finds both ids naming one group and changes nothing.
  const migration = message?.migration ?? null;
  const linked =
    migration === null ? null : await writer.linkMigration(migrationLink({ ...migration, at: message?.sentAt ?? at }, now), received);

  const changesGroupRow = namesPaired || update.updateType === "my_chat_member" || migration !== null;
  const group = await writer.groupFor(received, (admission) =>
    groupLock({ changesGroupRow, admission, gateOn, paired: pairedAt !== null }) === "update" ? "update" : lockFor(revision),
  );

  // ⚠⚠ **Noise never reaches the gate**: once the group became a supergroup,
  // a membership update from its old chat — the bot shown as gone, say — writes nothing. It is told by its
  // chat type alone: a basic group's id that names a supergroup's row.
  if (update.kind === "membership" && chat.chatType === "group" && group.chatType === "supergroup") {
    return { outcome: "ignored", claim: null };
  }

  // What a pending group's next update may decide needs the paired account and who added the bot.
  let addedBy: AddedBy | null = null;
  if (group.lock === "update" && group.gate.admission === "pending") {
    paired ??= readPairedAccount(await writer.pairedAccount());
    addedBy = addedByOf(await writer.openGroup(group.id));
  }
  const plan = planDelivery({
    group: group.gate,
    lock: group.lock,
    gateOn,
    paired: paired ?? null,
    addedBy,
    signal,
    at,
    waiting: group.linkWaitUntil !== null,
    // Under the supergroup id of a group that became one here: the bot's addition there is the converter's.
    migrated: group.linked && chat.chatType === "supergroup",
  });

  const { change } = plan;
  if (Object.keys(change).length > 0 || plan.release) {
    await writer.recordGate(group.id, change, { releaseHeld: plan.release });
  }
  if (change.addedBy !== undefined || change.decidedBy !== undefined) {
    // The evidence is sealed with the document and stamps nothing: no file shows an admission.
    await writer.reviseGroup(group.id, (opened) => withAdmissionEvidence(opened, change), { stamp: false });
  }

  let outcome: PushDeliveryOutcome = "stored";
  if (message !== null && plan.message === "drop") {
    outcome = "dropped";
  } else if (message !== null) {
    const held = plan.message === "hold";
    await storeMessage(writer, group.id, message, held, revision);
    outcome = held ? "held" : "stored";
  }

  const secondSupergroup = linked === "ignore" ? ({ secondSupergroup: true } as const) : {};
  // ⚠⚠ **A migration never produces a first verdict**: neither of the pair's service messages
  // nor the converter's addition of the bot claims a check — the group's verdict carries across, and a
  // group already waiting for one is asked at its next ordinary update or the next read.
  if (migration !== null || plan.migrationNoise) return { outcome, claim: null, ...secondSupergroup };

  // ⚠⚠ **The claim — last, after the store write**: a group that still
  // needs a first verdict once this delivery's own signal is applied, its check claimed at most once a
  // minute, and never in its migration wait. Only under the update lock, which a pending group with an
  // account paired always takes.
  const claimedAt = new Date();
  const due = needsFirstVerdict({
    group: {
      admission: change.admission?.admission ?? group.gate.admission,
      reason: change.admission?.reason ?? group.gate.reason,
      botStatus: change.botStatus?.status ?? group.gate.botStatus,
    },
    gateOn,
    paired: paired != null && pairedAt !== null,
    connectionActive,
    inMigrationWait: group.linkWaitUntil !== null,
  });
  if (!due || group.lock !== "update" || paired == null || pairedAt === null) return { outcome, claim: null, ...secondSupergroup };
  const check = await writer.claimCheck(group.id, { at: claimedAt, spacingMs: CHECK_CLAIM_SPACING_MS });
  return { outcome, claim: check === null ? null : { check, paired, pairedAt }, ...secondSupergroup };
}

/** What one delivery to a group came to: its counted outcome, the check it claimed, and whether its link was a second supergroup's. */
interface InGroup {
  readonly outcome: PushDeliveryOutcome;
  readonly claim: Claimed | null;
  /** Its link named a second supergroup for one group, and was ignored — said in one warning line. */
  readonly secondSupergroup?: true;
}

/** A first check this delivery claimed, and whom it asks about — the paired account, as it stood. */
type Claimed = Pick<GateClaim, "check" | "paired" | "pairedAt">;

/** One update to a group, read once: its chat, its message if it carries one, and its own date. */
function partsOf(update: Extract<TelegramUpdate, { readonly kind: "groupMessage" | "membership" }>): {
  readonly chat: GroupMessage | GroupMembership;
  readonly message: GroupMessage | null;
  readonly at: Date;
} {
  switch (update.kind) {
    case "groupMessage":
      return { chat: update.message, message: update.message, at: update.message.editedAt ?? update.message.sentAt };
    case "membership":
      return { chat: update.membership, message: null, at: update.membership.at };
  }
}

async function storeMessage(
  writer: TelegramStoreWriter,
  groupId: string,
  message: GroupMessage,
  held: boolean,
  revision: Revision | undefined,
): Promise<void> {
  const row = {
    groupId,
    chatId: message.chatId,
    messageId: message.messageId,
    topicId: message.topicId,
    inForum: message.isForum,
    sentAt: message.sentAt,
    day: message.day,
    kind: message.kind,
    document: message.document,
    familyKey: message.familyKey,
    held,
  };
  // An edit keeps only the latest text, by its edit time; a message is stored once. Either
  // way the delivery counts as its decision: what Telegram sent is in the store, whether or not this
  // call wrote it.
  const written =
    message.editedAt !== null ? await writer.storeEdit({ ...row, editedAt: message.editedAt }) : await writer.storeMessage(row);
  // ⚠ A message revises the group's document only when its own row was written, so one delivered
  // twice revises it once; dates order titles and topic names among the others.
  if (written && revision !== undefined) await writer.reviseGroup(groupId, revision.revise);
}

/**
 * **What a message may change in its group's document**: a title change — never
 * an edit, whose title was the original's — sets the group's title; a forum message teaches its topic's
 * name, or that the topic exists with none known yet. `undefined` for a message that can change
 * nothing. `revise` is a pure function of the opened document, so the same one decides the lock and
 * then writes under it.
 */
interface Revision {
  /** A title change: it always writes the group's row, so its lock is always for update. */
  readonly retitles: boolean;
  readonly revise: (opened: string | null) => string | null;
}

function revisionOf(message: GroupMessage): Revision | undefined {
  const date = message.sentAt.getTime() / 1000;
  const newTitle = message.editedAt === null ? message.newTitle : null;
  const topic = message.topicNaming;
  if (newTitle === null && topic === null) return undefined;
  return {
    retitles: newTitle !== null,
    revise: (opened) => {
      const titled = newTitle === null ? opened : retitledGroupDocument(opened, newTitle, date);
      return topic === null ? titled : namedTopicDocument(titled, topic.topicId, topic.naming);
    },
  };
}

/**
 * **How the group is locked: once, in the strongest mode this update needs, never upgraded**  — for update when it may change the group's row: a title change always, a forum message
 * when what it teaches is news to the document as stored. For share otherwise, so Telegram's parallel
 * deliveries of one group's ordinary messages, and of a forum's once its topics are known, proceed
 * together.
 */
function lockFor(revision: Revision | undefined): GroupLock | ((opened: string | null) => GroupLock) {
  if (revision === undefined) return "share";
  if (revision.retitles) return "update";
  return (opened) => (revision.revise(opened) === opened ? "share" : "update");
}

function notFound(): ApiError {
  return new ApiError(404, "not_found", "Not found");
}

function failed(): ApiError {
  return new ApiError(500, "internal_error", "Internal server error");
}
