import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flavors } from "../flavors.cjs";
import { CHECK_INTERVAL_MS, CHECK_JITTER_MS, FIRST_CHECK_DELAY_MS } from "../src/update/decide.js";
import {
  type ApplyUpdate,
  type UpdateCheckOptions,
  runUpdateCheck,
  selfUpdateTarget,
  startUpdateChecker,
} from "../src/update/check.js";
import { loadUpdateState, saveUpdateState, emptyUpdateState } from "../src/update/state.js";
import { FEED_PATH, POLICY_PATH, type ReleaseStub, feedFor, startReleaseStub } from "./support/release-stub.js";

/**
 * One update check, from the outside: a Feed and a Policy served by a local stub in, a decision and
 * `update-state.json` out. The stub is reached through the Flavor row's own addresses — the only
 * way the updater knows where to look. Nothing is downloaded or executed: applying is out of scope,
 * and here it is a stand-in function.
 */

let stub: ReleaseStub;
let root: string;
let stateFile: string;
let logged: string[];
const HOUR = 60 * 60 * 1000;
const NOW = Date.parse("2026-09-10T12:00:00.000Z");

beforeEach(async () => {
  stub = await startReleaseStub();
  root = await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-update-check-"));
  stateFile = path.join(root, "update-state.json");
  logged = [];
});

afterEach(async () => {
  await stub.close();
  await fsp.rm(root, { recursive: true, force: true });
});

const options = (overrides: Partial<UpdateCheckOptions> = {}): UpdateCheckOptions => ({
  build: stub.build("0.1.0"),
  stateFile,
  settings: async () => ({ updates: undefined, pinnedVersion: undefined }),
  env: {},
  target: "linux-x64",
  now: () => NOW,
  log: { info: (line) => logged.push(line), warn: (line) => logged.push(line) },
  ...overrides,
});

