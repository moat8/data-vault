import fsp from "node:fs/promises";
import path from "node:path";
import { app } from "electron";
import { type SecretStore, writeFileAtomic } from "@moat8/client-core";
import type { SecretCrypto } from "./secret-crypto.js";
import type { UpdateMode } from "../shared/ipc.js";

/**
 * Desktop storage. Two files under `userData`:
 *
 * - `config.json` — the shared `InstallConfig` (`client-core` reads and writes it);
 * - `settings.json` — desktop-only preferences plus the encrypted Device tokens.
 *
 * Tokens go through Electron's `safeStorage`, which is the OS keychain on macOS and
 * Windows and the desktop keyring on Linux, so the secret at rest is protected by the
 * platform rather than by file permissions. What lands in `settings.json` is
 * ciphertext; the `tokenRef` core sees is just a map key.
 *
 * A run-from-source build is the exception: it runs as its own app with its own `userData`, and
 * encrypts under `dev-secret.key` beside these files instead of the keychain.
 */

/** What the theme picker offers; `system` follows the OS and is the default. */
export type ThemeChoice = "system" | "light" | "dark";

const THEMES: readonly ThemeChoice[] = ["system", "light", "dark"];

export function asTheme(value: unknown): ThemeChoice {
  return THEMES.includes(value as ThemeChoice) ? (value as ThemeChoice) : "system";
}

const UPDATE_MODES: readonly UpdateMode[] = ["notify", "download", "install"];

/** Coerce a persisted/IPC value to a valid `UpdateMode`, defaulting to `install`. */
export function asUpdateMode(value: unknown): UpdateMode {
  return UPDATE_MODES.includes(value as UpdateMode) ? (value as UpdateMode) : "install";
}

export interface DesktopSettings {
  launchAtLogin: boolean;
  theme: ThemeChoice;
  /** How far the app acts on a newer Release on its own; default `install`. */
  updateMode: UpdateMode;
  /** ISO 8601 of the last *successful* update check, or null if none — stamped, never on error. */
  lastUpdateCheckAt: string | null;
  /**
   * Labels of the Vaults whose agent prompt has already been copied — the `+ Agent` button drops
   * its accent for these. A list rather than a flag because it is per-Vault: connecting a second
   * folder later should invite the same first move the first one did.
   */
  agentPromptCopied: string[];
  /**
   * Labels of the Vaults already announced as ready. The pulse loop syncs forever, so "everything
   * has arrived" is true after every successful pass from then on — this list is what turns a
   * standing condition back into an event that happens once.
   */
  vaultReadyAnnounced: string[];
  /** tokenRef → base64 ciphertext (or plaintext where the OS offers no encryption). */
  secrets: Record<string, string>;
  /** True when a secret had to be stored unencrypted, so the UI can say so. */
  secretsUnprotected: boolean;
}

export function configPath(): string {
  return path.join(app.getPath("userData"), "config.json");
}

export function settingsPath(): string {
  return path.join(app.getPath("userData"), "settings.json");
}

/**
 * The key a source build encrypts its Device tokens under, inside its own `userData`.
 * It lives here with the other Electron path helpers precisely so `secret-crypto.ts`, which holds
 * the adapter that reads it, needs no Electron at all.
 */
export function devKeyPath(): string {
  return path.join(app.getPath("userData"), "dev-secret.key");
}

export function emptySettings(): DesktopSettings {
  return {
    launchAtLogin: false,
    theme: "system",
    updateMode: "install",
    lastUpdateCheckAt: null,
    agentPromptCopied: [],
    vaultReadyAnnounced: [],
    secrets: {},
    secretsUnprotected: false,
  };
}

export async function loadSettings(): Promise<DesktopSettings> {
  try {
    const parsed: unknown = JSON.parse(await fsp.readFile(settingsPath(), "utf8"));
    if (!parsed || typeof parsed !== "object") return emptySettings();
    const value = parsed as Partial<DesktopSettings>;
    return {
      launchAtLogin: Boolean(value.launchAtLogin),
      theme: asTheme(value.theme),
      updateMode: asUpdateMode(value.updateMode),
      lastUpdateCheckAt: typeof value.lastUpdateCheckAt === "string" ? value.lastUpdateCheckAt : null,
      agentPromptCopied: Array.isArray(value.agentPromptCopied)
        ? value.agentPromptCopied.filter((label): label is string => typeof label === "string")
        : [],
      vaultReadyAnnounced: Array.isArray(value.vaultReadyAnnounced)
        ? value.vaultReadyAnnounced.filter((label): label is string => typeof label === "string")
        : [],
      secrets: typeof value.secrets === "object" && value.secrets ? value.secrets : {},
      secretsUnprotected: Boolean(value.secretsUnprotected),
    };
  } catch {
    return emptySettings();
  }
}

