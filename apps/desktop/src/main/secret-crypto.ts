import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { safeStorage } from "electron";

/**
 * How a Device token is protected at rest: the `SecretCrypto` port and one adapter per app
 * profile — the OS keychain for a Release, a local key file for a run-from-source
 * build. `DesktopStore` closes over whichever one the composition root picked.
 *
 * `safeStorageCrypto` is the only thing here allowed to name Electron. `keyFileCrypto` is pure
 * Node deliberately: the dev profile's `userData` is resolved by `devKeyPath()`, which stays in
 * `store.ts` with the other Electron path helpers, so this adapter — and its tests — never load
 * a runtime they have no use for.
 */

export interface SecretCrypto {
  /** True when the platform can actually encrypt; false means store plaintext + flag it. */
  available(): boolean;
  /** Plaintext secret → the string persisted in `settings.secrets` (base64 ciphertext). */
  encrypt(plain: string): string;
  /** The persisted string → plaintext secret. */
  decrypt(stored: string): string;
}

/** The prod `SecretCrypto`: Electron's `safeStorage`, i.e. the OS keychain/keyring. */
export function safeStorageCrypto(): SecretCrypto {
  return {
    available() {
      try {
        return safeStorage.isEncryptionAvailable();
      } catch {
        return false;
      }
    },
    encrypt(plain) {
      return safeStorage.encryptString(plain).toString("base64");
    },
    decrypt(stored) {
      return safeStorage.decryptString(Buffer.from(stored, "base64"));
    },
  };
}

/** AES-256, GCM's native nonce, GCM's tag — the layout is `iv ‖ authTag ‖ ciphertext`, base64. */
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface KeyFileCryptoOptions {
  /**
   * Where a replaced key file gets announced. The adapter has no logger of its own — that is what
   * keeps it Electron-free — so `main.ts` hands it `logger.warn`, and a test that says nothing
   * stays silent.
   */
  onWarn?: (message: string) => void;
}

/**
 * The dev `SecretCrypto`: AES-256-GCM under a 32-byte key file, minted on first use.
 *
 * A run-from-source build is not our binary — it is stock `Electron.app`, ad-hoc signed, whose
 * designated requirement is a bare `cdhash` — so macOS cannot recognize it as the app that
 * created the Release's keychain item and prompts on every launch. Granting it access would hand
 * the Release's secret to every Electron app of that version on the machine, so a source build
 * stays off the keychain entirely. A key file sitting next to the ciphertext is
 * the same protection used by the CLI, for a token a developer
 * minted for themselves, which is why the choice is `isPackaged`-gated and not a setting.
 *
 * `available()` is `true` because this genuinely encrypts. That keeps a source build on the same
 * branch of `DesktopStore` the Release takes, and keeps `secretsUnprotected` — the flag that
 * makes the UI say secrets are exposed — false and meaningful.
 *
 * Three things it does not promise. `mode: 0o600` applies when the file is created, so it neither
 * re-tightens a key file that already exists with looser permissions nor constrains the enclosing
 * directory, which is created under the default umask. Minting is neither atomic nor locked: two
 * source builds started at the same moment each mint a key and the loser's ciphertext is
 * unreadable. And a key file that is not exactly `KEY_BYTES` long is replaced rather than trusted,
 * which orphans every secret written under the old one — hence `onWarn`, because there is no
 * recovery beyond re-enrolling.
 */
export function keyFileCrypto(keyFile: string, options: KeyFileCryptoOptions = {}): SecretCrypto {
  /** Read once and held for the process: nothing re-reads the file, so nothing has to re-check it. */
  let key: Buffer | null = null;

  const secretKey = (): Buffer => {
    key ??= readKey(keyFile, options.onWarn) ?? mintKey(keyFile);
    return key;
  };

  return {
    available: () => true,
    encrypt(plain) {
      const iv = crypto.randomBytes(IV_BYTES);
      const cipher = crypto.createCipheriv("aes-256-gcm", secretKey(), iv);
      const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      // The tag is only final after `final()`, and it has to travel with the ciphertext.
      return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
    },
    decrypt(stored) {
      const payload = Buffer.from(stored, "base64");
      const decipher = crypto.createDecipheriv("aes-256-gcm", secretKey(), payload.subarray(0, IV_BYTES));
      decipher.setAuthTag(payload.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      // A tampered or foreign payload throws out of `final()`. Let it: the store already reads a
      // throwing decrypt as "not mine".
      return Buffer.concat([
        decipher.update(payload.subarray(IV_BYTES + TAG_BYTES)),
        decipher.final(),
      ]).toString("utf8");
    },
  };
}

/** The key on disk, or null when there is none — or one whose length says not to trust it. */
function readKey(keyFile: string, onWarn?: (message: string) => void): Buffer | null {
  let existing: Buffer;
  try {
    existing = fs.readFileSync(keyFile);
  } catch {
    return null;
  }
  if (existing.length === KEY_BYTES) return existing;
  onWarn?.(
    `replacing ${keyFile}: expected ${KEY_BYTES} bytes, found ${existing.length} — every secret ` +
      `encrypted under the old key is now unreadable, so re-enroll`,
  );
  return null;
}

function mintKey(keyFile: string): Buffer {
  const minted = crypto.randomBytes(KEY_BYTES);
  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  fs.writeFileSync(keyFile, minted, { mode: 0o600 });
  return minted;
}
