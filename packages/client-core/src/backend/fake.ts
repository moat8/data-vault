import { BackendError } from "../errors.js";
import type {
  ClientInfo,
  InstructionsSnapshot,
  DownloadResult,
  ManifestLine,
  ManifestPage,
  PrepareOutcome,
  PrepareReport,
  PulseResult,
  UnretrievableReason,
} from "../types.js";
import type { CallOptions, ConnectOptions, EnrollResult, VaultBackend, VaultBackendFactory } from "./port.js";
import type { DeliveryReport } from "../vault/state.js";

/**
 * An in-memory `VaultBackend` for tests — the whole engine is exercised through this, so
 * no core test needs a network (§8).
 *
 * It models the parts of the real server the engine actually reacts to: a paginated manifest with a
 * version, a Delivery Buffer that can lose content and have it prepared back, files too large to
 * deliver, and failures you can script per path.
 *
 * It behaves like **the new server**, because that is what the port is shaped by: deletion is
 * absence (there are no tombstones), `prepare` answers per path, and a missing file is an outcome
 * rather than an error.
 */

export interface FakeFileInput {
  content?: string | Uint8Array;
  contentHash?: string;
  sizeBytes?: number;
  kind?: string;
}

interface ScriptedFailure {
  status: number;
  retryable: boolean;
  /** How many more times to fail before letting the download through. */
  remaining: number;
}

export class FakeBackend implements VaultBackend {
  readonly lines = new Map<string, ManifestLine>();
  readonly contents = new Map<string, Uint8Array>();
  /** Paths whose content has left the Delivery Buffer (download → `missing`). */
  readonly purged = new Set<string>();
  /** Paths this server will never deliver, whatever anyone prepares (download → `too-large`). */
  readonly oversized = new Set<string>();
  /** Paths whose download begins and never finishes on its own (see `stall`). */
  readonly stalled = new Set<string>();
  private readonly failures = new Map<string, ScriptedFailure>();

  /** Every `prepare` the engine asked for, in order — the repair loop's fingerprint. */
  readonly prepareCalls: Array<{ paths: readonly string[] }> = [];
  readonly pulseCalls: Array<{ manifestVersion: string | null; lastSync?: DeliveryReport }> = [];
  readonly manifestRequests: Array<{ cursor?: string | undefined }> = [];
  readonly downloadedPaths: string[] = [];
  /** How many times this Device asked to destroy its own credential. */
  revokeSelfCalls = 0;
  instructions: InstructionsSnapshot | undefined;
  instructionsRequests = 0;

  /** Manifest page size, so pagination is exercised without thousands of fixtures. */
  pageSize = 1000;
  /** When false, `pulse` answers `supported: false` — the interval-fallback path. */
  pulseSupported = true;
  /** Set by tests to script the next pulse answers; falls back to computed behaviour. */
  readonly pulseScript: PulseResult[] = [];
  /** Whether a Prepare puts missing content back (the real behaviour when a Source still has it). */
  restoreOnPrepare = true;
  pulseIntervalSeconds = 45;
  prepareRetryAfterSeconds: number | null = 0;
  /** The reconciliation counter, exactly as the new server keeps it: `"0"` until something lands. */
  private version = 0;
  /** Set by `reportsVersion`; `undefined` means "use the counter". */
  private reportedVersion: string | null | undefined;

  constructor(files: Record<string, string> = {}) {
    for (const [path, content] of Object.entries(files)) this.putFile(path, { content });
  }

  // ----- authoring helpers (tests) -----

  putFile(path: string, input: FakeFileInput = {}): this {
    const content = toBytes(input.content ?? `contents of ${path}`);
    this.contents.set(path, content);
    this.lines.set(path, {
      path,
      kind: input.kind ?? "note",
      sizeBytes: input.sizeBytes ?? content.byteLength,
      contentHash: input.contentHash ?? hashOf(content),
    });
    this.version += 1;
    return this;
  }

  /**
   * Drop a file from the Manifest. This is the *only* way a file leaves: there are no tombstones
   * on the new server, so a Device learns about a deletion by not being told about the file.
   */
  forget(path: string): this {
    this.lines.delete(path);
    this.contents.delete(path);
    this.version += 1;
    return this;
  }

