import { isSourceWorkStopped } from "../../billing/source-work-policy.js";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Logger } from "@nestjs/common";
import { DestinationAddressRefused } from "../address-policy.js";
import {
  BudgetBackendUnreachable,
  BudgetEmpty,
  BudgetNotDeclared,
  BudgetUnsatisfiable,
  BudgetWaitAborted,
} from "../request-budget.js";
import { SourceReadAborted, type SourceOutcome } from "../source-outcome.js";
import {
  DestinationNotAllowed,
  HttpResponseError,
  ResponseTooLarge,
  type HttpRequest,
  type HttpTransport,
} from "../transport.js";
import type { VendoredAuthority } from "./vendored-authority.js";
import { WorkerContentRefused } from "./deferred-file.js";
import {
  MAX_FRAME_BYTES,
  type VendoredWorkerJob,
  WORKER_PROTOCOL_VERSION,
  type WorkerFrame,
  type WorkerHttpRequest,
  WorkerProtocolError,
  type WorkerValue,
  encodeJob,
  encodeRequestFailure,
  encodeResponse,
  encodeToken,
  encodeTokenFailure,
  parseFrame,
  withinFrameCeiling,
} from "./worker-protocol.js";

export type { JsonValue, VendoredWorkerJob, WorkerValue } from "./worker-protocol.js";

/**
 * **One short-lived worker process per read, and the pipe it speaks over**.
 *
 * ## Why a pipe, and never a socket
 *
 * The entire design rests on a vendored Source being unable to reach anything we did not hand it:
 * its HTTP client is a shim, every request travels back here, and the request budget, the post-DNS
 * and post-redirect address validation and the streaming limits keep the only position in the call
 * stack where they can work. A localhost HTTP or WebSocket channel — the ordinary
 * choice for a language boundary — would have handed the worker a socket and dissolved that
 * property on the first line of the design. So the channel is two inherited descriptors: **fd 0 in,
 * fd 3 out**, both created at `spawn`, neither dialable by anything else on the machine. The worker
 * then takes `socket` — and process creation, which is the same door one level down — away from
 * itself before any job code runs (`python/moat8_source_worker/sandbox.py`), which is the belt to
 * this design's braces. ⚠ That is interception rather than confinement, and `sandbox.py`'s header
 * is honest about where the line falls and what the hard form would cost.
 *
 * Standard output and standard error are left to the worker's own voice rather than multiplexed
 * into the protocol, because the vendor's tree is fifty-odd thousand lines we did not write and one
 * `print()` in it would otherwise corrupt a read. Both are captured into `diagnostics`.
 *
 * ## Why the environment is empty unless a caller fills it
 *
 * `spawn` inherits `process.env` by default, and this process's environment holds
 * `CREDENTIAL_ENCRYPTION_KEY`, `GOOGLE_SOURCE_CLIENT_SECRET`, `DATABASE_URL` and `SESSION_SECRET`.
 * Inheriting it would hand every one of them to code we did not write. So the child's environment is
 * **built, not inherited**: what `options.env` names, plus the four `PYTHON*` variables below, and
 * nothing else — no secret arrives in the worker's own environment.
 *
 * ⚠⚠ **That is not the same as the worker being unable to reach them**. The worker runs as this process's uid, so it can read `/proc/1/environ` — every server
 * secret — and `ctypes` still reaches `socket(2)` directly. What stands between a vendored Source and
 * both is Python-level interception (`sandbox.py`), not the kernel. Kernel confinement (seccomp and
 * Landlock applied by the child, compose hardening) is a later effort; until it lands, this build
 * trusts the fork's code not to go around the interception.
 *
 * ⚠ A consequence worth knowing before it bites: with no `PATH`, `python3` is not resolvable. Pass
 * an absolute interpreter, or a `PATH` in `options.env`. There is no `process.env` read here —
 * `platform/config/load-config.ts` is the one place in `apps/api` that reads the environment, and
 * the interpreter arrives from `AppConfig` (`AIRWEAVE_WORKER_PYTHON`) like every other setting.
 *
 * ## The process is gone by every route out
 *
 * Success, a named failure, a worker that died mid-stream, an abort, an early `break`, a throw in
 * the consumer's own loop: `entities()` ends in a `finally` that calls `end()`, and `end()` is
 * idempotent, sends `SIGTERM`, escalates to `SIGKILL` after a grace, and resolves only once the
 * process has actually exited. Nothing here pools, reuses or caches a worker.
 *
 * ## A dead worker is a named outcome
 *
 * A stream that ends without a `done` or `failed` frame is **not** a read that finished — it is a
 * truncated one, and reporting it as success would silently delete every object the worker had not
 * reached yet. It throws `SourceReadAborted` carrying `fatal`, with the exit code, the signal and
 * the tail of what the worker said on the way out.
 *
 * ## Every request the worker makes is performed **here**
 *
 * The vendor's HTTP client inside the worker is a shim. It implements their twelve-member surface,
 * forwards each call as a `request` frame, and rebuilds a genuine `httpx.Response` from the answer;
 * nothing else in the vendor's code performs I/O. So a `request` frame is answered on the same two
 * descriptors the job arrived on, by `options.http` — the same `HttpTransport` a native Source is
 * given, which is the whole point: the budget, the address validation and the size ceiling are the
 * transport's, and a vendored Source cannot be written to avoid one it cannot see.
 *
 * ⚠ **A `4xx` is an answer, not a failure.** `FetchHttpTransport` throws `HttpResponseError` for
 * every status past `299`, and the vendor's own status handling — `raise_for_status`, the
 * 401-refresh branch, Linear's `400`-disguised rate limit — reads `is_success`, `status_code`,
 * `headers` and `json()` off the response. So the error is unwrapped back into an ordinary
 * `response` frame and the Source gets to run its own error handling.
 * Only a request that reached no provider at all — a refused destination, a body over the ceiling,
 * an aborted read — crosses back as a `failure`.
 *
 * ⚠ **A read begun with no `http` answers every request with a failure rather than hanging.** A
 * shim awaiting an answer that will never come is a worker alive until the unclaimed timeout, and
 * "the runtime forgot to give me a transport" is a sentence worth reading in a test's output.
 *
 * ## The worker's token is asked for, never sent
 *
 * The job line carries no token. Our implementation of the vendor's two-method token protocol asks
 * across the same two descriptors — `get_token()` as a `token` frame, `force_refresh()` as the same
 * frame with `refresh: true` — and `options.authority` answers. So a `401` inside somebody else's
 * Source lands on the Runtime's single-flight renewal  and the retry the Source
 * makes carries the token that renewal produced.
 *
 * ⚠ The same rule as `http`: a read begun with no `authority` **answers** every token question with
 * a named failure rather than leaving a Source inside an `await` that nothing will settle.
 */

