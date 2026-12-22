import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isVaultLocked } from "@moat8/client-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { flavors } from "../flavors.cjs";
import { run } from "../src/index.js";
import type { UpdateHost } from "../src/update/host.js";
import { PACKAGE_VERSION, exists } from "./support/files.js";
import { captureOutput } from "./support/output.js";
import { FEED_PATH, type ReleaseStub, feedFor, startReleaseStub } from "./support/release-stub.js";
import { asRelease, fakeUpdateHost, installStandIn, standInScript } from "./support/stand-in.js";
import { type StubServer, startStubServer } from "./support/stub-server.js";

/**
 * Self-update as a person meets it, end to end: `run(argv, build)` against the stub server, in a
 * temporary config dir. What the updater last saw is `update-state.json` in that dir — written here
 * by hand, exactly as a check would have left it — and the Feed and the Policy are a second stub the
 * build's Flavor row points at, so a test can prove they were **not** read.
 */

const SETUP_CODE = "M8-4F2K-9QX7-K4TP";
/** Well below any floor these tests set, and the version the build reports. */
const OLD = "0.1.0";

let server: StubServer;
let releases: ReleaseStub;
let home: string;
let output: string[];
let restoreOutput: () => void;

beforeEach(async () => {
  server = await startStubServer({
    setupCodes: { [SETUP_CODE]: { vaultId: "vault_1", token: "moat8_device_secret" } },
  });
  releases = await startReleaseStub();
  home = await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-cli-update-"));
  process.env["MOAT8_CONFIG_DIR"] = path.join(home, "config");
  process.env["MOAT8_BASE_URL"] = server.url;
  delete process.env["MOAT8_TOKEN"];
  delete process.env["MOAT8_NO_SELF_UPDATE"];
  ({ output, restore: restoreOutput } = captureOutput());
});

afterEach(async () => {
  restoreOutput();
  delete process.env["MOAT8_CONFIG_DIR"];
  delete process.env["MOAT8_BASE_URL"];
  delete process.env["MOAT8_NO_SELF_UPDATE"];
  await server.close();
  await releases.close();
  await fsp.rm(home, { recursive: true, force: true });
});

const text = (): string => output.join("");
const configFile = (): string => path.join(home, "config", "config.json");
const vaultsDir = (): string => path.join(home, "vaults");
const build = (version = OLD) => releases.build(version);
const cli = (...argv: string[]): Promise<number> => run(argv, build());
const enroll = (): Promise<number> => cli("enroll", SETUP_CODE, "--dir", vaultsDir(), "--label", "personal");

async function editConfig(fields: Record<string, unknown>): Promise<void> {
  const config = JSON.parse(await fsp.readFile(configFile(), "utf8")) as Record<string, unknown>;
  await fsp.writeFile(configFile(), JSON.stringify({ ...config, ...fields }));
}

async function lastCheckSaw(fields: Record<string, unknown>): Promise<void> {
  await fsp.writeFile(
    path.join(home, "config", "update-state.json"),
    JSON.stringify({ lastCheckedAt: Date.parse("2026-09-10T06:00:00.000Z"), ...fields }),
  );
}

describe("the self-update setting in the config", () => {
  it("survives the CLI re-saving the config", async () => {
    await enroll();
    await editConfig({ updates: "off", pinnedVersion: "0.1.0" });

    // A new server address makes the CLI write the config back; the switch must come through it.
    process.env["MOAT8_BASE_URL"] = `${server.url}/`;
    expect(await cli("list")).toBe(0);
    process.env["MOAT8_BASE_URL"] = server.url;
    expect(await cli("list")).toBe(0);

    const saved = JSON.parse(await fsp.readFile(configFile(), "utf8")) as Record<string, unknown>;
    expect(saved).toMatchObject({ updates: "off", pinnedVersion: "0.1.0" });
  });
});

