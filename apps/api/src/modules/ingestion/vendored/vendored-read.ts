import type { AppConfig } from "../../../platform/config/config.schema.js";
import { SourceReadAborted } from "../source-outcome.js";
import type { SourceSession } from "../source-session.js";
import { VendoredAuthorityMissing, vendoredAuthorityOf } from "./vendored-authority.js";
import { forkEnvironment, forkInterpreter } from "./fork-environment.js";
import { VendoredWorkerRead } from "./worker-channel.js";
import type { JsonValue, WorkerValue } from "./worker-protocol.js";

/**
 * **One vendored read, as an Extractor takes it**.
 *
 * The thin piece between a Source plugin and `VendoredWorkerRead`: it starts the worker with the
 * session's own transport and the session's own abort signal, and yields the dumps. Everything
 * policy-shaped stays where it already is — the budget, the address validation and the size ceiling
 * are the transport's, and the transport is the one the Source Runtime handed the session.
 *
 * It is here rather than in a Source's directory because nothing in it is any provider's.
 *
 * ## What a plugin does **not** get to decide, and why
 *
 * - **The credential.** An Extractor never holds one, and it does not hold the *token* either: the authority below is reached
 *   through a map private to `vendored-authority.ts` and keyed on the session, so nothing an
 *   Extractor is handed leads to it. What the worker gets when it asks is a string; what signs the
 *   request once it crosses back is still the Runtime's own `Authorizer`, spreading the Source's own
 *   headers first so the runtime's value wins [`credential-authorizer.ts`].
 *
 *   ⚠ **Both are the same token, and that is what makes them agree rather than fight.** They share
 *   one `CredentialCell`, so a renewal that a Source's `401` provoked mid-read moves the transport's
 *   signature at the same moment it moves the worker's. null` could not do.
 * - **The interpreter and the fork.** Both arrive from `AppConfig` through the plugin's factory
 *   [`source-catalog.ts`], because `platform/config/load-config.ts` is the one place in `apps/api`
 *   that reads the environment.
 */

/** Where the fork is, as configuration hands it to a plugin. */
export interface VendoredForkLocation {
  /** The fork's `backend/` directory — the one holding the `airweave` package. */
  readonly backendDir: string;
  /** The interpreter, when it is not the fork's own `.venv`. Tests and the image both name one. */
  readonly python?: string;
}

/**
 * The fork as this deployment configures it — for the plugins' factories [`source-catalog.ts`] and
 * the boot check alike.
 *
 * ⚠ `backendDir` is `""` when no checkout is configured: a read then refuses with
 * `VendoredForkNotConfigured` below, and the boot check refuses any *configured* vendored Source
 * before a read could get that far [`vendored-worker-check.ts`].
 */
export function vendoredForkOf(config: Pick<AppConfig, "airweaveBackendDir" | "airweaveWorkerPython">): VendoredForkLocation {
  return { backendDir: config.airweaveBackendDir ?? "", python: config.airweaveWorkerPython };
}

/**
 * How a worker is spawned for a given checkout — the interpreter and the whole of its environment.
 *
 * One definition, because the boot check spawns one too [`vendored-worker-check.ts`]: a probe that
 * started a worker differently from a read would be a probe that proves the wrong thing.
 */
export function vendoredWorkerOptions(fork: VendoredForkLocation): {
  readonly python: string;
  readonly env: Record<string, string>;
} {
  const backendDir = fork.backendDir.trim();
  return { python: fork.python ?? forkInterpreter(backendDir), env: forkEnvironment(backendDir) };
}

/** Thrown when a plugin is asked to read and no checkout was configured for it. */
export class VendoredForkNotConfigured extends Error {
  constructor(sourceType: string) {
    super(
      `the ${sourceType} Source has no Airweave checkout configured — AIRWEAVE_BACKEND_DIR names the fork's ` +
        "backend/ directory, and the boot refuses a vendored Source without one",
    );
    this.name = "VendoredForkNotConfigured";
  }
}