/** The interpreter used when a caller names none. Absolute paths are resolvable with no `PATH`. */
export const DEFAULT_WORKER_PYTHON = "python3";

/** Frames buffered ahead of the consumer before the channel stops reading. */
const FRAME_HIGH_WATER = 256;
const FRAME_LOW_WATER = 64;
const BYTE_HIGH_WATER = 8 * 1024 * 1024;
const BYTE_LOW_WATER = 2 * 1024 * 1024;

/**
 * The tail of the worker's own output kept for a failure message, in UTF-16 units rather than
 * bytes — it is sliced off a string, and a JavaScript string is what a failure reason is made of.
 */
const DIAGNOSTICS_CHARS = 16 * 1024;

/**
 * The extra descriptor the frames come back on. Named here and as `FRAME_OUT_FD` in `channel.py`;
 * the two must agree, and a bare `3` in either place is a number nobody could check.
 */
const FRAME_OUT_FD = 3;

const DEFAULT_TERMINATION_GRACE_MS = 2_000;

/**
 * The line the worker ends on, carrying its peak memory in bytes. Written from
 * `PEAK_MEMORY_LINE` in `__main__.py` (`"moat8-source-worker: peak memory {} bytes"`); the two must agree. Read back and logged as the Source's
 * peak memory — the number the live pass sets the worker's memory cap from.
 */
const PEAK_MEMORY_LINE = /^moat8-source-worker: peak memory (\d+) bytes$/m;

const logger = new Logger("VendoredWorkerRead");

/**
 * How long a worker nobody has started reading is allowed to exist.
 *
 * ⚠ `begin()` spawns and hands over the job immediately, so a caller that never iterates leaves a
 * live process with nothing to end it — no finaliser, no timeout, forever.
 * That is not a hypothetical shape: an exception between `begin()` and the `for await` produces it.
 * The clock starts at `begin()` and is cancelled by the first call to `entities()`; a read that is
 * genuinely slow is slow *after* that, and unaffected.
 */
const DEFAULT_UNCLAIMED_TIMEOUT_MS = 30_000;

/**
 * **What our side re-sends a vendored request on**.
 *
 * `408` and `429` by name, and every `5xx` — which is `>= 500` rather than a list, so `529` (a
 * status IANA never registered, and one providers do answer with when they are over capacity) is
 * covered without being special-cased. Nothing in the `4xx` range besides the two: a `400`, a `403`
 * or a `404` answers the same way for ever, and Linear's throttle-disguised-as-`400` is the vendor's
 * own classifier's to recognise, not this layer's.
 */
function resendableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/**
 * **Three attempts at one request, and the two waits between them**.
 *
 * Three because a vendored Source enumerates `alwaysFull` and has no resume: one `502` six hours
 * into a Notion read throws the whole walk away, and the Source Runtime's own ladder re-runs the
 * *read* rather than the request. Not more than three, because the runtime's ladder is still there
 * behind this one and a request that has failed three times over five seconds is not a moment's
 * failure any more.
 *
 * ⚠ The count is **derived from the ladder** rather than written twice: a wait sits between two
 * attempts, so two waits are three attempts, and the two cannot drift apart into an attempt with no
 * rung under it.
 */
const RESEND_BACKOFF_MS: readonly number[] = [1_000, 4_000];
const RESEND_ATTEMPTS = RESEND_BACKOFF_MS.length + 1;

/**
 * **The longest `Retry-After` this layer will hold a request open for**.
 *
 * A provider naming two minutes is not having a bad moment — it is telling us to go away. Waiting it
 * out inside one request would hold the read, and the whole worker, on a wait the *ledger* answers
 * properly: the failure goes back, the read ends `throttled`, and `#pauseThrottled` stops the bucket
 * for every Connection on that quota [`source-runtime.ts`].
 */
export const MAX_WAITED_RETRY_AFTER_MS = 60_000;

/**
 * **Every refusal the runtime raises itself, none of which a second attempt can change**.
 *
 * The spec names three — `DestinationNotAllowed`, `ResponseTooLarge`, `BudgetNotDeclared`. What they
 * have in common is not that they are permanent; it is that **the request never reached a provider**,
 * so a second attempt asks the same wall the same question. Leaving the rest out was not neutral: a
 * host whose *answer* the address policy refuses (`DestinationAddressRefused`, the post-DNS half of
 * the very same check) was re-sent three times over five seconds in
 * `vendored-budget-and-address.test.ts` before this list grew, and a `linear` read meeting it on four
 * collections spent twenty.
 *
 * ⚠ **Two of them are transient and are still not re-sent, deliberately.** `BudgetEmpty` says the
 * bucket cannot pay *now*, and `BudgetBackendUnreachable` is a Redis round trip that timed out — both
 * could differ in a second. Neither is worth trying again *here*. The ledger and the runtime's own ladder answer both.
 *
 * ⚠ `BudgetWaitAborted` is the read's own cancellation arriving through the budget; the signal check
 * catches it too, and it is named here so that neither is the only thing standing in the way.
 */
