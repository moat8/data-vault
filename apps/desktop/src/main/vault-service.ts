import os from "node:os";
import path from "node:path";
import {
  DEFAULT_BASE_URL,
  type ClientInfo,
  type CoreEvent,
  type InstallConfig,
  type SecretStore,
  type SyncNowOutcome,
  type VaultBackendFactory,
  type VaultStatus,
  SyncSupervisor,
  LocalVaultClaimError,
  addVault,
  assertClaimable,
  claimLocalVault,
  createInstallConfig,
  createMoat8V1Backend,
  findVault,
  loadInstallConfig,
  normalizeBaseUrl,
  removeVault,
  sanitizeLabel,
  saveInstallConfig,
  uniqueVaultName,
} from "@moat8/client-core";

/**
 * Everything the desktop app *does*, with no Electron in sight.
 *
 * The Electron main process owns windows, the tray and the keychain; this owns the Vaults.
 * This service and the CLI both delegate synchronization to `client-core`.
 */

export interface VaultServiceOptions {
  configFile: string;
  secrets: SecretStore;
  /** The app's version, from `app.getVersion()` (package.json) — the one source electron-updater compares against. */
  appVersion: string;
  /**
   * Parent folder for auto-located Vaults: a Vault connected without a custom folder lands in
   * `<vaultRoot>/<name>`. The fallback here is the prod Release's `~/Moat8Vault`; `main.ts` always
   * passes the build's own root — one per Flavor, `-source` beside it for a source build —
   * and tests point it at a temp dir. The CLI
   * keeps its own root, so this stays a frontend choice, not a `client-core` constant.
   */
  vaultRoot?: string;
  /** The Flavor's server for a fresh install; a stored choice always wins. */
  defaultBaseUrl?: string;
  onEvent?: (label: string, event: CoreEvent) => void;
  onChanged?: () => void;
  /** Overridden in tests; in the app this is `createMoat8V1Backend` over the stored server. */
  createFactory?: (baseUrl: string) => VaultBackendFactory;
}

export interface VaultSummary extends VaultStatus {
  /** Where this Vault's files are, for "Open folder". */
  localPath: string;
}

export class VaultService {
  private config: InstallConfig;
  private supervisor: SyncSupervisor;
  private factory: VaultBackendFactory;
  private running = false;
  private saving: Promise<void> = Promise.resolve();
  private readonly options: VaultServiceOptions;
  private readonly vaultRoot: string;

  private constructor(config: InstallConfig, options: VaultServiceOptions) {
    this.config = config;
    this.options = options;
    this.vaultRoot = options.vaultRoot ?? path.join(os.homedir(), "Moat8Vault");
    this.factory = this.makeFactory(config.baseUrl);
    this.supervisor = new SyncSupervisor({
      ...(options.onEvent ? { onEvent: options.onEvent } : {}),
      ...(options.onChanged ? { onChanged: options.onChanged } : {}),
    });
  }

  static async create(options: VaultServiceOptions): Promise<VaultService> {
    const existing = await loadInstallConfig(options.configFile);
    const stored =
      existing ??
      createInstallConfig({
        clientName: `${os.hostname()} · Desktop`.slice(0, 80),
        baseUrl: normalizeBaseUrl(options.defaultBaseUrl ?? DEFAULT_BASE_URL),
      });
    if (!existing) await saveInstallConfig(options.configFile, stored);

    const service = new VaultService(stored, options);
    await service.build();
    return service;
  }

  get client(): ClientInfo {
    return {
      id: this.config.installId,
      name: this.config.clientName,
      version: this.options.appVersion,
      platform: process.platform,
      kind: "desktop",
    };
  }

  get version(): string {
    return this.options.appVersion;
  }

