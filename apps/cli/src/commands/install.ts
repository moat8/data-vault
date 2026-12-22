import { flagBoolean } from "../args.js";
import { type CliContext, resolveVaults } from "../context.js";
import type { RunOptions } from "../run-options.js";
import { buildServicePlan, serviceManager, systemServiceHost, volatileRuntimeWarning } from "../service/index.js";

/**
 * `install [--dry-run]` — register the Background service, so the Device keeps its Local Vaults
 * current with no terminal open.
 *
 * The service's body is `watch`, unchanged; this command only teaches the operating system to keep
 * that running and to bring it back at login or boot. Everything it writes is the person's own — a
 * LaunchAgent or a systemd *user* unit — so nothing here needs root. It installs no binary: that is
 * the Installer's job, and this command only points the service at the binary already running it.
 */
export async function installCommand(context: CliContext, options: RunOptions = {}): Promise<number> {
  const host = options.serviceHost ?? systemServiceHost;
  const { flavor } = context.build;
  const { command } = flavor;
  const manager = serviceManager(flavor, host);
  if (!manager) {
    context.reporter.error(
      `${command} install supports macOS (launchd) and Linux (systemd); this machine is ${host.platform}`,
    );
    return 1;
  }

  const vaults = await resolveVaults(context);
  if (vaults.length === 0) {
    // Installing now would produce a service that exits every ten seconds for ever, which reads as
    // "the service is broken" rather than "nothing has been connected yet".
    context.reporter.error(`no Vaults connected — run \`${command} enroll <setup-code>\` first`);
    return 1;
  }
  if (vaults.some((vault) => vault.ephemeral)) {
    // The service would need the token in its unit's environment, and a unit file is world-readable:
    // the one deliberate raw-token entry point would become a secret lying in ~/Library or
    // ~/.config.
    context.reporter.error(
      "these Vaults come from MOAT8_TOKEN, and installing them would write that token into a service file",
    );
    context.reporter.warn(
      `  enroll the Vault instead (\`${command} enroll <setup-code>\`), or run \`${command} watch\` under your own supervisor with the token in its environment`,
    );
    return 1;
  }

  const plan = buildServicePlan(flavor, await host.invocation());
  const dryRun = flagBoolean(context.args.flags, "dry-run");

  context.reporter.line(`${dryRun ? "would install" : "installing"} the ${manager.kind} service`);
  context.reporter.line(`  runs:      ${plan.exec.join(" ")}`);
  context.reporter.line(`  state:     ${plan.configDir}`);
  context.reporter.line(`  unit:      ${manager.unitPath}`);
  for (const vault of vaults) context.reporter.line(`  vault:     ${vault.label} → ${vault.localPath}`);

  const volatile = volatileRuntimeWarning(plan);
  if (volatile) context.reporter.warn(volatile);

  if (dryRun) {
    context.reporter.line("");
    context.reporter.line(`would write ${manager.unitPath}:`);
    for (const line of manager.render(plan).trimEnd().split("\n")) context.reporter.line(`  ${line}`);
    context.reporter.line("");
    context.reporter.line("nothing was changed — run without --dry-run to do it");
    return 0;
  }

  const notes = await manager.install(plan);

  context.reporter.line("");
  context.reporter.line("installed and started");
  for (const note of notes) context.reporter.line(`  ${note}`);
  // The path is written into the unit, so the unit outlives any move of the binary.
  context.reporter.line(
    `  the service runs ${plan.exec[0]} — moving it orphans the service; run \`${command} install\` again from the new place`,
  );
  return 0;
}
