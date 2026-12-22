import { isVaultLocked, loadState, readClaim } from "@moat8/client-core";
import { type CliContext, resolveVaults } from "../context.js";
import { describeUpdates } from "../update/index.js";

/**
 * `moat8 status` — what each Local Vault looks like on disk right now.
 *
 * Deliberately offline: it reads the state each Vault already wrote, so it works on a
 * plane and never makes a request just to answer "how am I doing". "syncing now" is
 * inferred from the Local Vault's lock, which is how a separate `moat8 watch` process
 * makes itself visible to this one.
 */
export async function statusCommand(context: CliContext): Promise<number> {
  const vaults = await resolveVaults(context);
  const { flavor, version } = context.build;
  context.reporter.line(`${flavor.command} ${version}   ·   server ${context.baseUrl}`);
  for (const line of await describeUpdates(context)) context.reporter.line(line);

  if (vaults.length === 0) {
    context.reporter.line(`no Vaults connected — run \`${flavor.command} enroll <setup-code>\``);
    return 0;
  }

  for (const vault of vaults) {
    const state = await loadState(vault.localPath);
    const claim = readClaim(vault.localPath);
    const busy = await isVaultLocked(vault.localPath);

    context.reporter.line("");
    context.reporter.line(`${vault.label}${vault.ephemeral ? "  (from MOAT8_TOKEN)" : ""}`);
    context.reporter.line(`  folder:    ${vault.localPath}`);
    context.reporter.line(`  activity:  ${busy ? "syncing now (another process holds the lock)" : "idle"}`);
    context.reporter.line(`  last sync: ${state.lastSyncAt ?? "never"}`);
    context.reporter.line(`  manifest:  ${state.manifestVersion ?? "unknown (server has no manifest version yet)"}`);
    context.reporter.line(`  files:     ${Object.keys(state.files).length} tracked`);
    if (state.missing.length > 0) {
      context.reporter.line(`  waiting:   ${state.missing.length} whose content the server did not have`);
    }
    if (!claim) {
      context.reporter.line("  claim:     missing — the folder was deleted; the next sync restores it");
    }
  }

  return 0;
}