describe(`${flavors.prod.command} status — the update section`, () => {
  it("reports it from disk alone: neither the server nor the Feed nor the Policy is asked", async () => {
    await enroll();
    await lastCheckSaw({ latestVersion: "0.3.0", minSupportedVersion: "0.0.0" });
    const before = server.requests.length;
    output.length = 0;

    expect(await cli("status")).toBe(0);

    expect(server.requests.length).toBe(before);
    expect(releases.requests).toEqual([]);
    expect(text()).toMatch(/updates:\s+on/);
    expect(text()).toMatch(/last check:\s+2026-09-10T06:00:00/);
    expect(text()).toMatch(/on offer:\s+0\.3\.0/);
  });

  it("says when nothing has been checked yet, and that a source run never updates itself", async () => {
    await enroll();
    output.length = 0;

    await cli("status");

    expect(text()).toMatch(/last check:\s+never/);
    expect(text()).toMatch(/not a single executable/);
  });

  it("names the setting as the config and the environment make it", async () => {
    await enroll();

    await editConfig({ updates: "off" });
    output.length = 0;
    await cli("status");
    expect(text()).toMatch(/updates:\s+off \("updates": "off"/);

    await editConfig({ updates: "auto", pinnedVersion: "0.1.0" });
    output.length = 0;
    await cli("status");
    expect(text()).toMatch(/updates:\s+off \(pinned to 0\.1\.0\)/);

    process.env["MOAT8_NO_SELF_UPDATE"] = "1";
    output.length = 0;
    await cli("status");
    expect(text()).toMatch(/updates:\s+off \(MOAT8_NO_SELF_UPDATE is set\)/);
  });

  it("shows a remembered failure and when it will be tried again", async () => {
    await enroll();
    await lastCheckSaw({
      latestVersion: "0.3.0",
      lastAttemptedVersion: "0.3.0",
      lastAttemptedAt: Date.parse("2026-09-10T06:00:00.000Z"),
      attempts: 1,
      lastError: "sha256 mismatch",
    });
    output.length = 0;

    await cli("status");

    expect(text()).toMatch(/last error:\s+0\.3\.0 — sha256 mismatch/);
    expect(text()).toMatch(/2026-09-10T07:00:00/);
  });

  it("says a Device is parked, and why — in the operator's words when the Policy had some", async () => {
    await enroll();
    await editConfig({ updates: "off" });
    await lastCheckSaw({ minSupportedVersion: "0.2.0", policyMessage: "0.1.x corrupts files — reinstall" });
    output.length = 0;

    await cli("status");

    expect(text()).toMatch(/PARKED — not syncing: 0\.1\.x corrupts files — reinstall/);
  });

  it("says a Device below the floor with updates on is not parked, and never promises an update this copy cannot make", async () => {
    await enroll();
    await lastCheckSaw({ minSupportedVersion: "0.2.0" });
    output.length = 0;

    await cli("status");

    expect(text()).not.toMatch(/PARKED/);
    expect(text()).toMatch(/below the minimum supported version \(0\.2\.0\)/);
    // A source run never updates itself, so the way out it is shown is the Flavor's install line.
    expect(text()).toContain("install a newer binary from your operator");
    expect(text()).not.toMatch(/next check/);
  });
});

describe(`${flavors.prod.command} status — a refusal by the server`, () => {
  const refusal = (fields: Record<string, unknown>): Promise<void> =>
    fsp.writeFile(
      path.join(home, "config", "server-refusal.json"),
      JSON.stringify({ version: OLD, minimumVersion: "0.3.0", at: Date.parse("2026-09-10T06:00:00.000Z"), reason: null, ...fields }),
    );

  it("says the service is still finding out while its first check is under way", async () => {
    await enroll();
    await refusal({});
    output.length = 0;

    await cli("status");

    expect(text()).toMatch(/REFUSED by the server since 2026-09-10T06:00:00\.000Z — it needs 0\.3\.0 or newer/);
    expect(text()).toMatch(/no update:\s+not known yet/);
  });

  it("is forgotten once a sync by hand is accepted — the server has taken it back", async () => {
    await enroll();
    await refusal({ reason: "nothing newer than 0.1.0 is published yet" });

    expect(await cli("sync")).toBe(0);
    output.length = 0;
    await cli("status");

    expect(text()).not.toMatch(/REFUSED/);
  });

  it("ignores a refusal of another version — this copy has not been refused", async () => {
    await enroll();
    await refusal({ version: "0.0.9", reason: "nothing newer than 0.0.9 is published yet" });
    output.length = 0;

    await cli("status");

    expect(text()).not.toMatch(/REFUSED/);
  });
});

describe(`${flavors.prod.command} watch — parked`, () => {
  it("keeps pulsing, syncs nothing and says why, from the floor the last check remembered", async () => {
    server.files.set("a.md", "alpha");
    await enroll();
    server.files.set("b.md", "beta");
    await editConfig({ updates: "off" });
    await lastCheckSaw({ minSupportedVersion: "0.2.0" });
    output.length = 0;
    const since = server.requests.length;

    const watching = cli("watch");
    await waitFor(() => text().includes("parked — not syncing"));
    process.emit("SIGINT");

    expect(await watching).toBe(0);
    const during = server.requests.slice(since).map((request) => request.path);
    expect(during).toContain("/api/device/pulse");
    expect(during).not.toContain("/api/device/manifest");
    expect(await exists(path.join(vaultsDir(), "personal", "b.md"))).toBe(false);
    expect(text()).toMatch(/below the minimum supported 0\.2\.0/);
  });

  it("resumes syncing on its next tick once updates are switched back on — no restart", async () => {
    // The shortest wait the client accepts between pulses, so "the next tick" is seconds away.
    await server.close();
    server = await startStubServer({
      setupCodes: { [SETUP_CODE]: { vaultId: "vault_1", token: "moat8_device_secret" } },
      pulseIntervalSeconds: 5,
    });
    process.env["MOAT8_BASE_URL"] = server.url;
    server.files.set("a.md", "alpha");
    await enroll();
    server.files.set("b.md", "beta");
    await editConfig({ updates: "off" });
    await lastCheckSaw({ minSupportedVersion: "0.2.0" });

    const watching = cli("watch");
    await waitFor(() => text().includes("parked — not syncing"));
    await editConfig({ updates: "auto" });
    await waitFor(() => exists(path.join(vaultsDir(), "personal", "b.md")), 15_000);
    process.emit("SIGINT");

    expect(await watching).toBe(0);
  });

  it("syncs normally when the remembered floor is not above this version", async () => {
    server.files.set("a.md", "alpha");
    await enroll();
    server.files.set("b.md", "beta");
    await editConfig({ updates: "off" });
    await lastCheckSaw({ minSupportedVersion: "0.1.0" });

    const watching = run(["watch"], build(PACKAGE_VERSION));
    await waitFor(() => exists(path.join(vaultsDir(), "personal", "b.md")));
    process.emit("SIGINT");

    expect(await watching).toBe(0);
    expect(text()).not.toMatch(/parked/);
  });
});

/**
 * The Background service replacing itself, end to end: `watch` under `run()`, with the running
 * binary a stand-in script in the temp home, the Release served by the release stub, and the
 * signature check a function. Nothing real is downloaded, executed or verified.
 */
describe(`${flavors.prod.command} watch — applying an update`, () => {
  const NEW = "0.2.0";
  const ARTIFACT_PATH = `/download/v${NEW}/moat8-linux-x64.gz`;
  /** Where the Feed says the artifact is (`https://`, as the Feed requires) — rewritten to the stub. */
  const FEED_ARTIFACT_URL = "https://releases.invalid/moat8-linux-x64.gz";
  const NEW_SCRIPT = standInScript(`${flavors.prod.command} ${NEW}`);
  const OLD_SCRIPT = standInScript(`${flavors.prod.command} ${OLD}`);
  let binary: string;

  beforeEach(async () => {
    await fsp.mkdir(path.join(home, "bin"));
    binary = await installStandIn(path.join(home, "bin"), flavors.prod.command, OLD_SCRIPT);
    const release = asRelease(NEW_SCRIPT);
    releases.routes.set(ARTIFACT_PATH, { body: release.gz });
    releases.routes.set(FEED_PATH, {
      body: {
        schemaVersion: 1,
        version: NEW,
        artifacts: { "linux-x64": { url: FEED_ARTIFACT_URL, sha256: release.sha256, size: release.size } },
      },
    });
  });

  const host = (overrides: Partial<UpdateHost> = {}): UpdateHost =>
    fakeUpdateHost({
      execPath: binary,
      fetch: (input, init) => fetch(String(input).replace(FEED_ARTIFACT_URL, `${releases.url}${ARTIFACT_PATH}`), init),
      ...overrides,
    });

  it("swaps in a newer Release and exits 11, so the service manager starts the new binary", async () => {
    server.files.set("a.md", "alpha");
    await enroll();
    // A temp of ours from a run that died two days ago: swept at start.
    const stale = path.join(home, "bin", `.${flavors.prod.command}.dead01.moat8-tmp`);
    await fsp.writeFile(stale, "partial");
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    await fsp.utimes(stale, twoDaysAgo, twoDaysAgo);
    output.length = 0;
    const lockedAtSwap: boolean[] = [];

    const code = await run(["watch"], build(), {
      updateHost: host({
        rename: async (from, to) => {
          lockedAtSwap.push(await isVaultLocked(path.join(vaultsDir(), "personal")));
          await fsp.rename(from, to);
        },
      }),
    });

    expect(code).toBe(11);
    expect(await fsp.readFile(binary, "utf8")).toBe(NEW_SCRIPT);
    expect(text()).toMatch(/updated to 0\.2\.0 — exiting 11/);
    expect(await exists(stale)).toBe(false);
    // The drain was the supervisor's stop — the Vault's loop reported stopped between the decision
    // and the swap — and the Vault's lock was already released when the swap ran.
    expect(text()).toMatch(/updating to 0\.2\.0[\s\S]*\] stopped\n[\s\S]*updated to 0\.2\.0/);
    expect(lockedAtSwap).toEqual([false, false]);
    const state = JSON.parse(await fsp.readFile(path.join(home, "config", "update-state.json"), "utf8")) as Record<string, unknown>;
    expect(state).toMatchObject({ lastAttemptedVersion: NEW, attempts: 0, lastError: null });
  });

  it("typed by hand, only says what is on offer — nothing would start it again after exit 11", async () => {
    await enroll();
    output.length = 0;

    const watching = run(["watch"], build(), { updateHost: host({ underService: () => false }) });
    await waitFor(() => text().includes("0.2.0 is available"));
    process.emit("SIGINT");

    expect(await watching).toBe(0);
    expect(await fsp.readFile(binary, "utf8")).toBe(OLD_SCRIPT);
    expect(releases.requests).not.toContain(ARTIFACT_PATH);
  });

  it("on macOS without a code requirement for its Flavor refuses, keeps syncing and says why", async () => {
    await enroll();
    output.length = 0;

    // Said outright rather than read off the prod row, which is pinned once the maintainer has done it.
    const unpinned = releases.build(OLD, { ...flavors.prod, codeRequirement: null });
    const watching = run(["watch"], unpinned, { updateHost: host({ platform: "darwin" }) });
    await waitFor(() => text().includes("no code requirement"));
    process.emit("SIGINT");

    expect(await watching).toBe(0);
    expect(await fsp.readFile(binary, "utf8")).toBe(OLD_SCRIPT);
    expect(releases.requests).not.toContain(ARTIFACT_PATH);

    output.length = 0;
    await cli("status");
    expect(text()).toMatch(/last error:\s+0\.2\.0 — this build carries no code requirement/);
  });

  it("goes back to syncing when the swap fails after the drain", async () => {
    server.files.set("a.md", "alpha");
    await enroll();
    let renames = 0;
    output.length = 0;

    const watching = run(["watch"], build(), {
      updateHost: host({
        rename: async (from, to) => {
          renames += 1;
          if (renames === 2) throw new Error("EIO: i/o error");
          await fsp.rename(from, to);
        },
      }),
    });
    // The drain stopped every loop before the swap; a pulse after the failure is a loop started again.
    await waitFor(() => /could not swap[\s\S]*pulse:/.test(text()));
    expect(await cli("enroll", SETUP_CODE, "--dir", vaultsDir(), "--label", "after-failure")).toBe(0);
    server.files.set("resumed.md", "added after enrollment, following failed update");
    await waitFor(() => exists(path.join(vaultsDir(), "after-failure", "resumed.md")));
    process.emit("SIGINT");

    expect(await watching).toBe(0);
    expect(await fsp.readFile(binary, "utf8")).toBe(OLD_SCRIPT);
  });
});

