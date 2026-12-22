import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import {
  type ClientInfo,
  type ConnectedVault,
  type InstallConfig,
  type SecretStore,
  type VaultBackendFactory,
  SyncSupervisor,
  claimLocalVault,
  createInstallConfig,
  createMoat8V1Backend,
  loadInstallConfig,
  normalizeBaseUrl,
  saveInstallConfig,
} from "@moat8/client-core";
import type { ParsedArgs } from "./args.js";
import { flagNumber, flagString } from "./args.js";
import type { BuildInfo } from "./flavor.js";
import type { Reporter } from "./output.js";
import { withInstallLock } from "./install-lock.js";
import { configFile, defaultVaultRoot, tokenFile } from "./paths.js";
import { createFileSecretStore, tokenRefFor } from "./secrets.js";

/**
 * Everything a command needs, assembled once: which build this is, who this install is, where
 * its config lives, how to reach the backend, and which Vaults are connected.
 *
 * Note how little there is here. The CLI's whole job is to turn flags and files into the
 * arguments `client-core` already expects — there is no sync logic in this app
 * and there must never be.
 */

export interface CliContext {
  /** The Flavor's row and the version — the only source of the command name, paths and server. */
  build: BuildInfo;
  config: InstallConfig;
  client: ClientInfo;
  baseUrl: string;
  factory: VaultBackendFactory;
  secrets: SecretStore;
  reporter: Reporter;
  args: ParsedArgs;
  save(config: InstallConfig): Promise<void>;
}

export interface ResolvedVault extends ConnectedVault {
  token: string;
  /** True for a Vault that came from `MOAT8_TOKEN` and is not stored in the config. */
  ephemeral: boolean;
}

export async function createContext(args: ParsedArgs, reporter: Reporter, build: BuildInfo): Promise<CliContext> {
  const { flavor } = build;
  const file = configFile(flavor);
  const existing = await loadInstallConfig(file);
  // The precedence is the same in every Flavor; only the last resort is the Flavor's. It is also
  // what an empty value normalises to, so a blank `MOAT8_BASE_URL` can never send a dev build to prod.
  const resolveBaseUrl = (existing: InstallConfig | null): string => normalizeBaseUrl(
    flagString(args.flags, "base-url") ??
      process.env["MOAT8_BASE_URL"] ??
      existing?.baseUrl ??
      flavor.baseUrl,
    flavor.baseUrl,
  );

  const config = existing && existing.baseUrl === resolveBaseUrl(existing)
    ? existing
    : await withInstallLock(flavor, async () => {
        const current = await loadInstallConfig(file);
        const baseUrl = resolveBaseUrl(current);
        const next = current ? { ...current, baseUrl } : createInstallConfig({
          clientName: `${os.hostname()} · CLI`.slice(0, 80),
          baseUrl,
        });
        if (!current || current.baseUrl !== baseUrl) await saveInstallConfig(file, next);
        return next;
      });
  const baseUrl = config.baseUrl;

  const context: CliContext = {
    build,
    config,
    baseUrl,
    client: {
      id: config.installId,
      name: config.clientName,
      version: build.version,
      platform: process.platform,
      kind: "cli",
    },
    factory: createMoat8V1Backend({ baseUrl }),
    secrets: createFileSecretStore(tokenFile(flavor)),
    reporter,
    args,
    save: async (next: InstallConfig): Promise<void> => {
      await saveInstallConfig(file, next);
      context.config = next;
    },
  };
  return context;
}

/** Called under the install lock, before a command uses or changes membership. */
export async function refreshInstallConfig(context: CliContext): Promise<void> {
  const current = await loadInstallConfig(configFile(context.build.flavor), { strictVaults: true });
  if (!current || current.installId !== context.client.id || current.baseUrl !== context.baseUrl ||
      current.clientName !== context.client.name) throw new Error("CLI install changed — retry with the current config");
  context.config = current;
}

/**
 * The Vaults this invocation should act on: the connected ones from the config, or — when
 * `MOAT8_TOKEN` is set — pre-issued Device tokens straight from the environment.
 *
 * `MOAT8_TOKEN` is the only place a raw token enters the client: it exists for
 * headless and CI use, where there is nobody to type a Setup code. Those Vaults are never
 * written to the config; the environment stays the source of truth for them.
 */
