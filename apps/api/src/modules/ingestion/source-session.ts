import type { ReceivedStore, ReceivedDayRef, ReceivedDayChange } from "../connections/received-store.js";
import type { HttpTransport, SqlTransport } from "./transport.js";

/**
 * **What an Extractor is handed, and the reason the Source Runtime is unskippable.**
 *
 * It is that a
 * toolkit is *optional by construction*, because an Extractor may simply not call it. The runtime is
 * **mandatory by construction**, because the Extractor never holds a credential and therefore has no
 * way to make a call around it. This interface is where that sentence is either true or a wish.
 *
 * It is true here by **reachability**: nothing in this type's transitive graph is, contains, returns
 * or accepts a `SourceCredential`, a secret, a token or a store that could produce one. That is not
 * a claim about the members below — it is a claim about everything they reach, and it is
 * checked two ways:
 *
 * 1. `source-runtime-type-invariants.ts` holds `@ts-expect-error` assertions that `pnpm typecheck`
 *    compiles — `session.credential`, `session.token`, an Extractor declaring a credential
 *    parameter. If any of them ever stops being an error, the build goes red on the unused directive.
 * 2. `test/extractor-cannot-reach-a-secret.test.ts` walks the type graph with the TypeScript
 *    compiler API from this interface outward and fails if it reaches anything credential-bearing.
 *    That is the half that survives a *new* member being added by someone who did not read this
 *    comment.
 *
 * **And the same honesty `platform/db/scope/` writes about `VaultScope`.** A determined plugin
 * author can still write `as unknown as SourceCredential`, or import `CredentialStore` directly into
 * a plugin module. Neither is prevented by a type, and neither can be: TypeScript's assertion rule
 * only needs overlap, and an import is an import. What the structure buys is that **there is no
 * accident** — no default, no convenience overload, no "the session also gives you the token if you
 * need it". Read "an Extractor cannot obtain a credential" as *no oversight*, never as *no forgery*.
 *
 * ## The session is per-read, not per-Connection
 *
 * It carries the cursor of *this* read and the mode *this* read is running in, and it is discarded
 * when the read completes. `cursorInvalid` therefore produces a **new** session in full mode rather
 * than a mutated one, which is what makes "discard the cursor and re-invoke the Extractor" a thing
 * the runtime does to the Extractor instead of a thing the Extractor has to do to itself.
 */

/** Which mode a read is running in. `full` is what `cursorInvalid` re-invokes an Extractor with. */
export type ReadMode = "full" | "incremental";

export interface SourceSession {
  /** The plugin's catalog key, so a shared helper can log which Source it is inside. */
  readonly sourceType: string;
  /** Which Connection this read belongs to. An opaque id; it addresses no secret. */
  readonly connectionId: string;
  /** The cursor this read started from, or `undefined` in full mode. */
  readonly cursor: string | undefined;
  readonly mode: ReadMode;
  /**
   * Cancellation, from the runtime. An Extractor that loops over pages should check it; one that
   * does not is bounded by the transport's own timeout rather than running forever.
   */
  readonly signal: AbortSignal;

  /**
   * ⚠⚠ **An opaque account name for a provider that has none: the sha-256 of the string this session
   * signs with, lowercase hex — or `undefined`**.
   *
   * **It is a one-way digest, and it is not a secret.** The plugin is still handed no credential, and
   * the value here is the *same* value that then sits in `connections.provider_account_id` in the
   * clear, whose first twelve characters are in every one of that Connection's Vault paths. Publishing
   * it changes nothing anybody could not already read off a folder name.
   *
   * ⚠ **Named for what it is rather than for what it is derived from, and deliberately so.**
   * `test/extractor-cannot-reach-a-secret.test.ts` walks the type graph an Extractor is handed and
   * fails on any member whose *name* is credential-bearing — a good rule, and one this member would
   * trip on a spelling rather than on a reachable secret. The name to use is the honest one: what the
   * digest is for is naming an account.
   *
   * **For `providerAccount`, and for nothing else.** It exists because a provider can have **no
   * identity to ask for**: tl;dv has no `/me`, names nobody in any header or body, and answers
   * `/health` `200` to any key at all, so the only thing that tells two tl;dv keys apart is the keys
   * themselves. Fathom, one Source earlier, read its account out of the token response
   * (`TokenResponseFields`); tl;dv has no token response either, and this is the same fact one
   * notch further along.
   *
   * ⚠ **`undefined` on a read session, and that is the honest answer rather than a hole.** Only the
   * probe needs it — a read reads the stored account off `ExtractorContext.providerAccountId`, which
   * is *the value this one produced* rather than a second computation of it — so it is filled at the
   * one construction site that is asking who the credential belongs to
   * (`connections/provider-account-probe.ts`) and nowhere else. A plugin that needs it and does not
   * get it must fail closed: an empty `provider_account_id` would make the same-account guard match
   * every other unidentified Connection and put two people's meetings under one path segment.
   */
  readonly accountFingerprint: string | undefined;

