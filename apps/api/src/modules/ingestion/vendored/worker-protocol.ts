import { randomUUID } from "node:crypto";
import { unretrievableReasonSchema } from "@moat8/contract";
import { SOURCE_OUTCOME_KINDS, type SourceOutcome, type SourceOutcomeKind } from "../source-outcome.js";

/**
 * **The frames that cross between the Source Runtime and a vendored worker**. The transport is two pipes and newline-delimited JSON; the reasoning for both lives beside
 * the code that opens them, in `apps/api/python/moat8_source_worker/channel.py`.
 *
 * Everything here is a **parser**, never a caster. A frame arrives from a process running fifty-odd
 * thousand lines of somebody else's Python, so `JSON.parse` is the start of validation rather than
 * the end of it: an unknown frame kind, a missing field, an outcome this runtime has no name for
 * and a number where a string belongs all become one thing — a named `fatal` — instead of an
 * `undefined` propagating into a read that looks like it succeeded.
 */

/** What this runtime **sends** the worker: ordinary JSON, because we wrote every byte of it. */
export type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };

/**
 * What the worker **sends back** — JSON, plus `bigint` for an integer no `number` can hold.
 *
 * ⚠ The extra member is not decoration, it is the entity contract. `JSON.parse` silently rounds an
 * integer past 2^53: `9007199254740993` arrives as `…992`, and a Discord or Linear snowflake like
 * `1234567890123456789` arrives as `…800`. Several tail providers key on int64 ids, and an
 * `entity_id` is a **Manifest identity** — a rounded one is a different file every pulse, so the
 * Manifest deletes a row and writes a new one forever. "The whole entity dump, unaltered" cannot be
 * true and also be `number`, so the type says so and `parseFrame` does it.
 *
 * ⚠ And the asymmetry is deliberate. A `bigint` cannot be `JSON.stringify`d, so a cursor that
 * comes back holding one cannot simply be sent back in. That is a real question about
 * cursors — it deserves an answer rather than a silent rounding — and the types make it arrive at
 * compile time instead of as drift in somebody's Vault.
 */
export type WorkerValue =
  | string
  | number
  | bigint
  | boolean
  | null
  | readonly WorkerValue[]
  | { readonly [key: string]: WorkerValue };

/**
 * Bumped by the worker when a frame shape changes in a way this parser could not read.
 *
 * The job no longer carries a
 * `token` field, and a `token` frame pair joined the vocabulary. A worker still speaking 1 would
 * read a job with no token, authenticate nothing, and report a corpus of `401`s — a read that looks
 * like a dead Connection rather than a stale checkout. The `started` frame is where that is caught.
 *
 * The `done` frame gained
 * an `incomplete` list, and a worker still speaking 2 sends `done` with the field absent. Absent
 * reads as *this read saw everything* — which is exactly the sentence that grants an `alwaysFull`
 * read its deletion permit — so a stale checkout paired with a newer runtime would answer a read
 * that quietly skipped a collection with *delete every file it did not mention*. The `started`
 * frame refuses the mismatch before a job is run.
 *
 *  A worker still
 * speaking 3 reads a job with no such field and runs it as *no pick* — which is the whole corpus
 * rather than the person's choice, silently. A wire that could read *narrower than asked* as
 * *everything* has to refuse the mismatch the same way the `done` field's absence does.
 *
 *  A worker
 * still speaking 4 reads no such field and runs an experimental Source without its caps — the 1 GiB
 * address space, the lower priority and the CPU ceiling that keep it from starving the host.
 */
// 6: Runtime-signed generation markers with per-task refused-marker token frames. An older
// worker must not silently ignore the attribution that prevents duplicate refresh rotation.
export const WORKER_PROTOCOL_VERSION = 7;

/**
 * **The longest a vendored Source may ask one request to take**. The vendor chooses its own timeouts, and a Source that asked for an hour would hold a slot
 * and a budget permit for that hour on one request. Above this it is clamped for every vendored
 * Source.
 */
export const MAX_REQUEST_TIMEOUT_MS = 120_000;

