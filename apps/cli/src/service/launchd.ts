import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Flavor } from "../flavor.js";
import type { ServiceHost } from "./host.js";
import type { RemovalStep, ServiceManager } from "./manager.js";
import { RESTART_SPACING_SECONDS, SERVICE_ENV, STOP_TIMEOUT_SECONDS, type ServicePlan } from "./plan.js";

/**
 * macOS: a **LaunchAgent**, labelled by the Flavor (`launchdLabel`), so a prod and a dev service live
 * side by side.
 *
 * A LaunchAgent, not a LaunchDaemon: it runs as the person, in their session, with access to their home — which
 * is where the Vaults are. The honest consequence is that it starts at *login*, not at boot, and
 * `install` says so out loud rather than letting someone assume otherwise.
 */

/** Pure: the plist's text, so it can be asserted without touching launchd. */
export function renderLaunchdPlist(flavor: Flavor, plan: ServicePlan): string {
  const args = plan.exec.map((value) => `      <string>${escapeXml(value)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${escapeXml(flavor.launchdLabel)}</string>
    <key>ProgramArguments</key>
    <array>
${args}
    </array>
    <key>EnvironmentVariables</key>
    <dict>
      <key>MOAT8_CONFIG_DIR</key>
      <string>${escapeXml(plan.configDir)}</string>
      <key>${SERVICE_ENV}</key>
      <string>1</string>
    </dict>
    <key>WorkingDirectory</key>
    <string>${escapeXml(plan.workingDir)}</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ThrottleInterval</key>
    <integer>${RESTART_SPACING_SECONDS}</integer>
    <!--
      ExitTimeOut: how long launchd waits after SIGTERM before SIGKILL. Its default, 20 s, is shorter
      than the 90 s drain, so a draining service could be killed mid-write.

      There is no launchd equivalent of systemd's StartLimitBurst: ThrottleInterval spaces restarts
      out but never gives up. So on macOS a binary that cannot start respawns every few seconds
      indefinitely, and nothing in this file can stop it; the self-update smoke test, which refuses
      a binary that cannot even print its version, is the only guard on this platform.
    -->
    <key>ExitTimeOut</key>
    <integer>${STOP_TIMEOUT_SECONDS}</integer>
    <key>ProcessType</key>
    <string>Background</string>
    <key>StandardOutPath</key>
    <string>${escapeXml(launchdLogPaths(plan).out)}</string>
    <key>StandardErrorPath</key>
    <string>${escapeXml(launchdLogPaths(plan).err)}</string>
  </dict>
</plist>
`;
}

/** Where launchd writes the service's stdout and stderr. It creates neither the files' directory nor rotates them. */
function launchdLogPaths(plan: ServicePlan): { out: string; err: string } {
  return { out: path.join(plan.logDir, "service.log"), err: path.join(plan.logDir, "service.err.log") };
}

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export class LaunchdManager implements ServiceManager {
  readonly kind = "launchd" as const;
  readonly unitPath: string;
  /** The person's GUI session — the domain a LaunchAgent lives in. */
  private readonly domain = `gui/${os.userInfo().uid}`;
  /** This Flavor's LaunchAgent within that domain, as `launchctl` addresses it. */
  private readonly target: string;

  constructor(
    private readonly flavor: Flavor,
    private readonly host: ServiceHost,
  ) {
    this.target = `${this.domain}/${flavor.launchdLabel}`;
    this.unitPath = path.join(os.homedir(), "Library", "LaunchAgents", `${flavor.launchdLabel}.plist`);
  }

  render(plan: ServicePlan): string {
    return renderLaunchdPlist(this.flavor, plan);
  }

  async install(plan: ServicePlan): Promise<string[]> {
    const text = this.render(plan);
    fs.mkdirSync(path.dirname(this.unitPath), { recursive: true });
    // launchd will not create this itself, and a plist naming an unwritable log path fails to load
    // with a message that points nowhere near the cause.
    fs.mkdirSync(plan.logDir, { recursive: true });
    fs.writeFileSync(this.unitPath, text, { mode: 0o644 });

    // Re-installing over a loaded LaunchAgent is the common case (a moved binary, a repaired unit),
    // and bootstrap refuses while the old one is loaded. Taking it down first makes `install`
    // repeatable; its failure when nothing is loaded is expected and ignored.
    const booted = await this.host.exec("launchctl", ["bootout", this.target]);
    if (booted.code === 0) await this.untilUnloaded();

    const bootstrapped = await this.host.exec("launchctl", ["bootstrap", this.domain, this.unitPath]);
    if (bootstrapped.code !== 0) {
      // The legacy verb still works in a few sessions `bootstrap` refuses (an SSH login, say), and its
      // `-w` clears a Disabled override that would otherwise keep the LaunchAgent from loading.
      const loaded = await this.host.exec("launchctl", ["load", "-w", this.unitPath]);
      if (loaded.code !== 0) {
        const detail = bootstrapped.stderr.trim() || loaded.stderr.trim() || `exit ${bootstrapped.code}`;
        throw new Error(`launchctl could not load ${this.unitPath}: ${detail}`);
      }
    }

    return [
      "on macOS the service starts at login rather than at boot — with automatic login they amount to the same thing",
      `check it with: launchctl print ${this.target}`,
      `logs: ${launchdLogPaths(plan).out}`,
    ];
  }

  async uninstall(options: { readonly dryRun: boolean }): Promise<RemovalStep[]> {
    if (!fs.existsSync(this.unitPath)) return [];
    const unload = `unload the LaunchAgent (${this.flavor.launchdLabel})`;
    const remove = `remove ${this.unitPath}`;
    if (options.dryRun) return [{ what: unload, done: false }, { what: remove, done: false }];

    let unloaded = (await this.host.exec("launchctl", ["bootout", this.target])).code === 0;
    if (!unloaded) {
      // The legacy verb covers a session `bootout` refuses — without `-w`, which would record a
      // Disabled override that outlives this uninstall. Not loaded at all is as unloaded as it gets.
      unloaded =
        (await this.host.exec("launchctl", ["unload", this.unitPath])).code === 0 || !(await this.loaded());
    }
    // A LaunchAgent that would not unload keeps its file: removed, it would run on with no plist to
    // address it by, and the next `uninstall` would report nothing installed.
    if (!unloaded) return [{ what: unload, done: false }, { what: remove, done: false }];
    fs.rmSync(this.unitPath, { force: true });
    return [
      { what: unload, done: true },
      { what: remove, done: !fs.existsSync(this.unitPath) },
    ];
  }

  private async loaded(): Promise<boolean> {
    return (await this.host.exec("launchctl", ["print", this.target])).code === 0;
  }

  /**
   * Wait for a booted-out LaunchAgent to be gone. launchd does not document `bootout` as waiting for
   * the process to exit, and the one it stops may be draining a sync for up to the drain deadline;
   * bootstrapping the new one while the old is still registered is the reported cause of launchd's
   * "Bootstrap failed: 5". Bounded by the stop timeout — past it launchd has SIGKILLed the old process
   * anyway. Unverified on a real Mac by design (no test or agent drives launchd); the first real
   * re-install is its test.
   */
  private async untilUnloaded(): Promise<void> {
    for (let waited = 0; waited < STOP_TIMEOUT_SECONDS && (await this.loaded()); waited += 1) {
      await this.host.sleep(1000);
    }
  }
}
