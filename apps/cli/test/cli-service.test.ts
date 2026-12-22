import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { flavors } from "../flavors.cjs";
import type { BuildInfo } from "../src/flavor.js";
import { run } from "../src/index.js";
import type { CommandResult, ServiceHost } from "../src/service/index.js";
import { exists } from "./support/files.js";
import { captureOutput } from "./support/output.js";
import { type StubServer, startStubServer } from "./support/stub-server.js";

/**
 * `install` / `uninstall` end to end: `run(argv, build, { serviceHost })` against the stub server, in
 * a temporary home directory.
 *
 * The one thing replaced is the service manager itself. `launchctl`, `systemctl` and `loginctl` are
 * reached only through the `ServiceHost` seam, and here that seam records what would have been run
 * and answers for the service manager — a test that registered a real LaunchAgent would leave a
 * running service behind on the developer's machine. Everything else is real: the config, the
 * enrolled Vault, and the unit file written under the temporary home.
 */

const SETUP_CODE = "M8-4F2K-9QX7-K4TP";
const INSTALLED_AT = "/opt/moat8 tools/bin/moat8";
const devBuild: BuildInfo = { flavor: flavors.dev, version: "0.1.0-dev.42" };

const OVERRIDES = ["MOAT8_CONFIG_DIR", "MOAT8_BASE_URL", "MOAT8_DIR", "MOAT8_TOKEN", "XDG_CONFIG_HOME"] as const;

let server: StubServer;
let home: string;
let originalHome: string | undefined;
let saved: Partial<Record<(typeof OVERRIDES)[number], string>>;
let output: string[];
let restoreOutput: () => void;

beforeEach(async () => {
  server = await startStubServer({
    setupCodes: { [SETUP_CODE]: { vaultId: "vault_1", token: "moat8_device_secret" } },
  });
  home = await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-cli-service-"));
  originalHome = process.env["HOME"];
  process.env["HOME"] = home;
  saved = {};
  for (const name of OVERRIDES) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  ({ output, restore: restoreOutput } = captureOutput());
});