/** A frame this large is a runaway, not a corpus. `channel.py` states the same ceiling. */
export const MAX_FRAME_BYTES = 64 * 1024 * 1024;

/**
 * One read, as the worker is handed it: a Source, its config and a cursor.
 *
 * ⚠⚠ **There is no token on this line, and its absence is the design**. Until this ticket the job carried one, which made the first thing the runtime wrote
 * to the pipe a line with a bearer in it — and made *the worker holds a token* true from the
 * instant it started, whether or not the Source it was about to run ever authenticated anything.
 *
 * A token now crosses only when a Source asks for one, as its own frame pair, for two reasons that
 * are the same reason. `force_refresh()` has to be a question anyway. and one door onto *"where does this worker's token come from?"* is easier to keep honest
 * than two. `test/vendored-credential-custody.test.ts` reads the encoded job line and fails if a
 * secret-shaped string is anywhere in it.
 */
export interface VendoredWorkerJob {
  /** The name the worker's own registry resolves. Never a module path. */
  readonly source: string;
  readonly config: JsonValue;
  /**
   * ⚠ A `WorkerValue`, not a `JsonValue`, and that is the point: this is the same value
   * `cursorOut` hands back, so an int64 position a provider gave us goes out again exactly as it
   * came in. If
   * the two sides did not agree on the type. a cursor would round on its second lap and the
   * Source would silently re-read from the wrong place.
   */
  readonly cursor: WorkerValue | null;
  /**
   * **The ids a person picked, beside `config` rather than inside it**.
   *
   * Empty is *everything* — the whole-grant read every Source already does — never a filter that
   * happens to match nothing. `vendored-read.ts` splits this out of the Connection's own config, so
   * the vendor's per-Source config model never has to know a selection exists; on the worker's side
   * a `VENDORED_SOURCES` row turns each id into the vendor's own `NodeSelectionData`, or the row has
   * no adapter and every id here is ignored the same way an empty list is.
   */
  readonly selection: readonly string[];
  /**
   * **The read is an experimental Source's**. The worker caps
   * itself harder for one — `RLIMIT_AS` 1 GiB, `nice(10)`, `RLIMIT_CPU` 30 min, Linux only
   * (`__main__.py`, `cap_experimental`).
   */
  readonly experimental: boolean;
  readonly deferredFiles?: boolean;
}

/**
 * **One HTTP request a vendored Source made, on its way to being performed by us**.
 *
 * The vendor's client is a shim: it implements their 12-member surface, forwards each call as one
 * of these, and rebuilds a genuine `httpx.Response` from the answer. Nothing else in the vendor's
 * code performs I/O — which is what keeps the request budget, the post-DNS and post-redirect
 * address validation and the streaming limits in the only position in the call stack where they can
 * work.
 *
 * ⚠ **`method` is a plain string here and is narrowed by the channel, not by this parser.** A verb
 * the runtime's transport has no arm for is a request that must come back to the Source as a
 * *failed request* — the Source has its own error handling and gets to run it — rather than as a
 * broken channel that ends the whole read. Structure is parsed here; vocabulary is answered there.
 *
 * ⚠ **`stream()` is the twelfth member and it has no framing of its own — deliberately.** A Source
 * that streams sends exactly this frame and gets exactly the answer below; the shim then hands it a
 * real `httpx.Response` it can `aiter_bytes()` over. The alternative was a `stream: true` flag and
 * a run of `chunk` frames, and it was refused because `FetchHttpTransport` reads a body to
 * completion under `MAX_RESPONSE_BYTES` — enforced *while* reading, so the ceiling is real either
 * way. Chunk frames would be chunks of a buffer the runtime had already assembled: a second framing
 * to keep correct, in exchange for nothing, and a flag on the request that nothing on this side
 * would read. The day the transport grows a real streaming arm is the day this vocabulary grows
 * chunk frames and `WORKER_PROTOCOL_VERSION` moves — which the `started` frame already checks.
 *
 * ## ⚠ Two consequences a reader should meet here rather than discover
 *
 * **The transport caps a response body at 32 MiB; the channel caps its frame at 64 MiB.**
 * The body crosses base64-encoded at four thirds its size, leaving room for the ordinary envelope.
 * `withinFrameCeiling` still refuses an oversized framed answer per request, with a reason naming
 * the size, rather than collapsing the read. Where the bytes are already unencoded.
 *
 * **`stream()` delivers one assembled chunk, not the provider's framing.** A Source that iterates
 * `aiter_bytes()` sees the whole body arrive as a single piece, because that is what the runtime
 * had when it answered. Nothing is lost that a Source could act on — the size ceiling was already
 * enforced while reading, on our side — but a Source written to *observe* a provider's chunk
 * boundaries, or to abandon a download part-way through, will not see what it expects. None of the
 * adopted Sources does either; the day one does is the day the chunk frames above get written.
 */
