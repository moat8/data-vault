import { type FSWatcher, existsSync, watch } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import type { Stats } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/**
 * **An observer of the filesystem, standing outside the worker**.
 *
 * *Nothing durable* is the one promise on this path that a worker cannot be trusted to check for
 * itself. The prototype checked it from **inside**, by rebinding `open`, `os.makedirs`, `mkdir`,
 * `tempfile` and `aiofiles` and reporting what they were called with, and that is worth having — but it is the
 * same argument `sandbox.py`'s header makes about the network and loses: *a name is not a
 * capability*. A write reaches the kernel through a file descriptor, and every interception in
 * Python is a name in front of it. One `os.open`, one `ctypes` call, one library holding a
 * reference it took before the patch went on, and the evidence is gone while the report says
 * *NONE*.
 *
 * So the assertion this file makes is not made in the worker's process at all. It watches the
 * directories a write can land in — from here, in the runtime's own process, while the read is
 * running — and reports what appeared. A missed monkeypatch cannot hide anything from it, because
 * there is no monkeypatch: the evidence it reads is the directory entry itself.
 *
 * ## What it watches, and what it therefore cannot see
 *
 * Roots, and only roots. It is handed the places a vendored read could plausibly write —
 * `writableSpaceForTheWorker()`'s scratch (the temp, home and cache directories the worker is
 * *given*), the worker's own working directory, the fork's checkout, and the absolute paths the
 * vendor's own source hard-codes — and it walks each one.
 *
 * ⚠ **It is an observer and not a confinement, and the difference matters here as much as it does
 * in `sandbox.py`.** The worker runs as this user with an ordinary filesystem in front of it: it
 * *can* write to `/var/log`, to a path it computed at runtime, or to somebody's home directory, and
 * nothing below would see it. Two things make that gap narrow rather than open: the worker's
 * `TMPDIR`, `HOME` and `XDG_CACHE_HOME` are directories **we** made, so an ordinary temporary file
 * lands where it is watched rather than in a shared `/tmp` where it could not be told from anybody
 * else's; and the vendor's own source is grepped for absolute paths, so the hard-coded case is
 * watched by name. The hard form of the guarantee — a read-only mount, a seccomp profile, a
 * container with a `tmpfs` of its own — is the kernel's and is a deployment decision, exactly as
 * `sandbox.py` says of the network.
 *
 * ## Three ways of noticing, because one of them is not enough
 *
 * 1. **A before-and-after inventory** of every root: size, mtime and inode of every entry, so a
 *    file that was created, changed or removed is visible even if it happened between two polls.
 * 2. **Polling** during the read, so the appearance is timestamped *while the read is in flight*
 *    rather than only at the end — which is what the ticket asks for, and what makes a file that
 *    the vendor's own cleanup swept up afterwards visible at all.
 * 3. **`fs.watch`, recursively**, which catches what falls between two polls: a temporary file
 *    written and deleted inside a single tick leaves no trace in any inventory, and it is exactly
 *    the shape the vendor's `FileService` produced 26 GB of. A root whose platform cannot watch
 *    recursively falls back to polling and says so in `couldNotWatch`.
 *
 * ⚠ An `fs.watch` event on a path whose fingerprint did not change is **still reported**. It is a
 * conservative choice and it is deliberate: a write we cannot see the difference of is precisely
 * the thing this must not be silent about. Nothing else in this repository writes under these
 * roots while a test runs, so the noise it costs is nil.
 */

/** One place a write could land, as an observer is told to watch it. */
export interface WatchedRoot {
  /** How it is named in a failure — "the worker's working directory", not a path nobody reads. */
  readonly label: string;
  readonly path: string;
  /** How deep the inventory walks. Deep enough for the fork's package tree by default. */
  readonly maxDepth?: number;
  /** Directory names never descended into, and never reported: `.git`, `.venv`, `node_modules`. */
  readonly skip?: readonly string[];
  /**
   * Whether this root is re-walked on every poll. `false` for a big tree, which is then covered by
   * `fs.watch` during the read and by the final inventory afterwards.
   */
  readonly poll?: boolean;
}

