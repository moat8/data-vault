import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { type VendoredAuthority, staticVendoredAuthority } from "../../src/modules/ingestion/vendored/vendored-authority.js";
import {
  WORKER_ARGV,
  WORKER_PACKAGE_ROOT,
  VendoredWorkerRead,
  type VendoredWorkerJob,
  type VendoredWorkerOptions,
  workerEnvironment,
} from "../../src/modules/ingestion/vendored/worker-channel.js";
import { encodeJob } from "../../src/modules/ingestion/vendored/worker-protocol.js";
import type { WorkerValue } from "../../src/modules/ingestion/vendored/worker-protocol.js";

/**
 * **How the suite finds a Python interpreter, and the only place it looks.**
 *
 * `MOAT8_WORKER_PYTHON` when it is set, `python3` otherwise. There is no version pin and no
 * bootstrap. The pin arrives with the fork, which brings
 * dependencies and therefore an environment to install them into; pinning here first would be a
 * number nobody could derive.
 *
 * ⚠ `PATH` is passed explicitly because the channel builds the child's environment instead of
 * inheriting one — no secret is handed to the worker in its environment, and this server's environment
 * holds four. `apps/api/python/README.md` says the same thing where a reader of the worker meets it.
 */
export function workerPython(): string {
  return process.env.MOAT8_WORKER_PYTHON ?? "python3";
}

export function workerOptions(extra: VendoredWorkerOptions = {}): VendoredWorkerOptions {
  return { python: workerPython(), ...extra, env: { PATH: process.env.PATH ?? "", ...extra.env } };
}

/**
 * **The token a channel test wants the worker to be given**.
 *
 * The job carries none, so a test that cares what a Source presented says so here. Written as a
 * one-argument helper rather than an object literal at forty call sites, and named for what it is:
 * a fixed string with no Connection behind it, whose `renew()` refuses.
 */
export function withToken(token: string, extra: VendoredWorkerOptions = {}): VendoredWorkerOptions {
  return { ...extra, authority: staticVendoredAuthority(token) };
}

/**
 * **A token the Runtime can actually renew, and a count of how often it was asked to**.
 *
 * `withToken` above is a fixed string whose `renew()` refuses, which is `linear`'s own truth — Linear
 * issues no refresh token — and therefore cannot show the *successful* half of the vendor's `401`
 * branch. This can: `renewals` is how many times a Source called their `force_refresh()`, counted on
 * this side of the pipe, and `handed` is every token the worker was given, in order.
 *
 * ⚠ The count is the only direct evidence that **their** branch fired. A Source that never reads
 * `self.auth.supports_refresh`, or one whose client raised before it could look at the `401`
 * response, leaves it at zero — and both of those are mutations that otherwise leave a read looking
 * exactly the same from outside.
 */
export interface CountingAuthority {
  readonly authority: VendoredAuthority;
  readonly renewals: number;
  readonly handed: readonly string[];
}

export function renewableAuthority(first: string, renewed: string): CountingAuthority {
  const handed: string[] = [];
  let current = first;
  let renewals = 0;
  return {
    authority: {
      token: async () => {
        handed.push(current);
        return current;
      },
      renew: async () => {
        renewals += 1;
        current = renewed;
        handed.push(current);
        return current;
      },
    },
    get renewals() {
      return renewals;
    },
    get handed() {
      return handed;
    },
  };
}

/**
 * **A job as a test spells it**. `selection` defaults to `[]` — the ordinary shape every
 * test but this ticket's own cares about — so the fifty-odd job literals this suite already had did
 * not each have to grow a field they are not testing.
 */
export type TestJob = Omit<VendoredWorkerJob, "selection" | "experimental"> & {
  readonly selection?: readonly string[];
  readonly experimental?: boolean;
};

function withSelection(job: TestJob): VendoredWorkerJob {
  return { ...job, selection: job.selection ?? [], experimental: job.experimental ?? false };
}

export function beginRead(job: TestJob, extra: VendoredWorkerOptions = {}): VendoredWorkerRead {
  return VendoredWorkerRead.begin(withSelection(job), workerOptions(extra));
}

