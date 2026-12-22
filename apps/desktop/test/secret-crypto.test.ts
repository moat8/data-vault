import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { keyFileCrypto } from "../src/main/secret-crypto.js";

/**
 * The dev profile's secret storage: AES-256-GCM under a key file.
 *
 * The key file is a parameter, so this runs against a temp dir with no Electron and no
 * `devKeyPath` — the reason the adapter was moved out of `store.ts` in the first place. If this
 * file ever needs an Electron-touching import, that move has been undone.
 */

let dir: string;
let keyFile: string;

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-secret-test-"));
  keyFile = path.join(dir, "dev-secret.key");
});

afterEach(async () => {
  await fsp.rm(dir, { recursive: true, force: true });
});

describe("keyFileCrypto", () => {
  it("round-trips a secret, including one that is not ASCII", () => {
    const crypto = keyFileCrypto(keyFile);

    // A Device token is ASCII, but the port is typed `string` and nothing enforces that — a
    // byte-length/char-length mix-up would only ever show up on a multi-byte secret.
    for (const secret of ["mdat_1234567890", "clé—日本語 🔐"]) {
      expect(crypto.decrypt(crypto.encrypt(secret))).toBe(secret);
    }
  });

  it("mints the key on first use, 32 bytes and unreadable by anyone else", () => {
    const crypto = keyFileCrypto(path.join(dir, "deep", "dev-secret.key"));
    expect(fs.existsSync(path.join(dir, "deep", "dev-secret.key"))).toBe(false);

    crypto.encrypt("token");

    const stats = fs.statSync(path.join(dir, "deep", "dev-secret.key"));
    expect(stats.size).toBe(32);
    // The source profile relies on the file being created with owner-only permissions.
    // Windows does not implement POSIX owner/group modes; packaged credentials use DPAPI.
    if (process.platform !== "win32") expect(stats.mode & 0o777).toBe(0o600);
  });

  it("reuses the key on disk, so a relaunch can still read what the last run wrote", () => {
    const stored = keyFileCrypto(keyFile).encrypt("token");

    expect(keyFileCrypto(keyFile).decrypt(stored)).toBe("token");
  });

  it("cannot read a secret written under a different key", () => {
    const stored = keyFileCrypto(keyFile).encrypt("token");

    // Deleting `dev-secret.key` orphans the tokens; this is what that looks like from here.
    expect(() => keyFileCrypto(path.join(dir, "other.key")).decrypt(stored)).toThrow();
  });

  it("encrypts the same plaintext to two different strings", () => {
    const crypto = keyFileCrypto(keyFile);

    // A fixed IV would make two Vaults sharing a token visibly identical in `settings.json`.
    expect(crypto.encrypt("token")).not.toBe(crypto.encrypt("token"));
  });

  it("refuses a payload whose bytes were edited", () => {
    const crypto = keyFileCrypto(keyFile);
    const payload = Buffer.from(crypto.encrypt("token"), "base64");
    const last = payload.length - 1;
    payload.writeUInt8(payload.readUInt8(last) ^ 0xff, last);

    // GCM's tag is why a hand-edited `settings.json` fails loudly instead of decrypting to junk.
    expect(() => crypto.decrypt(payload.toString("base64"))).toThrow();
  });

  it("reports itself available, because it really does encrypt", () => {
    // `false` would push the store onto its plaintext branch and light up the UI's "unprotected"
    // warning — neither of which is true here.
    expect(keyFileCrypto(keyFile).available()).toBe(true);
  });

  it("replaces a key file of the wrong length, and says so", () => {
    fs.writeFileSync(keyFile, Buffer.alloc(16));
    const warnings: string[] = [];

    const crypto = keyFileCrypto(keyFile, { onWarn: (message) => warnings.push(message) });
    crypto.encrypt("token");

    expect(fs.statSync(keyFile).size).toBe(32);
    // Replacing it orphans every secret written under the old key, and re-enrolling is the only
    // way back — doing that silently is the part that would be unforgivable.
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(keyFile);
  });
});
