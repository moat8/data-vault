import { AccountPlanService } from "../billing/access.service.js";
import { Optional } from "@nestjs/common";
import { Injectable } from "@nestjs/common";
import { ConfigService } from "../../platform/config/config.service.js";
import { DatabaseService } from "../../platform/db/database.module.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { ApiError } from "../../platform/http/api-error.js";
import { generateVaultSshKey, vaultSshKeyComment } from "./vault-ssh-key.js";
import { VaultSshKeyOpener } from "./vault-ssh-key-opener.js";
import { type NewVaultSshKey, type VaultSshPublicKey, VaultSshKeysRepository } from "./vault-ssh-keys.repository.js";

/**
 * **A Vault's SSH key: ensure, read, regenerate, retire**.
 *
 * One key pair per Vault, made the first time a connect form turns SSH on and the same on every
 * tunnelled Connection in it. There is no pending state and nothing to sweep: an abandoned form leaves
 * the key where it was, and it is the key on the next attempt.
 *
 * - **Ensure** is idempotent: it makes the key if there is none and answers the one there is. Two at
 *   once each generate a key and one insert wins; the loser answers the winner's.
 * - **Regenerate** makes a new pair `current` and moves the old one to `previous`, so bastions keep
 *   letting us in with the old line until the person installs the new one and retires the old. Refused
 *   `409 previous_key_exists` while `previous` exists — two slots, no queue. With no key at all it acts
 *   as ensure.
 * - **Retire** deletes `previous`. Bastions that still have only the old line stop letting us in; the
 *   web confirms first.
 *
 * The key is generated **outside** any transaction — RSA-4096 is about a second of CPU, and no row lock
 * is held across it. Regenerate checks for `previous` before generating (so a refusal costs nothing) and
 * again under the lock (so two regenerates at once cannot both move a key).
 */

/** The Vault's keys as the routes answer them — the public halves only. */
export interface VaultSshKeysView {
  readonly current: VaultSshPublicKey | null;
  readonly previous: VaultSshPublicKey | null;
}

/** After ensure or regenerate there is always a `current` key. */
export interface EnsuredVaultSshKeysView extends VaultSshKeysView {
  readonly current: VaultSshPublicKey;
}

@Injectable()
export class VaultSshKeyService {
  readonly #database: DatabaseService;
  readonly #opener: VaultSshKeyOpener;
  readonly #config: ConfigService;

  constructor(database: DatabaseService, opener: VaultSshKeyOpener, config: ConfigService, @Optional() private readonly access?: AccountPlanService) {
    this.#database = database;
    this.#opener = opener;
    this.#config = config;
  }

  /** `GET` — the keys there are. Makes none. */
  async read(scope: VaultScope): Promise<VaultSshKeysView> {
    return viewOf(await new VaultSshKeysRepository(this.#database.db).list(scope));
  }

  /** `POST` — the Vault's key, made if it has none. Also what a tunnelled create calls before dialling. */
  async ensure(scope: VaultScope): Promise<EnsuredVaultSshKeysView> {
    await this.access?.assertVault(scope.vaultId);
    const existing = await this.read(scope);
    if (existing.current !== null) return ensured(existing);

    await new VaultSshKeysRepository(this.#database.db).insertCurrentIfAbsent(scope, await this.#newKey(scope));
    return ensured(await this.read(scope));
  }

  /** `POST …/regenerate` — a new `current`, the old one `previous`. */
  async regenerate(scope: VaultScope): Promise<EnsuredVaultSshKeysView> {
    await this.access?.assertVault(scope.vaultId);
    const before = await this.read(scope);
    if (before.previous !== null) throw previousKeyExists();
    if (before.current === null) return this.ensure(scope);

    const key = await this.#newKey(scope);
    await this.#database.db.transaction(async (tx) => {
      const keys = new VaultSshKeysRepository(tx);
      const slots = await keys.lockSlots(scope);
      if (slots.includes("previous")) throw previousKeyExists();
      if (slots.includes("current")) await keys.moveCurrentToPrevious(scope);
      await keys.insertCurrentIfAbsent(scope, key);
    });
    return ensured(await this.read(scope));
  }

  /** `DELETE …/previous` — retire the old key. Done whether or not there was one. */
  async retirePrevious(scope: VaultScope): Promise<void> {
    await new VaultSshKeysRepository(this.#database.db).deletePrevious(scope);
  }

  async #newKey(scope: VaultScope): Promise<NewVaultSshKey> {
    const generated = await generateVaultSshKey(vaultSshKeyComment(this.#config.config.publicOrigin));
    return {
      publicKey: generated.publicKey,
      fingerprint: generated.fingerprint,
      privateKeyEncrypted: await this.#opener.seal(scope, generated.privateKey),
    };
  }
}

function viewOf(keys: readonly VaultSshPublicKey[]): VaultSshKeysView {
  return {
    current: keys.find((key) => key.slot === "current") ?? null,
    previous: keys.find((key) => key.slot === "previous") ?? null,
  };
}

function ensured(view: VaultSshKeysView): EnsuredVaultSshKeysView {
  const { current } = view;
  // Unreachable while `vault_ssh_keys` holds what ensure just wrote; an invariant, said out loud.
  if (current === null) throw new Error("a Vault's SSH key was ensured, and none is there");
  return { current, previous: view.previous };
}

function previousKeyExists(): ApiError {
  return new ApiError(409, "previous_key_exists", "Retire the old key before making a new one");
}
