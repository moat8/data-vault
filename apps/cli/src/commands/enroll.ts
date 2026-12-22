import path from "node:path";
import { SyncSupervisor, addVault, sanitizeLabel, uniqueLabel } from "@moat8/client-core";
import { flagString } from "../args.js";
import { type CliContext, refreshInstallConfig, withSupervisorSignals } from "../context.js";
import { withInstallLock } from "../install-lock.js";
import { defaultVaultRoot } from "../paths.js";
import { registerWriter } from "../writers.js";

/**
 * `moat8 enroll <setup-code>` — the whole first-run experience.
 *
 * Redeem the code, keep the show-once Device token, claim a folder, and save membership. The
 * ordering matters: core refuses an unusable folder *before* redeeming, because a Setup
 * code is single-use and a folder mistake should not cost the user a trip back to the
 * dashboard.
 */
export async function enrollCommand(context: CliContext): Promise<number> {
  const { flavor } = context.build;
  const setupCode = context.args.positionals[0];
  if (!setupCode) {
    context.reporter.error(`usage: ${flavor.command} enroll <setup-code> [--dir <path>] [--label <name>]`);
    return 1;
  }

  const supervisor = new SyncSupervisor();
  return withSupervisorSignals(supervisor, async () => {
    let release: (() => Promise<void>) | undefined;
    try {
      const connection = await withInstallLock(flavor, async () => {
        await refreshInstallConfig(context);
        const root = path.resolve(flagString(context.args.flags, "dir") ?? defaultVaultRoot(flavor));
        const requestedLabel = flagString(context.args.flags, "label");
        const label = requestedLabel
          ? sanitizeLabel(requestedLabel)
          : uniqueLabel(context.config, "vault");
        const localPath = path.join(root, label);

        release = await registerWriter(context, localPath);
        return supervisor.enroll(context.factory, {
          setupCode, label, localPath, client: context.client, baseUrl: context.baseUrl,
        }, {
          secrets: context.secrets,
          current: () => context.config.vaults,
          save: vault => context.save(addVault(context.config, vault)),
        });
      });
      context.reporter.line(`Connected "${connection.label}" → ${connection.localPath}`);

      context.reporter.line("The Vault is connected. Files arrive while Moat8 runs.");
      context.reporter.line(`Keep it up to date in the background with: ${flavor.command} install`);
      context.reporter.line(`(or in this terminal with: ${flavor.command} watch)`);
      return 0;
    } finally {
      await release?.();
    }
  });
}
