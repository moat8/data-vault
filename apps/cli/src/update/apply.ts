import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import { withFileLock } from "@moat8/client-core";
import { type Flavor, reinstallAdvice } from "../flavor.js";
import { DRAIN_DEADLINE_MS } from "../service/plan.js";
import type { ApplyRequest, ApplyResult, ApplyUpdate, UpdateLog } from "./check.js";
import { type UpdateHost, execBounded } from "./host.js";

/**
 * Replace the installed binary safely during an unattended update.
 *
 * **The invariant this file holds: unverified bytes may land on disk under a temp name, but are
 * never renamed onto the binary's path.** Every failure deletes the temp rather than promoting it,
 * and leaves the running binary exactly as it was. The sequence:
 *
 *   refuse early — darwin with no code requirement for this Flavor; unwritable; not enough space
 *   lock         — the Flavor's `update.lock`, never waited for: held means "busy, later"
 *   stream       — fetch → sha256 over the `.gz` as it arrives → gunzip → temp beside the binary
 *   verify       — sha256 against the Feed; chmod 0755; darwin: the Flavor's code requirement
 *   smoke test   — `<temp> --version` must exit 0 and print this Flavor's command and the version
 *   fsync        — so a power cut after the rename cannot leave a torn binary at the path
 *   drain        — the caller's safe boundary (the supervisor's stop, raced against 90 s)
 *   swap         — rename(binary → .old), rename(temp → binary), rollback if the second fails
 *
 * Everything that can fail slowly happens before the drain, so the window in which no Vault is
 * syncing is two renames wide. **Never `cp` over the running file**: macOS has no `ETXTBSY`, so
 * writing into a running executable succeeds, desynchronises the kernel's cached code signature and
 * crashes the process later. A running process is unaffected by `rename(2)` — it keeps its inode,
 * which holds because the SEA declares no assets (`sea.getAsset()` could read lazily from the file).
 */

/** The preflight wants this many times the `.gz`'s size free: gunzip grows it ~3.1×, with slack. */
const FREE_SPACE_MULTIPLE = 4;

/** A download that has sent nothing for this long is stalled, and the attempt ends. */
const DOWNLOAD_STALL_MS = 60_000;

/** Our temps are older than this only if the run that made them died; younger may be in flight. */
const STALE_TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const TEMP_SUFFIX = ".moat8-tmp";

export interface ApplierOptions {
  /** The running build's row: its command (the smoke test) and its code requirement (darwin). */
  flavor: Flavor;
  /** Absolute path of the binary to replace. */
  target: string;
  /** The Flavor's `update.lock`, in its config dir — never beside the binary. */
  lockFile: string;
  host: UpdateHost;
  /**
   * Bring the process to its safe boundary. Called once everything is verified and before the swap;
   * the caller owns its deadline. A drain that throws cancels the swap without counting against the
   * version — it is the service's fault, not the Release's.
   */
  drain: () => Promise<void>;
  log?: UpdateLog;
}

/**
 * The applier `runUpdateCheck` calls when it decides "apply". It answers how it went; the check
 * owns the bookkeeping around it (attempts, back-off, what `status` shows).
 *
 * One lock spans the download, the drain and the swap — which is why this is one call and not a
 * stage and a commit: released during the drain, it would let a second updater stage another
 * version into the same directory and win the race to the rename.
 */
export function createApplier(options: ApplierOptions): ApplyUpdate {
  return async (request) => {
    const refusal = await refuseEarly(options, request);
    if (refusal) return { ok: false, reason: refusal };

    // A lock that goes stale under us (its refresh failed for 30 s) may already be someone else's:
    // noted, and checked once more before the swap.
    const lock = { lost: false };
    const outcome = await withFileLock(options.lockFile, () => applyLocked(options, request, lock), {
      onCompromised: () => {
        lock.lost = true;
      },
    });
    if (!outcome.acquired) return { ok: false, busy: true };
    return outcome.value;
  };
}

/**
 * Everything that can be refused before a byte is downloaded. A darwin build with no code
 * requirement **refuses**: a missing requirement is never "skip the check", because the signature is
 * the only thing on macOS that proves the binary is ours rather than whatever the Feed pointed at.
 */
