import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { flavors } from "../flavors.cjs";
import {
  type ServicePlan,
  buildServicePlan,
  renderLaunchdPlist,
  renderSystemdUnit,
  selfInvocation,
  systemServiceHost,
  volatileRuntimeWarning,
} from "../src/service/index.js";
import { runningAsSingleExecutable } from "../src/single-executable.js";
import { DRAIN_DEADLINE_MS, SERVICE_ENV } from "../src/service/plan.js";

/**
 * Background service unit files rendered for each build profile.
 *
 * The renderers are pure on purpose: systemd cannot be exercised on a developer's Mac and launchd
 * cannot be exercised in CI, so the text each produces is the only part of the service that can be
 * held to account everywhere. What registering it does is the CLI end-to-end suite's
 * (`cli-service.test.ts`), through the seam that stands in for `launchctl`/`systemctl`.
 */

const samplePlan = (overrides: Partial<ServicePlan> = {}): ServicePlan => ({
  exec: ["/usr/local/bin/node", "/opt/moat8/main.js", "watch"],
  configDir: "/home/ada/.moat8",
  logDir: "/home/ada/.moat8/logs",
  workingDir: "/home/ada",
  ...overrides,
});

/** Timeout for draining the supervisor before an update. */
const DRAIN_DEADLINE_SECONDS = DRAIN_DEADLINE_MS / 1000;

describe("systemd unit", () => {
  it("runs watch, pins the config dir, and always restarts", () => {
    const unit = renderSystemdUnit(flavors.prod, samplePlan());

    expect(unit).toContain(`ExecStart="/usr/local/bin/node" "/opt/moat8/main.js" "watch"`);
    expect(unit).toContain(`Environment="MOAT8_CONFIG_DIR=/home/ada/.moat8"`);
    // The mark of the Background service — the only `watch` that applies an update.
    expect(unit).toContain(`Environment=${SERVICE_ENV}=1`);
    expect(unit).toContain("Restart=always");
    // A user unit reaches boot through default.target plus linger, never multi-user.target.
    expect(unit).toContain("WantedBy=default.target");
    expect(unit).not.toContain("multi-user.target");
  });

  it("sets a start limit that can actually fire against its restart spacing", () => {
    const unit = renderSystemdUnit(flavors.prod, samplePlan());

    // The defaults — a burst of 5 within 10 s — can never fill against RestartSec=10, so a broken
    // binary respawned every ten seconds for ever and never reached its update check. These two go
    // in [Unit]; the [Service] spellings are deprecated.
    const interval = Number(/^StartLimitIntervalSec=(\d+)$/m.exec(unit)?.[1]);
    const burst = Number(/^StartLimitBurst=(\d+)$/m.exec(unit)?.[1]);
    const spacing = Number(/^RestartSec=(\d+)$/m.exec(unit)?.[1]);
    expect(burst).toBeGreaterThan(1);
    expect(burst * spacing).toBeLessThan(interval);
    expect(unit.indexOf("StartLimitBurst")).toBeLessThan(unit.indexOf("[Service]"));
    expect(unit.indexOf("StartLimitIntervalSec")).toBeLessThan(unit.indexOf("[Service]"));
  });

  it("counts exit 11 as success and gives a draining service longer than the drain deadline", () => {
    const unit = renderSystemdUnit(flavors.prod, samplePlan());

    // Exit 11 is "I replaced my own binary, start me again", not a fault.
    expect(unit).toContain("SuccessExitStatus=11");
    // Longer than the 90 s drain, so a draining service is not SIGKILLed mid-write or mid-swap.
    const stop = Number(/^TimeoutStopSec=(\d+)$/m.exec(unit)?.[1]);
    expect(stop).toBeGreaterThan(DRAIN_DEADLINE_SECONDS);
  });

  it("quotes a path containing spaces, so it stays one word", () => {
    const unit = renderSystemdUnit(
      flavors.prod,
      samplePlan({ exec: ["/Users/ada/My Tools/node", "/opt/a b/main.js", "watch"], configDir: "/home/a b/.moat8" }),
    );

    expect(unit).toContain(`ExecStart="/Users/ada/My Tools/node" "/opt/a b/main.js" "watch"`);
    expect(unit).toContain(`Environment="MOAT8_CONFIG_DIR=/home/a b/.moat8"`);
  });

  it("escapes what systemd would otherwise expand or unquote", () => {
    const unit = renderSystemdUnit(
      flavors.prod,
      samplePlan({
        exec: ['/opt/100%/$HOME/"q"\\bin', "watch"],
        configDir: "/home/ada/50%",
        workingDir: "/home/%u",
      }),
    );

    // `%` is a specifier everywhere, `$` a variable in ExecStart only; `"` and `\` are C-style escapes.
    expect(unit).toContain(`ExecStart="/opt/100%%/$$HOME/\\"q\\"\\\\bin" "watch"`);
    expect(unit).toContain(`Environment="MOAT8_CONFIG_DIR=/home/ada/50%%"`);
    expect(unit).toContain("WorkingDirectory=/home/%%u");
  });

  it("refuses a path with a line break rather than writing a second directive", () => {
    expect(() => renderSystemdUnit(flavors.prod, samplePlan({ configDir: "/home/ada\nExecStartPre=/bin/evil" }))).toThrow(
      /line break/,
    );
  });

  it("names the Flavor's command, so a prod and a dev unit read apart in the journal", () => {
    expect(renderSystemdUnit(flavors.prod, samplePlan())).toMatch(/^Description=.*\(moat8\)/m);
    expect(renderSystemdUnit(flavors.dev, samplePlan())).toMatch(/^Description=.*\(moat8-dev\)/m);
  });
});

