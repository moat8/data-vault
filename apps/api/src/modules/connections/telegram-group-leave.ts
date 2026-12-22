import { Injectable, Logger } from "@nestjs/common";
import { DatabaseService } from "../../platform/db/database.module.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { ApiError } from "../../platform/http/api-error.js";
import { authorizerFor } from "../ingestion/credential-authorizer.js";
import type { SourcePlugin } from "../ingestion/source-plugin.js";
import { SourceRegistry } from "../ingestion/source-registry.js";
import { SourceRuntime } from "../ingestion/source-runtime.js";
import { type MigratedChat, chatMigratedLink, followingMigration, leaveOutcomeOf } from "../ingestion/sources/telegram/membership.js";
import { telegramGroupCallsOf } from "../ingestion/sources/telegram/telegram.js";
import { ConnectionLifecycleService } from "./connection-lifecycle.service.js";
import { CredentialStore } from "./credential-store.js";
import { ReceivedContentStore } from "./received-content.store.js";
import { noSuchConnection } from "./telegram-pairing.service.js";
import type { GateBotLock, TelegramGateWriter } from "./telegram-store.repository.js";

/**
 * ⚠ **The Owner's *Leave* on the group list. `POST …/connections/:id/admissions/:group/leave`, the one call site §5 adds, and no new call.
 *
 * 1. **The target, through the owner gate's door** (`ReceivedContentStore.gate`), in a short transaction
 *    of its own: the bot's id and the group's current chat id. A Connection with no group list, another
 *    Vault's, a disconnected one, or a group it does not have is `404`, as an unknown id is.
 * 2. **`leaveChat`, through the route-session door the gate check uses** — `CredentialStore.open` and
 *    `SourceRuntime.openSession` — on the bot's own budget, **never waiting for a token**: a person is
 *    waiting. A `ChatMigrated` is followed once, its link recorded under the bot row's update lock, exactly
 *    as the gate's leave follows it; a `403` counts as left — the bot is already out.
 * 3. **Only then, the bot's status `left`**, dated by our clock, in one more short transaction — so the
 *    list shows `removed` at once. The admission, the stored messages and the files are untouched.
 *
 * ⚠ **A failure is only an answer**: nothing is recorded, and the route answers `503` for the page to
 * show. A `429` pauses the bot's bucket, as for the gate (`TelegramGateCheck`'s `#react`); a `401` is only
 * the answer — the next read meets the dead token and asks to reconnect, so this is no third caller of
 * the marker. Never logs a chat id, a title or anything Telegram wrote.
 */

/** One call, and the one repeat a `ChatMigrated` allows: the bound on how long the Owner's click waits. */
const LEAVE_DEADLINE_MS = 10_000;

@Injectable()
export class TelegramGroupLeave {
  readonly #logger = new Logger("TelegramGroupLeave");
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

  /** **The bot leaves the group**, and it is recorded — or nothing is, and this throws the route's answer. */
  async leave(scope: VaultScope, connectionId: string, groupId: string): Promise<void> {
    const connection = await this.#lifecycle.find(scope, connectionId);
    const plugin =
      connection !== undefined && this.#registry.has(connection.sourceType) ? this.#registry.require(connection.sourceType) : undefined;
    const calls = plugin === undefined ? undefined : telegramGroupCallsOf(plugin);
    if (plugin === undefined || calls === undefined) throw noSuchConnection();

    const target = await this.#inGate(scope, connectionId, "share", (gate) => gate.leaveTarget(groupId));
    if (target === undefined) throw noSuchConnection();
    const credential = await this.#credentials.open(scope, connectionId);
    if (credential === undefined) throw couldNotLeave();

    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), LEAVE_DEADLINE_MS);
    try {
      const session = this.#runtime.openSession({
        defensive: true,
        connectionId,
        scope,
        budgetIdentity: { kind: "identified", providerAccount: String(target.botId), credentialOwner: null },
        plugin,
        access: authorizerFor(plugin.authKind, credential),
        signal: controller.signal,
        waitForBudget: false,
      });
      // A link naming another group — a split — means the old chat no longer exists: the bot is out.
      const left = await followingMigration(
        target.chatId,
        (chatId) => calls.leaveChat(session, chatId),
        (migrated) => this.#link(scope, connectionId, groupId, migrated),
      );
      if (left.kind === "failed" && leaveOutcomeOf(left.error) === "failed") {
        await this.#react(connectionId, target.botId, plugin, left.error);
        throw couldNotLeave();
      }
    } finally {
      clearTimeout(deadline);
      controller.abort();
    }
    await this.#inGate(scope, connectionId, "share", (gate) => gate.recordBotLeft(groupId, new Date()));
  }

  /** Records a `ChatMigrated` link under the bot row's update lock, as the gate check's `#link` does. */
  async #link(scope: VaultScope, connectionId: string, groupId: string, migrated: MigratedChat): Promise<{ readonly sameGroup: boolean }> {
    const link = chatMigratedLink(migrated);
    return (await this.#inGate(scope, connectionId, "update", (gate) => gate.linkMigration(groupId, link))) ?? { sameGroup: false };
  }

  /** A failed leave's one bot-wide reaction, as the gate check's `#react`: a `429` pauses the bucket. */
  async #react(connectionId: string, botId: number, plugin: SourcePlugin, error: unknown): Promise<void> {
    const outcome = plugin.errorClassifier(error);
    if (outcome.kind === "throttled") {
      await this.#runtime.pauseAfterThrottle(plugin, { kind: "identified", providerAccount: String(botId), credentialOwner: null }, outcome.retryAfterMs);
    }
    this.#logger.warn(`connection ${connectionId}: the bot could not leave a group the Owner asked it to (${outcome.kind})`);
  }

  /** One short transaction through the store's gate door; `undefined` when the Connection no longer receives. */
  async #inGate<T>(
    scope: VaultScope,
    connectionId: string,
    botLock: GateBotLock,
    write: (gate: TelegramGateWriter) => Promise<T>,
  ): Promise<T | undefined> {
    return this.#database.db.transaction(async (tx) => {
      const gate = await this.#received.gate(scope, connectionId, tx, botLock);
      return gate === undefined ? undefined : write(gate);
    });
  }
}

/** The answer a leave Telegram did not confirm gets: nothing was recorded, and the page says so. */
function couldNotLeave(): ApiError {
  return new ApiError(503, "request_failed", "The bot could not leave the group. Nothing changed; try again shortly.");
}
