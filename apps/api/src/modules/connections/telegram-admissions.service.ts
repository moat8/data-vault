import { Inject, Injectable } from "@nestjs/common";
import type { AdmissionStateWire } from "@moat8/contract";
import { DatabaseService } from "../../platform/db/database.module.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { groupTitlesOf, migratedAtOf } from "../ingestion/sources/telegram/document.js";
import { groupList } from "../ingestion/sources/telegram/group-list.js";
import { CREDENTIAL_CIPHER, type CredentialCipher } from "./credential-cipher.js";
import { noSuchConnection } from "./telegram-pairing.service.js";
import { TelegramStoreRepository } from "./telegram-store.repository.js";

/**
 * **The group list's service**  — every group the bot has heard from, read-only, as the Owner reads it on the bot's page.
 *
 * One read and no write, and **no Telegram call**: the rows are the store's (Connections), opened by its
 * one opener; the title is read from the group document, and the sentences and the order are the
 * Telegram Source's (`ingestion/sources/telegram/group-list.ts`), resolved here on the server so the web
 * client never types a provider word. **One id leaves**: the group's row id, which *Leave* names it by — never a chat or user id.
 *
 * A Connection with no bot row in this scope — any other Source, a disconnected one, another Vault's —
 * is `404`, the same answer as an unknown id. In `ConnectModule`'s composition, beside the pairing
 * service, for its reason: it joins the Source's knowledge with the store's rows.
 */

/** One group as the list's answer carries it, in camelCase; the wire edge writes `admissionSchema`. */
export interface AdmissionView {
  readonly id: string;
  readonly title: string;
  readonly state: AdmissionStateWire;
  readonly reason: string;
  readonly action: string | null;
  readonly since: string;
  readonly lastMessageAt: string | null;
  readonly discardedBefore: string | null;
  readonly migratedAt: string | null;
  readonly canLeave: boolean;
}

/** The list's answer; the wire edge writes `admissionsResponseSchema`. */
export interface AdmissionsView {
  readonly admissions: readonly AdmissionView[];
}

@Injectable()
export class TelegramAdmissionsService {
  readonly #cipher: CredentialCipher;
  readonly #database: DatabaseService;

  constructor(@Inject(CREDENTIAL_CIPHER) cipher: CredentialCipher, database: DatabaseService) {
    this.#cipher = cipher;
    this.#database = database;
  }

  async read(scope: VaultScope, connectionId: string): Promise<AdmissionsView> {
    const stored = await new TelegramStoreRepository(this.#database.db, this.#cipher).admissions(scope, connectionId);
    if (stored === undefined) throw noSuchConnection();
    const entries = groupList(
      stored.map(({ groupDocument, ...columns }) => ({
        ...columns,
        title: groupTitlesOf(groupDocument).title,
        migratedAt: migratedAtOf(groupDocument),
      })),
    );
    return {
      admissions: entries.map((entry) => ({
        ...entry,
        since: entry.since.toISOString(),
        lastMessageAt: entry.lastMessageAt?.toISOString() ?? null,
        discardedBefore: entry.discardedBefore?.toISOString() ?? null,
        migratedAt: entry.migratedAt?.toISOString() ?? null,
      })),
    };
  }
}