  /**
   * **The instance origin the person supplied, as sealed with the key — or `undefined`**. Set only for a Source whose `apiKey` declares `personSuppliedOrigin`;
   * its transport admits this origin and no other, so this is where the Extractor addresses its
   * requests. Not a secret: it is the Connection's `provider_account_id` in the clear.
   */
  readonly origin: string | undefined;

  /** Recheck before admitting independent conversion or render work. */
  admitWork(): Promise<void>;

  /**
   * The HTTP adapter. Throws for a Source that declared `directConn` — a Source reaching for a
   * transport its `AuthKind` does not have is a plugin bug, and it should surface as one rather
   * than as an `undefined` an Extractor optional-chains past.
   */
  http(): HttpTransport;

  /** The SQL adapter. Throws for a Source that did not declare `directConn`, for the same reason. */
  sql(): SqlTransport;

  /**
   * ⚠ **The received-content adapter** — what a `pushOnly` Source's provider pushed to us and our own
   * store kept, bound to this session's Connection and Vault.
   *
   * The third adapter, and part of the same seam as the two above: the runtime's transport, not a
   * third port. Attached **only for a plugin whose enumeration is `pushOnly`** — a branch on the
   * declaration, never on a source type — and never on a route session. Throws for any other Source,
   * for the reason `http()` does. It spends no request budget: it is our database, bounded by the
   * read's own pass and floor rather than a provider's quota.
   */
  received(): ReceivedStore;

  /**
   * Records the cursor the provider handed back for the *next* read.
   *
   * It is a call rather than a return value because an Extractor is an `AsyncIterable` of entities:
   * there is no single moment at which it could return a cursor, and a cursor that only arrives at
   * the end would be lost by exactly the failure the cursor exists to survive. The runtime keeps the
   * last value recorded before the read completed, and discards it entirely when the read did not.
   */
  recordCursor(cursor: string | undefined): void;

  /**
   * **The read did not see everything it asked for**. Downgrades *this* read's
   * coverage to `incremental`, and does nothing else: it never deletes, never ends the read and
   * never touches the Connection's state.
   *
   * Drive's case is `files.list` answering `incompleteSearch: true` — Drive could not search every
   * corpus it was asked about. The prototype never read the field, so an under-enumeration reached
   * reconciliation's completeness gate looking exactly like a complete answer, which is the one
   * input that gate must never be given. An Extractor cannot set coverage and should not be able
   * to; this is the only thing it may say about the question.
   *
   * Rejected: **faking it with a synthetic `forbidden` skip**. It would produce
   * the right coverage and put a lie in the skip list — an operator reading *"no access to this
   * item"* about no item at all, for a condition that has nothing to do with permissions. A method
   * that says what it means costs one array on `RuntimeSourceSession`, and
   * `test/extractor-cannot-reach-a-secret.test.ts` still passes because a `string → void` member
   * reaches nothing credential-bearing.
   *
   * `reason` is for an operator, not for a branch: nothing in the runtime reads it.
   */
  markIncomplete(reason: string): void;

  /**
   * ⚠ **The optional hint: how far back this read could see**. A UTC date, `yyyy-mm-dd`.
   *
   * **Optional in the sense that matters**: a Source that never calls it is not a Source that forgot,
   * it is a Source for which *no such quantity exists*. Every Extractor shipped before this one is in
   * that position and none of them grew a line. That is the whole reason it is a method here rather
   * than a slot on `SourcePlugin`.
   *
   * **Its first user is Slack's coverage date**, the oldest UTC day a census named anywhere in the
   * Connection. A free Slack plan hides history beyond its own limit, so a person who asked for
   * twelve months gets ninety days and their agent then answers *"there is nothing in Slack about
   * that"* about a conversation that exists. The runtime writes what is recorded here to
   * `connections.coverage_from`, once per read and only when it changes, and the dashboard says a
   * **date and never a diagnosis**.
   *
   * ⚠ **Recomputed every read, memoised nowhere, and the runtime keeps the last value recorded** —
   * the same rule `recordCursor` follows and for a sharper reason: a watermark that only ever moved
   * *back* would go on claiming a Connection reaches to a day it retired months ago, which is a
   * durable lie of exactly the kind this method exists to prevent. A read that records nothing leaves
   * the stored value alone; a read that records a *later* date narrows the claim, which is what a
   * sliding floor genuinely does.
   *
   * The name is the general one on purpose. If a cross-Source watermark is ever built — *the point
   * beyond which this Connection cannot see* — it arrives as this slot rather than beside it, and the
   * Slack coverage date is simply its first user.
   */
  observeWatermark(date: string): void;