const RUNTIME_REFUSALS: readonly (new (...args: never[]) => Error)[] = [
  DestinationNotAllowed,
  DestinationAddressRefused,
  ResponseTooLarge,
  BudgetNotDeclared,
  BudgetEmpty,
  BudgetUnsatisfiable,
  BudgetBackendUnreachable,
  BudgetWaitAborted,
  WorkerContentRefused,
];

/**
 * **Whether a rejection that carried no status is worth a second attempt.**
 *
 * A blacklist rather than a list of the failures that *are* re-sent, and deliberately: what should
 * be re-sent is *a request that reached the network and failed there*, and that has no single shape
 * — a timeout is an `AbortError`, a reset is undici's `TypeError: fetch failed` or a bare
 * `Error: terminated`, and a path-signed request's is `TransportFailure`. A whitelist of names would
 * quietly stop re-sending the day one of those strings changed; this way an unfamiliar failure is
 * tried again, which is the safe direction.
 */
function resendableFailure(error: unknown): boolean {
  if (isSourceWorkStopped(error)) return false;
  return !RUNTIME_REFUSALS.some((refusal) => error instanceof refusal);
}

/**
 * **How long a provider asked us to wait, in ms, or `undefined`** — `Retry-After` as RFC 9110 spells
 * it: delay-seconds, or an HTTP-date.
 *
 * Written here rather than borrowed from a Source's classifier because this layer serves every
 * vendored Source and belongs to none of them; the same few lines are copied per Source in this tree
 * already (`fathom/errors.ts`, `slack/errors.ts`).
 *
 * ⚠⚠ **Only a *positive*, finite number of seconds is admitted, and `>= 0` was the bug**. `Number("")` is
 * `0`, and a `0` here is the one value that turns a provider's **stop** into a hot retry: three
 * requests in five milliseconds at a provider that has just asked for room. Zero, negative and
 * unreadable are all *absent*, which hands the wait to the 1 s / 4 s ladder — strictly the safer of
 * the two answers, and the same ruling the four sibling copies under `sources/` carry.
 *
 * ⚠ The **HTTP-date** form is parsed rather than dropped, although no provider in this build sends
 * one. Dropping it would not be neutral: an unparseable header falls back to the ladder, so a
 * provider saying *come back in an hour* as a date would be asked three more times in five seconds —
 * which is precisely what the `> 60 s → no re-send` rule exists to prevent.
 */
export function retryAfterMsOf(header: string | undefined, nowMs: number): number | undefined {
  const value = header?.trim();
  if (value === undefined || value === "") return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds > 0 ? seconds * 1000 : undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) && at > nowMs ? at - nowMs : undefined;
}

/**
 * **What one attempt at a request produced**: the line that answers it, and how long to wait before
 * trying again — `undefined` for *this answer is final*.
 *
 * `answer` is a function because the two endings are not the same shape: a status is a `response`
 * frame the Source gets to read, and a request that reached no provider at all is a throw that
 * `#answerRequest` turns into a `failure`.
 */
interface ResendableAttempt {
  answer(): string;
  readonly waitMs: number | undefined;
}

/**
 * `apps/api/python`, resolved from this module rather than from a working directory.
 *
 * `dist/modules/ingestion/vendored/` and `src/modules/ingestion/vendored/` are the same four levels
 * above `apps/api`, so this is one folder whether the caller is the runtime image, `tsx`, or
 * vitest — the same trick, for the same reason, as `platform/db/migrate.ts` and the migrations.
 */
export const WORKER_PACKAGE_ROOT = fileURLToPath(new URL("../../../../python/", import.meta.url));

/**
 * How the worker is invoked, in one place, so nothing can drive it a second way by accident.
 *
 * `-B`: no `__pycache__` beside the source — *the worker writes nothing to disk*
 * would otherwise be false before the job even started. `-u`: its own output reaches us while the
 * read is running rather than at exit.
 */
export const WORKER_ARGV: readonly string[] = ["-B", "-u", "-m", "moat8_source_worker"];

/**
 * The child's **entire** environment. See the header: it is built rather than inherited, so no
 * secret arrives in it — which is not the same as the worker being unable to read one.
 */
export function workerEnvironment(root: string, given: Readonly<Record<string, string>> = {}): Record<string, string> {
  return {
    ...given,
    PYTHONPATH: root,
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONUNBUFFERED: "1",
    PYTHONIOENCODING: "utf-8",
  };
}

/**
 * The verbs the runtime's transport has an arm for, as the shim may spell them.
 *
 * A map rather than a `Set` of the union's members, because the value is what goes on the request
 * and TypeScript should be the thing that says the two agree.
 */
const TRANSPORT_METHODS: Readonly<Record<string, HttpRequest["method"]>> = {
  GET: "GET",
  POST: "POST",
  PUT: "PUT",
  PATCH: "PATCH",
  DELETE: "DELETE",
  HEAD: "HEAD",
  OPTIONS: "OPTIONS",
};

