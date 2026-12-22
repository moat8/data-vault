import type { DbExecutor } from "../../platform/db/database.js";
import { AccountPlanService } from "../billing/access.service.js";
import { Optional } from "@nestjs/common";
import { Inject, Injectable } from "@nestjs/common";
import { DatabaseService } from "../../platform/db/database.module.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { ApiError } from "../../platform/http/api-error.js";
import {
  PAIRING_CODE_TTL_MS,
  addToGroupLink,
  mintPairingCode,
  pairingCodeSha256,
  pairingLink,
  readPairedAccount,
} from "../ingestion/sources/telegram/pairing.js";
import { CREDENTIAL_CIPHER, type CredentialCipher } from "./credential-cipher.js";
import { TelegramStoreRepository } from "./telegram-store.repository.js";

/**
 * ⚠⚠ **The pairing routes' service: the panel's read, *Create link*, and the switch**.
 *
 * Three acts, all on the bot row the Telegram store keeps, all Vault-scoped, and **none makes a
 * Telegram call**: the link is built from the stored bot username (a read refreshes it), so *Create
 * link* has no failure mode but the database.
 *
 * - **The read** answers the switch, the paired account (name, username, since) or `null`, and the
 *   add-to-group link. **Never a code**: only its hash is stored, and this read does not select it.
 * - **Create link** mints 24 random bytes, stores only their SHA-256 with a fifteen-minute expiry —
 *   overwriting any live code, so opening a new link kills the last — and answers the link. The code
 *   exists in that answer and nowhere else; it is never logged. The route is step-up gated: from a stolen session it would bind the
 *   attacker's Telegram account as the one whose groups the Vault collects.
 * - **The switch** — *Collect only groups I'm in* — is written alone and answered as the read.
 *   Step-up gated in both directions (`switch-owner-gate`); the web client shows the plugin's warning
 *   before turning it off, and the server takes no confirmation flag: the write destroys nothing.
 *
 * A Connection with no bot row in this scope — any other Source, a disconnected one, another Vault's —
 * is `404`, the same answer as an unknown id.
 *
 * In `ConnectModule`'s composition, above Connections and Ingestion, because the code's shape and the
 * link's are the Telegram Source's knowledge (`ingestion/sources/telegram/pairing.ts`) while the rows
 * are the store's — as the webhook joins the two in `ReceiveModule`.
 */

/** The panel's read, in camelCase; the wire edge writes `pairingStateResponseSchema`. */
export interface PairingView {
  readonly gateOn: boolean;
  readonly pairedAccount: { readonly name: string; readonly username: string | null; readonly pairedAt: string } | null;
  readonly addToGroupUrl: string;
}

/** *Create link*'s answer — the only place a code ever leaves the server, inside the link. */
export interface PairingLinkView {
  readonly link: string;
  readonly expiresAt: string;
}

@Injectable()
export class TelegramPairingService {
  readonly #cipher: CredentialCipher;
  readonly #database: DatabaseService;

  constructor(@Inject(CREDENTIAL_CIPHER) cipher: CredentialCipher, database: DatabaseService, @Optional() private readonly access?: AccountPlanService) {
    this.#cipher = cipher;
    this.#database = database;
  }

  async read(scope: VaultScope, connectionId: string): Promise<PairingView> {
    const stored = await this.#store().pairing(scope, connectionId);
    if (stored === undefined) throw noSuchConnection();
    const account = readPairedAccount(stored.pairedAccount);
    return {
      gateOn: stored.gateOn,
      pairedAccount:
        account === null || stored.pairedAt === null
          ? null
          : { name: account.name, username: account.username, pairedAt: stored.pairedAt.toISOString() },
      addToGroupUrl: addToGroupLink(stored.botUsername),
    };
  }

  async createLink(scope: VaultScope, connectionId: string): Promise<PairingLinkView> {
    await this.access?.assertConnectionSettings(scope.vaultId, connectionId);
    const code = mintPairingCode();
    const expiresAt = new Date(Date.now() + PAIRING_CODE_TTL_MS);
    const save = (tx: DbExecutor) => this.#store(tx).storePairingCode(scope, connectionId, {codeSha256: pairingCodeSha256(code), expiresAt});
    const stored = this.access ? await this.access.editConnectionSettings(scope.vaultId, connectionId, save) : await save(this.#database.db);
    if (stored === undefined) throw noSuchConnection();
    return { link: pairingLink(stored.botUsername, code), expiresAt: expiresAt.toISOString() };
  }

  /**
   * **The switch, *Collect only groups I'm in*** — written alone, then answered as the panel
   * reads it. No Telegram call and no group written: the next update or read acts on it.
   */
  async setSwitch(scope: VaultScope, connectionId: string, gateOn: boolean): Promise<PairingView> {
    await this.access?.assertConnectionSettings(scope.vaultId, connectionId);
    const save = async (tx: DbExecutor) => {
      const store = this.#store(tx);
      if (gateOn) {
        const stored = await store.pairing(scope, connectionId);
        if (stored === undefined) return false;
        if (stored.pairedAt === null || readPairedAccount(stored.pairedAccount) === null) {
          throw new ApiError(400, "validation_failed", "Link your Telegram account before enabling this setting.");
        }
      }
      return store.setGate(scope, connectionId, gateOn);
    };
    if (!(this.access ? await this.access.editConnectionSettings(scope.vaultId, connectionId, save) : await save(this.#database.db))) throw noSuchConnection();
    return this.read(scope, connectionId);
  }

  #store(db: DbExecutor = this.#database.db): TelegramStoreRepository {
    return new TelegramStoreRepository(db, this.#cipher);
  }
}

/**
 * The answer an unknown id gets, word for word [`connections.controller.ts`'s `requireConnectionId`] —
 * the pairing routes' and the group list's for a Connection with no bot row in scope.
 */
export function noSuchConnection(): ApiError {
  return new ApiError(404, "not_found", "No such connection");
}