/**
 * The server's own floor (`426 client_too_old`), end to end: the service stays up, checks
 * at once, and either restarts into a Release that is past the floor or says why it cannot — and
 * never knocks on the server or the Feed again until its cadence says so.
 */
describe(`${flavors.prod.command} watch — the server refuses this version`, () => {
  const NEW = "0.2.0";
  const ARTIFACT_PATH = `/download/v${NEW}/moat8-linux-x64.gz`;
  const FEED_ARTIFACT_URL = "https://releases.invalid/moat8-linux-x64.gz";
  const NEW_SCRIPT = standInScript(`${flavors.prod.command} ${NEW}`);
  const OLD_SCRIPT = standInScript(`${flavors.prod.command} ${OLD}`);
  /** Far enough out that any check seen in a test was the one the refusal asked for. */
  const NO_SCHEDULED_CHECK = 60 * 60 * 1000;
  let binary: string;

  beforeEach(async () => {
    await fsp.mkdir(path.join(home, "bin"));
    binary = await installStandIn(path.join(home, "bin"), flavors.prod.command, OLD_SCRIPT);
    const release = asRelease(NEW_SCRIPT);
    releases.routes.set(ARTIFACT_PATH, { body: release.gz });
    releases.routes.set(FEED_PATH, {
      body: {
        schemaVersion: 1,
        version: NEW,
        artifacts: { "linux-x64": { url: FEED_ARTIFACT_URL, sha256: release.sha256, size: release.size } },
      },
    });
  });

  const host = (overrides: Partial<UpdateHost> = {}): UpdateHost =>
    fakeUpdateHost({
      execPath: binary,
      firstCheckDelayMs: NO_SCHEDULED_CHECK,
      fetch: (input, init) => fetch(String(input).replace(FEED_ARTIFACT_URL, `${releases.url}${ARTIFACT_PATH}`), init),
      ...overrides,
    });

  /** Enrolled against a server that accepts it; then that server raises its floor to `minimum`. */
  async function enrolledThenRefused(minimum: string): Promise<void> {
    server.files.set("a.md", "alpha");
    await enroll();
    await server.close();
    server = await startStubServer({
      setupCodes: { [SETUP_CODE]: { vaultId: "vault_1", token: "moat8_device_secret" } },
      minimumClientVersion: minimum,
    });
    server.files.set("a.md", "alpha");
    process.env["MOAT8_BASE_URL"] = server.url;
    output.length = 0;
  }

  it("checks at once and restarts into a Release past the floor (exit 11)", async () => {
    await enrolledThenRefused(NEW);

    const code = await run(["watch"], build(), { updateHost: host() });

    expect(code).toBe(11);
    expect(await fsp.readFile(binary, "utf8")).toBe(NEW_SCRIPT);
    expect(text()).toMatch(/refuses this version[\s\S]*checking for an update now[\s\S]*updated to 0\.2\.0/);
    expect(releases.requests).toContain(ARTIFACT_PATH);
  });

  it("with no update possible stays up, says why — `status` too — and knocks on neither the server nor the Feed again", async () => {
    await enrolledThenRefused("0.3.0");
    await editConfig({ updates: "off" });

    let ended = false;
    const watching = run(["watch"], build(), { updateHost: host() });
    void watching.then(() => {
      ended = true;
    });
    await waitFor(() => text().includes("has not updated"));
    // Long enough for a tight loop against either to show.
    await new Promise((resolve) => setTimeout(resolve, 1_500));

    expect(ended).toBe(false);
    expect(server.requests.filter((request) => request.path === "/api/device/pulse")).toHaveLength(1);
    expect(releases.requests.filter((request) => request === FEED_PATH)).toHaveLength(1);
    expect(text()).toMatch(/the server needs 0\.3\.0 or newer/);
    expect(text()).toMatch(/self-update is off \("updates": "off"/);
    expect(await fsp.readFile(binary, "utf8")).toBe(OLD_SCRIPT);

    output.length = 0;
    await cli("status");
    expect(text()).toMatch(/REFUSED by the server since .* — it needs 0\.3\.0 or newer; not syncing/);
    expect(text()).toMatch(/no update:\s+self-update is off/);

    process.emit("SIGINT");
    expect(await watching).toBe(0);
  });

  it("does not restart into a Release that is itself below the server's floor, and says so", async () => {
    await enrolledThenRefused("0.3.0");

    const watching = run(["watch"], build(), { updateHost: host() });
    await waitFor(() => text().includes("has not updated"));
    process.emit("SIGINT");

    expect(await watching).toBe(0);
    expect(text()).toMatch(/the newest Release, 0\.2\.0, is itself below the server's minimum 0\.3\.0/);
    expect(await fsp.readFile(binary, "utf8")).toBe(OLD_SCRIPT);
    expect(releases.requests).not.toContain(ARTIFACT_PATH);
  });

  it("still ends when the server, asked again, no longer accepts the Device at all", async () => {
    await enrolledThenRefused("0.3.0");
    await editConfig({ updates: "off" });

    // No SIGINT: a `401` on the way back is the end of this Device, refusal or not.
    const code = await run(["watch"], build(), {
      updateHost: host({
        refusalRetryDelayMs: () => {
          server.setMinimumClientVersion(null);
          server.revokeAllDevices();
          return 300;
        },
      }),
    });

    expect(code).toBe(0);
    expect(text()).toMatch(/no longer accepts this Device/);
  });

  it("asks the server again on its cadence, and syncs once the floor is lowered — no restart", async () => {
    await enrolledThenRefused("0.3.0");
    // Nothing newer than this one is published: the update check has nothing to offer.
    releases.routes.set(FEED_PATH, { body: feedFor(OLD) });
    server.files.set("b.md", "beta");
    let waits = 0;

    const watching = run(["watch"], build(), {
      updateHost: host({
        refusalRetryDelayMs: () => {
          waits += 1;
          // The operator lowers the floor while the Device waits out its cadence.
          server.setMinimumClientVersion(null);
          return 1_000;
        },
      }),
    });
    await waitFor(() => exists(path.join(vaultsDir(), "personal", "b.md")));
    await waitFor(() => text().includes("accepts 0.1.0 again"));
    process.emit("SIGINT");

    expect(await watching).toBe(0);
    expect(waits).toBe(1);
    expect(text()).toMatch(/nothing newer than 0\.1\.0 is published yet/);
    output.length = 0;
    await cli("status");
    expect(text()).not.toMatch(/REFUSED/);
  });
});

describe(`${flavors.prod.command} --help`, () => {
  it("documents the environment override", async () => {
    await run(["--help"], build());
    expect(text()).toMatch(/MOAT8_NO_SELF_UPDATE/);
  });
});

async function waitFor(condition: () => Promise<boolean> | boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for the CLI to make progress: " + text());
}