afterEach(async () => {
  restoreOutput();
  if (originalHome === undefined) delete process.env["HOME"];
  else process.env["HOME"] = originalHome;
  for (const name of OVERRIDES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  await server.close();
  await fsp.rm(home, { recursive: true, force: true });
});

const text = (): string => output.join("");

interface FakeHost extends ServiceHost {
  /** Every service-manager command, as one string per call. */
  calls: string[];
  /** Every wait, in milliseconds. */
  sleeps: number[];
}

/** What `launchctl print` answers for a service launchd does not have loaded. */
const NOT_LOADED: Partial<CommandResult> = { code: 113, stderr: "Could not find service" };

/**
 * The service manager, faked: records every command and answers each with `answer` — exit 0, except
 * that `launchctl print` finds nothing loaded, unless the test says otherwise. `invocation` is where
 * this program "is": a single executable at a fixed path.
 */
function fakeHost(
  platform: NodeJS.Platform,
  options: { answer?: (call: string) => Partial<CommandResult> | undefined; invocation?: readonly string[] } = {},
): FakeHost {
  const calls: string[] = [];
  const sleeps: number[] = [];
  return {
    platform,
    calls,
    sleeps,
    invocation: async () => options.invocation ?? [INSTALLED_AT],
    exec: async (command, args) => {
      const call = [command, ...args].join(" ");
      calls.push(call);
      const fallback = call.startsWith("launchctl print") ? NOT_LOADED : {};
      return { code: 0, stdout: "", stderr: "", ...(options.answer?.(call) ?? fallback) };
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  };
}

/** A host whose every command fails the test: for the paths that must not touch the service manager. */
function untouchableHost(platform: NodeJS.Platform): ServiceHost {
  return {
    platform,
    invocation: async () => [INSTALLED_AT],
    exec: async (command, args) => {
      throw new Error(`the service manager was called: ${[command, ...args].join(" ")}`);
    },
    sleep: async () => {
      throw new Error("the service manager was waited on");
    },
  };
}

async function enroll(build?: BuildInfo): Promise<void> {
  process.env["MOAT8_BASE_URL"] = server.url;
  expect(await run(["enroll", SETUP_CODE, "--label", "personal"], build)).toBe(0);
  delete process.env["MOAT8_BASE_URL"];
  output.length = 0;
}

const uid = os.userInfo().uid;
const launchAgent = (label: string): string => path.join(home, "Library", "LaunchAgents", `${label}.plist`);
const userUnit = (name: string): string => path.join(home, ".config", "systemd", "user", name);

describe("install refuses", () => {
  it("when no Vault is connected, rather than installing a service that fails for ever", async () => {
    const host = untouchableHost("darwin");

    expect(await run(["install"], undefined, { serviceHost: host })).toBe(1);

    expect(text()).toContain("no Vaults connected — run `moat8 enroll <setup-code>` first");
    expect(await exists(path.join(home, "Library"))).toBe(false);
  });

  it("MOAT8_TOKEN Vaults, so a Device token is never written into a unit file", async () => {
    process.env["MOAT8_TOKEN"] = "moat8_device_secret";

    expect(await run(["install"], undefined, { serviceHost: untouchableHost("linux") })).toBe(1);

    expect(text()).toContain("MOAT8_TOKEN");
    expect(await exists(path.join(home, ".config", "systemd"))).toBe(false);
  });

  it("MOAT8_TOKEN even with an enrolled Vault beside it", async () => {
    await enroll();
    process.env["MOAT8_TOKEN"] = "moat8_device_secret";

    expect(await run(["install"], undefined, { serviceHost: untouchableHost("darwin") })).toBe(1);

    expect(await exists(launchAgent("space.moat8.cli"))).toBe(false);
  });

  it("on a platform with no service manager it drives", async () => {
    await enroll();

    expect(await run(["install"], undefined, { serviceHost: untouchableHost("win32") })).toBe(1);
    expect(await run(["uninstall"], undefined, { serviceHost: untouchableHost("win32") })).toBe(1);

    expect(text()).toContain("win32");
  });
});

describe("install --dry-run", () => {
  it("shows the unit it would write and changes nothing", async () => {
    await enroll();

    expect(await run(["install", "--dry-run"], undefined, { serviceHost: untouchableHost("darwin") })).toBe(0);

    expect(text()).toContain(launchAgent("space.moat8.cli"));
    expect(text()).toContain("<string>space.moat8.cli</string>");
    expect(text()).toContain(`<string>${INSTALLED_AT}</string>`);
    expect(text()).toContain("nothing was changed");
    expect(await exists(path.join(home, "Library"))).toBe(false);
  });

  it("shows a dev build's own unit on Linux", async () => {
    await enroll(devBuild);

    expect(await run(["install", "--dry-run"], devBuild, { serviceHost: untouchableHost("linux") })).toBe(0);

    expect(text()).toContain(userUnit("moat8-dev.service"));
    expect(text()).toContain(`ExecStart="${INSTALLED_AT}" "watch"`);
    expect(text()).toContain(`Environment="MOAT8_CONFIG_DIR=${path.join(home, ".moat8-dev")}"`);
    expect(await exists(path.join(home, ".config"))).toBe(false);
  });
});

describe("install on macOS", () => {
  it("writes the Flavor's LaunchAgent running this executable as watch, and loads it", async () => {
    await enroll();
    const host = fakeHost("darwin");

    expect(await run(["install"], undefined, { serviceHost: host })).toBe(0);

    const plist = await fsp.readFile(launchAgent("space.moat8.cli"), "utf8");
    expect(plist).toContain(`<string>${INSTALLED_AT}</string>\n      <string>watch</string>`);
    expect(plist).toContain(`<key>MOAT8_CONFIG_DIR</key>\n      <string>${path.join(home, ".moat8")}</string>`);
    // launchd creates neither, and a plist naming an unwritable log path fails to load.
    expect(await exists(path.join(home, ".moat8", "logs"))).toBe(true);
    // Re-installing over a loaded agent is the common case, and bootstrap refuses while it is loaded.
    expect(host.calls).toEqual([
      `launchctl bootout gui/${uid}/space.moat8.cli`,
      `launchctl print gui/${uid}/space.moat8.cli`,
      `launchctl bootstrap gui/${uid} ${launchAgent("space.moat8.cli")}`,
    ]);
    expect(text()).toContain("installed and started");
    expect(text()).toContain("at login");
  });

  it("waits for a LaunchAgent it booted out to finish draining before loading the new one", async () => {
    await enroll();
    let stillThere = 2;
    const host = fakeHost("darwin", {
      answer: (call) => (call.startsWith("launchctl print") && stillThere-- > 0 ? { code: 0 } : undefined),
    });

    expect(await run(["install"], undefined, { serviceHost: host })).toBe(0);

    expect(host.calls.filter((call) => call.startsWith("launchctl print"))).toHaveLength(3);
    expect(host.sleeps).toEqual([1000, 1000]);
    expect(host.calls.at(-1)).toBe(`launchctl bootstrap gui/${uid} ${launchAgent("space.moat8.cli")}`);
  });

  it("does not wait when nothing was loaded", async () => {
    await enroll();
    const host = fakeHost("darwin", {
      answer: (call) => (call.startsWith("launchctl bootout") ? { code: 3, stderr: "No such process" } : undefined),
    });

    expect(await run(["install"], undefined, { serviceHost: host })).toBe(0);

    expect(host.calls).toEqual([
      `launchctl bootout gui/${uid}/space.moat8.cli`,
      `launchctl bootstrap gui/${uid} ${launchAgent("space.moat8.cli")}`,
    ]);
    expect(host.sleeps).toEqual([]);
  });

  it("gives a dev build its own LaunchAgent, beside prod's", async () => {
    await enroll(devBuild);
    const host = fakeHost("darwin");

    expect(await run(["install"], devBuild, { serviceHost: host })).toBe(0);

    const plist = await fsp.readFile(launchAgent("space.moat8.cli.dev"), "utf8");
    expect(plist).toContain(`<string>${path.join(home, ".moat8-dev")}</string>`);
    expect(host.calls).toContain(`launchctl bootstrap gui/${uid} ${launchAgent("space.moat8.cli.dev")}`);
    expect(await exists(launchAgent("space.moat8.cli"))).toBe(false);
  });

  it("fails loudly when launchd will not load the LaunchAgent", async () => {
    await enroll();
    const host = fakeHost("darwin", {
      answer: (call) =>
        call.startsWith("launchctl bootstrap") || call.startsWith("launchctl load")
          ? { code: 5, stderr: "Bootstrap failed: 5: Input/output error" }
          : undefined,
    });

    expect(await run(["install"], undefined, { serviceHost: host })).toBe(1);

    expect(text()).toContain("Input/output error");
    expect(text()).not.toContain("installed and started");
  });
});

describe("install on Linux", () => {
  it("writes the Flavor's user unit, enables linger, and starts it", async () => {
    await enroll();
    const host = fakeHost("linux", {
      answer: (call) => (call.startsWith("loginctl show-user") ? { stdout: "Linger=no\n" } : {}),
    });

    expect(await run(["install"], undefined, { serviceHost: host })).toBe(0);

    const unit = await fsp.readFile(userUnit("moat8.service"), "utf8");
    expect(unit).toContain(`ExecStart="${INSTALLED_AT}" "watch"`);
    expect(unit).toContain(`Environment="MOAT8_CONFIG_DIR=${path.join(home, ".moat8")}"`);
    const user = os.userInfo().username;
    expect(host.calls).toEqual([
      `loginctl show-user ${user} --property=Linger`,
      `loginctl enable-linger ${user}`,
      "systemctl --user daemon-reload",
      "systemctl --user reset-failed moat8.service",
      "systemctl --user enable moat8.service",
      // A restart, not `enable --now`: re-installing over a running service must run the new unit.
      "systemctl --user restart moat8.service",
    ]);
    expect(text()).toContain("journalctl --user -u moat8.service");
  });

  it("puts the unit under XDG_CONFIG_HOME and names it by the Flavor", async () => {
    await enroll(devBuild);
    process.env["XDG_CONFIG_HOME"] = path.join(home, "xdg");
    const host = fakeHost("linux", { answer: () => ({ stdout: "Linger=yes\n" }) });

    expect(await run(["install"], devBuild, { serviceHost: host })).toBe(0);

    expect(await exists(path.join(home, "xdg", "systemd", "user", "moat8-dev.service"))).toBe(true);
    expect(host.calls).toContain("systemctl --user restart moat8-dev.service");
    expect(host.calls.some((call) => call.includes("enable-linger"))).toBe(false);
  });

  it("says how to fix linger when it cannot enable it", async () => {
    await enroll();
    const host = fakeHost("linux", {
      answer: (call) =>
        call.startsWith("loginctl show-user")
          ? { stdout: "Linger=no\n" }
          : call.startsWith("loginctl enable-linger")
            ? { code: 1, stderr: "Access denied" }
            : undefined,
    });

    expect(await run(["install"], undefined, { serviceHost: host })).toBe(0);

    expect(text()).toContain(`sudo loginctl enable-linger ${os.userInfo().username}`);
  });

  it("fails loudly when systemd will not start it, and points at the missing session bus", async () => {
    await enroll();
    const host = fakeHost("linux", {
      answer: (call) =>
        call.startsWith("systemctl --user restart")
          ? { code: 1, stderr: "Failed to connect to bus: No medium found" }
          : { stdout: "Linger=yes\n" },
    });

    expect(await run(["install"], undefined, { serviceHost: host })).toBe(1);

    expect(text()).toContain("Failed to connect to bus");
    expect(text()).toContain("XDG_RUNTIME_DIR");
  });
});

describe("install warns", () => {
  it("when the runtime belongs to a Node version manager, since the unit pins it", async () => {
    await enroll();
    const node = path.join(home, ".nvm", "versions", "node", "v22.20.0", "bin", "node");
    const host = fakeHost("darwin", { invocation: [node, "/opt/moat8/dist/main.js"] });

    expect(await run(["install"], undefined, { serviceHost: host })).toBe(0);

    expect(text()).toContain("version manager");
    expect(text()).toContain(node);
  });

  it("when the runtime is a Homebrew keg, which an upgrade deletes", async () => {
    await enroll();
    const node = "/opt/homebrew/Cellar/node/22.20.0/bin/node";
    const host = fakeHost("darwin", { invocation: [node, "/opt/moat8/dist/main.js"] });

    expect(await run(["install", "--dry-run"], undefined, { serviceHost: host })).toBe(0);

    expect(text()).toContain(`the service will run ${node}`);
  });

  it("that the binary's path is now written into the service", async () => {
    await enroll();

    expect(await run(["install"], undefined, { serviceHost: fakeHost("darwin") })).toBe(0);

    expect(text()).toContain(`the service runs ${INSTALLED_AT} — moving it orphans the service; run \`moat8 install\` again`);
    expect(text()).not.toContain("version manager");
  });
});

describe("uninstall", () => {
  it("stops and removes the service, and leaves the Vaults, tokens and config alone", async () => {
    await enroll();
    await run(["install"], undefined, { serviceHost: fakeHost("darwin") });
    output.length = 0;
    const host = fakeHost("darwin");

    expect(await run(["uninstall"], undefined, { serviceHost: host })).toBe(0);

    expect(await exists(launchAgent("space.moat8.cli"))).toBe(false);
    expect(host.calls).toEqual([`launchctl bootout gui/${uid}/space.moat8.cli`]);
    expect(await exists(path.join(home, ".moat8", "config.json"))).toBe(true);
    expect(await exists(path.join(home, ".moat8", "tokens.json"))).toBe(true);
    expect(await exists(path.join(home, "Moat8Vault", "personal", ".moat8", "owner.json"))).toBe(true);
    expect(text()).toContain("your Vaults, tokens and config were left alone");
  });

  it("disables and removes a systemd unit, leaving linger alone", async () => {
    await enroll(devBuild);
    await run(["install"], devBuild, { serviceHost: fakeHost("linux", { answer: () => ({ stdout: "Linger=yes\n" }) }) });
    const host = fakeHost("linux");

    expect(await run(["uninstall"], devBuild, { serviceHost: host })).toBe(0);

    expect(await exists(userUnit("moat8-dev.service"))).toBe(false);
    expect(host.calls).toEqual(["systemctl --user disable --now moat8-dev.service", "systemctl --user daemon-reload"]);
  });

  it("keeps the LaunchAgent's file, and says so, when launchd will not unload it", async () => {
    await enroll();
    await run(["install"], undefined, { serviceHost: fakeHost("darwin") });
    output.length = 0;
    const host = fakeHost("darwin", {
      answer: (call) => {
        if (call.startsWith("launchctl print")) return { code: 0 };
        return call.includes(" bootout ") || call.includes(" unload ") ? { code: 5 } : undefined;
      },
    });

    expect(await run(["uninstall"], undefined, { serviceHost: host })).toBe(1);

    expect(host.calls).toEqual([
      `launchctl bootout gui/${uid}/space.moat8.cli`,
      `launchctl unload ${launchAgent("space.moat8.cli")}`,
      `launchctl print gui/${uid}/space.moat8.cli`,
    ]);
    expect(await exists(launchAgent("space.moat8.cli"))).toBe(true);
    expect(text()).toContain("! unload the LaunchAgent (space.moat8.cli)");
    expect(text()).toContain("some steps did not complete");
  });

  it("counts a LaunchAgent that was not loaded at all as unloaded", async () => {
    await enroll();
    await run(["install"], undefined, { serviceHost: fakeHost("darwin") });
    const host = fakeHost("darwin", {
      answer: (call) => (call.includes(" bootout ") || call.includes(" unload ") ? { code: 3 } : undefined),
    });

    expect(await run(["uninstall"], undefined, { serviceHost: host })).toBe(0);

    expect(await exists(launchAgent("space.moat8.cli"))).toBe(false);
  });

  it("keeps a systemd unit that would not stop", async () => {
    await enroll();
    await run(["install"], undefined, { serviceHost: fakeHost("linux", { answer: () => ({ stdout: "Linger=yes\n" }) }) });
    output.length = 0;
    const host = fakeHost("linux", {
      answer: () => ({ code: 1, stderr: "Failed to connect to bus: No medium found" }),
    });

    expect(await run(["uninstall"], undefined, { serviceHost: host })).toBe(1);

    expect(host.calls).toEqual(["systemctl --user disable --now moat8.service"]);
    expect(await exists(userUnit("moat8.service"))).toBe(true);
  });

  it("--dry-run lists what it would remove and changes nothing", async () => {
    await enroll();
    await run(["install"], undefined, { serviceHost: fakeHost("darwin") });
    output.length = 0;

    expect(await run(["uninstall", "--dry-run"], undefined, { serviceHost: untouchableHost("darwin") })).toBe(0);

    expect(text()).toContain("would remove:");
    expect(text()).toContain(launchAgent("space.moat8.cli"));
    expect(text()).toContain("nothing was changed");
    expect(await exists(launchAgent("space.moat8.cli"))).toBe(true);
  });

  it("says so when there is no service to remove", async () => {
    expect(await run(["uninstall", "--dry-run"], undefined, { serviceHost: untouchableHost("linux") })).toBe(0);
    expect(await run(["uninstall"], undefined, { serviceHost: untouchableHost("linux") })).toBe(0);

    expect(text()).toContain(`no systemd service installed (${userUnit("moat8.service")})`);
  });

  it("only ever removes its own Flavor's service", async () => {
    await enroll();
    await enroll(devBuild);
    await run(["install"], undefined, { serviceHost: fakeHost("darwin") });
    await run(["install"], devBuild, { serviceHost: fakeHost("darwin") });

    expect(await run(["uninstall"], devBuild, { serviceHost: fakeHost("darwin") })).toBe(0);

    expect(await exists(launchAgent("space.moat8.cli.dev"))).toBe(false);
    expect(await exists(launchAgent("space.moat8.cli"))).toBe(true);
  });
});

describe("help", () => {
  it("documents install, uninstall and --dry-run in the build's own name", async () => {
    await run(["--help"], devBuild);

    expect(text()).toMatch(/^ {2}install {2,}\S/m);
    expect(text()).toMatch(/^ {2}uninstall {2,}\S/m);
    expect(text()).toMatch(/^ {2}--dry-run {2,}\S/m);
  });
});
