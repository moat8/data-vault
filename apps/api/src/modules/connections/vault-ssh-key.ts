import { createHash } from "node:crypto";
import { VAULT_SSH_KEY_COMMENT_USER } from "@moat8/contract";
import ssh2 from "ssh2";

/**
 * **A Vault's SSH key: how one is made, and what is shown beside it**.
 *
 * - **RSA, 4096 bits**, from `ssh2`'s async `generateKeyPair`. It writes the two formats this needs —
 *   the `authorized_keys` line and an `openssh-key-v1` private key `ssh2` parses back — and Node's
 *   `crypto` writes neither. Not ed25519: FIPS crypto policies (RHEL 8/9/10, Amazon Linux 2023) refuse
 *   it. Not RSA-3072: that is today's FUTURE floor. and a Vault's key lives for years.
 * - **The comment names the server**.
 *
 * No I/O and no custody here: the private half leaves this file as a plain string, and the only file
 * that seals or opens it is `vault-ssh-key-opener.ts`.
 */

const BITS = 4096;
/** The contract's, so the disconnect dialog names the same comment the key carries. */
const COMMENT_USER = VAULT_SSH_KEY_COMMENT_USER;

/** One freshly generated key pair, before the private half is sealed. */
export interface GeneratedVaultSshKey {
  /** The `authorized_keys` body: `ssh-rsa AAAA… moat8-data-vault@<host>`. */
  readonly publicKey: string;
  /** `SHA256:` and 43 base64 characters — what `ssh-keygen -l` prints and sshd logs. */
  readonly fingerprint: string;
  /** `-----BEGIN OPENSSH PRIVATE KEY-----…`, unencrypted: the cipher is what protects it at rest. */
  readonly privateKey: string;
}

/**
 * **The key's comment** [§6.1, §17 C27]: the Flavor cannot be read off the server (`NODE_ENV` is
 * `production` on both), but the origin it answers on can. `PUBLIC_ORIGIN` is required outside
 * development [`platform/config`], so `localhost` is a development machine's comment only.
 */
export function vaultSshKeyComment(publicOrigin: string | undefined): string {
  const host = publicOrigin === undefined ? "localhost" : new URL(publicOrigin).hostname;
  return `${COMMENT_USER}@${host}`;
}

/**
 * **An SSH public key's fingerprint, as OpenSSH prints it**: SHA-256 over the key blob (the line's
 * second field, base64-decoded), base64 without padding, after `SHA256:`.
 */
export function sshKeyFingerprint(publicKeyLine: string): string {
  const blob = publicKeyLine.trim().split(/\s+/)[1];
  if (blob === undefined || blob.length === 0) throw new Error("not an authorized_keys line: no key blob");
  const digest = createHash("sha256").update(Buffer.from(blob, "base64")).digest("base64");
  return `SHA256:${digest.replace(/=+$/, "")}`;
}

/**
 * Makes a new key pair. Async on purpose: RSA-4096 is about a second of CPU, and `ssh2` runs it on
 * libuv's thread pool rather than on the request's event loop.
 */
export function generateVaultSshKey(comment: string): Promise<GeneratedVaultSshKey> {
  return new Promise((resolve, reject) => {
    ssh2.utils.generateKeyPair("rsa", { bits: BITS, comment }, (error, pair) => {
      if (error) {
        reject(error);
        return;
      }
      const publicKey = pair.public.trim();
      resolve({ publicKey, fingerprint: sshKeyFingerprint(publicKey), privateKey: pair.private });
    });
  });
}
