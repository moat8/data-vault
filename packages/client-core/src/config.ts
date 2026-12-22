import fsp from "node:fs/promises";
import crypto from "node:crypto";
import { z } from "zod";
import { writeFileAtomic } from "./vault/atomic.js";

/**
 * Per-install configuration: who this install is, which server it talks to, and which
 * Vaults it has connected.
 *
 * The *path* of this file is the frontend's business (`~/.moat8/config.json` for the CLI,
 * `userData/settings.json` for the desktop), and so is the Device token: core only ever
 * sees an opaque `tokenRef` and asks a `SecretStore` to resolve it. That keeps the two
 * genuinely different storage models — a 0600 file and an OS keychain — out of the shared
 * code.
 */

export interface ConnectedVault {
  vaultId: string;
  /** Stable, human-facing name. Also the CLI selector and the Local Vault folder name. */
  label: string;
  localPath: string;
  /** Opaque handle the frontend exchanges for the Device token. */
  tokenRef: string;
}

/**
 * Two states, not the desktop's Update Mode ladder: every rung below Install exists to put a
 * decision in front of a window, and a Background service has none.
 */
export type UpdateSetting = "auto" | "off";

export interface InstallConfig {
  /** Minted once, on first run. Identifies this install to the server and in claims. */
  installId: string;
  clientName: string;
  baseUrl: string;
  vaults: ConnectedVault[];
  /**
   * Self-update, per Device — one Device is one install, and the binary belongs to the install.
   * **Absent means `"auto"`**, and absent is left absent rather than written as the default, so a
   * Device that never chose is told apart from one that did. Set by editing the file; the CLI's
   * `MOAT8_NO_SELF_UPDATE` overrides it. The desktop has no use for it and never writes it.
   */
  updates?: UpdateSetting;
  /**
   * Stay on this version. A pin is a refusal to move, never an instruction to go somewhere: it
   * disables self-update outright and never steers towards itself — installing a particular
   * version is a person's act, done with the Installer.
   */
  pinnedVersion?: string | null;
}

/** How a frontend stores Device tokens. Core never persists a secret itself. */
export interface SecretStore {
  get(ref: string): Promise<string | null>;
  set(ref: string, secret: string): Promise<void>;
  delete(ref: string): Promise<void>;
}

const connectedVaultSchema = z.object({
  vaultId: z.string().min(1),
  label: z.string().min(1),
  localPath: z.string().min(1),
  tokenRef: z.string().min(1),
});

// A config written while the client still chose between two servers carries a `backend` key. It is
// not listed here and `z.object` drops unknown keys, so such an install keeps working and simply
// stops naming an adapter — the next write leaves the key out for good.
const installConfigSchema = z.object({
  installId: z.string().min(1),
  clientName: z.string().min(1),
  baseUrl: z.string().min(1),
  vaults: z.array(connectedVaultSchema).catch([]),
  // Listed because `z.object` drops what it does not list, and the CLI re-saves this file: an
  // unlisted switch would be erased by the next save, turning updates back on. `.catch(undefined)`
  // because a hand-edited typo must read as "not set" (auto) rather than strand the whole config —
  // and the Vaults with it. Case and spacing are forgiven first: a hand-typed `"Off"` meant off, and
  // reading it as auto would switch updates on against the owner's stated wish.
  updates: z
    .preprocess((value) => (typeof value === "string" ? value.trim().toLowerCase() : value), z.enum(["auto", "off"]))
    .optional()
    .catch(undefined),
  pinnedVersion: z.string().min(1).nullable().optional().catch(undefined),
});

export function createInstallConfig(input: {
  clientName: string;
  baseUrl: string;
  installId?: string;
}): InstallConfig {
  return {
    installId: input.installId ?? crypto.randomUUID(),
    clientName: input.clientName,
    baseUrl: input.baseUrl,
    vaults: [],
  };
}

