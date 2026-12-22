import { Inject, Injectable } from "@nestjs/common";
import { DatabaseService } from "../../platform/db/database.module.js";
import type { DbExecutor } from "../../platform/db/database.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { sqlStateOf } from "../../platform/db/sqlstate.js";
import { CREDENTIAL_CIPHER, type CredentialCipher } from "./credential-cipher.js";
import {
  type ReceivedDayRef,
  type ReceivedOccurrence,
  type ReceivedStore,
  ReceivedStoreUnavailable,
  StoreDecryptionError,
} from "./received-store.js";
import {
  type GateBotLock,
  type TelegramGateWriter,
  TelegramStoreRepository,
  type TelegramStoreWriter,
} from "./telegram-store.repository.js";

/**
 * **The store a push Source keeps what it receives in — the Connections module's Source-agnostic
 * collaborator**.
 *
 * Five callers reach the store through it, and none of them learns how it is sealed: the connection
 * lifecycle *starts receiving* in the connect transaction; the webhook *receives* inside its store
 * transaction, and the owner gate writes its verdict through it once that transaction committed
 * (`gate`); the Source Runtime *opens* it for a read, as the session's received-content adapter.
 * The disconnect *purges* it, in the same transaction that purges the Manifest, deleting nothing for a
 * Source that stored nothing.
 *
 * ⚠ **Today its one tenant is Telegram. so the store it keeps is Telegram's. A second push Source would
 * get a store of its own and a reviewed change here, not a quiet second use of Telegram's tables.
 */
@Injectable()
export class ReceivedContentStore {
  readonly #cipher: CredentialCipher;
  readonly #database: DatabaseService;

  constructor(@Inject(CREDENTIAL_CIPHER) cipher: CredentialCipher, database: DatabaseService) {
    this.#cipher = cipher;
    this.#database = database;
  }

  /**
   * **Opens the store for a new push Connection, inside the caller's transaction**:
   * the bot row with its username, a freshly minted sealed data key, the owner gate on, and no paired
   * account. The account is the provider's id for the bot, as the probe answered it. Answers `false`
   * when the Connection is not in this scope, which the caller turns into its own `NoSuchConnection`.
   */
  async startReceiving(
    scope: VaultScope,
    input: { readonly connectionId: string; readonly account: string; readonly accountName: string | null },
    tx: DbExecutor,
  ): Promise<boolean> {
    const botId = Number(input.account);
    if (!Number.isSafeInteger(botId) || botId <= 0 || input.accountName === null || input.accountName === "") {
      // The plugin refuses such an answer before this point; reaching here is a programming error, and
      // an unnamed bot row would put an empty segment in every path and link.
      throw new Error(`connection ${input.connectionId} cannot start receiving: the provider account is not a bot`);
    }
    return new TelegramStoreRepository(tx, this.#cipher).insertBot(scope, {
      connectionId: input.connectionId,
      botId,
      botUsername: input.accountName,
    });
  }

  /**
   * ⚠⚠ **Deletes everything the store keeps for one Connection, inside the disconnect's transaction**. Source-agnostic by construction: it names no
   * source type and asks no plugin, and a Connection that stored nothing — every Source but a push one —
   * loses zero rows. The data key goes with the bot row, so the archive cannot be opened again.
   */
  async purge(scope: VaultScope, connectionId: string, tx: DbExecutor): Promise<void> {
    return new TelegramStoreRepository(tx, this.#cipher).purge(scope, connectionId);
  }

  /**
   * **The webhook's door, inside its store transaction**: the Connection locked for share
   * where it may receive, the data key opened, and a writer bound to it — or `undefined`, which the
   * webhook answers `404`.
   */
  receive(scope: VaultScope, connectionId: string, tx: DbExecutor): Promise<TelegramStoreWriter | undefined> {
    return new TelegramStoreRepository(tx, this.#cipher).openForReceiving(scope, connectionId);
  }

  /**
   * **The owner gate's door, for its own short transactions after the store committed**: the Connection locked for share where it may receive, the data key opened, and a
   * writer for the verdict, the leave's outcome and a `ChatMigrated` link — and for the Owner's *Leave* — or `undefined` when the Connection no longer receives, and then nothing is written.
   */
  gate(scope: VaultScope, connectionId: string, tx: DbExecutor, botLock: GateBotLock): Promise<TelegramGateWriter | undefined> {
    return new TelegramStoreRepository(tx, this.#cipher).openForGate(scope, connectionId, botLock);
  }

  /** Runtime calls this inside its lifecycle transaction while holding the Connection for update. */
  daySnapshotRevision(scope: VaultScope, connectionId: string, ref: ReceivedDayRef, tx: DbExecutor): Promise<string | null> {
    return new TelegramStoreRepository(tx, this.#cipher).daySnapshotRevision(scope, connectionId, ref);
  }

  /** Runtime validates alias targets in the same lifecycle transaction as the landing. */
  occurrenceMatches(scope: VaultScope, connectionId: string, occurrence: ReceivedOccurrence, tx: DbExecutor): Promise<boolean> {
    return new TelegramStoreRepository(tx, this.#cipher).occurrenceMatches(scope, connectionId, occurrence);
  }

  /**
   * **The read's received-content adapter**, bound to one Connection and its Vault, for one
   * read or one prepare job. The signal is checked before every statement.
   *
   * ⚠ **What leaves it, and as what**: a data key that will not open is `StoreDecryptionError`
   * (`fatal`); a cursor that is not one is the caller's `TypeError`; everything else is the database
   * not answering — a statement's error with its SQLSTATE, a refused or timed-out pool connection
   * with none — and leaves as `ReceivedStoreUnavailable` (`retry`), carrying the SQLSTATE and never
   * the driver's message, which quotes the statement's values.
   */
  open(scope: VaultScope, connectionId: string, signal: AbortSignal): ReceivedStore {
    const store = new TelegramStoreRepository(this.#database.db, this.#cipher).openForReading(scope, connectionId);
    const guarded = async <T>(statement: () => Promise<T>): Promise<T> => {
      signal.throwIfAborted();
      try {
        return await statement();
      } catch (error) {
        if (error instanceof StoreDecryptionError || error instanceof TypeError || error === signal.reason) throw error;
        throw new ReceivedStoreUnavailable(sqlStateOf(error));
      }
    };
    return {
      changes: (cursor, page) => guarded(() => store.changes(cursor, page)),
      day: (ref) => guarded(() => store.day(ref)),
      familyWitnesses: (key, limit) => guarded(() => store.familyWitnesses(key, limit)),
      occurrenceWitness: (chatId, messageId) => guarded(() => store.occurrenceWitness(chatId, messageId)),
      botProfile: () => guarded(() => store.botProfile()),
      roster: () => guarded(() => store.roster()),
      recordBotHealth: (health) => guarded(() => store.recordBotHealth(health)),
      gatePass: () => guarded(() => store.gatePass()),
      settleGate: (groupId, loaded, bot, answer) => guarded(() => store.settleGate(groupId, loaded, bot, answer)),
      recordLeave: (groupId, refusedAt, outcome, at) => guarded(() => store.recordLeave(groupId, refusedAt, outcome, at)),
      linkMigration: (groupId, link) => guarded(() => store.linkMigration(groupId, link)),
      endMigrationWaits: (at) => guarded(() => store.endMigrationWaits(at)),
    };
  }
}