export interface WorkerHttpRequest {
  /** The shim's own correlation number. Answers may arrive in any order; ids are per worker. */
  readonly id: number;
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  /** Absent, not empty: a `GET` with no body and a `POST` of zero bytes are different requests. */
  readonly body: Uint8Array | undefined;
  readonly timeoutMs: number | undefined;
}

export type WorkerFrame =
  | { readonly kind: "started"; readonly pid: number; readonly protocol: number; readonly sources: readonly string[] }
  /** ⚠ The **whole entity dump**, unaltered — a superset, never a projection. */
  | { readonly kind: "entity"; readonly entity: WorkerValue }
  | { readonly kind: "request"; readonly request: WorkerHttpRequest }
  /**
   * ⚠ **The worker asking for the token it presents, or saying the one it has is dead**. `refresh: false` is the vendor's `get_token()`; `refresh: true` is their `force_refresh()`,
   * which is what a `401` inside one of their Sources reaches, and it is answered by the Runtime's
   * single-flight renewal on this side of the pipe.
   */
  | { readonly kind: "token"; readonly id: number; readonly refresh: boolean; readonly refused?: string }
  /**
   * ⚠ **`incomplete` is what a read that *finished* still owes**. The vendor's Sources
   * isolate errors per entity type, so a `404` on one object stops a collection and the generator
   * ends normally over a **prefix**; a `404` on a permanently deleted object answers `404` for ever,
   * so ending the read on it would wedge the Connection into never syncing again. It completes, and
   * each reason here becomes a `markIncomplete` on the session — which denies the deletion permit,
   * so the objects the walk never reached are not read as absences anybody may act on.
   */
  | { readonly kind: "done"; readonly cursor: WorkerValue | null; readonly incomplete: readonly string[] }
  | { readonly kind: "failed"; readonly outcome: SourceOutcome };

/** Raised when a line on the channel is not a frame this runtime can read. */
export class WorkerProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkerProtocolError";
  }
}

/**
 * **Parse a number the way the worker wrote it, not the way a `double` can hold it.**
 *
 * The reviver's third argument carries `source`, the literal text of the value as it appeared in
 * the document (V8's JSON source-text access; available in the Node this repo runs). So an integer
 * literal that a `number` would round is rebuilt as a `bigint` from its own digits, exactly.
 *
 * No dependency is needed and none is taken. `Number.isSafeInteger` is the whole test: a safe
 * integer round-trips through a `double` by definition, and anything else — a fraction, an
 * exponent, a float — is a value whose literal *is* its double, so it is left alone.
 */