describe("the service plan", () => {
  it("re-invokes this program by absolute path — here, Node and the running script — as watch", async () => {
    const invocation = await systemServiceHost.invocation();

    expect(invocation[0]).toBe(process.execPath);
    for (const word of invocation) expect(path.isAbsolute(word)).toBe(true);
    // An unbundled run is never the single executable; only a built binary answers yes.
    expect(runningAsSingleExecutable()).toBe(false);
    expect(buildServicePlan(flavors.prod, invocation).exec).toEqual([...invocation, "watch"]);
  });

  it("is the binary alone for a single executable, however it was started", () => {
    // Node puts the binary in `argv[1]` too, as typed — a bare command name from PATH, or a symlink.
    expect(selfInvocation({ execPath: "/home/ada/.local/bin/moat8", argv: ["moat8", "moat8"], isSea: true })).toEqual([
      "/home/ada/.local/bin/moat8",
    ]);
    // Where isSea() could not be asked, an argv[1] that is no script still means the binary alone.
    expect(selfInvocation({ execPath: "/home/ada/.local/bin/moat8", argv: ["moat8", "moat8"], isSea: false })).toEqual([
      "/home/ada/.local/bin/moat8",
    ]);
  });

  it("is Node and the absolute script for an unbundled run", () => {
    expect(
      selfInvocation({ execPath: "/usr/bin/node", argv: ["node", "dist/main.js", "install"], isSea: false }),
    ).toEqual(["/usr/bin/node", path.resolve("dist/main.js")]);
    expect(
      selfInvocation({ execPath: "/usr/bin/node", argv: ["node", "/opt/cli/moat8.cjs"], isSea: false }),
    ).toEqual(["/usr/bin/node", "/opt/cli/moat8.cjs"]);
  });

  it("pins the Flavor's config dir, or the MOAT8_CONFIG_DIR the install ran under", () => {
    const saved = process.env["MOAT8_CONFIG_DIR"];
    try {
      delete process.env["MOAT8_CONFIG_DIR"];
      expect(buildServicePlan(flavors.dev, ["/bin/moat8-dev"]).configDir).toBe(path.join(os.homedir(), ".moat8-dev"));
      process.env["MOAT8_CONFIG_DIR"] = "relative/config";
      expect(buildServicePlan(flavors.dev, ["/bin/moat8-dev"]).configDir).toBe(path.resolve("relative/config"));
    } finally {
      if (saved === undefined) delete process.env["MOAT8_CONFIG_DIR"];
      else process.env["MOAT8_CONFIG_DIR"] = saved;
    }
  });

  it("is flagged when its runtime belongs to a Node version manager", () => {
    const managed = samplePlan({ exec: ["/home/ada/.nvm/versions/node/v22.20.0/bin/node", "/opt/main.js", "watch"] });

    expect(volatileRuntimeWarning(managed)).toContain("version manager");
    expect(volatileRuntimeWarning(samplePlan({ exec: ["/usr/bin/node", "/opt/main.js", "watch"] }))).toBeNull();
    expect(volatileRuntimeWarning(samplePlan({ exec: ["/home/ada/.local/bin/moat8", "watch"] }))).toBeNull();
  });
});

