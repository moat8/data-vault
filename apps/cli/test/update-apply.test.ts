import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flavors } from "../flavors.cjs";
import type { Flavor } from "../src/flavor.js";
import { type ApplyRequest, runUpdateCheck } from "../src/update/check.js";
import { DRAIN_DEADLINE_MS } from "../src/service/plan.js";
import { type ApplierOptions, createApplier, drainWithDeadline, sweepStaleTemps } from "../src/update/apply.js";
import type { UpdateHost } from "../src/update/host.js";
import { loadUpdateState } from "../src/update/state.js";
import { FEED_PATH, type ReleaseStub, startReleaseStub } from "./support/release-stub.js";
import { type RecordedHost, asRelease, fakeUpdateHost, installStandIn, standInScript } from "./support/stand-in.js";

/**
 * Applying an update, from the outside (the spec's seam 3): a Release served by a local stub, a
 * shell script standing in for the installed binary, the signature check injected. What is observed
 * is what a person would find afterwards — which script sits at the binary's path, what is left
 * beside it — and what the applier answered. Every path is under a temp dir; nothing real is
 * downloaded, executed or verified.
 */

const OLD = "0.1.0";
const NEW = "0.2.0";
const ARTIFACT_PATH = "/download/v0.2.0/moat8-linux-x64.gz";

let stub: ReleaseStub;
let root: string;
let binDir: string;
let target: string;
let drained: string[];
let logged: string[];

const ORIGINAL = standInScript(`${flavors.prod.command} ${OLD}`);
const GOOD = standInScript(`${flavors.prod.command} ${NEW}`);

beforeEach(async () => {
  stub = await startReleaseStub();
  root = await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-update-apply-"));
  binDir = path.join(root, "bin");
  await fsp.mkdir(binDir);
  target = await installStandIn(binDir, flavors.prod.command, ORIGINAL);
  drained = [];
  logged = [];
});

afterEach(async () => {
  await stub.close();
  await fsp.rm(root, { recursive: true, force: true });
});

/** Serve `script` as the Release's artifact and describe it as the Feed would. */
function publish(script: string, overrides: Partial<ApplyRequest["artifact"]> = {}): ApplyRequest["artifact"] {
  const release = asRelease(script);
  stub.routes.set(ARTIFACT_PATH, { body: release.gz });
  return { url: `${stub.url}${ARTIFACT_PATH}`, sha256: release.sha256, size: release.size, ...overrides };
}

function applier(
  overrides: Partial<Omit<ApplierOptions, "host">> & { host?: Partial<UpdateHost> } = {},
): { apply: ReturnType<typeof createApplier>; host: RecordedHost } {
  const host = fakeUpdateHost({ execPath: target, ...overrides.host });
  const apply = createApplier({
    flavor: flavors.prod,
    target,
    lockFile: path.join(root, "update.lock"),
    drain: async () => {
      // What the binary's path held when the service reached its safe boundary.
      drained.push(await fsp.readFile(target, "utf8"));
    },
    log: { info: (line) => logged.push(line), warn: (line) => logged.push(line) },
    ...overrides,
    host,
  });
  return { apply, host };
}

async function leftovers(): Promise<string[]> {
  return (await fsp.readdir(binDir)).filter((name) => name !== flavors.prod.command).sort();
}

describe("a good Release", () => {
  it("is downloaded, verified, smoke-tested, drained for and swapped in", async () => {
    const artifact = publish(GOOD);

    const result = await applier().apply({ version: NEW, artifact, belowFloor: false });

    expect(result).toEqual({ ok: true });
    expect(await fsp.readFile(target, "utf8")).toBe(GOOD);
    // Executable: the artifact does not carry the bit, the applier sets it.
    expect((await fsp.stat(target)).mode & 0o111).not.toBe(0);
    // The drain ran once, with the original still in place — the swap came after it.
    expect(drained).toEqual([ORIGINAL]);
    expect(await leftovers()).toEqual([]);
  });
});

