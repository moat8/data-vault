import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Flavor } from "../flavor.js";
import type { CommandResult, ServiceHost } from "./host.js";
import type { RemovalStep, ServiceManager } from "./manager.js";
import { RESTART_SPACING_SECONDS, SERVICE_ENV, STOP_TIMEOUT_SECONDS, type ServicePlan, UPDATED_EXIT_CODE } from "./plan.js";

/**
 * Linux: a **systemd user unit**, named by the Flavor (`systemdUnit`), so a prod and a dev service
 * live side by side.
 *
 * A user unit, not a system one, so installing needs no root and the service runs as the person
 * whose Vaults these are — the config dir and the Vault folders are theirs, and a system unit would
 * have to be told, carefully and repeatedly, whose home to use.
 */

/**
 * **The start limit, which the defaults could never enforce.** systemd's defaults are a burst of 5
 * within 10 s; restarts spaced `RESTART_SPACING_SECONDS` apart never fill a 10 s window, so the limit
 * could never trigger and a broken binary respawned every ten seconds for ever. A Device that cannot
 * start never reaches its update check, so a bad Release would be unrecoverable without a human.
 *
 * 5 starts in 10 minutes: a crash loop fills that in under a minute and ends in a failed unit, while
 * a service that restarts once a fortnight — or once per self-update — never comes near it.
 */
const START_LIMIT_INTERVAL_SECONDS = 600;
const START_LIMIT_BURST = 5;

/**
 * Pure: the unit file's text. Kept apart from everything that touches the system so it can be
 * asserted in a test on any platform — systemd cannot be exercised on a developer's Mac.
 */
