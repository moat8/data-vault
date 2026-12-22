import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { nextCheckDelay } from "../../src/update/decide.js";
import type { UpdateHost } from "../../src/update/host.js";

/**
 * Stand-ins for everything an update touches on a real machine. **No test downloads or runs a real
 * Release, and none runs `codesign`** (the spec's *Testing Decisions*): a shell script plays the
 * binary, a local stub serves it gzipped, and the signature check is a function the test wrote.
 */

/** A shell script that answers `--version` the way the CLI does — `<command> <version>` — or fails. */
export function standInScript(printed: string, options: { exitCode?: number } = {}): string {
  return `#!/bin/sh\necho '${printed}'\nexit ${options.exitCode ?? 0}\n`;
}

/** A script as a Release carries it: gzipped, with the Feed's digest and size over the `.gz`. */
export function asRelease(script: string): { gz: Buffer; sha256: string; size: number } {
  const gz = zlib.gzipSync(Buffer.from(script));
  return { gz, sha256: crypto.createHash("sha256").update(gz).digest("hex"), size: gz.length };
}

/** Put a stand-in "installed binary" at `dir/<command>`, executable, and return its path. */
export async function installStandIn(dir: string, command: string, script: string): Promise<string> {
  const target = path.join(dir, command);
  await fsp.writeFile(target, script, { mode: 0o755 });
  return target;
}

export interface RecordedHost extends UpdateHost {
  /** Every `verifySignature` call: the file it was asked about and the requirement. */
  verified: Array<{ file: string; requirement: string }>;
}

/**
 * An `UpdateHost` whose every machine-touching part is a stand-in: Linux unless told otherwise, a
 * single executable at `execPath` run as the Background service, a verifier that records its question and accepts (a test that
 * wants a refusal says so), the real `fetch` and `rename` (both harmless against a stub and a temp
 * dir), and the first check at once.
 */
export function fakeUpdateHost(overrides: Partial<UpdateHost> & { execPath: string }): RecordedHost {
  const verified: RecordedHost["verified"] = [];
  const host: RecordedHost = {
    platform: "linux",
    singleExecutable: () => true,
    underService: () => true,
    targetKey: () => "linux-x64",
    fetch: (input, init) => fetch(input, init),
    verifySignature: async (file, requirement) => {
      verified.push({ file, requirement });
      return null;
    },
    rename: (from, to) => fsp.rename(from, to),
    firstCheckDelayMs: 0,
    refusalRetryDelayMs: () => nextCheckDelay(),
    ...overrides,
    verified,
  };
  if (overrides.verifySignature) {
    const given = overrides.verifySignature;
    host.verifySignature = async (file, requirement, signal) => {
      verified.push({ file, requirement });
      return await given(file, requirement, signal);
    };
  }
  return host;
}