export async function resolveVaults(context: CliContext, config = context.config): Promise<ResolvedVault[]> {
  const fromEnv = (process.env["MOAT8_TOKEN"] ?? "")
    .split(",")
    .map((token) => token.trim())
    .filter(Boolean);

  if (fromEnv.length > 0) {
    const root = path.resolve(flagString(context.args.flags, "dir") ?? defaultVaultRoot(context.build.flavor));
    return fromEnv.map((token) => {
      const label = `vault-${crypto.createHash("sha256").update(token).digest("hex").slice(0, 8)}`;
      return {
        // The deployed API resolves "current" to whichever Vault the token belongs to, so
        // a raw token needs no vault id from the user.
        vaultId: "current",
        label,
        localPath: path.join(root, label),
        tokenRef: tokenRefFor("current", label),
        token,
        ephemeral: true,
      };
    });
  }

  const resolved: ResolvedVault[] = [];
  for (const vault of config.vaults) {
    const token = await context.secrets.get(vault.tokenRef);
    if (!token) {
      const { command } = context.build.flavor;
      context.reporter.warn(
        `${command}: no stored token for "${vault.label}" — remove it with \`${command} remove ${vault.label}\` and enroll again`,
      );
      continue;
    }
    resolved.push({ ...vault, token, ephemeral: false });
  }
  return resolved;
}

/**
 * Build a supervisor over the given Vaults, claiming each folder on the way in.
 *
 * The claim is re-asserted on every run, not just at enrollment: a Local Vault is
 * disposable, so a user who deleted the folder should get it back on the next sync rather
 * than an error. The claim is idempotent for the install that already owns it,
 * and still refuses somebody else's folder.
 */
export function buildSupervisor(
  context: CliContext,
  vaults: readonly ResolvedVault[],
  options: {
    /** Every event, after it is reported — how `watch` learns the server has refused this version. */
    observe?: (label: string, event: Parameters<Reporter["event"]>[1]) => void;
    /** The park gate every Vault's loop asks each tick — `watch` only (`update/index.ts`). */
    parked?: () => Promise<string | null>;
    live?: boolean;
  } = {},
): SyncSupervisor {
  const showLabels = options.live || vaults.length > 1;
  const report = (label: string, event: Parameters<Reporter["event"]>[1]): void => {
    context.reporter.event(showLabels ? label : null, event);
    options.observe?.(label, event);
  };
  const supervisor = new SyncSupervisor({
    onEvent: report,
    sync: {
      ...(flagNumber(context.args.flags, "concurrency") === undefined
        ? {}
        : { concurrency: flagNumber(context.args.flags, "concurrency") }),
    },
    ...(flagNumber(context.args.flags, "interval") === undefined
      ? {}
      : { fallbackIntervalSeconds: flagNumber(context.args.flags, "interval") }),
    ...(options.parked === undefined ? {} : { parked: options.parked }),
  });

  for (const vault of vaults) supervisor.add(supervisedVault(context, vault, report));
  return supervisor;
}

/** The same claim, backend and event wiring for initial and live connections. */
export function supervisedVault(
  context: CliContext,
  vault: ResolvedVault,
  report: (label: string, event: Parameters<Reporter["event"]>[1]) => void,
): Parameters<SyncSupervisor["connect"]>[0] {
  claimLocalVault(vault.localPath, {
    vaultId: vault.vaultId,
    installId: context.client.id,
    clientKind: "cli",
  });
  return {
    vault: { vaultId: vault.vaultId, label: vault.label, path: vault.localPath },
    backend: context.factory.connect({
      baseUrl: context.baseUrl,
      token: vault.token,
      vaultId: vault.vaultId,
      client: context.client,
      onEvent: (event) => report(vault.label, event),
    }),
  };
}


/** One-shot commands retain process and writer ownership until the supervisor has really drained. */
export async function withSupervisorSignals(supervisor: SyncSupervisor, command: () => Promise<number>): Promise<number> {
  let signalCode = 0;
  const stop = (signal: NodeJS.Signals): void => {
    signalCode ||= signal === "SIGINT" ? 130 : 143;
    void supervisor.stop().catch(() => undefined);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const keepAlive = setInterval(() => undefined, 2 ** 31 - 1);
  try {
    const code = await command();
    return signalCode || code;
  } finally {
    try { await supervisor.stop(); }
    finally {
      clearInterval(keepAlive);
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  }
}
