import { type CliContext, resolveVaults } from "../context.js";

/** `moat8 list` — the connected Vaults and where they live. */
export async function listCommand(context: CliContext): Promise<number> {
  const vaults = await resolveVaults(context);
  if (vaults.length === 0) {
    context.reporter.line(`no Vaults connected — run \`${context.build.flavor.command} enroll <setup-code>\``);
    return 0;
  }

  for (const vault of vaults) {
    context.reporter.line(`${vault.label}\t${vault.localPath}${vault.ephemeral ? "\t(MOAT8_TOKEN)" : ""}`);
  }
  return 0;
}