/** Read the config, or `null` when there is none yet / it is unreadable. */
export async function loadInstallConfig(
  file: string,
  options: { strictVaults?: boolean } = {},
): Promise<InstallConfig | null> {
  let raw: string;
  try {
    raw = await fsp.readFile(file, "utf8");
  } catch {
    return null;
  }
  try {
    const schema = options.strictVaults
      ? installConfigSchema.extend({ vaults: z.array(connectedVaultSchema) })
      : installConfigSchema;
    const parsed = schema.safeParse(JSON.parse(raw) as unknown);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Write the config atomically. `mode` defaults to 0600 because for the CLI this file also
 * holds the Device token — the temp file is created with the mode, so it is never briefly
 * world-readable.
 */
export async function saveInstallConfig(
  file: string,
  config: InstallConfig,
  options: { mode?: number } = {},
): Promise<void> {
  await writeFileAtomic(file, `${JSON.stringify(config, null, 2)}\n`, {
    mode: options.mode ?? 0o600,
  });
}

export function findVault(config: InstallConfig, label: string): ConnectedVault | null {
  const wanted = label.trim().toLowerCase();
  return config.vaults.find((vault) => vault.label.toLowerCase() === wanted) ?? null;
}

export function addVault(config: InstallConfig, vault: ConnectedVault): InstallConfig {
  return { ...config, vaults: [...config.vaults.filter((v) => v.label !== vault.label), vault] };
}

export function removeVault(config: InstallConfig, label: string): InstallConfig {
  const wanted = label.trim().toLowerCase();
  return { ...config, vaults: config.vaults.filter((vault) => vault.label.toLowerCase() !== wanted) };
}

/** Turn any human string into something safe to use as one folder name. */
export function sanitizeLabel(value: string): string {
  const cleaned = value
    .split("")
    .filter((character) => character.charCodeAt(0) > 31)
    .join("")
    .replace(/[/\\:*?"<>|]/g, "_")
    .replace(/\s+/g, " ")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 60);
  return cleaned || "vault";
}

/**
 * The two halves of a generated Vault name. Kept short, friendly, and file-system-safe
 * (all lowercase, no spaces) so `adjective-noun` drops straight into a folder path.
 */
const NAME_ADJECTIVES = [
  "amber", "brave", "brisk", "calm", "clever", "cozy", "crisp", "dapper", "eager", "fuzzy",
  "gentle", "jolly", "keen", "lively", "lucky", "mellow", "merry", "nimble", "plucky", "quiet",
  "rapid", "sandy", "shiny", "snappy", "spicy", "sunny", "swift", "tidy", "witty", "zesty",
];
const NAME_NOUNS = [
  "otter", "monkey", "beetroot", "badger", "falcon", "cactus", "walnut", "pepper", "maple", "comet",
  "pixel", "willow", "ferret", "marmot", "juniper", "lychee", "pebble", "quokka", "raccoon", "sparrow",
  "tulip", "urchin", "viper", "wombat", "acorn", "basil", "cedar", "dingo", "hazel", "poppy",
];

/**
 * A playful `adjective-noun` name for a Vault, e.g. "spicy-beetroot" — used when the user
 * connects a Vault without naming it. `rng` is injectable so tests are deterministic.
 */
export function randomVaultName(rng: () => number = Math.random): string {
  const pick = (list: readonly string[]) => list[Math.floor(rng() * list.length)] as string;
  return `${pick(NAME_ADJECTIVES)}-${pick(NAME_NOUNS)}`;
}

/**
 * A generated name not yet taken in this config. Draws `randomVaultName` a few times, then
 * falls back to `uniqueLabel`'s numeric suffix so it always terminates.
 */
export function uniqueVaultName(config: InstallConfig, rng: () => number = Math.random): string {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const candidate = randomVaultName(rng);
    if (!findVault(config, candidate)) return candidate;
  }
  return uniqueLabel(config, randomVaultName(rng));
}

/**
 * A label not yet taken in this config. Two Vaults must never share a folder — the
 * cleanup pass of one would delete the other's files.
 */
export function uniqueLabel(config: InstallConfig, desired: string): string {
  const base = sanitizeLabel(desired);
  const taken = new Set(config.vaults.map((vault) => vault.label.toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  /* c8 ignore next */
  return `${base}-${crypto.randomUUID().slice(0, 8)}`;
}