  /** Content gone from the Delivery Buffer; the Manifest line survives. */
  purge(...paths: string[]): this {
    for (const path of paths) this.purged.add(path);
    return this;
  }

  /** Listed with its size, and permanently undeliverable — the `413` case. */
  oversize(...paths: string[]): this {
    for (const path of paths) this.oversized.add(path);
    return this;
  }

  /**
   * The download starts and then no byte ever arrives — a server that stopped sending mid-body. The
   * only way out is the caller's signal, exactly as with a real `fetch`: once it aborts, reading the
   * stream rejects with the signal's reason.
   */
  stall(...paths: string[]): this {
    for (const path of paths) this.stalled.add(path);
    return this;
  }

  /** Fail the next `times` downloads of `path` with `status`. */
  failDownloads(path: string, { status = 503, times = 1 }: { status?: number; times?: number } = {}): this {
    this.failures.set(path, {
      status,
      retryable: status === 429 || status >= 500,
      remaining: times,
    });
    return this;
  }

  /**
   * Report this exact version instead of the counter — the two shapes the safety floor treats as
   * *never reconciled*: `"0"` (this server, before anything landed) and `null` (a server that names
   * no version at all, which the floor still refuses to read as evidence).
   */
  reportsVersion(value: string | null): this {
    this.reportedVersion = value;
    return this;
  }

  get manifestVersion(): string | null {
    return this.reportedVersion === undefined ? String(this.version) : this.reportedVersion;
  }

  // ----- VaultBackend -----

  // `pulse`, `fetchManifest` and `prepare` take the port's `CallOptions` and ignore them: they answer
  // at once, so there is nothing for a stop to cut short. A test that needs one of them to hang
  // until the stop reaches it overrides the method (see `stall` for the download's own).
  async pulse(
    { manifestVersion, lastSync }: { manifestVersion: string | null; lastSync?: DeliveryReport },
    _options?: CallOptions,
  ): Promise<PulseResult> {
    this.pulseCalls.push({ manifestVersion, ...(lastSync ? { lastSync } : {}) });
    const scripted = this.pulseScript.shift();
    if (scripted) return scripted;
    if (!this.pulseSupported) {
      return {
        supported: false,
        status: "behind",
        manifestVersion: null,
        refresh: { state: "idle", reused: false, lastRefreshAt: null },
        pulseIntervalSeconds: this.pulseIntervalSeconds,
        retryAfterSeconds: null,
      };
    }
    return {
      supported: true,
      ...(this.instructions ? { instructionsVersion: this.instructions.version } : {}),
      status: manifestVersion === this.manifestVersion ? "up_to_date" : "behind",
      manifestVersion: this.manifestVersion,
      refresh: { state: "idle", reused: false, lastRefreshAt: null },
      pulseIntervalSeconds: this.pulseIntervalSeconds,
      retryAfterSeconds: null,
    };
  }

  async fetchInstructions({ signal }: CallOptions = {}): Promise<InstructionsSnapshot> {
    this.instructionsRequests += 1;
    signal?.throwIfAborted();
    if (!this.instructions) throw new BackendError("instructions unavailable");
    return structuredClone(this.instructions);
  }

  async fetchManifest({ cursor }: { cursor?: string | undefined }, _options?: CallOptions): Promise<ManifestPage> {
    this.manifestRequests.push({ cursor });
    const all = [...this.lines.values()];
    const start = cursor ? Number(cursor) : 0;
    const items = all.slice(start, start + this.pageSize);
    const next = start + this.pageSize;
    return {
      items,
      nextCursor: next < all.length ? String(next) : null,
      manifestVersion: this.manifestVersion,
    };
  }