function exactIntegers(_key: string, value: unknown, context?: { readonly source?: string }): unknown {
  if (typeof value !== "number" || context?.source === undefined) return value;
  if (!/^-?\d+$/.test(context.source)) return value;
  return Number.isSafeInteger(value) ? value : BigInt(context.source);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOutcomeKind(value: unknown): value is SourceOutcomeKind {
  return typeof value === "string" && (SOURCE_OUTCOME_KINDS as readonly string[]).includes(value);
}

/**
 * A positive, finite duration or nothing.
 *
 * The rule is the runtime's own and it was bought in production: `Number("") === 0` turned a
 * provider's *stop* into a hot retry once already, so a `retryAfterMs` that
 * is not a positive finite number is **absent**, not zero.
 */
function retryAfterMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * **A worker's failure, mapped onto the runtime's closed vocabulary**.
 *
 * A `kind` this runtime does not have is not passed through and is not thrown: it becomes `fatal`
 * carrying what the worker said. That is the honest answer — *we do not understand this* is the one
 * reply that must stay loud — and it is what keeps a newer worker's invented outcome from being
 * reacted to as though it were `itemGone`.
 */
export function outcomeFromWire(value: unknown): SourceOutcome {
  if (!isRecord(value)) return { kind: "fatal", reason: `the worker failed and described it as ${typeof value}` };

  const reason =
    typeof value.reason === "string" && value.reason.length > 0 ? value.reason : "the worker gave no reason";

  if (!isOutcomeKind(value.kind)) {
    return { kind: "fatal", reason: `the worker named an outcome this runtime does not have (${String(value.kind)}): ${reason}` };
  }

  switch (value.kind) {
    case "retry":
    case "throttled": {
      const after = retryAfterMs(value.retryAfterMs);
      return after === undefined ? { kind: value.kind, reason } : { kind: value.kind, reason, retryAfterMs: after };
    }
    case "unretrievable": {
      // The `code` is the one field of an outcome a **Device** eventually sees, so a worker that
      // cannot name it has not said enough to keep the object [source-outcome.ts].
      const code = unretrievableReasonSchema.safeParse(value.code);
      return code.success
        ? { kind: "unretrievable", reason, code: code.data }
        : { kind: "fatal", reason: `the worker said an object was unretrievable without a reason code: ${reason}` };
    }
    default:
      return { kind: value.kind, reason };
  }
}

/** Standard base64 with optional padding, and nothing else. See `decodeBody`. */
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * **A body, or a named refusal — never a silent empty one.**
 *
 * ⚠ `Buffer.from(s, "base64")` *ignores* every character outside the alphabet, so `"not base64!!"`
 * decodes to three bytes and `"!!!"` decodes to none. A shim that wrote a corrupt body would
 * therefore hand the transport a truncated request that a provider answers `400` to, and the read
 * would look like the provider's fault. The pattern above is the whole of the check.
 */
function decodeBody(value: unknown, what: string): Uint8Array | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new WorkerProtocolError(`${what} carried a body that is not a string`);
  if (!BASE64.test(value)) throw new WorkerProtocolError(`${what} carried a body that is not base64`);
  return new Uint8Array(Buffer.from(value, "base64"));
}

/** A flat record of strings, or a named refusal. A header whose value is a number is a bug. */
function headersOf(value: unknown, what: string): Readonly<Record<string, string>> {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) throw new WorkerProtocolError(`${what} carried headers that are not an object`);
  const headers: Record<string, string> = {};
  for (const [name, header] of Object.entries(value)) {
    if (typeof header !== "string") throw new WorkerProtocolError(`${what} carried a ${typeof header} for the header ${name}`);
    headers[name] = header;
  }
  return headers;
}

function parseRequest(parsed: Record<string, unknown>): WorkerHttpRequest {
  const what = "the worker's request frame";
  // An id is how an answer finds its caller. `Number.isSafeInteger` rather than a `typeof` check:
  // a fractional or oversized id would key a map entry nothing could ever look up again, and the
  // shim would wait on that future until the read was killed.
  if (!Number.isSafeInteger(parsed.id) || (parsed.id as number) < 0) {
    throw new WorkerProtocolError(`${what} carried no usable id (${String(parsed.id)})`);
  }
  if (typeof parsed.method !== "string" || parsed.method === "") throw new WorkerProtocolError(`${what} named no method`);
  if (typeof parsed.url !== "string" || parsed.url === "") throw new WorkerProtocolError(`${what} named no url`);
  const timeoutMs =
    typeof parsed.timeoutMs === "number" && Number.isFinite(parsed.timeoutMs) && parsed.timeoutMs > 0
      ? Math.min(parsed.timeoutMs, MAX_REQUEST_TIMEOUT_MS)
      : undefined;
  return {
    id: parsed.id as number,
    method: parsed.method,
    url: parsed.url,
    headers: headersOf(parsed.headers, what),
    body: decodeBody(parsed.bodyBase64, what),
    timeoutMs,
  };
}