describe("launchd plist", () => {
  it("is labelled by the Flavor, so a prod and a dev LaunchAgent coexist", () => {
    expect(renderLaunchdPlist(flavors.prod, samplePlan())).toContain(
      "<key>Label</key>\n    <string>space.moat8.cli</string>",
    );
    expect(renderLaunchdPlist(flavors.dev, samplePlan())).toContain(
      "<key>Label</key>\n    <string>space.moat8.cli.dev</string>",
    );
  });

  it("carries the arguments in order, the config dir, and log paths", () => {
    const plist = renderLaunchdPlist(flavors.prod, samplePlan());

    expect(plist).toContain(
      [
        "<key>ProgramArguments</key>",
        "    <array>",
        "      <string>/usr/local/bin/node</string>",
        "      <string>/opt/moat8/main.js</string>",
        "      <string>watch</string>",
        "    </array>",
      ].join("\n"),
    );
    expect(plist).toContain("<key>MOAT8_CONFIG_DIR</key>\n      <string>/home/ada/.moat8</string>");
    expect(plist).toContain(`<key>${SERVICE_ENV}</key>\n      <string>1</string>`);
    expect(plist).toContain("<key>WorkingDirectory</key>\n    <string>/home/ada</string>");
    expect(plist).toContain("<string>/home/ada/.moat8/logs/service.log</string>");
    expect(plist).toContain("<string>/home/ada/.moat8/logs/service.err.log</string>");
  });

  it("starts at login, keeps the service alive, and spaces its restarts", () => {
    const plist = renderLaunchdPlist(flavors.prod, samplePlan());

    expect(plist).toContain("<key>RunAtLoad</key>\n    <true/>");
    expect(plist).toContain("<key>KeepAlive</key>\n    <true/>");
    expect(plist).toMatch(/<key>ThrottleInterval<\/key>\n\s*<integer>\d+<\/integer>/);
  });

  it("gives a draining service longer than the drain deadline — launchd's default is 20 s", () => {
    const plist = renderLaunchdPlist(flavors.prod, samplePlan());

    const exitTimeOut = Number(/<key>ExitTimeOut<\/key>\s*<integer>(\d+)<\/integer>/.exec(plist)?.[1]);
    expect(exitTimeOut).toBeGreaterThan(DRAIN_DEADLINE_SECONDS);
  });

  it("escapes XML so a path with & or < cannot break the file", () => {
    const plist = renderLaunchdPlist(
      flavors.prod,
      samplePlan({ workingDir: "/home/a&b<c", exec: ["/opt/x>y/node", "watch"] }),
    );

    expect(plist).toContain("<string>/home/a&amp;b&lt;c</string>");
    expect(plist).toContain("<string>/opt/x&gt;y/node</string>");
    expect(plist).not.toContain("/home/a&b<c");
  });
});
