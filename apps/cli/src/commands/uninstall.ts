import { flagBoolean } from "../args.js";
import type { CliContext } from "../context.js";
import type { RunOptions } from "../run-options.js";
import { serviceManager, systemServiceHost } from "../service/index.js";

/**
 * `uninstall [--dry-run]` — stop the Background service and remove what `install` wrote.
 *
 * It removes the *service* and nothing else: Vaults, tokens and config survive, because "stop syncing
 * in the background" and "disconnect this machine" are different intentions, and conflating them
 * loses data nobody asked to lose. `remove` disconnects a Vault and keeps all files. Uninstall removes only this
 * Flavor's service: a prod and a dev service on one machine are uninstalled one at a time.
 */
export async function uninstallCommand(context: CliContext, options: RunOptions = {}): Promise<number> {
  const host = options.serviceHost ?? systemServiceHost;
  const { flavor } = context.build;
  const { command } = flavor;
  const manager = serviceManager(flavor, host);
  if (!manager) {
    context.reporter.error(
      `${command} uninstall supports macOS (launchd) and Linux (systemd); this machine is ${host.platform}`,
    );
    return 1;
  }

  const dryRun = flagBoolean(context.args.flags, "dry-run");
  const steps = await manager.uninstall({ dryRun });

  if (steps.length === 0) {
    context.reporter.line(`no ${manager.kind} service installed (${manager.unitPath})`);
    return 0;
  }

  context.reporter.line(dryRun ? "would remove:" : "removed:");
  for (const step of steps) context.reporter.line(`  ${dryRun ? "-" : step.done ? "✓" : "!"} ${step.what}`);

  if (dryRun) {
    context.reporter.line("");
    context.reporter.line("nothing was changed — run without --dry-run to do it");
    return 0;
  }

  if (steps.some((step) => !step.done)) {
    context.reporter.warn("some steps did not complete — check the marks above");
    return 1;
  }

  context.reporter.line("");
  context.reporter.line("your Vaults, tokens and config were left alone");
  context.reporter.line(`  \`${command} watch\` still syncs in the foreground; \`${command} remove <label>\` disconnects a Vault`);
  return 0;
}