describe("runUpdateCheck", () => {
  it("reads the Feed and the Policy at the Flavor's addresses, and nothing else", async () => {
    stub.routes.set(FEED_PATH, { body: feedFor("0.2.0") });
    stub.routes.set(POLICY_PATH, { body: { minSupportedVersion: "0.0.0" } });

    const result = await runUpdateCheck(options());

    expect(result.decision).toMatchObject({ action: "apply", version: "0.2.0" });
    expect([...stub.requests].sort()).toEqual([FEED_PATH, POLICY_PATH].sort());
  });

  it("remembers what it saw in the state file, so `status` and the gate never fetch", async () => {
    stub.routes.set(FEED_PATH, { body: feedFor("0.2.0") });
    stub.routes.set(POLICY_PATH, { body: { minSupportedVersion: "0.1.5", message: "please update" } });

    await runUpdateCheck(options());

    expect(await loadUpdateState(stateFile)).toMatchObject({
      lastCheckedAt: NOW,
      latestVersion: "0.2.0",
      minSupportedVersion: "0.1.5",
      policyMessage: "please update",
    });
  });

  it("reads a missing Policy as no floor — the normal state of a repo that never needed one", async () => {
    stub.routes.set(FEED_PATH, { body: feedFor("0.1.0") });

    const result = await runUpdateCheck(options({ settings: async () => ({ updates: "off", pinnedVersion: undefined }) }));

    expect(result.decision).toEqual({ action: "none", reason: "off", belowFloor: false });
    expect((await loadUpdateState(stateFile)).minSupportedVersion).toBeNull();
  });

  it("reads a Policy that is not JSON as no floor, and a Feed with an unknown schema as no Feed", async () => {
    stub.routes.set(FEED_PATH, { body: { ...(feedFor("0.2.0") as object), schemaVersion: 2 } });
    stub.routes.set(POLICY_PATH, { body: "<!doctype html>" });

    const result = await runUpdateCheck(options());

    expect(result.decision).toEqual({ action: "none", reason: "no-feed", belowFloor: false });
    expect(await loadUpdateState(stateFile)).toMatchObject({ latestVersion: null, minSupportedVersion: null });
  });

  it("survives an unreachable server: no Feed, no floor, no throw", async () => {
    const build = stub.build("0.1.0");
    await stub.close();

    const result = await runUpdateCheck(options({ build }));

    expect(result.decision).toEqual({ action: "none", reason: "no-feed", belowFloor: false });
  });

  it("parks below the floor with updates off, and says so in the log on every check", async () => {
    stub.routes.set(FEED_PATH, { body: feedFor("0.3.0") });
    stub.routes.set(POLICY_PATH, { body: { minSupportedVersion: "0.2.0" } });
    const off = options({ settings: async () => ({ updates: "off", pinnedVersion: undefined }) });

    expect((await runUpdateCheck(off)).decision.action).toBe("park");
    expect((await runUpdateCheck(off)).decision.action).toBe("park");

    expect(logged.filter((line) => line.includes("parked — not syncing"))).toHaveLength(2);
  });

  it("lets the environment override win over a config that says auto", async () => {
    stub.routes.set(FEED_PATH, { body: feedFor("0.3.0") });
    stub.routes.set(POLICY_PATH, { body: { minSupportedVersion: "0.2.0" } });

    const result = await runUpdateCheck(options({ env: { MOAT8_NO_SELF_UPDATE: "1" } }));

    expect(result.decision).toMatchObject({ action: "park", reason: "env" });
  });

  it("reads the setting afresh on every check, so editing the config needs no restart", async () => {
    stub.routes.set(FEED_PATH, { body: feedFor("0.3.0") });
    let updates: "auto" | "off" = "off";
    const check = options({ settings: async () => ({ updates, pinnedVersion: undefined }) });

    expect((await runUpdateCheck(check)).decision.action).toBe("none");
    updates = "auto";
    expect((await runUpdateCheck(check)).decision.action).toBe("apply");
  });

  it("remembers nothing from a check that was stopped midway — the floor it had stays", async () => {
    // A service stopped mid-check sees both fetches fail. Saving that as "no floor" would un-park a
    // parked Device on its restart — exactly what seeding the gate from disk exists to prevent.
    const remembered = { ...emptyUpdateState(), lastCheckedAt: NOW - HOUR, minSupportedVersion: "0.2.0", latestVersion: "0.3.0" };
    await saveUpdateState(stateFile, remembered);
    stub.routes.set(POLICY_PATH, { body: { minSupportedVersion: "0.2.0" } });
    const controller = new AbortController();
    controller.abort();

    await expect(runUpdateCheck(options({ signal: controller.signal }))).rejects.toThrow();

    expect(await loadUpdateState(stateFile)).toEqual(remembered);
    expect(logged).toEqual([]);
  });

  it("asks for this platform's artifact — a Feed with nothing for it offers nothing", async () => {
    stub.routes.set(FEED_PATH, { body: feedFor("0.2.0", ["darwin-arm64"]) });

    expect((await runUpdateCheck(options({ target: "linux-arm64" }))).decision).toMatchObject({
      action: "none",
      reason: "no-artifact",
    });
  });

  describe("with an update on offer and no way to apply it yet", () => {
    it("records the decision and says what is on offer, without counting an attempt", async () => {
      stub.routes.set(FEED_PATH, { body: feedFor("0.2.0") });

      const result = await runUpdateCheck(options());

      expect(result).toMatchObject({ decision: { action: "apply" }, outcome: "not-attempted" });
      expect(logged.join("\n")).toMatch(/0\.2\.0 is available/);
      expect(await loadUpdateState(stateFile)).toMatchObject({ latestVersion: "0.2.0", attempts: 0, lastAttemptedVersion: null });
    });
  });

  /**
   * `apply` receives the decision's version and artifact, and the
   * check owns the bookkeeping around it — the attempt, the failure count, the back-off.
   */
  describe("with an applier", () => {
    beforeEach(() => {
      stub.routes.set(FEED_PATH, { body: feedFor("0.2.0") });
    });

    it("hands it the version and this platform's artifact, and reports it applied", async () => {
      const apply = vi.fn<ApplyUpdate>(async () => ({ ok: true }));

      const result = await runUpdateCheck(options({ apply }));

      expect(result.outcome).toBe("applied");
      expect(apply).toHaveBeenCalledWith(
        expect.objectContaining({
          version: "0.2.0",
          artifact: expect.objectContaining({ url: "https://example.invalid/v0.2.0/cli-linux-x64.gz" }),
        }),
      );
      expect(await loadUpdateState(stateFile)).toMatchObject({ lastAttemptedVersion: "0.2.0", attempts: 0, lastError: null });
    });

    it("remembers a failure, and holds off for an hour before trying that version again", async () => {
      const apply = vi.fn<ApplyUpdate>(async () => ({ ok: false, reason: "sha256 mismatch" }));
      let now = NOW;

      expect((await runUpdateCheck(options({ apply, now: () => now }))).outcome).toBe("failed");
      expect(await loadUpdateState(stateFile)).toMatchObject({ attempts: 1, lastError: "sha256 mismatch" });
      expect(logged.join("\n")).toMatch(/sha256 mismatch/);

      now += HOUR - 1;
      expect((await runUpdateCheck(options({ apply, now: () => now }))).outcome).toBe("held-off");
      now += 1;
      expect((await runUpdateCheck(options({ apply, now: () => now }))).outcome).toBe("failed");
      expect(apply).toHaveBeenCalledTimes(2);
      expect((await loadUpdateState(stateFile)).attempts).toBe(2);
    });

    it("keeps the back-off across a restart — the state is on disk, not in memory", async () => {
      await saveUpdateState(stateFile, {
        ...emptyUpdateState(),
        lastAttemptedVersion: "0.2.0",
        lastAttemptedAt: NOW - 3 * HOUR,
        attempts: 2,
        lastError: "smoke test failed",
      });
      const apply = vi.fn<ApplyUpdate>(async () => ({ ok: true }));

      expect((await runUpdateCheck(options({ apply }))).outcome).toBe("held-off");
      expect(apply).not.toHaveBeenCalled();
    });

    it("does not burn a rung of the ladder, nor restart one, when another process holds the swap", async () => {
      const failedAt = NOW - 2 * HOUR;
      await saveUpdateState(stateFile, {
        ...emptyUpdateState(),
        lastAttemptedVersion: "0.2.0",
        lastAttemptedAt: failedAt,
        attempts: 1,
        lastError: "sha256 mismatch",
      });
      const apply = vi.fn<ApplyUpdate>(async () => ({ ok: false, busy: true }));

      expect((await runUpdateCheck(options({ apply }))).outcome).toBe("busy");
      expect(await loadUpdateState(stateFile)).toMatchObject({
        attempts: 1,
        lastAttemptedAt: failedAt,
        lastError: "sha256 mismatch",
      });
    });

    it("counts nothing against a version whose apply was cut short by a stop — the service was shutting down", async () => {
      const failedAt = NOW - 2 * HOUR;
      const before = {
        ...emptyUpdateState(),
        lastAttemptedVersion: "0.2.0",
        lastAttemptedAt: failedAt,
        attempts: 1,
        lastError: "sha256 mismatch",
      };
      await saveUpdateState(stateFile, before);
      const controller = new AbortController();
      const apply = vi.fn<ApplyUpdate>(async () => {
        controller.abort();
        return { ok: false, reason: "stopped" };
      });

      await expect(runUpdateCheck(options({ apply, signal: controller.signal }))).rejects.toThrow();

      expect(apply).toHaveBeenCalledOnce();
      expect(await loadUpdateState(stateFile)).toMatchObject({
        attempts: 1,
        lastAttemptedAt: failedAt,
        lastError: "sha256 mismatch",
      });
      expect(logged.join("\n")).not.toMatch(/failed/);
    });
  });
});

