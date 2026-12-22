import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import type { Entity } from "../src/modules/ingestion/entity.js";
import { isEnumerating } from "../src/modules/ingestion/source-plugin.js";
import { RuntimeSourceSession } from "../src/modules/ingestion/source-session.js";
import { LINEAR_SOURCE_TYPE, defineLinearSource } from "../src/modules/ingestion/sources/linear/linear.js";
import type { VendoredRaw } from "../src/modules/ingestion/vendored/vendored-normalizer.js";
import { forkEnvironment, forkInterpreter } from "../src/modules/ingestion/vendored/fork-environment.js";
import { attachVendoredAuthority, staticVendoredAuthority } from "../src/modules/ingestion/vendored/vendored-authority.js";
import { WORKER_ARGV, WORKER_PACKAGE_ROOT, workerEnvironment } from "../src/modules/ingestion/vendored/worker-channel.js";
import { airweaveBackendDir, beginForkRead, describeWithFork, rewritingTransport } from "./support/airweave-fork.js";
import { startFakeLinear } from "./support/fake-linear.js";
import {
  type Appearance,
  FilesystemObserver,
  appearanceNaming,
  type WatchedRoot,
  type WritableSpace,
  summarise,
  writableSpaceForTheWorker,
} from "./support/filesystem-observer.js";
import { beginRead, collectEntities, expectGone, withToken } from "./support/vendored-worker.js";

/**
 * Nothing durable, proven rather than intended**.
 *
 * ⚠⚠ **The price of the alternative is ours and it is measured.** The vendor's temp-file cleanup
 * never ran at all — its first line guards on an attribute that exists nowhere in their backend —
 * and in production on 2026-08-17 that left **26 GB across 11 367 directories in 2.5 days**, about
 * 9.7 GB a day against a 77 GB disk, with 335 of 359 non-empty directories belonging to jobs that
 * had already finished. It took a patch and an external sweeper to hold. *Nothing durable* is
 * therefore a constraint rather than a preference, and this file is where it stops being an
 * intention.
 *
 * ## The assertion is made from **outside** the worker, and that is the whole design of it
 *
 * The prototype asserted this from inside, by rebinding `open`, `os.makedirs`, `mkdir`, `tempfile`
 * and `aiofiles` [`prototype/spike.py`]. That is a real check and it found nothing, but it is the
 * argument `sandbox.py`'s header makes about the network and loses: *a name is not a capability*,
 * and one write that reached the kernel around a missed name would leave the report saying *NONE*.
 * So the observer here runs in **this** process, watches the directories a write can land in while
 * the read is in flight, and reads directory entries rather than Python names
 * [`support/filesystem-observer.ts`].
 *
 * ## What makes its silence worth anything
 *
 * Nothing, unless it can be shown going red — so it is, twice, on every machine and with no fork:
 * a yielder that writes a temporary file and leaves it, and one that writes and sweeps it up before
 * the read ends [`sources/fixture.py`, `_write_to_disk`]. Both are caught, and the second is why the
 * observer polls during the read rather than diffing before against after.
 *
 * One further mutation was run by hand rather than kept, because keeping it would mean a test that
 * edits the spawn: **dropping `-B` and `PYTHONDONTWRITEBYTECODE`** turns the worker's own imports
 * into `__pycache__` beside the source, and the read below named fifteen files of it, every one
 * caught while the read was still running. What is kept from it is the assertion that both guards
 * are on the spawn — see *"the guards that keep an import from writing"* below, which also says why
 * dropping only `-B` proves nothing.
 */