/**
 * Every way an update can be refused leaves the running binary exactly as it was, nothing of ours
 * beside it, and the service never drained — so no Vault stopped syncing for an update that did not
 * happen. What each refusal says is what `status` shows as the version's last error.
 */
describe("a Release that is refused", () => {
  const withRequirement: Flavor = { ...flavors.prod, codeRequirement: 'identifier "test.requirement"' };

  const refusals: Array<{
    name: string;
    arrange: () => { request: ApplyRequest; options?: Parameters<typeof applier>[0] };
    reason: RegExp;
  }> = [
    {
      name: "a download whose sha256 is not the Feed's",
      arrange: () => ({ request: { version: NEW, artifact: publish(GOOD, { sha256: "e".repeat(64) }), belowFloor: false } }),
      reason: /sha256 mismatch/,
    },
    {
      name: "a download that fails its smoke test",
      arrange: () => ({
        request: { version: NEW, artifact: publish(standInScript("Segmentation fault", { exitCode: 139 })), belowFloor: false },
      }),
      reason: /smoke test.*exited 139/,
    },
    {
      name: "a download that reports another version",
      arrange: () => ({
        request: { version: NEW, artifact: publish(standInScript(`${flavors.prod.command} 0.1.9`)), belowFloor: false },
      }),
      reason: /answers "moat8 0\.1\.9"/,
    },
    {
      name: "the other Flavor's binary",
      arrange: () => ({
        request: { version: NEW, artifact: publish(standInScript(`${flavors.dev.command} ${NEW}`)), belowFloor: false },
      }),
      reason: /not "moat8 0\.2\.0"/,
    },
    {
      name: "a download that is not a gzip",
      arrange: () => {
        const artifact = publish(GOOD);
        const raw = Buffer.from(GOOD);
        stub.routes.set(ARTIFACT_PATH, { body: raw });
        return {
          request: {
            version: NEW,
            artifact: { ...artifact, sha256: asRelease(GOOD).sha256, size: raw.length + 64 },
            belowFloor: false,
          },
        };
      },
      reason: /download failed/,
    },
    {
      name: "a download larger than the Feed says",
      arrange: () => ({ request: { version: NEW, artifact: publish(GOOD, { size: 8 }), belowFloor: false } }),
      reason: /larger than the 8 bytes/,
    },
    {
      name: "an artifact the server does not have",
      arrange: () => {
        const artifact = publish(GOOD);
        stub.routes.delete(ARTIFACT_PATH);
        return { request: { version: NEW, artifact, belowFloor: false } };
      },
      reason: /answered 404/,
    },
    {
      name: "a disk without room for it",
      // Four times a petabyte: no disk the suite runs on has that free.
      arrange: () => ({ request: { version: NEW, artifact: publish(GOOD, { size: 2 ** 50 }), belowFloor: false } }),
      reason: /not enough free space/,
    },
    {
      name: "on macOS, a download our signature check refuses",
      arrange: () => ({
        request: { version: NEW, artifact: publish(GOOD), belowFloor: false },
        options: {
          flavor: withRequirement,
          host: { platform: "darwin", verifySignature: async () => "code failed to satisfy specified code requirement(s)" },
        },
      }),
      reason: /not signed by us as moat8: code failed to satisfy/,
    },
    {
      name: "the first rename failing",
      arrange: () => ({
        request: { version: NEW, artifact: publish(GOOD), belowFloor: false },
        options: {
          host: {
            rename: async () => {
              throw new Error("EACCES: permission denied");
            },
          },
        },
      }),
      reason: /could not swap.*EACCES/,
    },
  ];

  it.each(refusals)("$name leaves the original in place", async ({ arrange, reason }) => {
    const { request, options } = arrange();

    const result = await applier(options).apply(request);

    expect(result).toEqual({ ok: false, reason: expect.stringMatching(reason) });
    expect(await fsp.readFile(target, "utf8")).toBe(ORIGINAL);
    expect(await leftovers()).toEqual([]);
  });

  it("drains the service only for a download that passed every check", async () => {
    await applier().apply({ version: NEW, artifact: publish(GOOD, { sha256: "e".repeat(64) }), belowFloor: false });
    await applier().apply({ version: NEW, artifact: publish(standInScript("nope", { exitCode: 1 })), belowFloor: false });

    expect(drained).toEqual([]);
  });
});

