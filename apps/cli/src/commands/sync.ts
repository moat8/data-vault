import { flagString } from "../args.js";
import { type CliContext, buildSupervisor, resolveVaults, supervisedVault, withSupervisorSignals } from "../context.js";
import { updateAdvice } from "../output.js";
import { serverRefusalFile } from "../paths.js";
import { clearServerRefusal } from "../update/state.js";
import { registerWriter } from "../writers.js";

/**
 * `moat8 sync` — one pass, now. Repair included: what the Delivery Buffer did not have is reported
 * to the server, which decides what it costs to produce, so "sync" means "the folder is correct
 * when this returns", not "one HTTP round trip happened".
 *
 * There is no `--full`. It asked the server to re-enumerate every Source, and the granularity of a
 * read is not the client's to choose — the new server has no such request, and asking
 * for one was the mechanism behind the Gmail 429 storm.
 */
export async function syncCommand(context: CliContext): Promise<number> {
  const vaults = await resolveVaults(context);
  if (vaults.length === 0) {
    context.reporter.error(`no Vaults connected — run \`${context.build.flavor.command} enroll <setup-code>\` first`);
    return 1;
  }

  const selector = flagString(context.args.flags, "vault");
  const targets = selector ? vaults.filter(vault => vault.label.toLowerCase() === selector.toLowerCase()) : vaults;
  if (targets.length === 0) {
    context.reporter.error(`no connected Vault called "${selector}" — see \`${context.build.flavor.command} list\``);
    return 1;
  }

  const supervisor = buildSupervisor(context, [], { live: targets.length > 1 });
  return withSupervisorSignals(supervisor, async () => {
    const releases: Array<() => Promise<void>> = [];
    try {
      for (const vault of targets) releases.push(await registerWriter(context, vault.localPath, vault.ephemeral ? undefined : vault));
      supervisor.assertAccepting();
      for (const vault of targets) supervisor.add(supervisedVault(context, vault, (label, event) => context.reporter.event(targets.length > 1 ? label : null, event)));
      const outcomes = await supervisor.syncNow();

      let failures = 0;
      for (const outcome of outcomes) {
        if (outcome.skipped) {
          failures += 1;
          context.reporter.line(`${outcome.label}: ${outcome.skipReason === "stopping" ? "Vault is stopping"
            : outcome.skipReason === "parked" ? "updates are parked" : "another update is already running"} — skipped`);
          continue;
        }
        if (outcome.aborted) {
          failures += 1;
          context.reporter.line(`${outcome.label}: update cancelled`);
          continue;
        }
        if (outcome.error) {
          failures += 1;
          context.reporter.error(`${outcome.label}: ${outcome.error}`);
        }
      }
      // Once, however many Vaults it refused: the floor is the server's, and one install line fixes all.
      if (outcomes.some((outcome) => outcome.refusal === "client-too-old")) {
        context.reporter.warn(updateAdvice(context.build.flavor));
      } else if (outcomes.some((outcome) => !outcome.error && !outcome.skipped && !outcome.aborted)) {
        // The server just served this version, so a refusal `watch` remembered is no longer true —
        // `status` must not go on saying so after the service stopped holding the record.
        await clearServerRefusal(serverRefusalFile(context.build.flavor)).catch(() => undefined);
      }

      return failures > 0 ? 1 : 0;
    } finally {
      await Promise.all(releases.map(release => release()));
    }
  });
}