export interface VendoredReadOptions {
  readonly session: SourceSession;
  readonly fork: VendoredForkLocation;
  /** The name the worker's own registry resolves — `linear`. Never a module path. */
  readonly source: string;
  /** The vendor's own per-Source config model, as JSON. */
  readonly config: JsonValue;
  /**
   * The position to read from, or `null`.
   *
   * ⚠ `null` is what an `alwaysFull` Source passes, and it is the declaration rather than a gap:
   * every read walks the whole corpus and earns its deletion permit by doing so.
   */
  readonly cursor: WorkerValue | null;
  /**
   * **The ids a person picked, split out of the Connection's own config**. Empty is *everything* — an Extractor with no browse tree of its own sends `[]`, exactly as
   * `linear` does, and that is indistinguishable from a person who picked nothing.
   */
  readonly selection: readonly string[];
  /**
   * **An experimental Source's read**: it stops after
   * `EXPERIMENTAL_READ_LIMIT_MS`, and the worker caps itself harder (the job carries the flag).
   */
  readonly experimental: boolean;
  readonly deferredFiles?: boolean;
}

/**
 * **How long an experimental read may run**. A Source
 * nobody has verified can loop; this ends it. Hitting it fails the read like any failed read — an
 * experimental Source never earns a deletion permit anyway, so nothing is lost but the pass.
 */
export const EXPERIMENTAL_READ_LIMIT_MS = 2 * 60 * 60 * 1000;

/**
 * Run one vendored Source to exhaustion and yield its entity dumps.
 *
 * The process is gone by every route out — success, a named failure, an abort, a `break` in the
 * consumer's loop — because `VendoredWorkerRead.entities()` ends it in a `finally`.
 * A failure arrives as `SourceReadAborted` carrying the runtime's own outcome vocabulary, which is
 * what a plugin's `errorClassifier` then passes through.
 */
export async function* vendoredEntities(options: VendoredReadOptions): AsyncGenerator<WorkerValue, void> {
  const { session, fork, source } = options;
  const backendDir = fork.backendDir.trim();
  if (backendDir === "") throw new VendoredForkNotConfigured(session.sourceType);

  // ⚠ Required, and refused loudly rather than defaulted to *no token*. A worker with no authority
  // answers every `get_token()` with a failure, so a Source would meet the refusal deep inside its
  // own pagination loop and report it as the provider's — which is a bug in the runtime wearing a
  // provider's clothes [`vendored-authority.ts`].
  const authority = vendoredAuthorityOf(session);
  if (authority === undefined) throw new VendoredAuthorityMissing(session.sourceType);

  // ⚠ `setTimeout` rather than `AbortSignal.timeout`: the reason has to be a failed read's (`fatal`),
  // not a `TimeoutError` — and a fake clock can drive it.
  const wallClock = new AbortController();

  const read = VendoredWorkerRead.begin(
    {
      source,
      config: options.config,
      cursor: options.cursor,
      selection: options.selection,
      experimental: options.experimental,
      deferredFiles: options.deferredFiles,
    },
    {
      authority,
      // The same transport a native Source is given, and the whole point of the design: a vendored
      // Source cannot avoid a policy it cannot see.
      http: session.http(),
      signal: options.experimental ? AbortSignal.any([session.signal, wallClock.signal]) : session.signal,
      ...vendoredWorkerOptions(fork),
    },
  );

  // Armed after `begin`, and `unref`'d: a consumer that abandons this generator without closing it
  // must not leave a clock holding the process open for two hours.
  const timer = options.experimental
    ? setTimeout(
        () =>
          wallClock.abort(
            new SourceReadAborted({ kind: "fatal", reason: `the ${session.sourceType} read ran past its 2 h limit` }),
          ),
        EXPERIMENTAL_READ_LIMIT_MS,
      ).unref()
    : undefined;
  try {
    yield* read.entities();
  } finally {
    clearTimeout(timer);
  }

  // ⚠⚠ **A read that finished is not always a read that saw everything**. The vendor's
  // Sources isolate errors per entity type — a `404` on one object stops that collection and the
  // generator ends normally, over a *prefix* — and this Source declares `alwaysFull`, so a read
  // that ends on its own terms **earns the deletion permit** and reconciliation removes every file
  // the walk never reached. The worker names what it did not see on its ending frame; this is where
  // that becomes the runtime's own statement about coverage, drained by `#drainIncompleteness` and
  // logged once.
  //
  // ⚠ After the `yield*` rather than inside it: only a read that reached `done` has an ending to
  // report, and a read that threw has already refused the permit by failing.
  for (const reason of read.incompleteOut) session.markIncomplete(reason);
}