/**
 * The applier behind a real check: what it refuses lands in `update-state.json` against that version
 * and feeds the 1 h → 4 h → 24 h back-off, so a bad Release is neither retried every check nor
 * downloaded again before its rung is up.
 */
describe("a refusal, as the check records it", () => {
  const HOUR = 60 * 60 * 1000;
  const NOW = Date.parse("2026-09-10T12:00:00.000Z");
  /** Where the Feed says the artifact is — `https://`, as the Feed requires — and where it really is. */
  const FEED_ARTIFACT_URL = "https://releases.invalid/moat8-linux-x64.gz";

  it("is remembered for the version, held off for an hour, and never touches the binary", async () => {
    const release = asRelease(GOOD);
    stub.routes.set(ARTIFACT_PATH, { body: release.gz });
    stub.routes.set(FEED_PATH, {
      body: {
        schemaVersion: 1,
        version: NEW,
        artifacts: { "linux-x64": { url: FEED_ARTIFACT_URL, sha256: "e".repeat(64), size: release.size } },
      },
    });
    const { apply } = applier({
      host: { fetch: (input, init) => fetch(String(input).replace(FEED_ARTIFACT_URL, `${stub.url}${ARTIFACT_PATH}`), init) },
    });
    const stateFile = path.join(root, "update-state.json");
    let now = NOW;
    const check = (): ReturnType<typeof runUpdateCheck> =>
      runUpdateCheck({
        build: stub.build(OLD),
        stateFile,
        settings: async () => ({ updates: undefined, pinnedVersion: undefined }),
        env: {},
        target: "linux-x64",
        now: () => now,
        log: { info: (line) => logged.push(line), warn: (line) => logged.push(line) },
        apply,
      });

    expect((await check()).outcome).toBe("failed");
    expect(await loadUpdateState(stateFile)).toMatchObject({
      lastAttemptedVersion: NEW,
      attempts: 1,
      lastError: expect.stringMatching(/sha256 mismatch/),
    });
    expect(await fsp.readFile(target, "utf8")).toBe(ORIGINAL);

    const downloads = (): number => stub.requests.filter((request) => request === ARTIFACT_PATH).length;
    expect(downloads()).toBe(1);
    now += HOUR / 2;
    expect((await check()).outcome).toBe("held-off");
    expect(downloads()).toBe(1);
    now += HOUR / 2;
    expect((await check()).outcome).toBe("failed");
    expect(downloads()).toBe(2);
    expect((await loadUpdateState(stateFile)).attempts).toBe(2);
  });
});

describe("the swap", () => {
  it("puts the original back when the second rename fails", async () => {
    let renames = 0;
    const { apply } = applier({
      host: {
        rename: async (from, to) => {
          renames += 1;
          if (renames === 2) throw new Error("EIO: i/o error");
          await fsp.rename(from, to);
        },
      },
    });

    const result = await apply({ version: NEW, artifact: publish(GOOD), belowFloor: false });

    expect(result).toEqual({ ok: false, reason: expect.stringMatching(/could not swap.*EIO/) });
    expect(renames).toBe(3);
    expect(await fsp.readFile(target, "utf8")).toBe(ORIGINAL);
    expect(await leftovers()).toEqual([]);
  });

  it("says where the original is when putting it back fails too", async () => {
    let renames = 0;
    const { apply } = applier({
      host: {
        rename: async (from, to) => {
          renames += 1;
          if (renames >= 2) throw new Error(`EIO on rename ${renames}`);
          await fsp.rename(from, to);
        },
      },
    });

    const result = await apply({ version: NEW, artifact: publish(GOOD), belowFloor: false });

    expect(result).toEqual({
      ok: false,
      reason: expect.stringContaining(`putting the original back failed too (EIO on rename 3) — it is at ${target}.old`),
    });
    expect(await fsp.readFile(`${target}.old`, "utf8")).toBe(ORIGINAL);
  });

  it("replaces a `.old` left behind by a run that died between the two renames", async () => {
    await fsp.writeFile(`${target}.old`, "stale");

    expect(await applier().apply({ version: NEW, artifact: publish(GOOD), belowFloor: false })).toEqual({ ok: true });
    expect(await leftovers()).toEqual([]);
  });
});

