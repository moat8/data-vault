import { Injectable, Logger, type OnApplicationBootstrap } from "@nestjs/common";
import { ConfigService } from "../../../platform/config/config.service.js";
import { OauthClientRegistry } from "../../connections/oauth-clients.js";
import { SourceCatalog } from "../source-catalog.js";
import { type VendoredForkLocation, vendoredForkOf, vendoredWorkerOptions } from "./vendored-read.js";
import type { WorkerValue } from "./worker-protocol.js";
import { VendoredWorkerRead } from "./worker-channel.js";

/**
 * **A boot that could run a vendored Source proves the image can import it**.
 *
 * ⚠ **This exists because the failure it catches is otherwise silent until a person's read fails.**
 * A vendored read needs three things: a Python interpreter, the `moat8_source_worker` tree, and the
 * Airweave fork, which the runtime image carries at `/opt/airweave/backend` from the `vendor/airweave`
 * submodule. A build that dropped any of them, or a fork whose import chain regressed,
 * would boot green and fail the first read of every Connection to that Source.
 *
 * ## Which Sources it checks: the **available** ones, and nothing else
 *
 * A vendored Source registered *and* configured — the catalog would offer it a *Connect* button in
 * this environment. A configured vendored Source registers in every boot, so checking
 * what is merely registered would demand a fork and a Python from every laptop and every test
 * without their keys; checking what is available demands them exactly where a read could happen.
 * Nothing available returns before any process is spawned. "Available" is `SourceCatalog.describe`'s
 * own answer, asked with this deployment's OAuth clients and no Vault, so the check and the connect
 * screen cannot disagree about which Sources are live here.
 *
 * ## What it asserts, in one spawn — or two, when an experimental Source is in the mix
 *
 * **The interpreter runs, the worker package imports, its registry knows each Source, and each
 * Source's class imports.** The `started` frame carries the names the worker can run
 * [`worker-channel.ts`]; the job it is then sent is the worker's import probe
 * (`sources/vendored.py`, `_ImportProbeRun`), which imports each named class and constructs nothing,
 * so it makes no request and needs no token. A **native** class that does not import ends the probe
 * with a `fatal` outcome naming the Source and the import error, and the boot is refused with it —
 * `check`, below, is unchanged from before this ticket.
 *
 * ⚠⚠ **An experimental Source's import failure is never that**. `onApplicationBootstrap` sends native and experimental Sources
 * as **two separate probes**, because one bad name must not be able to hide the rest behind a
 * single thrown error: `#checkExperimental` never throws, and turns every failure it finds — a
 * class that does not import, a checkout that is not there at all, even an interpreter this
 * deployment misnamed — into `SourceCatalog.switchOffExperimental` and a logged warning, for that
 * Source alone. A production image with no experimental Source configured wrong pays one extra
 * spawn at boot; one with a broken checkout pays the same one spawn `check` always paid, plus a
 * clear log line instead of a crashed deploy.
 *
 * No fork-commit check: the image is built from the pinned tree.
 *
 * ## Where the list of Sources comes from, and why it is not here
 *
 * From `SourceCatalog`, which is the one file that decides **which Sources exist**. It is
 * deliberately not a list in this file. And it is not
 * `SourceRegistry` either, because the registry deliberately does not know which of its plugins are
 * vendored — *"reading the catalog does not require knowing which Sources are special"* is the
 * property the whole design is for.
 *
 * ⚠ `onApplicationBootstrap` rather than `onModuleInit`, and the order is what makes that necessary:
 * Nest runs **every** `onModuleInit` before the first `onApplicationBootstrap`, so the catalog has
 * already registered by the time this asks it what it registered.
 */

/** The worker's import probe. `sources/vendored.py` spells it `IMPORT_PROBE_SOURCE`; the two must agree. */
const IMPORT_PROBE_SOURCE = "vendored.import-probe";

/**
 * How long the whole probe may take — a cold interpreter and each Source's import chain. Long
 * enough for a small host's first import, short enough that a wedged worker cannot hold a deploy.
 */
const PROBE_TIMEOUT_MS = 30_000;

/**
 * One spawn of the import probe, shared by `check` and `#checkExperimental` — a probe that started
 * a worker differently for one batch than the other would prove something different about it.
 */
