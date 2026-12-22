import type { BuildInfo } from "./flavor.js";

/** The help text, in the build's own name and with its Flavor's defaults. */
export function usage({ flavor, version }: BuildInfo): string {
  const command = flavor.command;
  return `Moat8 Data Vault ${version} — keep your Vaults on this machine

Usage: ${command} <command> [options]

Commands:
  enroll <setup-code>   Connect a Vault: save credentials and claim a folder
  sync                  Sync every connected Vault once (or one, with --vault)
  watch                 Keep syncing in the foreground until Ctrl-C
  status                Per-Vault: last sync, manifest version, file counts
  list                  Connected Vaults and their folders
  remove <label>        Disconnect a Vault; keep its folder and files
  install               Keep syncing in the background: register watch as a service
                        that starts at login (launchd) or boot (systemd)
  uninstall             Stop and remove that service; Vaults, tokens and config stay

Options:
  --dir <path>          Parent folder for Local Vaults (default ~/${flavor.vaultRootDirName})
  --label <name>        Name for the Vault being enrolled; also its folder name
  --vault <label>       Act on one Vault only (sync)
  --dry-run             Show what would change, and change nothing (install, uninstall)
  --concurrency <n>     Parallel downloads, 1-32 (default 12)
  --interval <seconds>  Sync interval used when the server has no pulse endpoint
  --base-url <url>      Moat8 server (default ${flavor.baseUrl})
  --quiet, -q           Summaries only, no per-file lines
  --version, -v         Print the version
  --help, -h            This text

Environment:
  MOAT8_TOKEN           Comma-separated pre-issued Device tokens, for headless and CI
                        use. Each syncs into its own subfolder of --dir and is never
                        written to the config.
  MOAT8_BASE_URL        Same as --base-url
  MOAT8_CONFIG_DIR      Where the config and tokens live (default ~/${flavor.configDirName})
  MOAT8_NO_SELF_UPDATE  Set to 1 to stop this install updating itself, whatever
                        config.json says ("updates": "auto" | "off", "pinnedVersion")

Getting started:
  ${command} enroll M8-4F2K-9QX7-K4TP --label personal
  ${command} watch
`;
}