describe("startUpdateChecker — the cadence", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("checks shortly after start, then every hour ±5 minutes, drawn afresh each cycle", async () => {
    const check = vi.fn(async () => undefined);
    const draws = [0, 1 - Number.EPSILON];
    const checker = startUpdateChecker({ check, random: () => draws.shift() ?? 0.5 });

    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS - 1);
    expect(check).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledTimes(1);

    // First draw: the short end of the envelope.
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS - CHECK_JITTER_MS);
    expect(check).toHaveBeenCalledTimes(2);
    // Second draw: the long end — so the jitter really is redrawn, not fixed at the first cycle.
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS - CHECK_JITTER_MS);
    expect(check).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2 * CHECK_JITTER_MS);
    expect(check).toHaveBeenCalledTimes(3);

    checker.stop();
  });

  it("keeps its schedule after a check that throws", async () => {
    const check = vi.fn(async () => {
      throw new Error("boom");
    });
    const checker = startUpdateChecker({ check, random: () => 0.5 });

    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS + CHECK_INTERVAL_MS);
    expect(check).toHaveBeenCalledTimes(2);
    checker.stop();
  });

  it("checks at once when asked — what a server's 426 asks for — and keeps its cadence from there", async () => {
    const check = vi.fn(async () => undefined);
    const checker = startUpdateChecker({ check, random: () => 0.5 });

    checker.checkNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledTimes(1);

    // The first check was brought forward, not doubled: nothing more at the one-minute mark.
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS);
    expect(check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS - FIRST_CHECK_DELAY_MS);
    expect(check).toHaveBeenCalledTimes(2);
    checker.stop();
  });

  it("does not start a second check while one is in flight, nor any after a stop", async () => {
    let release: () => void = () => undefined;
    const check = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const checker = startUpdateChecker({ check, random: () => 0.5 });

    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS);
    expect(check).toHaveBeenCalledTimes(1);
    checker.checkNow();
    checker.checkNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(check).toHaveBeenCalledTimes(1);

    release();
    await vi.advanceTimersByTimeAsync(0);
    checker.stop();
    checker.checkNow();
    await vi.advanceTimersByTimeAsync(10 * CHECK_INTERVAL_MS);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("stops for good, and aborts a check in flight", async () => {
    let signal: AbortSignal | undefined;
    const check = vi.fn(async (given: AbortSignal) => {
      signal = given;
      await new Promise(() => undefined);
    });
    const checker = startUpdateChecker({ check, random: () => 0.5 });

    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS);
    checker.stop();
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(10 * CHECK_INTERVAL_MS);
    expect(check).toHaveBeenCalledTimes(1);
  });
});