function beginImportProbe(fork: VendoredForkLocation, sources: readonly string[]): VendoredWorkerRead {
  return VendoredWorkerRead.begin(
    { source: IMPORT_PROBE_SOURCE, config: { sources: [...sources] }, cursor: null, selection: [], experimental: false },
    { ...vendoredWorkerOptions(fork), unclaimedTimeoutMs: PROBE_TIMEOUT_MS, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) },
  );
}

/** An error's message, with the worker's own stderr appended when it left any — both callers' `catch`. */
function errorWithDiagnostics(error: unknown, read: VendoredWorkerRead): string {
  const message = error instanceof Error ? error.message : String(error);
  const diagnostics = read.diagnostics.trim();
  return diagnostics === "" ? message : `${message}: ${diagnostics}`;
}

export class VendoredWorkerUnusable extends Error {
  constructor(reason: string) {
    super(
      `a vendored Source is configured here and its worker cannot run it: ${reason}. A vendored read needs a ` +
        "Python interpreter (AIRWEAVE_WORKER_PYTHON), the moat8_source_worker tree and the Airweave fork " +
        "(AIRWEAVE_BACKEND_DIR); every read of that Source would fail",
    );
    this.name = "VendoredWorkerUnusable";
  }
}

@Injectable()
export class VendoredWorkerCheck implements OnApplicationBootstrap {
  readonly #logger = new Logger(VendoredWorkerCheck.name);
  readonly #config: ConfigService;
  readonly #catalog: SourceCatalog;
  readonly #clients: OauthClientRegistry;

  constructor(config: ConfigService, catalog: SourceCatalog, clients: OauthClientRegistry) {
    this.#config = config;
    this.#catalog = catalog;
    this.#clients = clients;
  }

  async onApplicationBootstrap(): Promise<void> {
    const available = this.#availableVendoredSources();
    // Nothing available, nothing to prove — a laptop or a test without a vendored Source's keys.
    if (available.length === 0) return;
    const fork = vendoredForkOf(this.#config.config);
    const native = available.filter((source) => !source.experimental).map((source) => source.sourceType);
    const experimental = available.filter((source) => source.experimental).map((source) => source.sourceType);

    // With no checkout configured the worker knows no vendored Source, and the check refuses with
    // that: a configured Source with nowhere to import it from is the misconfiguration. Unchanged
    // by this ticket — a native Source still refuses the whole boot.
    if (native.length > 0) await this.check(fork, native);

    // Never refuses: every failure this finds becomes a switched-off
    // Source and a logged warning instead.
    for (const failure of await this.#checkExperimental(fork, experimental)) {
      this.#catalog.switchOffExperimental(failure.sourceType);
      this.#logger.warn(
        `the ${failure.sourceType} Source's fork class failed to import; it is switched off for this boot: ${failure.reason}`,
      );
    }
  }

  /** The registered vendored Sources the catalog would offer in this deployment. See the header. */
  #availableVendoredSources(): readonly { readonly sourceType: string; readonly experimental: boolean }[] {
    const vendored = new Set(this.#catalog.vendoredSourceTypes);
    if (vendored.size === 0) return [];
    const origin = this.#config.config.publicOrigin;
    return this.#catalog
      .describe({
        hasOauthClient: (key) => this.#clients.find(key) !== undefined,
        publicOrigin: origin === undefined ? undefined : new URL(origin),
      })
      // Already-switched-off Sources answer `available: false` here too [`source-catalog.ts`], so a
      // Source an operator has already named in `EXPERIMENTAL_SOURCES_OFF` is not re-verified.
      .filter((entry) => entry.available && vendored.has(entry.sourceType))
      .map((entry) => ({ sourceType: entry.sourceType, experimental: entry.experimental }));
  }