export function renderSystemdUnit(flavor: Flavor, plan: ServicePlan): string {
  return `${[
    "[Unit]",
    `Description=Moat8 Data Vault (${flavor.command}) — keep connected Vaults synced`,
    // No After=network-online.target: that is a *system* target, and ordering a user unit against it
    // does not do what it looks like. Restart=always covers a start that lands before the network.
    //
    // The start limit lives in [Unit]; the [Service] spellings are the deprecated ones and only earn
    // a warning in the journal.
    `StartLimitIntervalSec=${START_LIMIT_INTERVAL_SECONDS}`,
    `StartLimitBurst=${START_LIMIT_BURST}`,
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${plan.exec.map(execWord).join(" ")}`,
    `WorkingDirectory=${specifierSafe(plan.workingDir)}`,
    `Environment=${quoted(specifierSafe(`MOAT8_CONFIG_DIR=${plan.configDir}`))}`,
    // Marks this process as the Background service — the only `watch` that applies updates.
    `Environment=${SERVICE_ENV}=1`,
    "Restart=always",
    `RestartSec=${RESTART_SPACING_SECONDS}`,
    // Exit 11 is "I replaced my own binary, start me again" (following cloudflared's convention).
    // Naming it a success keeps a routine self-update out of the journal as a fault, so what an
    // operator finds there stays the thing that actually went wrong.
    `SuccessExitStatus=${UPDATED_EXIT_CODE}`,
    `TimeoutStopSec=${STOP_TIMEOUT_SECONDS}`,
    "",
    "[Install]",
    // default.target, not multi-user.target: this is a user unit, and it reaches boot only because
    // linger tells logind to start this user's manager without a login.
    "WantedBy=default.target",
  ].join("\n")}\n`;
}

/**
 * One word of `ExecStart=`, which systemd splits on whitespace and then expands twice: `%` starts a
 * specifier and `$` a variable. A path is never meant as either, so both are doubled, and the word
 * is double-quoted with C-style escapes so a space cannot split it.
 */
function execWord(value: string): string {
  return quoted(specifierSafe(value).replace(/\$/g, "$$$$"));
}

/** `Environment=` and `WorkingDirectory=` expand specifiers but not variables. */
function specifierSafe(value: string): string {
  if (/[\n\r\0]/.test(value)) {
    // A unit file is line-based and has no escape that survives in every directive; a path like this
    // would be read as a different path, or as a second directive.
    throw new Error(`cannot write ${JSON.stringify(value)} into a systemd unit: it contains a line break`);
  }
  return value.replace(/%/g, "%%");
}

function quoted(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** `$XDG_CONFIG_HOME/systemd/user`, where a user's own units live; `~/.config` when that is unset. */
function userUnitDir(): string {
  const xdg = process.env["XDG_CONFIG_HOME"];
  const base = xdg && xdg.trim() !== "" ? xdg : path.join(os.homedir(), ".config");
  return path.join(base, "systemd", "user");
}

export class SystemdManager implements ServiceManager {
  readonly kind = "systemd" as const;
  readonly unitPath: string;
  private readonly unit: string;

  constructor(
    private readonly flavor: Flavor,
    private readonly host: ServiceHost,
  ) {
    this.unit = flavor.systemdUnit;
    this.unitPath = path.join(userUnitDir(), this.unit);
  }

  render(plan: ServicePlan): string {
    return renderSystemdUnit(this.flavor, plan);
  }

  async install(plan: ServicePlan): Promise<string[]> {
    const text = this.render(plan);
    fs.mkdirSync(path.dirname(this.unitPath), { recursive: true });
    fs.writeFileSync(this.unitPath, text, { mode: 0o644 });

    // Linger goes first, before any `systemctl --user`. On a server with an account nobody logs into
    // there is no user manager running yet — enabling linger is what starts it, so every call below
    // would fail on exactly the machine this feature is for.
    const notes = await this.ensureLinger();

    await this.systemctl(["daemon-reload"]);
    // A unit that tripped its start limit stays failed and refuses to start until this; running
    // `install` again after fixing whatever crashed is the repair a person reaches for.
    await this.systemctl(["reset-failed", this.unit]);
    await this.required(["enable", this.unit]);
    // A restart, not `enable --now`: over a service that is already running, `--now` leaves the old
    // process — the old binary, the old unit — in place.
    await this.required(["restart", this.unit]);

    notes.push(`check it with: systemctl --user status ${this.unit}`);
    notes.push(`logs: journalctl --user -u ${this.unit} -f`);
    return notes;
  }

  async uninstall(options: { readonly dryRun: boolean }): Promise<RemovalStep[]> {
    if (!fs.existsSync(this.unitPath)) return [];
    const disable = `stop and disable the user service (${this.unit})`;
    const remove = `remove ${this.unitPath}`;
    if (options.dryRun) return [{ what: disable, done: false }, { what: remove, done: false }];

    const disabled = await this.systemctl(["disable", "--now", this.unit]);
    // A service that would not stop keeps its file: removed, it would run on with no unit to
    // address it by, and the next `uninstall` would report nothing installed.
    if (disabled.code !== 0) return [{ what: disable, done: false }, { what: remove, done: false }];
    fs.rmSync(this.unitPath, { force: true });
    await this.systemctl(["daemon-reload"]);
    // Linger is deliberately left alone: it belongs to the user account, not to this service, and
    // other user units may rely on it.
    return [
      { what: disable, done: true },
      { what: remove, done: !fs.existsSync(this.unitPath) },
    ];
  }

  /**
   * Without linger, a user manager is torn down when the last session ends — so on a server nobody
   * stays logged into, the service stops at logout and never comes back at boot. Some systems let a
   * person enable it for themselves; where policy says otherwise, the command is printed rather than
   * the failure swallowed.
   */
  private async ensureLinger(): Promise<string[]> {
    const user = os.userInfo().username;
    const shown = await this.host.exec("loginctl", ["show-user", user, "--property=Linger"]);
    if (shown.stdout.includes("Linger=yes")) return [];

    const enabled = await this.host.exec("loginctl", ["enable-linger", user]);
    if (enabled.code === 0) return ["enabled linger, so the service starts at boot without a login"];
    return [
      "linger is OFF, so the service stops when your last session ends and does NOT start at boot",
      `  fix it with:  sudo loginctl enable-linger ${user}`,
    ];
  }

  private async systemctl(args: readonly string[]): Promise<CommandResult> {
    return await this.host.exec("systemctl", ["--user", ...args]);
  }

  private async required(args: readonly string[]): Promise<void> {
    const result = await this.systemctl(args);
    if (result.code === 0) return;
    const detail = (result.stderr.trim() || result.stdout.trim()).split("\n")[0] || `exit ${result.code}`;
    throw new Error(`systemctl --user ${args.join(" ")} failed: ${detail}${busHint(result)}`);
  }
}

/**
 * `systemctl --user` talks to a per-user bus, and the error when there is none is about a socket
 * rather than the cause. Anyone hitting it is running as a user with no session — say what fixes it.
 */
function busHint(result: CommandResult): string {
  const text = `${result.stderr} ${result.stdout}`;
  if (!/Failed to connect to bus|DBUS_SESSION_BUS_ADDRESS|XDG_RUNTIME_DIR/i.test(text)) return "";
  const user = os.userInfo().username;
  return `\n  this user has no systemd session. Enable linger first (sudo loginctl enable-linger ${user}), then run it again with XDG_RUNTIME_DIR=/run/user/$(id -u) set.`;
}
