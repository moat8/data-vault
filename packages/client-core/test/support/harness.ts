import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  Clock,
  ClientInfo,
  CoreEvent,
  FakeBackend,
  LocalVault,
  VaultBackend,
} from "@moat8/client-core";

/**
 * Test scaffolding: a virtual clock and a real temp folder. Between them the whole engine
 * runs with no network and no waiting — a full repair loop with three 45s waits finishes
 * in microseconds.
 */

export class FakeClock implements Clock {
  private current: number;
  /** Every `sleep` the code under test asked for, in order. */
  readonly sleeps: number[] = [];

  constructor(start = Date.parse("2026-07-23T12:00:00.000Z")) {
    this.current = start;
  }

  now(): number {
    return this.current;
  }

  async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    this.sleeps.push(ms);
    if (!signal?.aborted) this.current += Math.max(0, ms);
    // Yield so other pending promises make progress, without real elapsed time.
    await Promise.resolve();
  }

  advance(ms: number): void {
    this.current += ms;
  }
}

export async function makeTempVault(label = "personal"): Promise<LocalVault & { cleanup: () => Promise<void> }> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "moat8-core-test-"));
  const vaultPath = path.join(root, label);
  await fsp.mkdir(vaultPath, { recursive: true });
  return {
    vaultId: "vault_1",
    label,
    path: vaultPath,
    cleanup: () => fsp.rm(root, { recursive: true, force: true }),
  };
}

export const testClient: ClientInfo = {
  id: "install-1",
  name: "test · CLI",
  version: "0.1.0-test",
  platform: "darwin",
  kind: "cli",
};

/** Collect events so a test can assert on what the engine reported, not just its return. */
export function recordEvents(): { events: CoreEvent[]; sink: (event: CoreEvent) => void } {
  const events: CoreEvent[] = [];
  return { events, sink: (event) => events.push(event) };
}

/**
 * The pulse loop runs until it is told to stop. With a virtual clock it would otherwise
 * spin forever in a test, so this wrapper aborts once `maxPulses` full rounds have been
 * served — the test's way of saying "let it run this many rounds, then look at what
 * happened". The abort lands *before* the next pulse, so every counted round completes its
 * sync rather than being cut short by its own stop signal.
 */
export function stopAfterPulses(
  backend: FakeBackend,
  maxPulses: number,
  controller: AbortController,
): VaultBackend {
  return {
    ...forwardingTo(backend),
    pulse: async (input, options) => {
      if (backend.pulseCalls.length >= maxPulses) controller.abort();
      return backend.pulse(input, options);
    },
  };
}

/**
 * `backend` as a plain object, every call — and its options — passed straight through, so a test
 * can override one method with a spread. A class instance cannot be spread: its methods live on
 * the prototype.
 */
export function forwardingTo(backend: FakeBackend): VaultBackend {
  return {
    pulse: (input, options) => backend.pulse(input, options),
    fetchInstructions: (options) => backend.fetchInstructions(options),
    fetchManifest: (input, options) => backend.fetchManifest(input, options),
    prepare: (input, options) => backend.prepare(input, options),
    downloadFile: (filePath, options) => backend.downloadFile(filePath, options),
    revokeSelf: () => backend.revokeSelf(),
  };
}

/**
 * How long a stop may take in the tests that prove it reaches the network. Generous against a
 * loaded machine, and still two orders of magnitude under what a stop used to wait on — a
 * `Retry-After` of 120 s, or a stalled download with no deadline at all.
 */
export const STOP_BUDGET_MS = 2_000;

/**
 * `promise`'s value — or a failure with a sentence once `ms` have passed, rather than vitest's
 * timeout. For the tests whose whole claim is "this ends promptly".
 */
export async function within<T>(promise: Promise<T>, ms = STOP_BUDGET_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`still running after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Waits on real time until `condition` holds — for a state the code under test reaches on its own
 * schedule, like a download having begun. Bounded by vitest's `testTimeout` and nothing else.
 */
export async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await new Promise((resolve) => setTimeout(resolve, 1));
}

/**
 * A request that never answers on its own: it rejects with the signal's reason once the signal
 * aborts, the way a real `fetch` does, and without one it hangs forever. A test built on it passes
 * only if the stop actually reached the call.
 */
export function hangsUntilAborted(signal: AbortSignal | undefined): Promise<never> {
  return new Promise<never>((_, reject) => {
    if (!signal) return;
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

/**
 * A server mid-deploy, as the transport's injected `fetch`: every request is answered `503` with
 * the longest `Retry-After` the transport honours (120 s). `requests` counts what reached it.
 */
export function restartingServer(): { fetch: () => Promise<Response>; requests: number } {
  const server = {
    requests: 0,
    fetch: async (): Promise<Response> => {
      server.requests += 1;
      return new Response(JSON.stringify({ error: "request_failed", message: "restarting" }), {
        status: 503,
        headers: { "content-type": "application/json", "retry-after": "120" },
      });
    },
  };
  return server;
}

export async function readVaultFile(vault: LocalVault, relative: string): Promise<string> {
  return fsp.readFile(path.join(vault.path, relative), "utf8");
}

export async function vaultFileExists(vault: LocalVault, relative: string): Promise<boolean> {
  try {
    await fsp.stat(path.join(vault.path, relative));
    return true;
  } catch {
    return false;
  }
}

/** `fsp.stat` doesn't distinguish files from folders, so the same check answers either question. */
export const vaultDirExists = vaultFileExists;

export async function listVaultFiles(vault: LocalVault): Promise<string[]> {
  const found: string[] = [];
  async function walk(dir: string, prefix: string): Promise<void> {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === ".moat8") continue;
      const next = path.join(dir, entry.name);
      const relative = prefix ? path.join(prefix, entry.name) : entry.name;
      if (entry.isDirectory()) await walk(next, relative);
      else found.push(relative);
    }
  }
  await walk(vault.path, "");
  return found.sort();
}