  /**
   * Attests a complete normalized guide catalog acquired by this ordinary read, never raw content.
   * markIncomplete invalidates it; a Source may attest again after separately establishing completeness
   * (including authoritative empty). Only a successful, untruncated pass may publish it.
   */
  observeInstructionCatalog(payload: unknown): void;

  /**
   * ⚠ **Something the person should fix outside Moat8, while this Connection keeps working**. `key` must be one the plugin
   * declares in `display.notices` — **anything else throws here**, a programming error rather than a
   * notice with no words.
   *
   * What a session raised is the whole of the Connection's notices afterwards, never an addition to
   * them: the connect probe's set is written by the connect transaction, and a read's set **replaces**
   * the stored one when the read lands — so a notice whose cause is gone clears itself at the next read,
   * and a read that failed says nothing either way. Raising a key twice is raising it once. Telegram
   * raises `privacy_mode_on` from `getMe`, in the probe and at the top of every read.
   *
   * A `string → void` member, like `markIncomplete`, so it reaches nothing credential-bearing.
   */
  raiseNotice(key: string): void;
}

/**
 * Thrown when a session is asked to raise a notice its plugin does not declare — a programming error in
 * the plugin, not a condition of the provider's.
 */
export class UndeclaredNotice extends Error {
  constructor(sourceType: string, key: string) {
    super(`the ${sourceType} Source raised the notice "${key}", which its display does not declare`);
    this.name = "UndeclaredNotice";
  }
}

/** Thrown when an Extractor asks for a transport its Source's `AuthKind` does not provide. */
export class TransportNotAvailable extends Error {
  constructor(sourceType: string, wanted: "http" | "sql" | "received") {
    super(
      wanted === "received"
        ? `the ${sourceType} Source has no received-content transport — only a pushOnly Source being read has one`
        : `the ${sourceType} Source has no ${wanted} transport — its AuthKind does not declare one`,
    );
    this.name = "TransportNotAvailable";
  }
}

export interface RuntimeSourceSessionOptions {
  readonly trackReceivedChanges?: boolean;
  readonly sourceType: string;
  readonly connectionId: string;
  readonly cursor: string | undefined;
  readonly mode: ReadMode;
  readonly signal: AbortSignal;
  /** See {@link SourceSession.accountFingerprint}: the probe's session alone supplies it. */
  readonly accountFingerprint?: string;
  /** See {@link SourceSession.origin}. */
  readonly origin?: string;
  readonly admitWork?: () => Promise<void>;
  readonly http?: HttpTransport;
  readonly sql?: SqlTransport;
  readonly received?: ReceivedStore;
  /** The notice keys the plugin declares — `raiseNotice` refuses any other. Empty when absent. */
  readonly declaredNotices?: ReadonlySet<string>;
}

/**
 * The runtime's implementation. Constructed by `SourceRuntime` and by nothing else — a plugin has
 * no reason to build one, and a test that needs one is testing the runtime rather than an Extractor.
 */
export class RuntimeSourceSession implements SourceSession {
  readonly #changedDays = new Map<string, ReceivedDayRef>();
  readonly #receivedChanges: ReceivedDayChange[] = [];
  #receivedChangesOverflow = false;
  readonly sourceType: string;
  readonly connectionId: string;
  readonly cursor: string | undefined;
  readonly mode: ReadMode;
  readonly signal: AbortSignal;
  readonly accountFingerprint: string | undefined;
  readonly origin: string | undefined;

  readonly #admitWork: (() => Promise<void>) | undefined;
  readonly #http: HttpTransport | undefined;
  readonly #sql: SqlTransport | undefined;
  readonly #received: ReceivedStore | undefined;
  #recorded: string | undefined;
  #cursorWasRecorded = false;
  #watermark: string | undefined;
  #instructionCatalog: unknown;
  readonly #incomplete: string[] = [];
  readonly #declaredNotices: ReadonlySet<string>;
  readonly #notices = new Set<string>();