export interface VendoredWorkerOptions {
  /**
   * **What performs every request the worker makes**. The same `HttpTransport` a native
   * Source is given — `BudgetedHttpTransport` over `FetchHttpTransport` in a real read, so a
   * vendored Source and a native one draw on one bucket.
   *
   *  A
   * read that omits it and then makes one gets a named failure per request, never a hang.
   */
  readonly http?: HttpTransport;
  /**
   * **Where the worker's token comes from, and where a `401` inside a Source ends up**.
   *
   * The job carries no token, so a Source that authenticates asks for one and this answers; a
   * Source that meets a `401` asks again with `refresh: true` and the Runtime's single-flight
   * renewal answers *that*. `CredentialVendoredAuthority` is the real one; `staticVendoredAuthority`
   * is a fixed string for a caller with no Connection behind it.
   *
   * Optional for the same reason `http` is: the channel's own tests drive Sources that never
   * authenticate, and a read that omits it and then asks gets a named failure per question rather
   * than a hang.
   */
  readonly authority?: VendoredAuthority;
  /** Ends the read and the process. The abort reason is what `entities()` throws. */
  readonly signal?: AbortSignal;
  /** The interpreter. Absolute, or resolvable through a `PATH` given in `env`. */
  readonly python?: string;
  /** The directory holding `moat8_source_worker/`. Overridden only by tests of this channel. */
  readonly workerRoot?: string;
  /** The child's **entire** environment, bar the `PYTHON*` variables this channel sets itself. */
  readonly env?: Readonly<Record<string, string>>;
  readonly terminationGraceMs?: number;
  /** How long an unconsumed read may hold a process. See `DEFAULT_UNCLAIMED_TIMEOUT_MS`. */
  readonly unclaimedTimeoutMs?: number;
  /**
   * **How a re-send waits**. Injected for the reason `InMemoryRequestBudget` takes one:
   * the backoff is a second and then four, and a `Retry-After` is whatever a provider says, so a
   * suite that spent them would spend minutes proving arithmetic. Production passes nothing.
   */
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface VendoredWorkerStart {
  readonly pid: number;
  /** What the worker's registry can run. Read by nothing yet; it is what makes a name typo legible. */
  readonly sources: readonly string[];
}

/** How the worker's process ended, once it has. */
export interface VendoredWorkerExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export class VendoredWorkerRead {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #frameStream: Readable;
  readonly #grace: number;
  readonly #http: HttpTransport | undefined;
  readonly #authority: VendoredAuthority | undefined;
  /**
   * The token the last request answered `401` left with. A
   * `force_refresh()` carries no token, so this is how the authority tells a refusal of a token a
   * renewal has since replaced from a refusal of the current one.
   */
  #refusedToken: string | undefined;
  readonly #sleep: (ms: number) => Promise<void>;

  readonly #frames: { readonly frame: WorkerFrame; readonly bytes: number }[] = [];
  #queuedBytes = 0;
  #framesEnded = false;
  #framesError: Error | undefined;
  #waiter: (() => void) | undefined;

  #started: VendoredWorkerStart | undefined;
  #startedSettle: ((start: VendoredWorkerStart) => void) | undefined;
  #startedFail: ((error: Error) => void) | undefined;
  readonly #startedPromise: Promise<VendoredWorkerStart>;

  #stderr = "";
  #stdout = "";
  #consumed = false;
  /** True once a `done` or a `failed` has arrived — the worker has said its last word. */
  #endingReceived = false;
  #cursorOut: WorkerValue | null = null;
  #incomplete: readonly string[] = [];
  #completed = false;

  #exit: VendoredWorkerExit | undefined;
  #closed = false;
  #exitWaiters: Array<() => void> = [];
  #ending: Promise<VendoredWorkerExit> | undefined;

  #unclaimed: NodeJS.Timeout | undefined;
  #abandoned = false;
  #abortReason: unknown;
  #onAbort: (() => void) | undefined;
  readonly #signal: AbortSignal | undefined;

  private constructor(job: VendoredWorkerJob, options: VendoredWorkerOptions) {
    const root = options.workerRoot ?? WORKER_PACKAGE_ROOT;
    this.#grace = options.terminationGraceMs ?? DEFAULT_TERMINATION_GRACE_MS;
    this.#signal = options.signal;
    this.#http = options.http;
    this.#authority = options.authority;
    // `ref: false` so a wait left over from a read that has just been cancelled cannot be the last
    // thing holding the event loop open.
    this.#sleep = options.sleep ?? ((ms: number) => delay(ms, undefined, { ref: false }));

    this.#startedPromise = new Promise<VendoredWorkerStart>((resolve, reject) => {
      this.#startedSettle = resolve;
      this.#startedFail = reject;
    });
    // Nothing may observe this rejection before `started()` or `entities()` is called, and an
    // unhandled rejection would take the process down instead of failing the read.
    this.#startedPromise.catch(() => undefined);