/** Something that happened to a watched root while the observer was running. */
export interface Appearance {
  readonly label: string;
  /** Absolute, for a person who wants to go and look. */
  readonly path: string;
  /** Relative to its root, which is what a failure message can be read at a glance. */
  readonly where: string;
  readonly kind: "created" | "changed" | "removed";
  /**
   * Which of the two mechanisms saw it first.
   *
   * ⚠ It is reported so that a test can pin **each mechanism on its own**. Review found that
   * disabling either one left the whole suite green: everything it asserted happened to be visible
   * to both. The two shapes only one can see are a file created and deleted inside a single poll
   * tick (the watch), and one on a root or platform the watch cannot deliver for (the poll).
   */
  readonly seenBy: "the poll" | "the watch";
  /**
   * True when it was noticed **while the read was still running** rather than in the final sweep.
   *
   * ⚠ A file created and cleaned up before the end is only ever this: it is gone by the time the
   * last inventory runs, so a suite that only diffed before against after would call the read
   * clean. That is the vendor's own temp-file shape, in the version where their cleanup works.
   */
  readonly duringTheRead: boolean;
}

const DEFAULT_MAX_DEPTH = 12;
const DEFAULT_POLL_MS = 40;
/**
 * How long `settle()` waits before closing the watchers.
 *
 * ⚠ **`fs.watch` delivers late, and closing it the instant a read ends drops the last of it.**
 * Measured on darwin: a file written and removed one millisecond after the watch was armed produced
 * its events **eleven milliseconds** later. A write made in a read's final moments — which is where
 * a cleanup that did not run leaves its evidence — would have been reported by nothing at all.
 * Twenty times the measured latency, because the number is small and a missed write is not.
 */
const DEFAULT_DRAIN_MS = 250;
/**
 * ⚠⚠ **Nothing is skipped, and the list that used to be here was the largest hole in this file.**
 *
 * It held `.git`, `.venv`, `node_modules`, `.hg` and `.idea` — names chosen for the cost of walking
 * them, on the assumption that nothing a read did would land there. Review wrote a file into a
 * `.git` directory inside a watched root during a real read and the observer said nothing, with the
 * file still on the disk afterwards. Every one of those names is a directory a dependency could
 * cache in, and a skipped directory is a *durable* blind spot rather than a slow one: `.venv` is
 * where a Python allowed to write bytecode puts `site-packages`' half of it, and `.git` inside a
 * root is a directory a write can simply create.
 *
 * The cost it was avoiding turns out to be small and bounded: the fork's `.venv` is about four
 * thousand entries and its `.git` is not inside `backend/` at all. That root is watched rather than
 * polled, so it is walked twice — once for the baseline and once at the end.
 *
 * A caller may still name `skip` for a root of its own, and no root in this suite does.
 */
const ALWAYS_SKIPPED: readonly string[] = [];

/** One line per appearance, in the order they were noticed — what an assertion is written against. */
export function summarise(appearances: readonly Appearance[]): string[] {
  return appearances.map(
    (appearance) => `${appearance.label}: ${appearance.where} (${appearance.kind}${appearance.duringTheRead ? ", during the read" : ""})`,
  );
}

/** The one appearance naming a file, for a test that asserts *how* it was seen. Undefined if none. */
export function appearanceNaming(appearances: readonly Appearance[], needle: string): Appearance | undefined {
  return appearances.find((appearance) => appearance.where.includes(needle));
}

interface PreparedRoot extends WatchedRoot {
  readonly path: string;
  readonly maxDepth: number;
  readonly skipped: ReadonlySet<string>;
  readonly poll: boolean;
}

function fingerprintOf(stats: Stats): string {
  const kind = stats.isDirectory() ? "dir" : stats.isSymbolicLink() ? "link" : "file";
  return `${kind}:${stats.size}:${stats.mtimeMs}:${stats.ino}`;
}

/**
 * Every entry under a root, with a fingerprint that changes when the entry does.
 *
 * ⚠ The root itself is in the map. A vendor temp directory that did not exist when the read started
 * — `/tmp/airweave`, the one the 26 GB were under — is a *created root*, and a walk that only
 * reported its contents would have nothing to say about the directory itself.
 */
async function inventory(root: PreparedRoot): Promise<Map<string, string>> {
  const found = new Map<string, string>();

  const record = async (path: string): Promise<Stats | undefined> => {
    try {
      const stats = await lstat(path);
      found.set(path, fingerprintOf(stats));
      return stats;
    } catch {
      return undefined; // gone between the readdir and the lstat, or never there at all
    }
  };

  const walk = async (directory: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return; // unreadable or absent: an absent candidate is the normal case, not a failure
    }
    for (const entry of entries) {
      if (root.skipped.has(entry.name)) continue;
      const path = join(directory, entry.name);
      const stats = await record(path);
      if (stats?.isDirectory() === true && depth + 1 < root.maxDepth) await walk(path, depth + 1);
    }
  };

  const stats = await record(root.path);
  if (stats?.isDirectory() === true) await walk(root.path, 0);
  return found;
}

