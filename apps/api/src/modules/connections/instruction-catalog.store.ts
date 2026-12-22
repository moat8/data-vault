import { createHash } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { DatabaseService } from "../../platform/db/database.module.js";
import type { DbExecutor } from "../../platform/db/database.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { canonicalInstructionsInput, InstructionsUnavailable } from "../vault/instructions.js";
import { ConnectionsRepository } from "./connections.repository.js";
import { CREDENTIAL_CIPHER, type CredentialCipher } from "./credential-cipher.js";

/** Custody for normalized guide fields; publication belongs to reconciliation's episode lock. */
@Injectable()
export class InstructionCatalogStore {
  readonly #database: DatabaseService;
  readonly #cipher: CredentialCipher;

  constructor(database: DatabaseService, @Inject(CREDENTIAL_CIPHER) cipher: CredentialCipher) {
    this.#database = database;
    this.#cipher = cipher;
  }

  async seal(connectionId: string, payload: unknown): Promise<{ readonly revision: string; readonly sealed: Uint8Array }> {
    const plaintext = canonicalInstructionsInput(payload);
    return {
      revision: createHash("sha256").update(plaintext).digest("hex"),
      sealed: await this.#cipher.encrypt(plaintext, { connectionId, purpose: "guide-catalog" }),
    };
  }

  async open(scope: VaultScope, connectionId: string, db: DbExecutor = this.#database.db): Promise<unknown | undefined> {
    const sealed = await new ConnectionsRepository(db).instructionCatalog(scope, connectionId);
    if (sealed === undefined) return undefined;
    try {
      return JSON.parse(await this.#cipher.decrypt(sealed, { connectionId, purpose: "guide-catalog" })) as unknown;
    } catch { throw new InstructionsUnavailable(); }
  }
}
