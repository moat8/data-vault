import path from "node:path";
import { type CoreEvent, loadInstallConfig } from "@moat8/client-core";
import { type CliContext, type ResolvedVault, buildSupervisor, resolveVaults, supervisedVault } from "../context.js";
import { registerWriter, sameVault } from "../writers.js";
import { configFile, serverRefusalFile } from "../paths.js";
import type { RunOptions } from "../run-options.js";
import { DRAIN_DEADLINE_MS, UPDATED_EXIT_CODE } from "../service/plan.js";
import { drainWithDeadline } from "../update/apply.js";
import type { UpdateChecker } from "../update/check.js";
import type { NoUpdateInput } from "../update/decide.js";
import { systemUpdateHost } from "../update/host.js";
import { explainNoUpdate, parkReason, startSelfUpdate } from "../update/index.js";
import { type ServerRefusal, clearServerRefusal, saveServerRefusal } from "../update/state.js";

const RELOAD_INTERVAL_MS = 1000;

/**
 * `moat8 watch` — the always-on body.
 *
 * One pulse loop per Vault runs in the foreground until Ctrl-C. While it runs, the server
 * refreshes its Sources; when every Device stops, the Vault goes cold and the server stops
 * touching third-party APIs entirely.
 *
 * The Background service (`install`, `service/`) does nothing more than keep this command
 * running under launchd or systemd, which stop it with the same SIGTERM handled below.
 *
 * It is also the only command that updates itself, on its own hourly timer,
 * and only as a single executable at a path it can write; a command typed by hand never replaces
 * its own binary. Every loop asks the park gate each tick: below the Update Policy's floor with
 * self-update off, the Device keeps pulsing and stops syncing. Run as the Background service, when
 * an update is verified the Vaults must fully drain before the binary is swapped. This exits 11
 * so the service manager starts the new one. Typed by hand it only says what is on offer.
 *
 * **A server that refuses this version heals it rather than ending it**. The loops
 * stop on `426 client_too_old` — calling an API that has said no is the one thing they must not
 * keep doing — but `watch` stays up: under a service manager, ending here would be a crash loop
 * that never reaches its own update check. It checks at once instead; an update that lands exits
 * 11 like any other. One that cannot is said, with why, after every check, and kept for `status`;
 * and on the check's cadence the loops are started again to ask the server once more, so a floor
 * lowered by the operator is heard without a restart.
 */