  /**
   * One spawn, one `started` frame, one import probe, one process ended. Throws
   * `VendoredWorkerUnusable` for every way the chain can be broken; returns the names the worker
   * answered with when it is not.
   *
   * Public and parameterised so the check is reachable from a test without a container and without
   * an environment — the same reason `selectRequestBudget` is exported [`ingestion.module.ts`]. The
   * spawn itself is `vendoredWorkerOptions`, the same one a read uses: a probe that started a worker
   * differently from a read would prove the wrong thing.
   */
  async check(fork: VendoredForkLocation, sources: readonly string[]): Promise<readonly string[]> {
    const read = beginImportProbe(fork, sources);

    try {
      const started = await read.started();
      const missing = sources.filter((source) => !started.sources.includes(source));
      if (missing.length > 0) {
        throw new VendoredWorkerUnusable(
          `the worker started but does not know ${missing.join(", ")} — it knows ` +
            `${started.sources.join(", ") || "no Source at all"}, which is what an absent or unreadable checkout at ` +
            `${JSON.stringify(fork.backendDir)} looks like from here`,
        );
      }
      // The probe yields nothing; a class that does not import ends it as a named failure.
      for await (const _ of read.entities());
      this.#logger.log(`the vendored worker starts and imports ${sources.join(", ")} (${fork.backendDir})`);
      return started.sources;
    } catch (error) {
      if (error instanceof VendoredWorkerUnusable) throw error;
      throw new VendoredWorkerUnusable(errorWithDiagnostics(error, read));
    } finally {
      // The probe holds a process; every route out of here gives it back.
      await read.end();
    }
  }

  /**
   * **`check`'s promise, kept for experimental Sources without ever throwing**. Every way the probe can fail — the worker never
   * heard of a name (no checkout, or one `_register_when_the_fork_is_here` could not read), a class
   * that raises on import, even a spawn that could not start at all — becomes one entry per Source
   * instead of one thrown error for the whole batch, because a single bad name must not hide
   * whether every other one is fine.
   *
   * No checkout at all is answered without spawning anything: `vendoredWorkerOptions` would resolve
   * an interpreter path under an empty `backendDir` that cannot exist on any machine, and asking the
   * OS to prove that is a wasted process a laptop with no fork does not need to pay for on every
   * boot.
   */
  async #checkExperimental(fork: VendoredForkLocation, sources: readonly string[]): Promise<readonly ExperimentalImportFailure[]> {
    if (sources.length === 0) return [];
    if (fork.backendDir.trim() === "") {
      return sources.map((sourceType) => ({ sourceType, reason: "no Airweave checkout is configured (AIRWEAVE_BACKEND_DIR)" }));
    }

    const read = beginImportProbe(fork, sources);
    const failures: ExperimentalImportFailure[] = [];
    try {
      const started = await read.started();
      const missing = sources.filter((source) => !started.sources.includes(source));
      for (const sourceType of missing) {
        failures.push({
          sourceType,
          reason: `the worker does not know this Source — what an absent or unreadable checkout at ${JSON.stringify(fork.backendDir)} looks like from here`,
        });
      }
      const present = sources.filter((source) => !missing.includes(source));
      if (present.length > 0) {
        for await (const entity of read.entities()) {
          const failure = importFailureFrom(entity);
          if (failure !== undefined) failures.push(failure);
        }
        const imported = present.filter((source) => !failures.some((failure) => failure.sourceType === source));
        if (imported.length > 0) this.#logger.log(`the vendored worker imports ${imported.join(", ")} (${fork.backendDir})`);
      }
    } catch (error) {
      // The probe itself could not finish — a spawn that never started, an interpreter that is not
      // there, a job the worker could not even dispatch. Whatever this batch had not already
      // resolved shares that one reason, because the process that would have told them apart never
      // ran.
      const reason = errorWithDiagnostics(error, read);
      for (const sourceType of sources) {
        if (!failures.some((failure) => failure.sourceType === sourceType)) failures.push({ sourceType, reason });
      }
    } finally {
      await read.end();
    }
    return failures;
  }
}

/** One experimental Source's fork class, unimportable — `VendoredWorkerCheck#checkExperimental`'s answer. */
export interface ExperimentalImportFailure {
  readonly sourceType: string;
  readonly reason: string;
}

/** `_ImportProbeRun`'s `{"kind": "import-failed", "source", "reason"}` entity, or `undefined` for anything else. */
function importFailureFrom(entity: WorkerValue): ExperimentalImportFailure | undefined {
  if (typeof entity !== "object" || entity === null || Array.isArray(entity)) return undefined;
  const { kind, source, reason } = entity as Record<string, WorkerValue>;
  if (kind !== "import-failed" || typeof source !== "string" || typeof reason !== "string") return undefined;
  return { sourceType: source, reason };
}
