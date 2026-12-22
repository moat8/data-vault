import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { utils } from "ssh2";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type GeneratedVaultSshKey,
  generateVaultSshKey,
  sshKeyFingerprint,
  vaultSshKeyComment,
} from "../src/modules/connections/vault-ssh-key.js";

/**
 * **A Vault's SSH key: RSA-4096 from `ssh2`, the comment naming the server, a `SHA256:` fingerprint**.
 *
 * The fingerprint is held against **OpenSSH's own `ssh-keygen -l`**, not against a second copy of our
 * arithmetic: it is what the customer's sshd logs on every login, so ours must be the same string or
 * the panel shows a number nobody can find. One key is generated for the whole file — RSA-4096 costs
 * about a second of CPU.
 */

describe("the comment on a Vault's key", () => {
  it("names the host of PUBLIC_ORIGIN, so a person can tell our servers' lines apart", () => {
    expect(vaultSshKeyComment("https://vault.example.test")).toBe("moat8-data-vault@vault.example.test");
    expect(vaultSshKeyComment("https://sandbox.example.test/")).toBe("moat8-data-vault@sandbox.example.test");
    expect(vaultSshKeyComment("https://vault.test:8443")).toBe("moat8-data-vault@vault.test");
  });

  it("says localhost where no PUBLIC_ORIGIN is set — development only, which config enforces", () => {
    expect(vaultSshKeyComment(undefined)).toBe("moat8-data-vault@localhost");
  });
});

describe("a generated Vault key", () => {
  let key: GeneratedVaultSshKey;
  let dir: string;

  beforeAll(async () => {
    key = await generateVaultSshKey("moat8-data-vault@vault.test");
    dir = mkdtempSync(join(tmpdir(), "moat8-vault-key-"));
  }, 60_000);

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("is one authorized_keys line: ssh-rsa, the key, the comment", () => {
    expect(key.publicKey).toMatch(/^ssh-rsa AAAA[A-Za-z0-9+/]+=* moat8-data-vault@vault\.test$/);
  });

  it("parses with ssh-keygen -l as RSA-4096, and its fingerprint is the one we store", () => {
    const file = join(dir, "vault.pub");
    writeFileSync(file, `${key.publicKey}\n`);

    // `4096 SHA256:<43 base64> moat8-data-vault@vault.test (RSA)`
    const printed = execFileSync("ssh-keygen", ["-l", "-E", "sha256", "-f", file], { encoding: "utf8" }).trim();
    const [bits, fingerprint, comment, type] = printed.split(" ");

    expect(bits).toBe("4096");
    expect(type).toBe("(RSA)");
    expect(comment).toBe("moat8-data-vault@vault.test");
    expect(fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    expect(key.fingerprint).toBe(fingerprint);
  });

  it("keeps an openssh-key-v1 private half that parses back to the same public key", () => {
    expect(key.privateKey.startsWith("-----BEGIN OPENSSH PRIVATE KEY-----")).toBe(true);
    const parsed = utils.parseKey(key.privateKey);
    if (parsed instanceof Error) throw parsed;

    expect(parsed.type).toBe("ssh-rsa");
    expect(parsed.isPrivateKey()).toBe(true);
    expect(parsed.getPublicSSH().toString("base64")).toBe(key.publicKey.split(" ")[1]);
  });

  it("is a new key every time", async () => {
    const second = await generateVaultSshKey("moat8-data-vault@vault.test");

    expect(second.fingerprint).not.toBe(key.fingerprint);
  }, 60_000);
});

describe("an SSH key's fingerprint", () => {
  it("is SHA256 over the key blob, base64 without padding, as ssh-keygen prints it", () => {
    // A worked example: the blob here is 32 zero bytes, whose SHA-256 is well known.
    const line = `ssh-ed25519 ${Buffer.alloc(32).toString("base64")} synthetic`;

    expect(sshKeyFingerprint(line)).toBe("SHA256:Zmh6rfhivXdsj8GLjp+OIAiXFIVu4jOzkCpZHQ1fKSU");
  });
});