  get baseUrl(): string {
    return this.config.baseUrl;
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Where an unfoldered Vault lands, so the Connect sheet can show it instead of guessing. */
  get defaultVaultRoot(): string {
    return this.vaultRoot;
  }

  /**
   * Connect a Vault: redeem the Setup code, claim the folder, bring its loop up.
   *
   * The name drives the default location. Give a `name` and the Vault lands at
   * `<vaultRoot>/<name>`; leave it blank and a playful one is generated (`spicy-beetroot`).
   * A `folder` overrides that entirely — the Vault syncs straight into it, no subfolder — and
   * the name only labels it in the UI.
   *
   * This returns the moment the Vault is durably connected — it does **not** wait for the first
   * sync. A full first pull of a large Vault takes minutes, and blocking here would freeze the
   * Connect dialog for the whole time (it stays `busy`, looking stuck) even though the Vault is
   * already listed and syncing. The pulse loop does the first pull in the background; its
   * progress and any error show on the Vault's own card.
   */
  async enroll(input: { setupCode: string; name?: string; folder?: string }): Promise<string> {
    await this.saving.catch(() => undefined);
    const label = input.name?.trim() ? sanitizeLabel(input.name) : uniqueVaultName(this.config);
    const localPath = input.folder?.trim() ? input.folder.trim() : path.join(this.vaultRoot, label);
    await this.supervisor.enroll(this.factory, {
      setupCode: input.setupCode, label, localPath, client: this.client, baseUrl: this.config.baseUrl,
    }, {
      secrets: this.options.secrets,
      current: () => this.config.vaults,
      save: vault => this.save(current => addVault(current, vault)),
    });
    this.options.onChanged?.();

    return label;
  }

  /**
   * Disconnect a Vault from this install, destroying its Device token on the server on the way out.
   *
   * The revoke is best effort by the port's contract — an unreachable server resolves quietly —
   * because a person who has decided to disconnect must not be held by ours being down. The order
   * matters: the loop stops first (so nothing is mid-request when the credential dies), then the
   * credential, then the local copies of it.
   */
  async remove(label: string): Promise<void> {
    if (arguments.length > 1) throw new Error("Folder purge is no longer supported. Disconnect keeps all files; retry without the old option.");
    const vault = findVault(this.config, label);
    if (!vault) {
      const retained = this.supervisor.labels.find(name => name.toLowerCase() === label.trim().toLowerCase());
      if (retained) return this.supervisor.disconnect(retained);
      throw new Error(`No Vault called "${label}".`);
    }

    // A missing credential skips startup loops; its persisted membership still needs cleanup.
    if (!this.supervisor.labels.includes(vault.label)) this.supervisor.add({
      vault: { label: vault.label, path: vault.localPath, vaultId: vault.vaultId },
      backend: this.factory.connect({ baseUrl: this.config.baseUrl, token: "", vaultId: vault.vaultId, client: this.client }),
    });
    // Tear down just this Vault's loop; the others keep pulsing.
    await this.supervisor.disconnect(vault.label, async () => {
      const token = await this.options.secrets.get(vault.tokenRef);
      if (token) {
        await this.factory
          .connect({
            baseUrl: this.config.baseUrl,
            token,
            vaultId: vault.vaultId,
            client: this.client,
          })
          .revokeSelf();
      }
      await this.options.secrets.delete(vault.tokenRef);
      await this.save(current => removeVault(current, vault.label));
      this.options.onChanged?.();
    });
  }

  async setBaseUrl(baseUrl: string): Promise<void> {
    const url = new URL(baseUrl.trim());
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error("Enter an HTTP or HTTPS server URL without credentials, a query or a fragment.");
    }
    const normalized = normalizeBaseUrl(baseUrl);
    if (normalized === this.config.baseUrl) return;
    await this.save(current => {
      // Recheck at the serialized mutation: enrollment may have entered since this was requested.
      if (current.vaults.length > 0 || this.supervisor.hasPendingEnrollments) {
        throw new Error("Remove the connected Vaults before pointing the app at another server.");
      }
      return { ...current, baseUrl: normalized };
    });
    this.factory = this.makeFactory(normalized);
    this.options.onChanged?.();
  }

  async syncNow(label?: string): Promise<SyncNowOutcome[]> {
    const outcomes = await this.supervisor.syncNow(label);
    const failed = outcomes.filter((outcome) => outcome.error);
    this.options.onChanged?.();
    if (failed.length > 0) {
      throw new Error(failed.map((outcome) => `${outcome.label}: ${outcome.error}`).join("; "));
    }
    return outcomes;
  }