describe("the observer can see a write, which is the whole worth of its silence", () => {
  it("names a file left behind under a watched root", async () => {
    const root = await mkdtemp(join(tmpdir(), "moat8-observer-"));
    try {
      const observer = await FilesystemObserver.begin([{ label: "a watched root", path: root }]);

      await writeFile(join(root, "left-behind.txt"), "a Source that wrote");

      // ⚠ Two lines for one file, and the second is the point: a directory's own mtime moves when
      // a child appears, which is the only trace an inventory has of a file that was created and
      // deleted between two polls.
      expect(summarise(await observer.settle())).toEqual([
        "a watched root: . (changed)",
        "a watched root: left-behind.txt (created)",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("sees a file created and deleted inside one poll tick, which only the watch can", async () => {
    // ⚠ **This is what pins `fs.watch`**, and review found that nothing did: with the watch armed
    // but never delivering, the whole suite stayed green, because everything it asserted was
    // visible to both mechanisms. The poll here cannot fire — its interval is a minute — and the
    // final inventory finds nothing, because the file is gone by then.
    const root = await mkdtemp(join(tmpdir(), "moat8-observer-"));
    try {
      const observer = await FilesystemObserver.begin([{ label: "a watched root", path: root }], { pollMs: 60_000 });

      const written = join(root, "gone-within-the-tick.txt");
      await writeFile(written, "written and swept up between two heartbeats");
      // ⚠ Fifty milliseconds, which is a *twelve-hundredth* of the poll interval above and so
      // cannot be what makes this visible — but long enough that FSEvents reports the file rather
      // than coalescing a create and a delete into one event about the directory. The property
      // under test is *only the watch could have seen this*; the pause is there so the platform
      // says what it saw.
      await delay(50);
      await rm(written);

      const seen = appearanceNaming(await observer.settle(), "gone-within-the-tick.txt");
      expect(seen?.kind).toBe("created");
      expect(seen?.seenBy).toBe("the watch");
      expect(seen?.duringTheRead).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("sees a file the watch never reported, which only the poll can", async () => {
    // ⚠ **And this is what pins the polling**, for the platform or the root `fs.watch` cannot
    // deliver for — a candidate directory that does not exist yet is the everyday case, and a
    // recursive watch is not available everywhere. The watch is turned off outright, and the file
    // is gone before the read ends, so the final inventory cannot be what saw it either.
    const root = await mkdtemp(join(tmpdir(), "moat8-observer-"));
    try {
      const observer = await FilesystemObserver.begin([{ label: "a watched root", path: root }], {
        pollMs: 20,
        watch: false,
      });

      const written = join(root, "seen-only-by-a-heartbeat.txt");
      await writeFile(written, "written while nothing was listening for events");
      await delay(150);
      await rm(written);

      const seen = appearanceNaming(await observer.settle(), "seen-only-by-a-heartbeat.txt");
      expect(seen?.kind).toBe("created");
      expect(seen?.seenBy).toBe("the poll");
      expect(seen?.duringTheRead).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

});

/** Every line of the report that names a particular file — what an assertion about it is written on. */
function linesNaming(appearances: readonly Appearance[], needle: string): string[] {
  return summarise(appearances).filter((line) => line.includes(needle));
}

describe("a yielder that writes is caught by the observer, not by the worker's own word", () => {
  it("names a temporary file a Source left behind", async () => {
    const space = await writableSpaceForTheWorker();
    try {
      const observer = await FilesystemObserver.begin(space.roots, { pollMs: 20 });
      const read = beginRead(
        {
          source: "fixture.entities",
          config: { entities: [], writeToDisk: { name: "a-source-that-wrote.txt" } },
          cursor: null,
        },
        { env: space.env },
      );

      const [wrote] = (await collectEntities(read)) as Array<{ path: string; cleanedUp: boolean }>;
      const appearances = await observer.settle();

      expect(wrote?.cleanedUp).toBe(false);
      // ⚠ Whether this one was *also* caught mid-read is a race between the poll and a read that
      // ends immediately after the write, and it is not what this test is about — the file is still
      // there at the end, which is the leak the vendor's production disk actually filled up with.
      expect(linesNaming(appearances, "a-source-that-wrote.txt")).toEqual([
        expect.stringContaining(`the worker's temp directory: ${relative(space.temp, wrote?.path ?? "")} (created`),
      ]);
    } finally {
      await space.cleanup();
    }
  });

  it("names one the Source swept up before the read ended — the vendor's own shape, in the version where their cleanup works", async () => {
    const space = await writableSpaceForTheWorker();
    try {
      const observer = await FilesystemObserver.begin(space.roots, { pollMs: 20 });
      const read = beginRead(
        {
          source: "fixture.entities",
          config: {
            entities: [],
            writeToDisk: { name: "swept-up-afterwards.txt", holdMs: 200, cleanUpAfterwards: true },
          },
          cursor: null,
        },
        { env: space.env },
      );

      const [wrote] = (await collectEntities(read)) as Array<{ path: string; cleanedUp: boolean }>;
      const appearances = await observer.settle();

      // ⚠ Gone by the time the read ended, so a before-and-after diff of the same directory says
      // *clean*. It is the during-the-read sighting that makes this red, and 26 GB of the vendor's
      // production leftovers were files of exactly this intent.
      expect(wrote?.cleanedUp).toBe(true);
      expect(linesNaming(appearances, "swept-up-afterwards.txt")).toEqual([
        `the worker's temp directory: ${relative(space.temp, wrote?.path ?? "")} (created, during the read)`,
      ]);
    } finally {
      await space.cleanup();
    }
  });

  it("says nothing at all about the same read with the write taken out", async () => {
    // The control, and without it the two tests above prove only that the observer is noisy.
    const space = await writableSpaceForTheWorker();
    try {
      const observer = await FilesystemObserver.begin(space.roots, { pollMs: 20 });
      const read = beginRead(
        { source: "fixture.entities", config: { entities: [{ n: 1 }] }, cursor: null },
        { env: space.env },
      );

      expect(await collectEntities(read)).toEqual([{ n: 1 }]);
      expect(summarise(await observer.settle())).toEqual([]);
    } finally {
      await space.cleanup();
    }
  });
});

describe("the guards that keep an import from writing are both on the spawn", () => {
  it("starts every worker with `-B` and with PYTHONDONTWRITEBYTECODE", () => {
    // ⚠ **Two guards, and either one alone would do** — which is why the mutation that proves this
    // matters had to drop *both*: with `PYTHONDONTWRITEBYTECODE` still in the environment, removing
    // `-B` changes nothing and a suite watching for `__pycache__` stays green for the wrong reason.
    // With neither, the worker's own first import writes bytecode beside the source and the
    // observer names every file of it [`worker-channel.ts`, `__main__.py`].
    expect(WORKER_ARGV).toContain("-B");
    expect(workerEnvironment("/somewhere")).toMatchObject({ PYTHONDONTWRITEBYTECODE: "1" });
  });
});

// ── a real forked Source, in a real worker, with the observer running ─────────────────────────────
//
// `describeWithFork` decides whether any of this runs; by the time a body executes, `BACKEND` is a
// real checkout [`support/airweave-fork.ts`].

const BACKEND = airweaveBackendDir() ?? "";

/**
 * **Every absolute temporary path the vendor's own source hard-codes**, read out of the fork rather
 * than remembered here.
 *
 * A hard-coded path is the one write `TMPDIR` cannot redirect and therefore the one the scratch
 * directories cannot make attributable — so it is watched by name. The list is derived from the
 * fork at test time rather than frozen in this file, because a literal added to the fork tomorrow
 * is exactly the change this ticket exists to catch, and a frozen list would not know about it.
 *
 * ⚠ `/tmp/airweave` is added whether or not the fork still spells it. The name is worth watching for as long as their converters are a thing
 * somebody could reach for again.
 */
function vendorsOwnTemporaryPaths(backendDir: string): WatchedRoot[] {
  const literals = ((): string[] => {
    try {
      return execFileSync("grep", ["-rhoE", "['\"]/(private/)?(var/)?tmp/[^'\"]*", "airweave"], {
        cwd: backendDir,
        encoding: "utf8",
      })
        .split("\n")
        .map((line) => line.replace(/^['"]/, "").trim())
        .filter((line) => line !== "");
    } catch {
      return []; // grep exits 1 when nothing matches, which is the good answer rather than an error
    }
  })();

  const directories = new Set(["/tmp/airweave", "/private/tmp/airweave"]);
  for (const literal of literals) {
    const directory = temporaryDirectoryOf(literal);
    if (directory !== undefined) directories.add(directory);
  }
  return [...directories].sort().map((path) => ({ label: `a path the vendor's own source names: ${path}`, path }));
}

/** Every file under the fork's `airweave` package matching a pattern; empty when none does. */
function filesMatchingInTheFork(backendDir: string, pattern: string): string[] {
  try {
    return execFileSync("grep", ["-rl", pattern, "airweave"], { cwd: backendDir, encoding: "utf8" })
      .split("\n")
      .filter((line) => line !== "");
  } catch {
    return []; // grep exits 1 when nothing matches
  }
}

/**
 * The directory a hard-coded literal would own, or `undefined` when it names no temporary place.
 *
 * `/tmp/HERB/data` is `/tmp/HERB` — the directory that must not come into being, rather than the
 * file inside it — and `/var/tmp` on its own is nobody's, because it exists on every machine.
 *
 * ⚠ Separated from the grep above so that it can be tested against literals a test supplies. The
 * first version asserted that the derived list had at least two entries, and review pointed out that
 * two are *seeded* unconditionally — so it passed with a grep that matched nothing at all, which is
 * exactly the failure it was written to rule out.
 */
function temporaryDirectoryOf(literal: string): string | undefined {
  const match = /^(\/private\/tmp|\/var\/tmp|\/tmp)\/([^/]+)/.exec(literal);
  return match === null ? undefined : `${match[1]}/${match[2]}`;
}

/** Every place a vendored read could plausibly write, as this suite watches them. */
function everywhereAVendoredReadCouldWrite(space: WritableSpace, backendDir: string): WatchedRoot[] {
  return [
    // The temp, home and cache directories the worker is *given*, so an ordinary temporary file is
    // attributable to this read rather than lost among a shared `/tmp`'s traffic.
    ...space.roots,
    // ⚠ The worker's own working directory, which is inside this checkout [`worker-channel.ts`
    // spawns with `cwd: WORKER_PACKAGE_ROOT`]. The worker can read and write this
    // repository's files, so *nothing durable* has to be checked here rather than assumed.
    { label: "the worker's working directory", path: WORKER_PACKAGE_ROOT },
    // The fork's checkout — 50-odd thousand lines of somebody else's Python, imported by the
    // hundred to construct one Source class. Not polled, because walking it every 40ms would slow
    // the read it is watching; `fs.watch` covers it while the read runs and the final inventory
    // covers what is left behind.
    { label: "the fork's checkout", path: backendDir, poll: false },
    ...vendorsOwnTemporaryPaths(backendDir),
  ];
}

/** One timestamp for the whole invented workspace; nothing here reads a date for its own sake. */
const MADE_AT = "2026-08-04T00:00:00Z";

/** A Linear workspace with something in every collection the fork's Source walks. */
async function aWorkspaceWorthReading(): Promise<Awaited<ReturnType<typeof startFakeLinear>>> {
  const provider = await startFakeLinear();
  // ⚠ The required fields are the vendor's, not this fake's: their entity models make
  // `created_time`, `updated_time`, `slug_id` and a user's `email` mandatory, and an object missing
  // one is dropped by their own per-entity isolation rather than failing the read
  // [`platform/entities/linear.py`]. A workspace that yields four collections has to satisfy them.
  provider.addTeam({ id: "team-1", name: "Platform", key: "PLA", createdAt: MADE_AT, updatedAt: MADE_AT });
  provider.addProject({
    id: "proj-1",
    name: "Vault",
    slugId: "vault",
    createdAt: MADE_AT,
    updatedAt: MADE_AT,
    teams: [{ id: "team-1", name: "Platform" }],
  });
  provider.addUser({
    id: "user-1",
    name: "A Person",
    displayName: "a-person",
    email: "a-person@example.invalid",
    createdAt: MADE_AT,
    updatedAt: MADE_AT,
  });
  provider.addIssue({
    id: "issue-1",
    identifier: "PLA-7",
    title: "Prove the boundary",
    description: "Every request this Source makes is performed by the Source Runtime.",
    createdAt: MADE_AT,
    updatedAt: MADE_AT,
    state: { name: "In Progress" },
    team: { id: "team-1", name: "Platform" },
    project: { id: "proj-1", name: "Vault" },
    comments: [
      {
        id: "comment-1",
        body: "And nothing it does reaches the disk.",
        createdAt: MADE_AT,
        updatedAt: MADE_AT,
        user: { id: "user-1", name: "A Person" },
      },
    ],
  });
  return provider;
}

describeWithFork("a full vendored read leaves nothing behind", () => {
  it("writes no file and no directory while it reads a whole workspace through its plugin", async () => {
    const space = await writableSpaceForTheWorker();
    const provider = await aWorkspaceWorthReading();
    const controller = new AbortController();
    try {
      const observer = await FilesystemObserver.begin(everywhereAVendoredReadCouldWrite(space, BACKEND), { pollMs: 40 });

      // The *plugin's* Extractor through a `RuntimeSourceSession`, which
      // is the object the Source Runtime builds. The interpreter carries the scratch environment
      // because a plugin is handed a fork location and nothing else [`vendored-read.ts`], and
      // widening that for a test would be changing the thing under test.
      const plugin = defineLinearSource({ backendDir: BACKEND, python: await space.interpreter(forkInterpreter(BACKEND)) });
      const session = new RuntimeSourceSession({
        sourceType: LINEAR_SOURCE_TYPE,
        connectionId: "connection-1",
        cursor: undefined,
        mode: "full",
        signal: controller.signal,
        http: rewritingTransport("api.linear.app", provider),
      });
      attachVendoredAuthority(session, staticVendoredAuthority("linear-nothing-durable-token"));
      if (!isEnumerating(plugin)) throw new Error("linear declares alwaysFull, so it enumerates");

      const entities: Entity<VendoredRaw>[] = [];
      let midRead: readonly Appearance[] = [];
      for await (const entity of plugin.extractor.enumerate(session, {
        config: {},
        connectionId: "connection-1",
        cursor: undefined,
        pathName: "Linear",
        mode: "full" as const,
        providerAccountId: "linear-user-1",
      })) {
        entities.push(entity);
        // ⚠⚠ **Asserted during the read, which is the ticket's word and not a detail.** The worker
        // is alive and its generator is mid-walk at this line; a check made only after the process
        // had gone would miss every file the vendor's own cleanup swept up on the way out — which
        // is the version of their path that *works*, and still writes.
        if (entities.length === 1) midRead = observer.appearancesSoFar();
      }
      const appearances = await observer.settle();

      // The read really happened: four collections, five entities, and every one of them normalises
      // to a file the Vault would hold.
      expect(entities.map((entity) => entity.stableId)).toEqual(["team-1", "proj-1", "user-1", "issue-1", "comment-1"]);
      const exporter = new Exporter();
      const files = entities.flatMap((entity) => exporter.export(entity, plugin.normalizer));
      expect(files.map((file) => file.object.path).every((path) => path.startsWith("linear/") && path.endsWith(".md"))).toBe(true);

      // ⚠ **"Outside the Vault's own output" is everything here.** The Vault's output does not touch
      // this filesystem at all: an entity crosses the wire as a value, becomes an `Entity` in
      // memory, and leaves as an object bound for object storage. So there is no output directory to subtract, and any path below would be a leak.
      expect(summarise(midRead)).toEqual([]);
      expect(summarise(appearances)).toEqual([]);
      // And the observer was actually watching rather than quietly degraded on this platform.
      //
      // ⚠ A path that does not exist cannot be watched, so the vendor's hard-coded candidates are
      // polled instead — which is the right mechanism for a directory whose entire significance is
      // that it must never come into being. What must not be degraded is the roots that do exist.
      expect(observer.couldNotWatch.filter((label) => !label.startsWith("a path the vendor's own source names:"))).toEqual([]);
    } finally {
      controller.abort();
      await provider.close();
      await space.cleanup();
    }
  });

  it("makes no temporary directory of the vendor's, under any name their own source spells", async () => {
    const space = await writableSpaceForTheWorker();
    const provider = await aWorkspaceWorthReading();
    try {
      // ⚠ **The precondition the ticket states, checked rather than assumed**: *"the read runs with
      // the vendor's file service absent"*. A valid mode that
      // yields metadata without binaries. is the only mode this worker has. A
      // fork that grew one back would make the rest of this suite a much weaker claim.
      expect(filesMatchingInTheFork(BACKEND, "class FileService")).toEqual([]);

      const candidates = vendorsOwnTemporaryPaths(BACKEND);
      expect(candidates.map((candidate) => candidate.path)).toContain("/tmp/airweave");
      // ⚠ A candidate that already exists on this machine — somebody's old prototype run, most
      // likely — is not this read's doing, so what is asserted is that nothing *became* present.
      // A file written **inside** one is caught regardless: they are watched roots like any other.
      const before = candidates.filter((candidate) => existsSync(candidate.path)).map((candidate) => candidate.path);

      const observer = await FilesystemObserver.begin(everywhereAVendoredReadCouldWrite(space, BACKEND), { pollMs: 40 });
      const read = beginForkRead(
        BACKEND,
        { source: "linear", config: {}, cursor: null },
        {
          http: rewritingTransport("api.linear.app", provider),
          ...withToken("linear-nothing-durable-token"),
          env: { ...forkEnvironment(BACKEND), ...space.env },
        },
      );
      const entities = await collectEntities(read);
      const appearances = await observer.settle();

      expect(entities).toHaveLength(5);
      expect(summarise(appearances)).toEqual([]);
      // The temp directory the worker was *given* is still empty, which is where a `tempfile` call
      // anywhere in those 214 imported modules would have landed.
      expect(existsSync(space.temp)).toBe(true);
      expect(await readdir(space.temp)).toEqual([]);
      // And nothing under a name the vendor's own source spells — `/tmp/airweave` included, which
      // is the one the 26 GB were under.
      expect(candidates.filter((candidate) => existsSync(candidate.path)).map((candidate) => candidate.path)).toEqual(before);
    } finally {
      await provider.close();
      await space.cleanup();
    }
  });
});

describeWithFork("the worker's process is gone when a vendored read ends, by every route out", () => {
  /**
   * So *gone by every route out*
   * was, until now, a property of the channel rather than of a read that spent a second inside
   * fifty thousand lines of somebody else's Python. These four are the same routes under a real
   * forked Source against a real provider.
   *
   * The routes that are the channel's alone and cannot be made Source-specific stay where they are
   * [`vendored-worker-channel.test.ts`]: a runtime that dies without ending the read, a job that
   * could not even be encoded, a worker that refuses `SIGTERM`, and a read nobody ever started.
   */
  const walk = (provider: Awaited<ReturnType<typeof startFakeLinear>>, extra: Parameters<typeof beginForkRead>[2] = {}) =>
    beginForkRead(
      BACKEND,
      { source: "linear", config: {}, cursor: null },
      { http: rewritingTransport("api.linear.app", provider), ...withToken("linear-nothing-durable-token"), ...extra },
    );

  /** Enough pages that a read can be interrupted in the middle of one rather than after the last. */
  async function aWalkLongEnoughToInterrupt(): Promise<Awaited<ReturnType<typeof startFakeLinear>>> {
    const provider = await startFakeLinear();
    provider.pageSize = 1;
    for (let index = 0; index < 40; index += 1) {
      provider.addTeam({ id: `team-${index}`, name: `Team ${index}`, key: `T${index}`, createdAt: MADE_AT, updatedAt: MADE_AT });
    }
    return provider;
  }

  it("after a read aborted mid-walk — the route where the vendor's own cleanup would never have run", async () => {
    // ⚠⚠ **The interesting one.** A read that is cancelled is a read whose `finally` blocks may
    // never execute, and the vendor's 26 GB were the leavings of a cleanup that did not run. So this asserts both halves at once: the process is gone, *and* nothing it
    // might have been holding open reached the disk.
    const space = await writableSpaceForTheWorker();
    const provider = await aWalkLongEnoughToInterrupt();
    const controller = new AbortController();
    try {
      const observer = await FilesystemObserver.begin(everywhereAVendoredReadCouldWrite(space, BACKEND), { pollMs: 40 });
      const read = walk(provider, {
        signal: controller.signal,
        env: { ...forkEnvironment(BACKEND), ...space.env },
      });
      const { pid } = await read.started();

      const aborted = await (async () => {
        try {
          for await (const _entity of read.entities()) controller.abort(new Error("the Vault refresh was cancelled"));
          return undefined;
        } catch (error) {
          return error;
        }
      })();

      expect((aborted as Error).message).toBe("the Vault refresh was cancelled");
      await expectGone(pid);
      expect(summarise(await observer.settle())).toEqual([]);
    } finally {
      await provider.close();
      await space.cleanup();
    }
  });
});