async function refuseEarly(options: ApplierOptions, request: ApplyRequest): Promise<string | null> {
  const { flavor, target, host } = options;
  if (host.platform === "darwin" && flavor.codeRequirement === null) {
    return (
      `this build carries no code requirement for the ${flavor.id} Flavor, so a macOS update cannot be ` +
      `checked against our signature and is not applied — ${reinstallAdvice(flavor)}`
    );
  }

  const dir = path.dirname(target);
  try {
    // The directory as well as the file: `rename(2)` writes the directory.
    await fsp.access(dir, fs.constants.W_OK);
    await fsp.access(target, fs.constants.W_OK);
  } catch {
    return `cannot replace ${target} — the file or its directory is not writable by this user`;
  }

  let free: number;
  try {
    const stats = await fsp.statfs(dir);
    free = Number(stats.bavail) * Number(stats.bsize);
  } catch {
    // An unmeasurable disk is not a full one; the download's own ENOSPC still ends the attempt.
    return null;
  }
  const needed = request.artifact.size * FREE_SPACE_MULTIPLE;
  if (free < needed) return `not enough free space in ${dir}: ${mib(free)} available, ${mib(needed)} needed`;
  return null;
}

async function applyLocked(
  options: ApplierOptions,
  request: ApplyRequest,
  lock: { readonly lost: boolean },
): Promise<ApplyResult> {
  const { flavor, target, host } = options;
  const { artifact, version, signal } = request;
  const temp = stagingPathFor(target);
  const fail = async (reason: string): Promise<ApplyResult> => {
    await fsp.rm(temp, { force: true }).catch(() => undefined);
    return { ok: false, reason };
  };
  const stopped = (): boolean => signal?.aborted === true;

  // ---- stream: one pass, hashing the `.gz` as it arrives and writing what gunzip makes of it ----
  const digest = crypto.createHash("sha256");
  const failure = await download(host, artifact, temp, digest, signal);
  if (failure) return await fail(stopped() ? "stopped" : failure);

  // ---- verify, with no way to skip it ----
  const actual = digest.digest("hex");
  if (actual !== artifact.sha256) {
    return await fail(`sha256 mismatch: the Update Feed says ${artifact.sha256}, the download is ${actual}`);
  }
  try {
    await fsp.chmod(temp, 0o755);
  } catch (error) {
    return await fail(`could not make the download executable: ${describe(error)}`);
  }
  if (host.platform === "darwin" && flavor.codeRequirement !== null) {
    const refused = await host.verifySignature(temp, flavor.codeRequirement, signal);
    if (stopped()) return await fail("stopped");
    if (refused !== null) return await fail(`the download is not signed by us as ${flavor.command}: ${refused}`);
  }

  // ---- smoke test ----
  const smoke = await smokeTest(temp, flavor.command, version, signal);
  if (stopped()) return await fail("stopped");
  if (smoke) return await fail(smoke);

  // ---- fsync: re-opened, since fsync is a property of the file and not of the descriptor ----
  try {
    const handle = await fsp.open(temp, "r+");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    return await fail(`could not flush the download to disk: ${describe(error)}`);
  }

  // ---- drain, then swap. Past this line the temp is a binary verified three ways. ----
  if (stopped()) return await fail("stopped");
  try {
    await options.drain();
  } catch (error) {
    // The service is in an unknown state; replacing its binary now could race a Vault write. Not the
    // Release's fault, so it is answered like a busy lock: nothing counted, tried again next check.
    options.log?.warn(`${flavor.command}: could not reach a safe moment to swap in ${version}: ${describe(error)}`);
    await fsp.rm(temp, { force: true }).catch(() => undefined);
    return { ok: false, busy: true };
  }
  // A stop that arrived during the drain is the service shutting down: it keeps the binary it has.
  if (stopped()) return await fail("stopped");
  if (lock.lost) {
    // Another process may be updating now; like a busy lock, that is no failure of this Release.
    options.log?.warn(`${flavor.command}: lost the update lock before swapping in ${version} — trying again later`);
    await fsp.rm(temp, { force: true }).catch(() => undefined);
    return { ok: false, busy: true };
  }

  try {
    await swap(host, temp, target);
  } catch (error) {
    return await fail(`could not swap the new binary into place: ${describe(error)}`);
  }
  options.log?.info(`${flavor.command}: ${target} is now ${version}`);
  return { ok: true };
}

/**
 * Fetch the artifact into `temp`, feeding `digest` the bytes as they arrive. Answers why it failed,
 * or `null`. Refuses a body larger than the Feed said — the free-space check was made for that size —
 * and ends a download that has gone quiet for a minute, so a check can never hang on one.
 */