export async function collectEntities(read: VendoredWorkerRead): Promise<WorkerValue[]> {
  const entities: WorkerValue[] = [];
  for await (const entity of read.entities()) entities.push(entity);
  return entities;
}

/**
 * Spawn the worker the way the channel does, but keep its stdin here, so a test can close it.
 *
 * ⚠ This exists for exactly one property and should not grow: **EOF on fd 0 means the runtime is
 * gone**, and the worker must leave rather than become an orphan holding an access token. Closing
 * the parent's end is the only honest way to produce that from inside a test process that has to
 * stay alive to make the assertion. The argv and the environment come from the channel's own
 * exports, so there is one definition of how this worker is started and a test cannot drift from it.
 */
export function spawnWorkerDirectly(job: TestJob): ChildProcess {
  const child = spawn(workerPython(), [...WORKER_ARGV], {
    cwd: WORKER_PACKAGE_ROOT,
    env: workerEnvironment(WORKER_PACKAGE_ROOT, { PATH: process.env.PATH ?? "" }),
    // ⚠ Every one of these is a **pipe**, and that is the point. A runtime that dies takes its end
    // of all four with it, so the worker meets EOF on fd 0 *and* a broken pipe on everything it
    // might try to say on the way out. Sending its output to `/dev/null` here would produce a
    // gentler death than the real one and hide exactly the bug this exists to catch.
    // fd 3 must exist regardless: the worker opens it before anything else and exits 71 if it
    // cannot. It is drained rather than read, because this helper is about the pipes closing.
    stdio: ["pipe", "pipe", "pipe", "pipe"],
    detached: true,
  });
  (child.stdio[3] as Readable | null)?.resume();
  child.stdout?.resume();
  child.stderr?.resume();
  child.stdin?.write(encodeJob(withSelection(job)));
  return child;
}

/**
 * Drop every pipe this side holds, which is all a worker ever sees of its runtime dying.
 *
 * ⚠ Destroying the output pipes **first** is what makes this faithful. A dying runtime does not
 * close fd 0 politely and keep listening: it takes stderr with it, so the worker's attempt to log
 * *why* it is leaving hits a broken pipe. That ordering is the whole of the bug this reproduces.
 */
export function dropTheChannel(child: ChildProcess): void {
  child.stderr?.destroy();
  child.stdout?.destroy();
  (child.stdio[3] as Readable | null)?.destroy();
  child.stdin?.end();
}

/**
 * Every worker process alive on this machine right now.
 *
 * ⚠ For the one assertion that cannot be made any other way: when a constructor throws after
 * `spawn`, no reference to the process escapes, so the only place left to look for it is the
 * process table. POSIX-only, like the rest of this channel.
 */
export function liveWorkerPids(): number[] {
  try {
    return execFileSync("pgrep", ["-f", "moat8_source_worker"], { encoding: "utf8" })
      .split("\n")
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return []; // pgrep exits non-zero when nothing matches
  }
}

/** Wait until no worker exists that was not already there. */
export async function expectNoNewWorkers(before: ReadonlySet<number>, within = 5_000): Promise<void> {
  const deadline = Date.now() + within;
  for (;;) {
    const leaked = liveWorkerPids().filter((pid) => !before.has(pid));
    if (leaked.length === 0) return;
    if (Date.now() > deadline) throw new Error(`worker ${leaked.join(", ")} outlived the call that spawned it`);
    await delay(50);
  }
}

/** True while the process exists. `kill(pid, 0)` signals nothing and only asks the question. */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Wait for a pid to leave the process table.
 *
 * Node reaps the child on its own `exit` event, so by the time a read has ended this is normally
 * true on the first look; the loop is what keeps the assertion from being a race on a loaded
 * machine rather than a claim about the design.
 */
export async function expectGone(pid: number, within = 3_000): Promise<void> {
  const deadline = Date.now() + within;
  while (isAlive(pid)) {
    if (Date.now() > deadline) throw new Error(`the worker process ${pid} was still alive ${within}ms after the read ended`);
    await delay(25);
  }
}