/**
 * **The answer to one request, as the one line the shim reads.**
 *
 * The status is whatever the provider said, including a `4xx` — the vendor's own `raise_for_status`
 * and its 401-refresh branch read `is_success`, `status_code`, `headers` and `json()` off a genuine
 * `httpx.Response`, so a status the runtime happens to dislike is still the Source's to handle. Only a request the runtime could not perform *at all* becomes a
 * `failure` — see `encodeRequestFailure`.
 */
export function encodeResponse(
  id: number,
  status: number,
  headers: Readonly<Record<string, string>>,
  body: Uint8Array,
): string {
  return `${JSON.stringify({ kind: "response", id, status, headers, bodyBase64: Buffer.from(body).toString("base64") })}\n`;
}

/**
 * **A request that never reached a provider**, and therefore has no status to report.
 *
 * A refused destination, a body over the ceiling, a socket that never opened, an aborted read. The
 * shim raises rather than fabricating a status, because a `502` we invented is a `502` a Source
 * would retry against a provider that never heard from us.
 *
 * ⚠ The reason is a **message**, never a request: `AttributedRequest`'s rule applies here for the
 * same reason it applies to a thrown transport error [`transport.ts`] — a vendored Source signs its
 * own requests with the token it was handed, and a failure line that echoed the request would carry
 * `authorization: Bearer …` into the worker's own logs.
 */
export function encodeRequestFailure(id: number, reason: string): string {
  return `${JSON.stringify({ kind: "response", id, failure: reason })}\n`;
}

/**
 * ⚠ **The answer's kind is not the question's**, exactly as `request` is answered by `response`.
 * One name carrying two shapes would be a vocabulary that reads as if the two pipes carried the same
 * frame in both directions, and the day somebody parses the wrong one the failure is a Source
 * waiting on an answer that already arrived. `request_bridge.py` names the same string.
 */
const TOKEN_ANSWER = "token-answer";

/**
 * **The token a worker asked for**, as the one line the shim reads.
 *
 * ⚠ It is a value and nothing else. There is no field for an expiry, a refresh token, a scope or a
 * client. When this token dies the worker asks again
 * with `refresh: true`; that is the entire vocabulary it has for the subject.
 */
export function encodeToken(id: number, token: string): string {
  return `${JSON.stringify({ kind: TOKEN_ANSWER, id, token })}\n`;
}

/**
 * **A token the runtime would not give**, and therefore has no value to report.
 *
 * A credential that cannot be renewed without the user, a provider that could not answer the
 * exchange, a read begun with no authority at all. The worker raises rather than carrying on with
 * the dead token, and what it raises is the runtime's own `credentialStale` — because *which* of
 * those three happened is a question this side already answered and the worker has no business
 * re-deciding [`vendored-authority.ts`].
 *
 * ⚠ The reason is a **message**. The same rule as `encodeRequestFailure`: nothing that crosses back
 * into the worker's own logs may carry a token, including the one that just failed.
 */
export function encodeTokenFailure(id: number, reason: string): string {
  return `${JSON.stringify({ kind: TOKEN_ANSWER, id, failure: reason })}\n`;
}

/**
 * **One request's answer must not be able to end the whole read** [review].
 *
 * Base64 inflates a body by four thirds, and the envelope also counts toward the frame ceiling.
 * Check before writing: `channel.Inbound` treats an oversized line as a channel failure affecting
 * every request in flight. Here it is still one request's problem, with its actual framed size.
 */
export function withinFrameCeiling(id: number, line: string): string {
  const bytes = Buffer.byteLength(line, "utf8");
  if (bytes <= MAX_FRAME_BYTES) return line;
  return encodeRequestFailure(
    id,
    `the provider's answer was ${bytes} bytes once framed, over this channel's ${MAX_FRAME_BYTES} ceiling`,
  );
}