export class FilesystemObserver {
  readonly #roots: readonly PreparedRoot[];
  /** Keyed by the root itself rather than by its label, so two roots cannot share a baseline. */
  readonly #baseline = new Map<PreparedRoot, Map<string, string>>();
  readonly #appearances = new Map<string, Appearance>();
  readonly #watchers: FSWatcher[] = [];
  /** Paths an `fs.watch` event named, resolved against their root, waiting to be made sense of. */
  readonly #touched = new Map<string, PreparedRoot>();
  #ticker: NodeJS.Timeout | undefined;
  #drainMs = DEFAULT_DRAIN_MS;
  #watching = true;
  /**
   * Scans run one at a time, in order.
   *
   * ⚠ **Found by this suite going green on a file that was sitting on the disk.** The first version
   * refused to start a scan while one was running, which is right for a poll — a walk queued behind
   * a walk is a backlog, not a measurement — but the *final* scan was refused the same way whenever
   * a poll happened to be in flight, and then nothing looked at the disk again. A left-behind file
   * went unreported. A poll may be dropped; the last look never may.
   */
  #pending: Promise<void> = Promise.resolve();
  #queued = 0;
  #settled = false;
  /**
   * A walk that threw, kept rather than swallowed and rather than left to poison the chain.
   *
   * ⚠ A rejected `#pending` would refuse every scan after it, silently — an observer that stopped
   * observing and still answered. So the failure is held here and `settle()` raises it, which is the
   * only reading of *the watch broke* that a suite can act on.
   */
  #brokeWith: unknown;

  /** Roots whose platform refused a recursive watch — named, because a silent downgrade is a lie. */
  readonly couldNotWatch: string[] = [];

  private constructor(roots: readonly PreparedRoot[]) {
    this.#roots = roots;
  }