  constructor(options: RuntimeSourceSessionOptions) {
    this.sourceType = options.sourceType;
    this.connectionId = options.connectionId;
    this.cursor = options.cursor;
    this.mode = options.mode;
    this.signal = options.signal;
    this.accountFingerprint = options.accountFingerprint;
    this.origin = options.origin;
    this.#admitWork = options.admitWork;
    this.#http = options.http;
    this.#sql = options.sql;
    this.#received = options.received === undefined || !options.trackReceivedChanges ? options.received : {
      ...options.received,
      changes: async (...args: Parameters<ReceivedStore["changes"]>) => {
        const result = await options.received!.changes(...args);
        for (const day of result.days) {
          if (this.#receivedChanges.length >= 1024) { this.#receivedChangesOverflow = true; break; }
          this.#receivedChanges.push({ ...day });
          this.#changedDays.set(JSON.stringify([day.fileKey, day.topicId, day.day]), day);
        }
        return result;
      },
    };
    this.#declaredNotices = options.declaredNotices ?? new Set();
  }

  async admitWork(): Promise<void> {await this.#admitWork?.();}

  http(): HttpTransport {
    if (!this.#http) throw new TransportNotAvailable(this.sourceType, "http");
    return this.#http;
  }

  sql(): SqlTransport {
    if (!this.#sql) throw new TransportNotAvailable(this.sourceType, "sql");
    return this.#sql;
  }

  received(): ReceivedStore {
    if (!this.#received) throw new TransportNotAvailable(this.sourceType, "received");
    return this.#received;
  }

  recordCursor(cursor: string | undefined): void {
    this.#recorded = cursor;
    this.#cursorWasRecorded = true;
  }

  markIncomplete(reason: string): void {
    this.#incomplete.push(reason);
    this.#instructionCatalog = undefined;
  }

  /**
   * **The last value recorded wins**, exactly as `recordCursor`'s does. A read is one statement about
   * one moment, and a plugin that offered two has changed its mind rather than said two things.
   */
  observeWatermark(date: string): void {
    this.#watermark = date;
  }

  raiseNotice(key: string): void {
    if (!this.#declaredNotices.has(key)) throw new UndeclaredNotice(this.sourceType, key);
    this.#notices.add(key);
  }

  /**
   * What the runtime reads afterwards. Not part of `SourceSession`: an Extractor writes the cursor
   * and never reads back what it wrote, so exposing a getter would be a member with no caller and
   * one more thing in the graph the reachability test has to walk.
   */
  get recordedCursor(): { readonly recorded: boolean; readonly cursor: string | undefined } {
    return { recorded: this.#cursorWasRecorded, cursor: this.#recorded };
  }
  get changedDays(): readonly ReceivedDayRef[] { return [...this.#changedDays.values()]; }
  get receivedChanges(): readonly ReceivedDayChange[] { return this.#receivedChanges; }
  get receivedChangesOverflow(): boolean { return this.#receivedChangesOverflow; }

  /**
   * Every reason this read gave for not having seen everything, in the order they were given. Read
   * by `SourceRuntime.#coverage` beside the `forbidden` check, and — like
   * `recordedCursor` — deliberately absent from `SourceSession`: an Extractor states the fact and
   * has no business reading back how many times it stated it.
   *
   * A list rather than a boolean because the *reasons* are what an operator needs; the runtime's own
   * branch is only `length > 0`.
   */
  get incompleteReasons(): readonly string[] {
    return this.#incomplete;
  }

  /**
   * What this read said about how far back it could see, or `undefined` for the Sources — every one
   * shipped before Slack — for which the question has no answer. Read by `SourceRuntime`, and absent
   * from `SourceSession` for the reason the two getters above are: an Extractor states the fact and
   * has no business reading back what it stated.
   */
  get observedWatermark(): string | undefined {
    return this.#watermark;
  }

  observeInstructionCatalog(payload: unknown): void {
    this.#instructionCatalog = payload;
  }

  get observedInstructionCatalog(): unknown {
    return this.#instructionCatalog;
  }

  /**
   * Every notice this session raised, in the order first raised — what the connect transaction writes
   * for a probe, and what a read that lands writes in place of the stored set. Absent from
   * `SourceSession` for the getters' reason above.
   */
  get raisedNotices(): readonly string[] {
    return [...this.#notices];
  }
}