describe("the signature check", () => {
  it("on macOS asks about the staged download, against the Flavor's own requirement", async () => {
    const flavor: Flavor = { ...flavors.prod, codeRequirement: 'identifier "test.requirement" and anchor apple generic' };
    const { apply, host } = applier({ flavor, host: { platform: "darwin" } });

    expect(await apply({ version: NEW, artifact: publish(GOOD), belowFloor: false })).toEqual({ ok: true });

    expect(host.verified).toHaveLength(1);
    expect(host.verified[0]?.requirement).toBe(flavor.codeRequirement);
    // The staged file beside the binary — never the binary that is running.
    expect(path.dirname(host.verified[0]?.file ?? "")).toBe(binDir);
    expect(host.verified[0]?.file).not.toBe(target);
  });

  it("on macOS refuses outright when the build carries no requirement for its Flavor, and says why", async () => {
    const { apply, host } = applier({ flavor: { ...flavors.prod, codeRequirement: null }, host: { platform: "darwin" } });
    const artifact = publish(GOOD);

    const result = await apply({ version: NEW, artifact, belowFloor: false });

    expect(result).toEqual({ ok: false, reason: expect.stringMatching(/no code requirement for the prod Flavor/) });
    expect(result).toEqual({ ok: false, reason: expect.stringContaining(flavors.prod.installerUrl) });
    // Refused before a byte was fetched — and the check was not skipped instead.
    expect(stub.requests).not.toContain(ARTIFACT_PATH);
    expect(host.verified).toEqual([]);
    expect(await fsp.readFile(target, "utf8")).toBe(ORIGINAL);
  });

  it("is not asked on Linux, where there is nothing to check — the sha256 is the whole story", async () => {
    const { apply, host } = applier({ flavor: { ...flavors.prod, codeRequirement: null }, host: { platform: "linux" } });

    expect(await apply({ version: NEW, artifact: publish(GOOD), belowFloor: false })).toEqual({ ok: true });
    expect(host.verified).toEqual([]);
  });
});

describe("the lock", () => {
  it("lets one apply run at a time — the second is busy, not failed, and touches nothing", async () => {
    const artifact = publish(GOOD);
    let inDrain: () => void = () => {};
    const draining = new Promise<void>((resolve) => {
      inDrain = resolve;
    });
    let finishDrain: () => void = () => {};
    const drainHeld = new Promise<void>((resolve) => {
      finishDrain = resolve;
    });
    const first = applier({
      drain: async () => {
        inDrain();
        await drainHeld;
      },
    }).apply({ version: NEW, artifact, belowFloor: false });

    await draining;
    const requestsBefore = stub.requests.length;
    const second = await applier().apply({ version: NEW, artifact, belowFloor: false });

    expect(second).toEqual({ ok: false, busy: true });
    expect(stub.requests.length).toBe(requestsBefore);
    finishDrain();
    expect(await first).toEqual({ ok: true });
    expect(await fsp.readFile(target, "utf8")).toBe(GOOD);
  });
});

