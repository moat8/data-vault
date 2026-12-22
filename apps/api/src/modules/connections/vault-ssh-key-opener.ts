import { Inject, Injectable } from "@nestjs/common";
import { DatabaseService } from "../../platform/db/database.module.js";
import { vaultIdFor } from "../../platform/db/scope/vault-owned.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { CREDENTIAL_CIPHER, type CredentialCipher, type VaultCredentialContext } from "./credential-cipher.js";
import { VaultSshKeysRepository } from "./vault-ssh-keys.repository.js";
import type { VaultSshKeySlot } from "./vault-ssh-keys.table.js";

/**
 * ⚠⚠ **The one file that seals or opens a Vault's SSH private key**.
 *
 * A Vault's key logs us into every bastion the Vault's databases sit behind, so where it can be read
 * in the clear is one file, as the Credential document's is `credential-authorizer.ts` and the
 * Telegram store's is `telegram-store.repository.ts`. `test/vault-ssh-key-opener.test.ts` is the red
 * build that keeps it so: no other file under `src/` names the `vault-ssh-key` purpose (beside its
 * own union in `credential-cipher.ts`), and none but this one reads the sealed column.
 *
 * - **Sealing** happens when a key is made (`vault-ssh-key.service.ts` hands the fresh private half
 *   here and stores only what comes back), under a context bound to the Vault: the ciphertext opens
 *   neither under another Vault nor as any Connection's Credential.
 * - **Opening** happens when a tunnel is dialled. {@link VaultSshKeyOpener.open} is what the tunnel
 *   opener calls: it answers the keys in the order `authHandler` offers them, `current` then
 *   `previous`, and the tunnel holds them inside its own closure for as long as its SSH connection
 *   lives. Nothing here caches a plaintext key.
 */

/** A Vault's private key, opened — for the tunnel's `authHandler` and nothing else. */
export interface OpenedVaultSshKey {
  readonly slot: VaultSshKeySlot;
  /** The public half's `SHA256:` fingerprint, so a log line can say which key logged in. */
  readonly fingerprint: string;
  /** `-----BEGIN OPENSSH PRIVATE KEY-----…`, as `ssh2`'s `utils.parseKey` reads it. */
  readonly privateKey: string;
}

/** The Vault arm of the Credential context. Named here and in the purpose's own union, nowhere else. */
function keyContext(scope: VaultScope): VaultCredentialContext {
  return { vaultId: vaultIdFor(scope), purpose: "vault-ssh-key" };
}

@Injectable()
export class VaultSshKeyOpener {
  readonly #database: DatabaseService;
  readonly #cipher: CredentialCipher;

  constructor(database: DatabaseService, @Inject(CREDENTIAL_CIPHER) cipher: CredentialCipher) {
    this.#database = database;
    this.#cipher = cipher;
  }

  /** Seals a freshly generated private half for this Vault's row. */
  seal(scope: VaultScope, privateKey: string): Promise<Uint8Array> {
    return this.#cipher.encrypt(privateKey, keyContext(scope));
  }

  /**
   * **The Vault's private keys, opened: `current` first, then `previous` if a rotation is overlapping**
   * [§6.6 — `authHandler` offers the Vault's `current` key, then `previous`]. Empty when the Vault has
   * no key. Throws `CredentialDecryptionError` for a row that will not open — a wrong key, tampering,
   * or a row moved from another Vault.
   */
  async open(scope: VaultScope): Promise<readonly OpenedVaultSshKey[]> {
    const context = keyContext(scope);
    const sealed = await new VaultSshKeysRepository(this.#database.db).sealed(scope);
    const opened: OpenedVaultSshKey[] = [];
    for (const key of sealed) {
      opened.push({
        slot: key.slot,
        fingerprint: key.fingerprint,
        privateKey: await this.#cipher.decrypt(key.privateKeyEncrypted, context),
      });
    }
    return opened;
  }
}