async function download(
  host: UpdateHost,
  artifact: ApplyRequest["artifact"],
  temp: string,
  digest: crypto.Hash,
  signal: AbortSignal | undefined,
): Promise<string | null> {
  const stall = new AbortController();
  const arm = (): ReturnType<typeof setTimeout> =>
    setTimeout(() => stall.abort(new Error("the download stalled")), DOWNLOAD_STALL_MS);
  let timer = arm();
  const quiet = (): void => {
    clearTimeout(timer);
    timer = arm();
  };
  const both = signal ? AbortSignal.any([signal, stall.signal]) : stall.signal;

  try {
    const response = await host.fetch(artifact.url, { signal: both });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return `downloading ${artifact.url} answered ${response.status}`;
    }
    if (!response.body) return `downloading ${artifact.url} returned no body`;

    let received = 0;
    const hashing = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        quiet();
        received += chunk.length;
        if (received > artifact.size) {
          done(new Error(`the download is larger than the ${artifact.size} bytes the Update Feed says`));
          return;
        }
        digest.update(chunk);
        done(null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>),
      hashing,
      zlib.createGunzip(),
      fs.createWriteStream(temp, { mode: 0o600 }),
      { signal: both },
    );
    return null;
  } catch (error) {
    return `download failed: ${stall.signal.aborted ? "it stalled" : describe(error)}`;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `<staged> --version`: exit 0, and the answer names this Flavor's command and the version the Feed
 * promised. It catches a corrupt download, a wrong-architecture artifact, a broken build and the
 * other Flavor's binary in one cheap step, before any of it reaches the path. `--version`, not
 * `--help`: with no command the CLI exits 1 by design.
 */
async function smokeTest(
  staged: string,
  command: string,
  version: string,
  signal: AbortSignal | undefined,
): Promise<string | null> {
  const result = await execBounded(staged, ["--version"], signal);
  if (result.code !== 0) {
    return `the download failed its smoke test (\`--version\` exited ${result.code}): ${result.detail}`;
  }
  // `<command> <version>`; matched by word so a later suffix on the line does not break it.
  const printed = result.stdout.trim().split("\n")[0] ?? "";
  const words = printed.split(/\s+/);
  if (words[0] !== command || !words.includes(version)) {
    return `the download answers "${printed}" to \`--version\`, not "${command} ${version}"`;
  }
  return null;
}

/**
 * Two renames on one filesystem — the temp was staged in the binary's own directory — with the
 * original put back if the second fails. `.old` lives only between the two, and is removed on
 * success: a bad Release is fixed by publishing a better one, never by going backwards.
 */
async function swap(host: UpdateHost, temp: string, target: string): Promise<void> {
  const backup = `${target}.old`;
  // A leftover from a run that died between the two renames.
  await fsp.rm(backup, { force: true }).catch(() => undefined);

  await host.rename(target, backup);
  try {
    await host.rename(temp, target);
  } catch (error) {
    try {
      await host.rename(backup, target);
    } catch (rollback) {
      // Nothing is at the binary's path now. Say where the original is; nobody else can.
      throw new Error(
        `${describe(error)}, and putting the original back failed too (${describe(rollback)}) — it is at ${backup}`,
      );
    }
    throw error;
  }
  await fsp.rm(backup, { force: true }).catch(() => undefined);
}

/** `.<binary>.<unique>.moat8-tmp` beside the binary: hidden, race-free, and ours to sweep by name. */
function stagingPathFor(target: string): string {
  const unique = `${process.pid.toString(36)}${crypto.randomBytes(4).toString("hex")}`;
  return path.join(path.dirname(target), `.${path.basename(target)}.${unique}${TEMP_SUFFIX}`);
}

/**
 * Delete this binary's own stale update temps, at the Background service's start. Only names this
 * file makes for *this* binary (`.moat8.…` never matches `.moat8-dev.…`, so two Flavors in one
 * directory each sweep their own), and only those older than a day — a younger one may be another
 * process's download in flight. Never throws; answers what it removed.
 */
export async function sweepStaleTemps(target: string): Promise<string[]> {
  const now = Date.now();
  const dir = path.dirname(target);
  const prefix = `.${path.basename(target)}.`;
  let names: string[];
  try {
    names = await fsp.readdir(dir);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(TEMP_SUFFIX)) continue;
    const full = path.join(dir, name);
    try {
      if (now - (await fsp.stat(full)).mtimeMs < STALE_TEMP_MAX_AGE_MS) continue;
      await fsp.rm(full, { force: true });
      removed.push(full);
    } catch {
      // Gone already, or not ours to delete.
    }
  }
  return removed;
}

/** A missed drain deadline fails this update attempt; the caller still owns the actual stop. */
export async function drainWithDeadline(
  stop: () => Promise<void>,
  onLapse: () => void,
  deadlineMs: number = DRAIN_DEADLINE_MS,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const lapsed = new Promise<"lapsed">((resolve) => {
    // Not `unref`ed: if the stop hangs on nothing that keeps Node alive, this timer is what does —
    // otherwise the process could drift out before reporting the failed attempt.
    timer = setTimeout(() => resolve("lapsed"), deadlineMs);
  });
  try {
    const outcome = await Promise.race([stop().then(() => "drained" as const), lapsed]);
    if (outcome === "lapsed") {
      onLapse();
      throw new Error("Vault drain did not complete before the deadline");
    }
  } finally {
    clearTimeout(timer);
  }
}

function mib(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
