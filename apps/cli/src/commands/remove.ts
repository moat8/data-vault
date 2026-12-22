import { SyncSupervisor, addVault, findVault, loadInstallConfig, removeVault } from "@moat8/client-core";
import { configFile } from "../paths.js";
import { sameVault, waitForWriters, withWriterGate } from "../writers.js";
import { type CliContext, refreshInstallConfig, withSupervisorSignals } from "../context.js";
import { withInstallLock } from "../install-lock.js";

/**
 * `moat8 remove <label>` — disconnect a Vault from this install.
 *
 * Disconnect always leaves the folder and all files in place, including user edits.
 *
 * **The Device destroys its own credential on the way out**: forgetting a token
 * locally leaves a row that still works for anyone who read the file before we deleted it. It is
 * best effort by the port's contract — a server that cannot be reached must not be able to stop
 * somebody disconnecting — so the line afterwards still names the dashboard, which is the one
 * place that can revoke a Device this command never reached.
 */
export async function removeCommand(context: CliContext): Promise<number> {
  if ("purge" in context.args.flags) throw new Error("Folder purge is no longer supported. Disconnect keeps all files; retry without --purge.");
  const label = context.args.positionals[0];
  if (!label) {
    context.reporter.error(`usage: ${context.build.flavor.command} remove <label>`);
    return 1;
  }

  const supervisor = new SyncSupervisor();
  return withSupervisorSignals(supervisor, () => withInstallLock(context.build.flavor, async () => {
    await refreshInstallConfig(context);
    const vault = findVault(context.config, label);
    if (!vault) {
      context.reporter.error(`no connected Vault called "${label}" — see \`${context.build.flavor.command} list\``);
      return 1;
    }

    const token = await context.secrets.get(vault.tokenRef);
    const backend = context.factory.connect({ baseUrl: context.baseUrl, token: token ?? "", vaultId: vault.vaultId, client: context.client });
    supervisor.add({ vault: { label: vault.label, path: vault.localPath, vaultId: vault.vaultId }, backend });
    await supervisor.disconnect(vault.label, () => withWriterGate(context, vault.localPath, async () => {
      // Publish first, so watch can drain before the credential is revoked. New stale writers are refused.
      const current = await loadInstallConfig(configFile(context.build.flavor), { strictVaults: true });
      const connected = current && findVault(current, vault.label);
      if (!current || current.installId !== context.config.installId || current.baseUrl !== context.config.baseUrl ||
          !connected || !sameVault(connected, vault)) throw new Error("Vault membership changed — retry remove");
      await context.save(removeVault(current, vault.label));
      try {
        await waitForWriters(context, vault.localPath);
      } catch (error) {
        const latest = await loadInstallConfig(configFile(context.build.flavor), { strictVaults: true });
        if (latest?.installId === current.installId && latest.baseUrl === current.baseUrl && !findVault(latest, vault.label)) {
          await context.save(addVault(latest, vault));
        }
        throw new Error(`Cannot safely remove "${vault.label}"; no files were deleted: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (token) await backend.revokeSelf();
      context.reporter.line(`Removed "${vault.label}". Its folder and all files remain in ${vault.localPath}`);
      await context.secrets.delete(vault.tokenRef);
    }));

    context.reporter.line(
      "Its Device token was revoked. If this machine was offline, revoke the Device in the dashboard too.",
    );
    return 0;
  }));
}