    this.#child = spawn(
      options.python ?? DEFAULT_WORKER_PYTHON,
      [...WORKER_ARGV],
      {
        cwd: root,
        env: workerEnvironment(root, options.env),
        // fd 3 is the frame channel out. fd 1 and 2 stay the worker's own voice.
        stdio: ["pipe", "pipe", "pipe", "pipe"],
        // ⚠ `detached` makes the worker the leader of its own process group, which is what lets
        // `end()` signal `-pid` and take any descendant with it. Killing one pid was a real hole:
        // review escaped the first sandbox by spawning a child, and that child outlived the read.
        // It is not `unref`'d — this process still waits for it.
        detached: true,
      },
    ) as ChildProcessWithoutNullStreams;

    this.#child.on("error", (error) => {
      // ⚠ Node does not promise an `exit` after a spawn failure, and there is no process to wait
      // for. Recording the exit here is what keeps `end()` from waiting for one forever.
      this.#exit ??= { code: null, signal: null };
      this.#closed = true;
      for (const wake of this.#exitWaiters.splice(0)) wake();
      this.#failChannel(new Error(`the worker could not be started: ${error.message}`));
    });
    // `close` rather than `exit`: it fires once the worker's streams have closed too, so the line it
    // wrote last has been read. A worker killed before it could say it logs nothing.
    this.#child.on("close", (code, signal) => {
      const peak = PEAK_MEMORY_LINE.exec(this.#stderr);
      if (peak !== null) {
        logger.log(`the ${job.source} worker's peak memory: ${(Number(peak[1]) / 2 ** 20).toFixed(1)} MiB`);
      }
      this.#exit ??= { code, signal };
      this.#closed = true;
      for (const wake of this.#exitWaiters.splice(0)) wake();
    });
    this.#child.on("exit", (code, signal) => {
      this.#exit = { code, signal };
      // The frame channel closes with the process; this is the belt for the case where it does not.
      this.#endChannel();
    });

    this.#child.stdout.setEncoding("utf8");
    this.#child.stdout.on("data", (chunk: string) => {
      this.#stdout = (this.#stdout + chunk).slice(-DIAGNOSTICS_CHARS);
    });
    this.#child.stdout.on("error", () => undefined);
    this.#child.stderr.setEncoding("utf8");
    this.#child.stderr.on("data", (chunk: string) => {
      this.#stderr = (this.#stderr + chunk).slice(-DIAGNOSTICS_CHARS);
    });
    this.#child.stderr.on("error", () => undefined);

    this.#frameStream = this.#child.stdio[FRAME_OUT_FD] as Readable;
    this.#readFrames(this.#frameStream);

    this.#child.stdin.on("error", () => undefined); // an EPIPE here is the worker dying, reported below

    // ⚠⚠ **Armed before the first thing that can throw, and everything after it is guarded.** A
    // process exists from the line above onwards, and until something holds a way to end it, a
    // throw anywhere in the rest of this constructor loses it: no reference escapes, no `finally`
    // runs, nothing ever kills it. Review produced exactly that with a `bigint` cursor, which
    // `encodeJob` then could not serialise — a worker left alive holding a token, with the only
    // handle to it on a stack frame that had already unwound.
    const unclaimedMs = options.unclaimedTimeoutMs ?? DEFAULT_UNCLAIMED_TIMEOUT_MS;
    this.#unclaimed = setTimeout(() => {
      this.#abandoned = true;
      this.#failChannel(new Error(`no one read this worker within ${unclaimedMs}ms, so it was ended`));
    }, unclaimedMs);
    this.#unclaimed.unref();

    try {
      this.#child.stdin.write(encodeJob(job));
      // ⚠ stdin stays **open** on purpose. The worker treats EOF on fd 0 as *the runtime is gone*
      // and abandons the read. which is what stops an orphan outliving the process that owns it.

      if (options.signal !== undefined) {
        if (options.signal.aborted) this.#abort(options.signal.reason);
        else {
          this.#onAbort = () => this.#abort(options.signal?.reason);
          options.signal.addEventListener("abort", this.#onAbort, { once: true });
        }
      }
    } catch (error) {
      // The caller gets its exception, and the worker does not outlive it.
      void this.end();
      throw error;
    }
  }

  /** Spawn a worker and hand it the job. The process is running when this returns. */
  static begin(job: VendoredWorkerJob, options: VendoredWorkerOptions = {}): VendoredWorkerRead {
    return new VendoredWorkerRead(job, options);
  }

  /** Resolves when the worker has booted and said so; rejects with a named outcome when it cannot. */
  started(): Promise<VendoredWorkerStart> {
    return this.#startedPromise;
  }

  /**
   * **The worker's standard error**, tail-truncated — where its logger writes and where a traceback
   * lands. Kept apart from standard output rather than merged into one blob, because the two mean
   * different things: this is the channel the vendor's logging actually uses, and a test that
   * cannot tell them apart is a test that would pass with the two swapped.
   */
  get stderr(): string {
    return this.#stderr;
  }

  /** The worker's standard output. Nothing structural is ever carried here — see the header. */
  get stdout(): string {
    return this.#stdout;
  }

  /** Both of the worker's streams, for a failure message that should not have to choose. */
  get diagnostics(): string {
    return [this.#stderr, this.#stdout].filter((stream) => stream !== "").join("\n");
  }

  /** How the process ended, or `undefined` while it is still running. */
  get exit(): VendoredWorkerExit | undefined {
    return this.#exit;
  }

  /**
   * The cursor the Source read out after its generator was exhausted. Meaningful only
   * once `entities()` has completed normally; `null` when the Source keeps none.
   */
  get cursorOut(): WorkerValue | null {
    return this.#completed ? this.#cursorOut : null;
  }

  /**
   * **What a read that finished still owes** — the reasons it did not see everything.
   *
   * Meaningful only once `entities()` has completed normally, exactly as `cursorOut` is: a read that
   * threw refuses the deletion permit by failing, and a second statement about the same read would
   * be one of them repeated. Empty is the ordinary answer and it means *this read saw everything it
   * asked for*.
   */
  get incompleteOut(): readonly string[] {
    return this.#completed ? this.#incomplete : [];
  }

  /** Bounded queue diagnostics, including actual serialized UTF-8 bytes, for stalled-consumer evidence. */
  get bufferedFrames(): { readonly count: number; readonly bytes: number } {
    return { count: this.#frames.length, bytes: this.#queuedBytes };
  }

  /**
   * **The entity dumps, in the order the worker yielded them.**
   *
   * Throws `SourceReadAborted` for a named failure and for a worker that died mid-stream; throws
   * the abort reason when the read was aborted. Ends the process on every one of those routes and
   * on a plain `break`.
   */
  async *entities(): AsyncGenerator<WorkerValue, void> {
    if (this.#consumed) throw new Error("a vendored worker read is consumed once; begin another");
    this.#consumed = true;
    clearTimeout(this.#unclaimed);
    this.#unclaimed = undefined;

    try {
      for (;;) {
        const frame = await this.#nextFrame();
        if (frame === undefined) break;
        if (frame.kind === "entity") {
          yield frame.entity;
          continue;
        }
        if (frame.kind === "done") {
          this.#cursorOut = frame.cursor;
          this.#incomplete = frame.incomplete;
          this.#completed = true;
          this.#endingReceived = true;
          return;
        }
        if (frame.kind === "failed") {
          this.#endingReceived = true;
          throw new SourceReadAborted(frame.outcome);
        }
      }

      if (this.#abortReason !== undefined) throw this.#abortReason;
      throw new SourceReadAborted(await this.#deathOutcome());
    } finally {
      await this.end();
    }
  }

  /**
   * End the process, by `SIGTERM` and then by `SIGKILL`. Idempotent, and safe to call before, after
   * or during a read.
   */
  end(): Promise<VendoredWorkerExit> {
    this.#ending ??= this.#terminate().finally(() => { this.#frames.length = 0; this.#queuedBytes = 0; });
    return this.#ending;
  }

  async #terminate(): Promise<VendoredWorkerExit> {
    clearTimeout(this.#unclaimed);
    this.#unclaimed = undefined;
    if (this.#onAbort !== undefined && this.#signal !== undefined) {
      this.#signal.removeEventListener("abort", this.#onAbort);
      this.#onAbort = undefined;
    }
    if (this.#closed) {
      // Closing the parent's pipes does not prove its group is empty: a child may use /dev/null.
      this.#signalGroup("SIGKILL");
      return this.#exit ?? { code: null, signal: null };
    }

    // ⚠ A worker that has already sent its ending is a worker on its way out, and killing it there
    // costs the exit code — `SIGTERM` overwrites it with a signal, and *the worker's exit code
    // reaches our side* becomes false on exactly the path where it is easiest to read. So it is
    // given a moment to leave on its own; the signal below is what happens when it does not.
    if (this.#endingReceived) await this.#awaitExit(this.#grace);
    if (this.#closed) {
      this.#signalGroup("SIGKILL");
      return this.#exit ?? { code: null, signal: null };
    }

    this.#signalGroup("SIGTERM");
    const escalate = setTimeout(() => {
      this.#signalGroup("SIGKILL");
      // A parent may already be gone while a retained descendant holds a pipe open. Close our
      // handles at escalation too, so draining diagnostics cannot become an unbounded end().
      this.#child.stdin.destroy();
      this.#child.stdout.destroy();
      this.#child.stderr.destroy();
      this.#frameStream.destroy();
    }, this.#grace);
    escalate.unref();
    try {
      await this.#awaitExit();
    } finally {
      clearTimeout(escalate);
    }
    return this.#exit ?? { code: null, signal: null };
  }

  /**
   * Signal the worker's whole **process group**, falling back to the child alone.
   *
   * ⚠ `child.kill()` signals one pid. A worker that got a child past the sandbox would keep it,
   * and the child is the thing that has the socket — so the group is the unit that has to die, and
   * `detached: true` at spawn is what makes the group exist.
   */
  #signalGroup(signal: NodeJS.Signals): void {
    const pid = this.#child.pid;
    if (pid === undefined) return;
    try {
      process.kill(-pid, signal);
    } catch {
      // ESRCH: the group is already gone, or the child never became a leader. Either way, ask the
      // child directly and let a second ESRCH be the answer that it is dead.
      try {
        this.#child.kill(signal);
      } catch {
        /* already gone */
      }
    }
  }

  #awaitExit(withinMs?: number): Promise<void> {
    if (this.#closed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.#exitWaiters.push(resolve);
      if (withinMs === undefined) return;
      const giveUp = setTimeout(resolve, withinMs);
      giveUp.unref();
    });
  }

  async #deathOutcome(): Promise<SourceOutcome> {
    const { code, signal } = await this.end();
    const how = signal !== null ? `on ${signal}` : `with exit code ${code ?? "none"}`;
    const said = this.diagnostics.trim();
    const failure = this.#framesError === undefined ? "" : ` (${this.#framesError.message})`;
    const what = this.#abandoned ? "the worker was ended unread" : `the worker ended ${how} before the read did`;
    return { kind: "fatal", reason: `${what}${failure}${said === "" ? "" : `: ${said}`}` };
  }

  #abort(reason: unknown): void {
    this.#abortReason = reason ?? new Error("the read was aborted");
    void this.end();
  }

  // ── the frame channel ───────────────────────────────────────────────────────────────────────

  async #nextFrame(): Promise<WorkerFrame | undefined> {
    for (;;) {
      const queued = this.#frames.shift();
      if (queued !== undefined) {
        this.#queuedBytes -= queued.bytes;
        if (this.#frames.length <= FRAME_LOW_WATER && this.#queuedBytes <= BYTE_LOW_WATER) this.#frameStream.resume();
        return queued.frame;
      }
      // A broken channel is not thrown from here. It ends the stream, and the read's one exit for
      // "no ending arrived" builds the named outcome — `#deathOutcome` folds `#framesError` into
      // the reason. One route, one vocabulary.
      if (this.#framesEnded) return undefined;
      await new Promise<void>((resolve) => {
        this.#waiter = resolve;
      });
    }
  }

  #push(frame: WorkerFrame, bytes: number): void {
    if (frame.kind === "started") {
      this.#started = { pid: frame.pid, sources: frame.sources };
      if (frame.protocol !== WORKER_PROTOCOL_VERSION) {
        this.#failChannel(
          new Error(`the worker speaks protocol ${frame.protocol} and this runtime speaks ${WORKER_PROTOCOL_VERSION}`),
        );
        return;
      }
      this.#startedSettle?.(this.#started);
      return;
    }
    if (frame.kind === "token") {
      // Answered out of band exactly as a request is, and for the same reason: the Source is
      // *inside* an `await` on this answer, and queueing it behind the entities would make it wait
      // for a consumer that is itself waiting for the entity the token is about to fetch.
      void this.#answerToken(frame.id, frame.refresh, frame.refused);
      return;
    }
    if (frame.kind === "request") {
      // ⚠ Answered here rather than queued with the entities, and never awaited by the reader. A
      // `request` is not something the consumer of `entities()` ever sees, and putting it in that
      // queue would make an answer wait for a consumer that is itself waiting for the entity the
      // request is going to produce. `void` because the answer travels back down fd 0 on its own.
      void this.#answerRequest(frame.request);
      return;
    }
    this.#frames.push({ frame, bytes });
    this.#queuedBytes += bytes;
    if (this.#frames.length >= FRAME_HIGH_WATER || this.#queuedBytes >= BYTE_HIGH_WATER) this.#frameStream.pause();
    this.#wake();
  }

  // ── the token path  ──────────────────────────────────────────────────────────────

  /**
   * Answer one token question and write the answer back down fd 0.
   *
   * ⚠ Never throws, for the reason `#answerRequest` never does: an unanswered question is a Source
   * awaiting a future nobody will settle, which is a wedged read holding a process. Every route out
   * writes exactly one line.
   *
   * ⚠ And a refusal crosses as a **message**, never as the error object: a renewal that failed can
   * hold the provider's own reply, and this line is read by fifty-odd thousand lines we did not
   * write and lands in the worker's own logs.
   */
  async #answerToken(id: number, refresh: boolean, refused?: string): Promise<void> {
    let line: string;
    if (this.#authority === undefined) {
      line = encodeTokenFailure(id, "this read was started with no token authority, so no token can be supplied");
    } else {
      try {
        const token = refresh ? await this.#authority.renew(refused ?? this.#refusedToken) : await this.#authority.token();
        line = encodeToken(id, token);
      } catch (error) {
        if (isSourceWorkStopped(error)) {this.#abort(error); return;}
        line = encodeTokenFailure(id, this.#authority.runtimeSigned ? "the Runtime could not renew this credential generation" : error instanceof Error ? error.message : String(error));
      }
    }
    this.#answer(line);
  }

  /**
   * The one place an answer is written back down fd 0.
   *
   * A write is the only step in answering that is allowed to fail, and it fails in exactly one
   * situation — the worker has already gone, which is precisely when nobody is waiting for it.
   */
  #answer(line: string): void {
    try {
      this.#child.stdin.write(line);
    } catch {
      /* the worker is gone; there is nobody left to answer */
    }
  }

  // ── the request path  ────────────────────────────────────────────────────────────

  /**
   * Perform one request the worker made, and write its answer back down fd 0.
   *
   * Never throws. A request that cannot be answered *at all* is a shim awaiting a future nobody
   * will settle, which is a wedged read holding a token — so every route out of here writes one
   * line, and the write itself is the only thing allowed to fail (it does when the worker has
   * already gone, which is exactly when nobody is waiting for it).
   */
  async #answerRequest(request: WorkerHttpRequest): Promise<void> {
    let line: string;
    try {
      line = await this.#answerFor(request);
    } catch (error) {
      if (isSourceWorkStopped(error)) {this.#abort(error); return;}
      line = encodeRequestFailure(request.id, this.#authority?.runtimeSigned ? "the Runtime refused this provider request" : error instanceof Error ? error.message : String(error));
    }
    this.#answer(line);
  }

  /**
   * The one line that answers `request` — a `response` frame, or a named `failure`.
   *
   * ⚠⚠ **A request that failed for a moment is sent again before its answer goes back**. Every vendored Source in this build enumerates `alwaysFull` and keeps no
   * position, so one `502` on the four-thousandth request of a Notion read throws six hours of walk
   * away; the vendor's own retry ladder is off because it competed with ours, and the Source
   * Runtime's ladder re-runs the **read**, not the request. Between the two there was nothing that
   * could answer a bad ten seconds, and this is it.
   *
   * ⚠ **Native Sources see none of this.** They resume, and a failure they meet is the read-level
   * `RetryPolicy`'s [`source-runtime.ts`], which is unchanged.
   *
   * ⚠ **The read's own cancellation is never a re-send**, and the check is the session signal rather
   * than the rejection's shape: a per-request timeout and a cancelled read both surface as
   * `AbortError`, so an attempt counted on the error's name would keep making requests for a read
   * the person has already stopped.
   */
  async #answerFor(request: WorkerHttpRequest): Promise<string> {
    if (this.#http === undefined) {
      return encodeRequestFailure(request.id, "this read was started with no transport, so no request can be performed");
    }
    const method = TRANSPORT_METHODS[request.method.toUpperCase()];
    if (method === undefined) {
      // A vocabulary refusal, not a channel one: the Source has its own error handling and this is
      // the layer that lets it run. See `WorkerHttpRequest.method`.
      return encodeRequestFailure(request.id, `the runtime's transport has no arm for ${request.method}`);
    }

    const http = this.#http;
    for (let attempt = 1; ; attempt += 1) {
      // ⚠ Before **every** send, the first one included: a request frame that arrives after the read
      // was ended belongs to a worker on its way out, and performing it would spend the person's
      // quota on an answer nobody will read.
      if (this.#cancelled()) return encodeRequestFailure(request.id, "the read was cancelled, so this request was not performed");
      const sent = await this.#sendOnce(http, method, request, attempt);
      if (sent.waitMs === undefined || attempt >= RESEND_ATTEMPTS || this.#cancelled()) return sent.answer();
      await this.#sleep(sent.waitMs);
      // Asked again on the far side of the wait: it is the wait that gives a read time to be
      // cancelled, and a request sent after that is one the person already said stop to.
      if (this.#cancelled()) return sent.answer();
    }
  }

  /** Whether the read itself has been ended — the one reason a failure is never re-sent. */
  #cancelled(): boolean {
    return this.#signal?.aborted === true || this.#abortReason !== undefined;
  }

  /**
   * One attempt at one request, through the transport the session was given — so a re-send is
   * address-validated, size-capped and **charged to the budget** exactly as the first attempt was. A `429` costs its lane's throttle on every attempt for the same reason.
   */
  async #sendOnce(
    http: HttpTransport,
    method: HttpRequest["method"],
    request: WorkerHttpRequest,
    attempt: number,
  ): Promise<ResendableAttempt> {
    const backoffMs = RESEND_BACKOFF_MS[attempt - 1];
    // ⚠ Read before the send, and the transport signs after its budget wait, so a renewal landing in
    // between makes this one token stale. That costs one extra `401` and nothing else: the retry
    // leaves with the new token, and its refusal is then recorded as the new token's.
    const carried = this.#authority?.runtimeSigned
      ? this.#authority.presented?.(request.headers)
      : await this.#authority?.token().catch(() => undefined);
    try {
      const received = await http.send({
        method,
        url: request.url,
        headers: request.headers,
        body: request.body,
        timeoutMs: request.timeoutMs,
      });
      const response = this.#authority?.sanitizeResponse?.(received) ?? received;
      const line = withinFrameCeiling(request.id, encodeResponse(request.id, response.status, response.headers, response.body));
      return { answer: () => line, waitMs: undefined };
    } catch (error) {
      // ⚠ The one unwrapping in this file, and the reason it is here rather than in the shim: the
      // transport's contract is that a non-2xx *throws*, and the vendor's contract is that a
      // non-2xx is a `Response` its own code inspects. One of the two has to give, and it is not
      // the one with fifty-odd thousand lines behind it.
      if (error instanceof HttpResponseError) {
        const { status, headers, body } = this.#authority?.sanitizeResponse?.(error.response) ?? error.response;
        if (status === 401) this.#refusedToken = carried;
        const line = withinFrameCeiling(request.id, encodeResponse(request.id, status, headers, body));
        if (!resendableStatus(status)) return { answer: () => line, waitMs: undefined };
        const askedForMs = retryAfterMsOf(headers["retry-after"], Date.now());
        const waitMs = askedForMs === undefined ? backoffMs : askedForMs > MAX_WAITED_RETRY_AFTER_MS ? undefined : askedForMs;
        return { answer: () => line, waitMs };
      }
      return {
        answer: () => {
          throw error;
        },
        // ⚠ A refusal of the **runtime's own** is never re-sent — see `RUNTIME_REFUSALS`. What is
        // left is the shape the spec names beside the statuses: a timeout or a reset socket, for
        // which no status can stand.
        waitMs: resendableFailure(error) ? backoffMs : undefined,
      };
    }
  }

  #wake(): void {
    const waiter = this.#waiter;
    this.#waiter = undefined;
    waiter?.();
  }

  #endChannel(): void {
    if (this.#framesEnded) return;
    this.#framesEnded = true;
    if (this.#started === undefined) {
      void this.#deathOutcome().then((outcome) => this.#startedFail?.(new SourceReadAborted(outcome)));
    }
    this.#wake();
  }

  #failChannel(error: Error): void {
    this.#framesError ??= error;
    this.#framesEnded = true;
    this.#startedFail?.(new SourceReadAborted({ kind: "fatal", reason: error.message }));
    // ⚠ And end the process. A channel that has broken — an unreadable frame, a protocol this
    // runtime does not speak — leaves a worker that is still running and still holding a token,
    // and *the process is gone by every route out* would depend on somebody having called
    // `entities()`. It must not.
    void this.end();
    this.#wake();
  }

  #readFrames(stream: Readable): void {
    let buffer: Uint8Array = new Uint8Array(0);
    stream.on("data", (chunk: Uint8Array) => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      for (;;) {
        const newline = buffer.indexOf(0x0a);
        if (newline < 0) break;
        const line = Buffer.from(buffer.subarray(0, newline)).toString("utf8");
        buffer = buffer.subarray(newline + 1);
        if (line.trim() === "") continue;
        try {
          this.#push(parseFrame(line), newline + 1);
        } catch (error) {
          this.#failChannel(error instanceof WorkerProtocolError ? error : new Error(String(error)));
          return;
        }
      }
      if (buffer.length > MAX_FRAME_BYTES) {
        this.#failChannel(new Error(`the worker wrote ${buffer.length} bytes with no frame boundary`));
      }
    });
    stream.on("error", (error: Error) => this.#failChannel(new Error(`the frame channel failed: ${error.message}`)));
    stream.on("close", () => this.#endChannel());
  }

}