/**
 * Only a single executable at a path this user can write ever checks: run from a
 * checkout, `process.execPath` is Node itself, and replacing that would be replacing somebody else's
 * program; a binary in a root-owned directory could never be swapped anyway.
 */
describe("selfUpdateTarget", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-self-update-"));
  });
  afterEach(async () => {
    await fsp.chmod(dir, 0o755).catch(() => undefined);
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it("is the binary itself when it is a single executable in a directory we can write", async () => {
    const binary = path.join(dir, flavors.prod.command);
    await fsp.writeFile(binary, "#!/bin/sh\n", { mode: 0o755 });

    expect(await selfUpdateTarget({ singleExecutable: true, execPath: binary })).toEqual({ ok: true, path: binary });
  });

  it("refuses an unbundled run — the executable there is Node", async () => {
    expect(await selfUpdateTarget({ singleExecutable: false, execPath: process.execPath })).toEqual({
      ok: false,
      reason: "not-single-executable",
    });
  });

  it("refuses a binary whose directory it cannot write, and says where", async () => {
    const binary = path.join(dir, flavors.prod.command);
    await fsp.writeFile(binary, "#!/bin/sh\n", { mode: 0o755 });
    await fsp.chmod(dir, 0o555);

    expect(await selfUpdateTarget({ singleExecutable: true, execPath: binary })).toEqual({
      ok: false,
      reason: "not-writable",
      path: binary,
    });
  });
});