describe("a stop", () => {
  it("in the middle of the download abandons the attempt and leaves nothing behind", async () => {
    const controller = new AbortController();
    const artifact = publish(GOOD);
    const { apply } = applier({
      host: {
        fetch: async (input, init) => {
          controller.abort();
          return await fetch(input, init);
        },
      },
    });

    const result = await apply({ version: NEW, artifact, belowFloor: false, signal: controller.signal });

    expect(result).toEqual({ ok: false, reason: "stopped" });
    expect(await fsp.readFile(target, "utf8")).toBe(ORIGINAL);
    expect(await leftovers()).toEqual([]);
  });

  it("during the drain means the service is shutting down: it keeps the binary it has", async () => {
    const controller = new AbortController();
    const { apply } = applier({
      drain: async () => {
        controller.abort();
      },
    });

    const result = await apply({ version: NEW, artifact: publish(GOOD), belowFloor: false, signal: controller.signal });

    expect(result).toEqual({ ok: false, reason: "stopped" });
    expect(await fsp.readFile(target, "utf8")).toBe(ORIGINAL);
    expect(await leftovers()).toEqual([]);
  });

  it("a drain that fails cancels the swap, and is not the Release's fault — nothing is counted against it", async () => {
    const { apply } = applier({
      drain: async () => {
        throw new Error("the supervisor is wedged");
      },
    });

    const result = await apply({ version: NEW, artifact: publish(GOOD), belowFloor: false });

    expect(result).toEqual({ ok: false, busy: true });
    expect(logged.join("\n")).toMatch(/safe moment.*wedged/);
    expect(await fsp.readFile(target, "utf8")).toBe(ORIGINAL);
    expect(await leftovers()).toEqual([]);
  });
});

/**
 * The drain is the supervisor's stop raced against 90 s: the stop is awaited when it
 * lands, and when it does not, the swap goes ahead at the deadline with a warning.
 */
describe("drainWithDeadline", () => {
  it("is done as soon as the stop is", async () => {
    const lapses: string[] = [];
    let stopped = false;

    await drainWithDeadline(
      async () => {
        stopped = true;
      },
      () => lapses.push("lapsed"),
    );

    expect(stopped).toBe(true);
    expect(lapses).toEqual([]);
  });

  it("fails the attempt at the deadline without authorizing a swap", async () => {
    vi.useFakeTimers();
    try {
      const lapses: string[] = [];
      let done = false;
      const drain = drainWithDeadline(
        () => new Promise<void>(() => undefined),
        () => lapses.push("lapsed"),
      ).then(() => { done = true; }, error => error);

      await vi.advanceTimersByTimeAsync(DRAIN_DEADLINE_MS - 1);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await drain).toBeInstanceOf(Error);
      expect(done).toBe(false);
      expect(lapses).toEqual(["lapsed"]);
    } finally {
      vi.useRealTimers();
    }
  });

});

/**
 * Our own stale temps are swept when the Background service starts: only this binary's, and only
 * those older than a day — a younger one may be a download in flight in another process.
 */
describe("sweepStaleTemps", () => {
  const DAY = 24 * 60 * 60 * 1000;

  async function temp(name: string, ageMs: number): Promise<string> {
    const file = path.join(binDir, name);
    await fsp.writeFile(file, "partial");
    const when = new Date(Date.now() - ageMs);
    await fsp.utimes(file, when, when);
    return file;
  }

  it("removes this binary's temps older than a day, and nothing else", async () => {
    const stale = await temp(`.${flavors.prod.command}.a1b2c3.moat8-tmp`, 2 * DAY);
    await temp(`.${flavors.prod.command}.d4e5f6.moat8-tmp`, DAY / 2);
    await temp(`.${flavors.dev.command}.a1b2c3.moat8-tmp`, 2 * DAY);
    await temp("notes.txt", 2 * DAY);

    expect(await sweepStaleTemps(target)).toEqual([stale]);
    expect(await leftovers()).toEqual([
      `.${flavors.dev.command}.a1b2c3.moat8-tmp`,
      `.${flavors.prod.command}.d4e5f6.moat8-tmp`,
      "notes.txt",
    ]);
  });

  it("never throws, even for a directory that is gone", async () => {
    expect(await sweepStaleTemps(path.join(root, "nowhere", flavors.prod.command))).toEqual([]);
  });
});