  /**
   * Take the baseline, arm the watchers and start polling. Everything after this call is observed.
   *
   * ⚠ Call it **before** the worker is spawned. A file the worker wrote before the baseline was
   * taken is in the baseline, which is a green test about a red fact.
   */
  static async begin(
    roots: readonly WatchedRoot[],
    options: {
      readonly pollMs?: number;
      /**
       * ⚠ **Only ever `false` in the test that pins the poll on its own.** Nothing else turns the
       * watch off, and a suite that did would be asserting less than it looks like it is.
       */
      readonly watch?: boolean;
      /** How long `settle()` gives the watchers to deliver what is already in flight. */
      readonly drainMs?: number;
    } = {},
  ): Promise<FilesystemObserver> {
    const prepared: PreparedRoot[] = [];
    for (const root of roots) {
      // `realpath` because `/tmp` is `/private/tmp` on darwin and an `fs.watch` event arrives under
      // the name the kernel knows, not the name we asked with.
      const path = await realpath(root.path).catch(() => resolve(root.path));
      prepared.push({
        ...root,
        path,
        maxDepth: root.maxDepth ?? DEFAULT_MAX_DEPTH,
        skipped: new Set([...ALWAYS_SKIPPED, ...(root.skip ?? [])]),
        poll: root.poll ?? true,
      });
    }

    const observer = new FilesystemObserver(prepared);
    observer.#drainMs = options.drainMs ?? DEFAULT_DRAIN_MS;
    observer.#watching = options.watch !== false;
    for (const root of prepared) observer.#baseline.set(root, await inventory(root));
    if (observer.#watching) for (const root of prepared) observer.#arm(root);

    const ticker = setInterval(() => void observer.#scan(true), options.pollMs ?? DEFAULT_POLL_MS);
    ticker.unref();
    observer.#ticker = ticker;
    return observer;
  }

  /**
   * What has been noticed so far — the assertion made **during** the read.
   *
   * A test calls this from inside its own `for await` loop, so the claim is *nothing had been
   * written by the time the third entity arrived* rather than *nothing was left behind at the end*.
   */
  appearancesSoFar(): readonly Appearance[] {
    // ⚠ **The events are reckoned with here too, and not only in `settle()`.** Found by review: a
    // mid-read check that read only the polls was blind to the write-and-sweep-inside-one-tick
    // shape — which is precisely the shape `fs.watch` is armed for, so the during-the-read
    // assertion would have been the weaker of the two rather than the sharper one.
    this.#reckonWithTheEvents();
    return [...this.#appearances.values()];
  }

  /** Stop watching, take the last inventory, and report everything noticed. Idempotent. */
  async settle(): Promise<readonly Appearance[]> {
    if (!this.#settled) {
      this.#settled = true;
      clearInterval(this.#ticker);
      // See `DEFAULT_DRAIN_MS`: the events for a write made in the read's last moments are still on
      // their way here. Nothing else is running by now, so the wait costs a quarter of a second and
      // buys the end of the read, which is the part of it most likely to be writing.
      if (this.#watching && this.#drainMs > 0) await delay(this.#drainMs);
      for (const watcher of this.#watchers) watcher.close();
      await this.#scan(false);
      this.#reckonWithTheEvents();
    }
    if (this.#brokeWith !== undefined) throw this.#brokeWith;
    return this.appearancesSoFar();
  }

  #arm(root: PreparedRoot): void {
    try {
      const watcher = watch(root.path, { recursive: true, persistent: false }, (event, filename) => {
        if (filename === null) return; // an event we cannot attribute to a path says nothing
        const named = filename.toString();
        const path = resolve(root.path, named);
        // ⚠ **darwin announces the watch itself.** FSEvents delivers one `change` event naming the
        // watched directory by its own basename the moment the watch is armed — measured, on a
        // directory nothing had touched — so that one event is the watcher clearing its throat
        // rather than a write.
        //
        // ⚠ **`change` only, and the narrowing matters.** A file appearing or disappearing arrives
        // as `rename`, so a real file that happens to be named after its own parent is now kept
        // whatever else is true of it. What remains unreported is one exact shape: a *pre-existing*
        // file of that name, **modified** and then removed inside a single poll tick with its
        // parent's mtime restored. Nothing produces that by accident, and everything slower than a
        // tick is the poll's.
        //
        // ⚠ **And it replays the root's own creation.** A root made just before the watch was armed
        // (every `mkdtemp` root here) arrives a moment later as a `rename` naming that same
        // basename — measured on the macOS runner, where it read as a file created during the read.
        // So on darwin the rule takes either event; elsewhere it stays `change` only.
        if ((event === "change" || process.platform === "darwin") && named === basename(root.path) && !existsSync(path)) return;
        if (this.#isSkipped(root, path)) return;
        if (!this.#touched.has(path)) this.#touched.set(path, root);
      });
      watcher.on("error", () => undefined); // a root that disappears is the poll's business, not a throw
      this.#watchers.push(watcher);
    } catch {
      // ENOENT for a candidate that does not exist (the normal case), or a platform with no
      // recursive watch. Polling covers both; naming it here keeps the downgrade visible.
      this.couldNotWatch.push(root.label);
    }
  }

  #isSkipped(root: PreparedRoot, path: string): boolean {
    return relative(root.path, path)
      .split(sep)
      .some((segment) => root.skipped.has(segment));
  }

  #scan(duringTheRead: boolean): Promise<void> {
    if (duringTheRead && this.#queued > 0) return this.#pending; // a poll never queues behind a poll
    this.#queued += 1;
    this.#pending = this.#pending
      .then(() => this.#walk(duringTheRead))
      .catch((error: unknown) => {
        this.#brokeWith ??= error;
      })
      .finally(() => {
        this.#queued -= 1;
      });
    return this.#pending;
  }

  async #walk(duringTheRead: boolean): Promise<void> {
    for (const root of this.#roots) {
      if (duringTheRead && !root.poll) continue;
      const before = this.#baseline.get(root) ?? new Map<string, string>();
      const now = await inventory(root);
      for (const [path, print] of now) {
        const was = before.get(path);
        if (was === undefined) this.#record(root, path, "created", duringTheRead, "the poll");
        else if (was !== print) this.#record(root, path, "changed", duringTheRead, "the poll");
      }
      for (const path of before.keys()) if (!now.has(path)) this.#record(root, path, "removed", duringTheRead, "the poll");
    }
  }

  /**
   * Turn what `fs.watch` reported into appearances — the ones no inventory could have caught.
   *
   * ⚠ An event on a path that is absent now and was absent at the baseline is the whole reason this
   * exists: it was created and removed while the read ran, which is the vendor's temp-file shape.
   */
  #reckonWithTheEvents(): void {
    for (const [path, root] of this.#touched) {
      if (this.#appearances.has(path)) continue;
      const before = this.#baseline.get(root)?.has(path) === true;
      this.#record(root, path, before ? "changed" : "created", true, "the watch");
    }
  }

  #record(
    root: PreparedRoot,
    path: string,
    kind: Appearance["kind"],
    duringTheRead: boolean,
    seenBy: Appearance["seenBy"],
  ): void {
    const seen = this.#appearances.get(path);
    if (seen !== undefined) {
      if (duringTheRead && !seen.duringTheRead) this.#appearances.set(path, { ...seen, duringTheRead: true });
      return;
    }
    const where = relative(root.path, path);
    // `.` for the root itself, whose own mtime moves when a child appears — which is the only
    // inventory evidence a file created and removed between two polls ever leaves.
    this.#appearances.set(path, { label: root.label, path, where: where === "" ? "." : where, kind, seenBy, duringTheRead });
  }
}

/**
 * **The temp, home and cache directories the worker is given, so that a write it makes is a write
 * we can attribute to it**.
 *
 * A worker with no `TMPDIR` writes its temporary files into the machine's shared one, and a file
 * there could have been anybody's — the suite would be reduced to guessing at names. So the read
 * under test is handed three empty directories of our making, and *empty at the end* becomes an
 * assertion with nothing to interpret.
 *
 * ⚠ **This is attribution, not confinement, and it is not what production does.** `TMPDIR` is a
 * courtesy every temporary-file library observes; a hard-coded path ignores it entirely, which is
 * why the hard-coded ones are watched by name as well [`vendorsOwnAbsolutePaths`].
 */
export interface WritableSpace {
  /** What the child's environment gets — `TMPDIR`, `TEMP`, `TMP`, `HOME`, `XDG_CACHE_HOME`. */
  readonly env: Record<string, string>;
  /** The directory a `tempfile` call inside the worker lands in — named, because tests assert on it. */
  readonly temp: string;
  /** The three directories, as an observer takes them. */
  readonly roots: readonly WatchedRoot[];
  /**
   * An interpreter that is `python` with this environment in front of it.
   *
   * ⚠ For the seam that has no `env` of its own: a plugin is handed a fork *location*, and the
   * environment its worker gets is built by `vendored-read.ts`. Rather than widen that
   * for a test, the *interpreter* carries the environment — which is also how a deployment would do
   * it, and touches nothing in `apps/api/src`.
   */
  interpreter(python: string): Promise<string>;
  cleanup(): Promise<void>;
}

export async function writableSpaceForTheWorker(): Promise<WritableSpace> {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "moat8-nothing-durable-")));
  const temp = join(scratch, "tmp");
  const home = join(scratch, "home");
  const cache = join(scratch, "cache");
  // `bin` is deliberately **not** watched: the wrapper below is ours, written before the read, and
  // a root that we write into ourselves is a root whose silence means nothing.
  const bin = join(scratch, "bin");
  for (const directory of [temp, home, cache, bin]) await mkdir(directory);

  return {
    temp,
    env: { TMPDIR: temp, TEMP: temp, TMP: temp, HOME: home, XDG_CACHE_HOME: cache },
    roots: [
      { label: "the worker's temp directory", path: temp },
      { label: "the worker's home directory", path: home },
      { label: "the worker's cache directory", path: cache },
    ],
    async interpreter(python: string): Promise<string> {
      const wrapper = join(bin, "python-with-a-temp-of-our-own");
      // ⚠ Single-quoted, because these are paths going into `/bin/sh`. `mkdtemp` under the
      // platform's own temporary directory cannot produce a quote, so quoting is sufficient here
      // rather than merely conventional — and an unquoted path with a space in it would fail as a
      // worker that could not start, which is a long way from where the mistake was made.
      const quoted = (value: string): string => `'${value}'`;
      await writeFile(
        wrapper,
        `#!/bin/sh\nexec /usr/bin/env TMPDIR=${quoted(temp)} TEMP=${quoted(temp)} TMP=${quoted(temp)} ` +
          `HOME=${quoted(home)} XDG_CACHE_HOME=${quoted(cache)} ${quoted(python)} "$@"\n`,
      );
      await chmod(wrapper, 0o755);
      return wrapper;
    },
    async cleanup(): Promise<void> {
      await rm(scratch, { recursive: true, force: true });
    },
  };
}
