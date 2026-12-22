import { bastionAuthorizedKeysLine, permitOpenTarget } from "@moat8/contract";

/**
 * **What the database form builds for an SSH bastion**  —
 * text a person pastes into their bastion, built from the fields they typed, and the facts the form's
 * sentences name. Keyed on the `direct_connection` path, never on a Source; the numbers live here
 * because `copy.ts` may hold no digit, and each sentence takes its number as an argument.
 */

/** The oldest OpenSSH the suggested line works on: `restrict` and `port-forwarding` are 7.2's (§6.4). */
export const OPENSSH_FLOOR = "7.2";
/** From this OpenSSH on, `PerSourcePenaltyExemptList` exists (§8.8). */
export const OPENSSH_PENALTY_FLOOR = "9.8";
/** Below about this many Mbit/s a large table may not finish through the tunnel (§8.8). */
export const SLOW_LINK_MBITS = 5;
/** The modes the guide asks for on the bastion user's `~/.ssh` and its `authorized_keys`. */
export const SSH_FOLDER_MODE = "700";
export const SSH_FILE_MODE = "600";

/** The `authorized_keys` line for the Vault's key and the typed database (§6.4) — the contract's builder. */
export function suggestedLine(publicKey: string, databaseHost: string, databasePort: number): string {
  return bastionAuthorizedKeysLine(publicKey, [{ host: databaseHost, port: databasePort }]);
}

/**
 * **The optional *Lock it down further* block** for the bastion's `sshd_config` (§8.8): what the line
 * cannot stop on OpenSSH 7.x — listeners opened on the bastion — and the keepalive from its side.
 */
export function lockDownBlock(sshUser: string, databaseHost: string, databasePort: number): string {
  return [
    `Match User ${sshUser}`,
    "    AllowTcpForwarding local",
    `    PermitOpen ${permitOpenTarget(databaseHost, databasePort)}`,
    "    PermitTTY no",
    "    ForceCommand /bin/false",
    "    ClientAliveInterval 15",
    "    ClientAliveCountMax 3",
  ].join("\n");
}

/** The short name of a host key's type, as `ssh-keygen -l` prints it, or `undefined` for one it does not know. */
function shortType(keyType: string): "ed25519" | "ecdsa" | "rsa" | undefined {
  if (keyType === "ssh-ed25519") return "ed25519";
  if (keyType.startsWith("ecdsa-sha2-")) return "ecdsa";
  if (keyType === "ssh-rsa") return "rsa";
  return undefined;
}

/** The file on the bastion to check a host key against (§6.5), named after its type. */
export function hostKeyFileOf(keyType: string): string {
  const short = shortType(keyType);
  return `/etc/ssh/ssh_host_${short ?? "*"}_key.pub`;
}

/** A host key's type as the box names it: `ED25519`, `ECDSA`, `RSA` — or the type itself. */
export function hostKeyLabelOf(keyType: string): string {
  return shortType(keyType)?.toUpperCase() ?? keyType;
}