  /**
   * The server's per-path verdict. `restoreOnPrepare` is the difference between a
   * Source that still has the object and one that does not: with it, the content comes back and the
   * paths are `queued`; without it they are still `queued`, and the next pass finds them missing
   * again — which is what a Vault that cannot converge actually looks like.
   */
  async prepare({ paths }: { paths: readonly string[] }, _options?: CallOptions): Promise<PrepareReport> {
    this.prepareCalls.push({ paths: [...paths] });
    if (this.restoreOnPrepare) {
      this.purged.clear();
      this.failures.clear();
    }
    const forced = this.prepareOutcome;
    return {
      results: paths.map((path) => {
        if (!this.lines.has(path)) return { path, outcome: "gone" as const, retryAfterSeconds: null };
        // Forced *after* the not-in-Manifest check, so a test cannot accidentally assert that a
        // path nobody has heard of is undeliverable — the two answers mean opposite things.
        if (forced) return { path, ...forced, retryAfterSeconds: null };
        if (!this.purged.has(path)) return { path, outcome: "available" as const, retryAfterSeconds: null };
        return { path, outcome: "queued" as const, retryAfterSeconds: this.prepareRetryAfterSeconds };
      }),
      retryAfterSeconds:
        forced === undefined && paths.some((path) => this.purged.has(path)) ? this.prepareRetryAfterSeconds : null,
    };
  }

  /**
   * Answer every known path with this verdict instead of pricing it — the way a test reaches
   * `unretrievable`, which no amount of purging and restoring can produce, because it is a fact
   * about the *Source* rather than about this fake's Buffer.
   */
  prepareOutcome: { outcome: PrepareOutcome; unretrievableReason?: UnretrievableReason } | undefined;

  async downloadFile(path: string, { signal }: CallOptions = {}): Promise<DownloadResult> {
    this.downloadedPaths.push(path);
    signal?.throwIfAborted();
    if (this.stalled.has(path)) return { outcome: "streaming", stream: stalledUntil(signal), contentLength: null };
    if (this.oversized.has(path)) return { outcome: "too-large", limitBytes: 100 * 1024 * 1024 };
    if (this.purged.has(path)) return { outcome: "missing" };

    const failure = this.failures.get(path);
    if (failure && failure.remaining > 0) {
      failure.remaining -= 1;
      if (failure.remaining === 0) this.failures.delete(path);
      throw new BackendError(`GET download failed with ${failure.status}`, {
        status: failure.status,
        retryable: failure.retryable,
      });
    }

    const content = this.contents.get(path);
    // The file left the Manifest between the listing and this request — a race the next pass
    // settles, and the reason `gone` is an outcome rather than a thrown error.
    if (!content) return { outcome: "gone" };
    return { outcome: "streaming", stream: single(content), contentLength: content.byteLength };
  }

  async revokeSelf(): Promise<void> {
    this.revokeSelfCalls += 1;
  }
}

/**
 * A factory around one or more `FakeBackend`s, so frontend tests can drive enrollment and
 * multi-Vault flows without a server.
 */
export function createFakeBackendFactory(options: {
  backends: Record<string, FakeBackend>;
  /** Setup code → vault id + token handed out on enroll. */
  setupCodes?: Record<string, { vaultId: string; deviceToken: string }>;
}): VaultBackendFactory & { enrollments: Array<{ setupCode: string; client: ClientInfo }> } {
  const enrollments: Array<{ setupCode: string; client: ClientInfo }> = [];
  return {
    enrollments,
    async enroll(setupCode: string, client: ClientInfo): Promise<EnrollResult> {
      enrollments.push({ setupCode, client });
      const issued = options.setupCodes?.[setupCode.trim()];
      if (!issued) throw new BackendError("that Setup code was not accepted", { status: 400 });
      return issued;
    },
    connect({ vaultId }: ConnectOptions): VaultBackend {
      const backend = options.backends[vaultId];
      if (!backend) throw new BackendError(`no fake backend for vault ${vaultId}`);
      return backend;
    },
  };
}

async function* single(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  yield bytes;
}

/** A body that never yields a byte, and errors with the signal's reason once it aborts. */
async function* stalledUntil(signal: AbortSignal | undefined): AsyncIterable<Uint8Array> {
  await new Promise<never>((_, reject) => {
    if (!signal) return;
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

function toBytes(value: string | Uint8Array): Uint8Array {
  return typeof value === "string" ? new TextEncoder().encode(value) : value;
}

/** A cheap deterministic content hash — the engine only ever compares these for equality. */
function hashOf(bytes: Uint8Array): string {
  let hash = 2166136261;
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