export async function watchCommand(context: CliContext, options: RunOptions = {}): Promise<number> {
  const vaults = await resolveVaults(context);
  const { flavor, version } = context.build;
  const { command } = flavor;
  if (vaults.length === 0) {
    context.reporter.error(`no Vaults connected — run \`${command} enroll <setup-code>\` first`);
    return 1;
  }
  const host = options.updateHost ?? systemUpdateHost;

  let finish: (code: number) => void = () => undefined;
  const finished = new Promise<number>((resolve) => {
    finish = resolve;
  });

  // ---- the server's refusal ------------------------------------------------------------------

  /**
   * The server has refused this version and has not taken it back — set by the first `426`, cleared
   * by the first pulse it answers again. One for the Device, not one per Vault: every Vault of an
   * install talks to the same server with the same version, so the floor refuses them all alike.
   */
  let refused: Pick<ServerRefusal, "minimumVersion" | "at"> | null = null;
  let checker: UpdateChecker | null = null;
  const refusalFile = serverRefusalFile(flavor);
  // One writer, in order: the refusal, then each reason, then its removal — never interleaved.
  let refusalWrites = Promise.resolve();
  const writeRefusal = (write: () => Promise<void>): void => {
    refusalWrites = refusalWrites.then(write).catch(() => undefined);
  };

  const explain = async (attempt: NoUpdateInput["attempt"]): Promise<void> => {
    const episode = refused;
    if (episode === null) return;
    const reason = await explainNoUpdate(context, attempt);
    if (refused !== episode) return;
    context.reporter.warn(
      `${command}: not syncing — the server needs ` +
        (episode.minimumVersion === null ? "a newer version" : `${episode.minimumVersion} or newer`) +
        `, and this Device has not updated: ${reason}. Asking again in about an hour.`,
    );
    writeRefusal(() => saveServerRefusal(refusalFile, { version, ...episode, reason }));
  };

  // Every loop ending by itself ends `watch` too when the server no longer accepts this Device —
  // waiting for a Ctrl-C would hold the terminal open over a supervisor that will never do anything
  // again, the reason already printed by the event that caused it. A refused version
  // is the exception above: when a loop of this run ended on a `426`, the loops are asked again
  // later instead — and only then, so a Device that meets a `401` on the way back still ends.
  // Loops stopped by our own drain do not count, and neither do loops from before a restart: a
  // completed drain can be followed by an explicit restart — only the current run ends `watch`.
  let run = 0;
  const refusedVaults = new Set<string>();
  let draining = false;
  let ended = false;
  // Not `unref`ed, on purpose: while the server refuses, this timer is all that keeps the process
  // alive — the checker's timers are `unref`ed — and a service that drifted out would be restarted
  // straight into the same refusal.
  let askAgain: ReturnType<typeof setTimeout> | null = null;

  const observe = (label: string, event: CoreEvent): void => {
    if (event.type === "client:too-old") {
      refusedVaults.add(label);
      if (refused !== null) return;
      const episode = { minimumVersion: event.minimumVersion, at: Date.now() };
      refused = episode;
      writeRefusal(() => saveServerRefusal(refusalFile, { version, ...episode, reason: null }));
      if (checker === null) {
        void explain({ kind: "cannot-update" });
      } else {
        context.reporter.line(`${command}: checking for an update now`);
        checker.checkNow();
      }
      return;
    }
    if (event.type === "device:unenrolled" || event.type === "pulse:sent" || event.type === "pulse:degraded" || event.type === "sync:done") {
      refusedVaults.delete(label);
    }
    // Anything the server answered is the refusal taken back — the operator lowered the floor.
    if (refused !== null && (event.type === "pulse:sent" || event.type === "pulse:degraded" || event.type === "sync:done")) {
      refused = null;
      if (askAgain) clearTimeout(askAgain);
      askAgain = null;
      context.reporter.line(`${command}: the server accepts ${version} again — syncing`);
      writeRefusal(() => clearServerRefusal(refusalFile));
    }
  };

  const releases = new Map<string, () => Promise<void>>();
  const active = new Map(vaults.map(vault => [vault.label, vault]));
  let membership = 0;
  let reloading: Promise<void> = Promise.resolve();
  let reloadTimer: ReturnType<typeof setInterval> | null = null;
  let writerDrain = Promise.resolve();
  let removeSignals: (() => void) | undefined;
  try {
    for (const vault of vaults) releases.set(vault.label, await registerWriter(context, vault.localPath, vault.ephemeral ? undefined : vault));
    const supervisor = buildSupervisor(context, vaults, { parked: () => parkReason(context), observe, live: true });
    const report = (label: string, event: CoreEvent): void => {
      context.reporter.event(label, event);
      observe(label, event);
    };
    const unchanged = (a: ResolvedVault, b: ResolvedVault): boolean => sameVault(a, b) && a.token === b.token;
    const reconcile = async (): Promise<void> => {
      if (draining || ended || vaults.some(vault => vault.ephemeral)) return;
      const config = await loadInstallConfig(configFile(flavor), { strictVaults: true });
      if (!config || config.installId !== context.config.installId || config.baseUrl !== context.config.baseUrl ||
          config.clientName !== context.config.clientName) return;
      const next = await resolveVaults(context, config);
      // A partial list (including unresolved tokens or duplicate bindings) is never a removal signal.
      if (next.length !== config.vaults.length ||
          new Set(next.map(v => v.label.toLowerCase())).size !== next.length ||
          new Set(next.map(v => path.resolve(v.localPath))).size !== next.length) return;
      if (next.length === active.size && next.every(v => {
        const previous = active.get(v.label);
        return previous && unchanged(previous, v);
      })) return;
      if (draining || ended) return;
      membership += 1; // Invalidate settled()'s old snapshot before the first awaited disconnect.
      for (const [label, previous] of active) {
        if (next.some(v => unchanged(previous, v))) continue;
        await supervisor.disconnect(label);
        await releases.get(label)?.();
        releases.delete(label);
        active.delete(label);
        refusedVaults.delete(label);
      }
      for (const vault of next) {
        if (draining || ended) break;
        if (active.has(vault.label)) continue;
        const release = await registerWriter(context, vault.localPath, vault);
        try {
          if (draining || ended) { await release(); break; }
          supervisor.connect(supervisedVault(context, vault, report));
          releases.set(vault.label, release);
          active.set(vault.label, vault);
        } catch (error) {
          await release();
          throw error;
        }
      }
    };
    const reload = (): Promise<void> => {
      reloading = reloading.then(reconcile).catch(error => {
        context.reporter.warn(`could not reload Vaults: ${error instanceof Error ? error.message : String(error)}`);
      });
      return reloading;
    };
    const startReload = (): void => {
      reloadTimer ??= setInterval(() => { void reload().then(endWhenSettled); }, RELOAD_INTERVAL_MS);
    };
    const stopReload = (): void => {
      if (reloadTimer) clearInterval(reloadTimer);
      reloadTimer = null;
    };

    const stopSupervisor = (): Promise<void> => {
      const stopped = supervisor.stop();
      writerDrain = Promise.all([writerDrain, reloading, stopped]).then(() => undefined);
      return writerDrain;
    };

    /** Start the sync loops again, to put this version before the server once more. */
    const askServerAgain = async (): Promise<void> => {
      // A loop that ended by itself is still held by the supervisor; `stop()` lets it go.
      await stopSupervisor();
      if (draining || ended) return;
      // Only the restarted loops belong to the new run; reload can observe the preceding drain.
      run += 1;
      refusedVaults.clear();
      supervisor.start();
      endWhenSettled();
    };
    let observedSnapshot = "";
    const endWhenSettled = (): void => {
      const key = `${run}:${membership}`;
      if (key === observedSnapshot) return;
      observedSnapshot = key;
      const current = run;
      const snapshot = membership;
      if (active.size === 0) return;
      void supervisor.settled().then(async () => {
        if (draining || ended || run !== current || snapshot !== membership) return;
        // remove publishes before revoking; hear it even when the server's 401 wins the timer race.
        await reload();
        if (draining || ended || run !== current || snapshot !== membership || active.size === 0) return;
        if (![...active.keys()].some(label => refusedVaults.has(label))) {
          finish(0);
          return;
        }
        askAgain ??= setTimeout(() => {
          askAgain = null;
          if (!draining && !ended) void askServerAgain();
        }, host.refusalRetryDelayMs());
      });
    };

    let stopping = false;
    const stop = (): void => {
      if (stopping) return;
      stopping = true;
      draining = true;
      stopReload();
      checker?.stop();
      void stopSupervisor().catch(() => undefined);
      context.reporter.line("stopping…");
      finish(0);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    removeSignals = () => { process.off("SIGINT", stop); process.off("SIGTERM", stop); };

    // Before the loops, so the checker is there to be asked when the very first pulse is refused.
    checker = await startSelfUpdate(context, {
      host,
      drain: async () => {
        draining = true;
        stopReload();
        await drainWithDeadline(
          stopSupervisor,
          () =>
            context.reporter.warn(
              `${command}: the Vaults did not stop within ${DRAIN_DEADLINE_MS / 1000}s — update postponed; waiting for the full drain`,
            ),
        );
      },
      resume: () => {
        void writerDrain.then(() => {
          if (stopping || ended) return;
          draining = false;
          run += 1;
          refusedVaults.clear();
          supervisor.start();
          startReload();
          endWhenSettled();
        });
      },
      applied: (next) => {
        // Exit rather than exec the new binary — universal in the field, and restarting us is what
        // the service manager is for. The drain already happened, inside the update.
        context.reporter.line(
          `updated to ${next} — exiting ${UPDATED_EXIT_CODE} so the service manager starts the new binary`,
        );
        finish(UPDATED_EXIT_CODE);
      },
      checked: (attempt) => {
        if (refused !== null) void explain(attempt);
      },
      serverMinimum: () => refused?.minimumVersion ?? null,
    });

    if (!stopping) {
      supervisor.start();
      startReload();
    }
    // What keeps the process alive. Every other timer here is `unref`ed, the Pulse's sleep and the
    // update checks alike — right for one-shot commands, which must never hang on one — so without
    // this Node exits with 0 the first time the loops sleep, and a service manager restarts it into
    // the same exit until its start limit gives up, never reaching the first update check.
    const keepAlive = setInterval(() => undefined, 2 ** 31 - 1);
    endWhenSettled();
    context.reporter.line(
      `watching ${vaults.length} Vault${vaults.length === 1 ? "" : "s"} — press Ctrl-C to stop`,
    );
    for (const vault of vaults) context.reporter.line(`  ${vault.label} → ${vault.localPath}`);

    const code = await finished;
    ended = true;
    draining = true;
    stopReload();
    if (askAgain) clearTimeout(askAgain);
    // Before the supervisor, so no check starts — and none swaps — while the loops are on their way out.
    checker?.stop();
    try {
      await stopSupervisor();
      await refusalWrites;
    } finally {
      clearInterval(keepAlive);
    }
    return code;
  } finally {
    if (reloadTimer) clearInterval(reloadTimer);
    try {
      await reloading;
      await writerDrain;
      await Promise.all([...releases.values()].map(release => release()));
    } finally { removeSignals?.(); }
  }
}