  /** Start one pulse loop per Vault — this is what keeps the Vault warm. */
  async start(): Promise<void> {
    if (this.running) return;
    this.supervisor.start();
    this.running = true;
    this.options.onChanged?.();
  }

  async stop(): Promise<void> {
    this.running = false;
    await this.supervisor.stop();
    this.options.onChanged?.();
  }

  async status(): Promise<VaultSummary[]> {
    const statuses = await this.supervisor.status();
    return statuses.map((status) => ({
      ...status,
      localPath: findVault(this.config, status.label)?.localPath ?? status.path,
    }));
  }

  folderFor(label: string): string | null {
    return findVault(this.config, label)?.localPath ?? null;
  }

  /** Membership is in config; checking it must not read a Vault's state file. */
  hasVault(label: string, vaultId: string, localPath: string): boolean {
    const vault = findVault(this.config, label);
    return vault?.vaultId === vaultId && vault.localPath === localPath;
  }

  /**
   * Whether `folder` is a fit for a new Vault, decided *before* the Setup code is burned so the
   * dialog can warn the moment a folder is picked. Returns the message to show under the field,
   * or `null` when the folder is fine. The rules mirror what `enroll` would enforce anyway:
   *
   * - a folder already the Local Vault of a Vault *this* install has connected → refused here,
   *   since `assertClaimable` waves through a same-install claim (it only guards against another
   *   install) and would let the clash slip to enroll-time;
   * - anything else `assertClaimable` refuses (owned by another install, or not empty).
   */
  checkFolder(folder: string): string | null {
    const trimmed = folder.trim();
    if (!trimmed) return null;
    const resolved = path.resolve(trimmed);
    const clash = this.config.vaults.find((vault) => path.resolve(vault.localPath) === resolved);
    if (clash) return `This folder is already the Local Vault for "${clash.label}".`;
    try {
      assertClaimable(trimmed, { installId: this.config.installId });
    } catch (error) {
      if (error instanceof LocalVaultClaimError) return error.reason;
      throw error;
    }
    return null;
  }

  private makeFactory(baseUrl: string): VaultBackendFactory {
    return this.options.createFactory?.(baseUrl) ?? createMoat8V1Backend({ baseUrl });
  }

  private save(update: (current: InstallConfig) => InstallConfig): Promise<void> {
    this.saving = this.saving.catch(() => undefined).then(async () => {
      const config = update(this.config);
      await saveInstallConfig(this.options.configFile, config);
      this.config = config;
    });
    return this.saving;
  }

  /**
   * Populate the supervisor from the current config once at startup, claiming each folder on
   * the way. No loops are started here — the app calls `start()` separately to bring them up.
   */
  private async build(): Promise<void> {
    for (const vault of this.config.vaults) {
      const token = await this.options.secrets.get(vault.tokenRef);
      // A Vault whose token went missing is skipped rather than crashing startup.
      if (!token) continue;
      this.connectVault(vault, token);
    }
  }

  /**
   * Claim a Vault's folder and hand it to the supervisor. Before `start()` this just adds it;
   * once running, `connect()` brings its loop up on its own without disturbing the others.
   */
  private connectVault(vault: { vaultId: string; label: string; localPath: string }, token: string): void {
    // Re-asserted every time: a Local Vault is disposable, so a folder the user deleted is
    // simply re-claimed and re-synced.
    claimLocalVault(vault.localPath, {
      vaultId: vault.vaultId,
      installId: this.config.installId,
      clientKind: "desktop",
    });
    this.supervisor.connect({
      vault: { vaultId: vault.vaultId, label: vault.label, path: vault.localPath },
      backend: this.factory.connect({
        baseUrl: this.config.baseUrl,
        token,
        vaultId: vault.vaultId,
        client: this.client,
        // Transport-level events (`http:retry`) bypass the sync engine entirely, so the
        // backend needs this Vault's sink directly or they reach nobody.
        onEvent: (event) => this.options.onEvent?.(vault.label, event),
      }),
    });
  }
}