/** Parse one line off the channel. Throws `WorkerProtocolError`; never returns a partial frame. */
export function parseFrame(line: string): WorkerFrame {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line, exactIntegers);
  } catch (error) {
    throw new WorkerProtocolError(`the worker wrote a line that is not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(parsed)) throw new WorkerProtocolError("the worker wrote a frame that is not an object");

  switch (parsed.kind) {
    case "started": {
      if (typeof parsed.pid !== "number") throw new WorkerProtocolError("the worker's started frame carried no pid");
      const sources = Array.isArray(parsed.sources) ? parsed.sources.filter((s): s is string => typeof s === "string") : [];
      return { kind: "started", pid: parsed.pid, protocol: typeof parsed.protocol === "number" ? parsed.protocol : 0, sources };
    }
    case "entity":
      if (!("entity" in parsed)) throw new WorkerProtocolError("the worker sent an entity frame with no entity");
      return { kind: "entity", entity: parsed.entity as WorkerValue };
    case "request":
      return { kind: "request", request: parseRequest(parsed) };
    case "token": {
      // The same id rule as a request's, and for the same reason: an id nothing can look up again
      // is a Source waiting on a future that will never settle.
      if (!Number.isSafeInteger(parsed.id) || (parsed.id as number) < 0) {
        throw new WorkerProtocolError(`the worker's token frame carried no usable id (${String(parsed.id)})`);
      }
      // Absent is `get_token()`. Only the literal `true` is a refresh, so a worker that wrote
      // something else asks for the token it already has rather than provoking an exchange.
      if (parsed.refused !== undefined && (typeof parsed.refused !== "string" ||
          !/^moat8-generation:[0-9a-f-]{36}$/.test(parsed.refused))) {
        throw new WorkerProtocolError("the worker's token frame carried an invalid generation marker");
      }
      return { kind: "token", id: parsed.id as number, refresh: parsed.refresh === true,
        ...(parsed.refused === undefined ? {} : { refused: parsed.refused as string }) };
    }
    case "done": {
      // Strings only, and dropped rather than refused if the worker sent something else: an ending
      // that cannot be parsed must not become a *failed* read, and an unreadable reason is one this
      // side could not have acted on anyway. An `incomplete` that is not a list at all is the same
      // as none — the `started` frame is what catches a worker whose vocabulary has drifted.
      const incomplete = Array.isArray(parsed.incomplete)
        ? parsed.incomplete.filter((reason): reason is string => typeof reason === "string" && reason !== "")
        : [];
      return { kind: "done", cursor: (parsed.cursor ?? null) as WorkerValue | null, incomplete };
    }
    case "failed":
      return { kind: "failed", outcome: outcomeFromWire(parsed.outcome) };
    default:
      throw new WorkerProtocolError(`the worker sent a frame this runtime has no case for: ${String(parsed.kind)}`);
  }
}

/**
 * The job frame, as the one line the worker reads before it does anything else.
 *
 * ⚠ **The mirror of `exactIntegers`.** `JSON.stringify` throws on a `bigint`, so a cursor carrying
 * an int64 — which is exactly what `cursorOut` produces — would have made the outbound leg unable
 * to carry what the inbound leg delivered. It is written as a bare integer literal, which is what
 * Python's `json` reads back as an exact `int`, so a position round-trips unchanged however many
 * laps it makes.
 *
 * The marker is random per call so that a *string* in the payload cannot be mistaken for one of
 * these placeholders. It never leaves this function.
 */
export function encodeJob(job: VendoredWorkerJob): string {
  // Characters JSON never escapes, so the placeholder appears in the encoded text exactly as it is
  // written here — and a random component so that a string in the payload cannot collide with one.
  const marker = `@@moat8-bigint-${randomUUID()}@@`;
  const encoded = JSON.stringify(
    {
      kind: "job",
      source: job.source,
      config: job.config,
      cursor: job.cursor,
      selection: job.selection,
      experimental: job.experimental,
      deferred_files: job.deferredFiles === true,
    },
    (_key, value: unknown) => (typeof value === "bigint" ? `${marker}${value.toString()}` : value),
  );
  const placeholder = new RegExp(`"${marker}(-?\\d+)"`, "g");
  return `${encoded.replaceAll(placeholder, "$1")}\n`;
}
