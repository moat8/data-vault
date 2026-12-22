import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/**
 * Every write into a Local Vault goes temp-file → `rename`, so a crash or a killed process
 * can never leave a half-written file where a whole one is expected. `rename` within a
 * directory is atomic on every filesystem we target.
 */

function tempPathFor(target: string): string {
  const unique = `${process.pid.toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  return path.join(path.dirname(target), `.${path.basename(target)}.${unique}.moat8-tmp`);
}

/** Atomically write bytes (or a stream of them) to `target`, creating parent dirs. */
export async function writeFileAtomic(
  target: string,
  data: Uint8Array | string | AsyncIterable<Uint8Array>,
  options: { mode?: number } = {},
): Promise<void> {
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const temp = tempPathFor(target);
  try {
    if (typeof data === "string" || data instanceof Uint8Array) {
      await fsp.writeFile(temp, data, options.mode === undefined ? {} : { mode: options.mode });
    } else {
      const handle = await fsp.open(temp, "w", options.mode ?? 0o666);
      try {
        await pipeline(Readable.from(data), handle.createWriteStream());
      } finally {
        await handle.close().catch(() => undefined);
      }
    }
    await fsp.rename(temp, target);
    if (options.mode !== undefined) await fsp.chmod(target, options.mode).catch(() => undefined);
  } catch (error) {
    await fsp.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** The synchronous twin, for the one-shot ownership claim. */
export function writeFileAtomicSync(target: string, data: string, options: { mode?: number } = {}): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = tempPathFor(target);
  try {
    fs.writeFileSync(temp, data, options.mode === undefined ? {} : { mode: options.mode });
    fs.renameSync(temp, target);
    if (options.mode !== undefined) {
      try {
        fs.chmodSync(target, options.mode);
      } catch {
        // best effort — a filesystem without modes is not a reason to fail the write
      }
    }
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}