export async function saveSettings(settings: DesktopSettings): Promise<void> {
  await fsp.mkdir(app.getPath("userData"), { recursive: true });
  await writeFileAtomic(settingsPath(), `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
}

/**
 * Where the settings document lives — one of the two adapters `DesktopStore` closes over, the
 * seam that makes it testable. A real `settings.json` in prod, a variable in tests, so neither
 * the store nor its callers name Electron directly. The other half, how a Device token is
 * protected at rest, is `SecretCrypto` in `secret-crypto.ts`.
 */
export interface SettingsIo {
  load(): Promise<DesktopSettings>;
  save(settings: DesktopSettings): Promise<void>;
}

/** The prod `SettingsIo`: the real `settings.json` on disk. */
export function electronSettingsIo(): SettingsIo {
  return { load: loadSettings, save: saveSettings };
}

/**
 * The single owner of `settings.json` (candidate 5).
 *
 * Everything that reads or writes the settings document goes through one object with one
 * persist path — the theme and launch-at-login preferences *and* the encrypted Device tokens.
 * That ends the old shared-mutable-`DesktopSettings` bug, where both the main process and the
 * secret store held the same object and both called `saveSettings`, so a write on one path
 * could clobber an in-flight change on the other. No caller ever sees `DesktopSettings`: the
 * app reads `prefs()`, mutates through `setTheme`/`setLaunchAtLogin`, and hands core the
 * `secrets` face — three views of the one document, all persisting through `persist()`.
 *
 * The storage FORMAT is unchanged: still one `settings.json` with `secrets` (base64
 * ciphertext) plus the prefs, so this is not a user-data migration.
 */
export class DesktopStore {
  private writes: Promise<void> = Promise.resolve();
  /** The `SecretStore` face core enrolls through — the same document, its own persist path. */
  readonly secrets: SecretStore;

  private constructor(
    private readonly settings: DesktopSettings,
    private readonly io: SettingsIo,
    private readonly crypto: SecretCrypto,
  ) {
    this.secrets = this.makeSecretStore();
  }

  /** Load the document once, then own it. Mirrors how `loadSettings` worked before. */
  static async load(io: SettingsIo, crypto: SecretCrypto): Promise<DesktopStore> {
    return new DesktopStore(await io.load(), io, crypto);
  }

  /** The only view of the document callers get — never the document itself. */
  prefs(): {
    theme: ThemeChoice;
    launchAtLogin: boolean;
    updateMode: UpdateMode;
    lastUpdateCheckAt: string | null;
    secretsUnprotected: boolean;
  } {
    return {
      theme: this.settings.theme,
      launchAtLogin: this.settings.launchAtLogin,
      updateMode: this.settings.updateMode,
      lastUpdateCheckAt: this.settings.lastUpdateCheckAt,
      secretsUnprotected: this.settings.secretsUnprotected,
    };
  }

  /** Whether this Vault's agent prompt has been copied before — the `+ Agent` accent's answer. */
  agentPromptCopied(label: string): boolean {
    return this.settings.agentPromptCopied.includes(label);
  }

  /** Idempotent: copying a second time must not grow the list or rewrite the file for nothing. */
  async rememberAgentPromptCopied(label: string): Promise<void> {
    if (this.settings.agentPromptCopied.includes(label)) return;
    this.settings.agentPromptCopied.push(label);
    await this.persist();
  }

  /** Whether this Vault has already been announced as ready — asked before every announcement. */
  vaultReadyAnnounced(label: string): boolean {
    return this.settings.vaultReadyAnnounced.includes(label);
  }

  async rememberVaultReadyAnnounced(label: string): Promise<void> {
    if (this.settings.vaultReadyAnnounced.includes(label)) return;
    this.settings.vaultReadyAnnounced.push(label);
    await this.persist();
  }

  /**
   * Forget a disconnected Vault, on both counts. Without this, reconnecting a folder under the
   * same label would inherit the old one's history: a grey button with no invitation behind it,
   * and silence when the new folder finishes filling.
   */
  async forgetVault(label: string): Promise<void> {
    const copied = this.settings.agentPromptCopied.filter((entry) => entry !== label);
    const announced = this.settings.vaultReadyAnnounced.filter((entry) => entry !== label);
    if (
      copied.length === this.settings.agentPromptCopied.length &&
      announced.length === this.settings.vaultReadyAnnounced.length
    ) {
      return;
    }
    this.settings.agentPromptCopied = copied;
    this.settings.vaultReadyAnnounced = announced;
    await this.persist();
  }

  async setTheme(theme: ThemeChoice): Promise<void> {
    this.settings.theme = theme;
    await this.persist();
  }

  async setLaunchAtLogin(enabled: boolean): Promise<void> {
    this.settings.launchAtLogin = enabled;
    await this.persist();
  }

  async setUpdateMode(mode: UpdateMode): Promise<void> {
    this.settings.updateMode = mode;
    await this.persist();
  }

  async setLastUpdateCheckAt(iso: string): Promise<void> {
    this.settings.lastUpdateCheckAt = iso;
    await this.persist();
  }

  private persist(): Promise<void> {
    this.writes = this.writes.catch(() => undefined).then(() => this.io.save(this.settings));
    return this.writes;
  }

  private makeSecretStore(): SecretStore {
    return {
      get: async (ref) => {
        const stored = this.settings.secrets[ref];
        if (!stored) return null;
        if (!this.crypto.available()) return stored;
        try {
          return this.crypto.decrypt(stored);
        } catch {
          // Written before the keyring existed, or by another user account.
          return stored;
        }
      },
      set: async (ref, secret) => {
        if (this.crypto.available()) {
          this.settings.secrets[ref] = this.crypto.encrypt(secret);
        } else {
          // Better than refusing to work at all, but the UI must not pretend otherwise.
          this.settings.secrets[ref] = secret;
          this.settings.secretsUnprotected = true;
        }
        await this.persist();
      },
      delete: async (ref) => {
        delete this.settings.secrets[ref];
        await this.persist();
      },
    };
  }
}
