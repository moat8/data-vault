import { ApiError } from "../../platform/http/api-error.js";
import { SOURCE_BUDGET_WAIT_MS, SOURCE_EXCHANGE_MS, SOURCE_EXCHANGES } from "../../platform/http/source-operation-body.js";
import { excludesHtmlFile, isSavedHtmlPath } from "../../platform/file-content/html-file-policy.js";
import type { ObservedFileExclusion } from "./source-plugin.js";
import type { FileExclusion } from "../vault/enumeration.js";
import { SourceWorkPolicy, isSourceWorkStopped } from "../billing/source-work-policy.js";
import { AccountPlanService } from "../billing/access.service.js";
import { ExactParentGone } from "./exact-parent-gone.js";
import type { LandingGuard } from "../vault/reconciliation.service.js";
import type { ArchiveSlice, BoundedCensusScope } from "./source-plugin.js";
import { Inject, Injectable, Logger, type OnApplicationBootstrap, Optional } from "@nestjs/common";
import type { DbExecutor } from "../../platform/db/database.js";
import { DatabaseService } from "../../platform/db/database.module.js";
import type { ReadGuards } from "../vault/reconciliation.service.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import {
  OUTBOUND_ADDRESS_GUARD,
  type OutboundAddressGuard,
  createOutboundAddressGuard,
} from "../../platform/net/outbound-address-guard.js";
import { ConnectionLifecycleService, ConnectionChangedUnderneath, NoSuchConnection } from "../connections/connection-lifecycle.service.js";
import { probeProviderAccount } from "../connections/provider-account-probe.js";
import { ConnectionsRepository } from "../connections/connections.repository.js";
import type { ConnectionRow } from "../connections/connections.table.js";
import { CredentialsRepository } from "../connections/credentials.repository.js";
import { CredentialStore } from "../connections/credential-store.js";
import { ReceivedContentStore } from "../connections/received-content.store.js";
import type { ReceivedStore } from "../connections/received-store.js";
import type { SourceCredential } from "../connections/source-credential.js";
import { EntityRejected, type ExportedFile, Exporter } from "../export/exporter.js";
import type { ReadFailureKind,
  CensusRecord,
  ConnectionEnumeration,
  EnumeratedObject,
  EnumerationCoverage,
  FileMembership,
  FileExpectation,
  ParentCompletion,
  GuardedFileAlias,
} from "../vault/enumeration.js";
import { ManifestFilesRepository, objectIdentityKey, type ObjectIdentity } from "../vault/manifest-files.repository.js";
import { apiHostsOf, isRenewable, bindsHttpOrigin } from "./auth-kind.js";
import { BudgetedHttpTransport, BudgetedSqlTransport } from "./budgeted-transport.js";
import { CONNECTION_HTTP_BUDGET } from "./connection-http-origin.js";
import { boundConfigOf, CredentialCell, pastedAccess, type SessionAccess, sealedOriginOf } from "./credential-authorizer.js";
import {
  CREDENTIAL_RENEWAL,
  type CredentialProbe,
  CredentialProbeRefused,
  type CredentialRenewal,
  CredentialRenewalNotBuilt,
  CredentialRenewalUnavailable,
  type RenewedCredential,
  renewalEndsConnection,
} from "./credential-renewal.js";
import { CredentialVendoredAuthority, attachVendoredAuthority } from "./vendored/vendored-authority.js";
import { vendoredWorkerPolicyOf } from "./vendored/vendored-extractor.js";
import { metadataOnlyTransport } from "./vendored/deferred-file.js";
import { attachVendoredContent, createVendoredContent } from "./vendored/vendored-content.js";
import type { Entity } from "./entity.js";
import { READ_PROGRESS, ReadProgressReporter, type ReadProgressStore } from "./read-progress.js";
import {
  REQUEST_BUDGET,
  type RequestBudget,
  type RequestBudgetDeclaration,
  budgetForRequest,
  connectionScopedBudgetAccount,
  type BudgetIdentity,
  budgetSubjectOf,
  budgetKeyOf,
  soleBudget,
} from "./request-budget.js";
import { RETRY_POLICY, type RetryDecision, type RetryPolicy } from "./retry-policy.js";
import {
  type ErrorClassifier,
  ObjectReadFailure,
  READ_WIDE_OUTCOMES,
  type SourceOutcome,
  type SourceOutcomeKind,
  SourceReadAborted,
  isSkipping,
  skipCostsDeletionPermit,
} from "./source-outcome.js";
import {
  type CensusEntry,
  type ParentResult,
  type ReceivedProof,
  type ExtractorContext,
  type ObjectRef,
  type ProviderAccount,
  type SourcePlugin,
  type TokenResponseFields,
  isAddressable,
  isEnumerating,
} from "./source-plugin.js";
import { type ReadMode, RuntimeSourceSession } from "./source-session.js";
import { SourceRegistry } from "./source-registry.js";
import { SessionSqlTransport, type SqlLimits } from "./sql-adapter.js";
import { TUNNEL_OPENERS, type TunnelOpeners, refusingTunnelOpeners } from "./tunnel-opener.js";
import {
  FetchHttpTransport,
  type HttpTransport,
  HttpResponseError,
  type SqlTransport,
} from "./transport.js";
import { PROVIDER_CONCURRENCY, mapWithBoundedConcurrency } from "./bounded-concurrency.js";

/**
 * **The Source Runtime — every read of a third-party system goes through it**.
 *
 * ## Why it is mandatory rather than recommended
 *
 * Not because a policy document says so. Because **an Extractor never holds a credential**: it is
 * handed a `SourceSession` bound to this class, and there is no other object in the system from
 * which a request to a provider can be authorized. There is nowhere to
 * forget the checks, because there is nothing to forget them in.
 *
 * ## Frame whole, policy narrow
 *
 * **Whole**, because every future Extractor is written against it: the mandatory path, the complete
 * outcome vocabulary including `CursorInvalid`, a read as a *completable thing* (this class's return
 * value is `ConnectionEnumeration`, the unit reconciliation already consumes), the transport adapter
 * seam, and the classifier inlet.
 *
 * **Narrow**, and each one says so in its own file: `SingleFlight` is one process's map and
 * `ExponentialBackoffRetryPolicy`'s numbers are a guess. Those are filled in against a real
 * deployment, because a budget tuned to no quota is a document wearing a type.
 *
 * ⚠ **The budget is no longer among them either.** `REQUEST_BUDGET` binds `RedisRequestBudget`
 * wherever `REDIS_URL` is configured, because the in-heap bucket was
 * not waiting on a second `worker` replica to be wrong: `openSession`'s two callers outside a read
 * run in `api` while every enumeration runs in `worker`, so one Google account's quota was already
 * being spent out of two heaps at the documented topology. The retry ladder does not over-spend a
 * quota when it is per-process — it degrades to *n* ladders — which is why it stays.
 *
 * **Renewal is no longer among them.** `UnimplementedCredentialRenewal` still exists and is still
 * the honest answer for an `AuthKind` nobody has written a renewal for, but the binding in
 * `ingestion.module.ts` is `Oauth2RefreshCredentialRenewal` behind `SingleFlightCredentialRenewal`
 *  — the one that finally makes an `oauth2-refresh` Source outlive
 * its first expiry. `SingleFlight` is one process's map, and it is no longer what serialises
 * renewal: a per-Connection advisory lock in Postgres is, with a re-read under it. Both arms below react to it, on every
 * `credentialStale` — see `#renew`.
 *
 * ## Two shapes of read, and the declaration picks which
 *
 * `read` drives one of two passes and shares everything else — the retry ladder, the outcome
 * reactions, `#completed`, `#failed`:
 *
 * - **A walk** (`alwaysFull`, `incremental`, `pushOnly`) — `#enumerateOnce`. The Extractor yields
 *   Entities, the Exporter renders them, and what the read did *not* return is unknown unless the
 *   pass covered the whole Connection.
 * - **A census** (`census`) — `#censusOnce`. The Extractor names every object the Connection holds
 *   with an opaque `version` and fetches none of them; the runtime diffs those versions against the
 *   Manifest and calls `fetchObject` for what is new or changed. Such a Source has **no**
 *   `enumerate` at all, so the branch is a narrowing rather than a flag.
 *
 * Two facts about a census read are the runtime's and could not be any plugin's, and both are
 * written out where they are computed: **whether a census exists at all** (`#censusOnce`, and only
 * from a walk that ended on its own terms — *presence is completeness*), and **whether the position
 * the read captured may become durable** (`#advanceableCursor`, which is what stops a large corpus
 * stalling half-exported while every dashboard says the Connection is healthy).
 *
 * ## The one reaction worth reading twice
 *
 * `cursorInvalid` **discards the cursor and re-invokes the Extractor in full mode**. It is the thing
 * the ingestion vendor got wrong twice — its Gmail connector never catches the 404 an expired
 * `startHistoryId` returns, and its Calendar connector has no cursor at all. Here the re-invocation
 * is the *runtime's* job, so it cannot be forgotten by an Extractor author. It happens once per
 * read: a full read that comes back `cursorInvalid` has nothing left to discard, and looping would
 * be a re-crawl per attempt.
 */

/** What one read asks for. `forceFull` is what a `fullEvery` schedule and a repair both pass. */
export interface SourceReadRequest {
  readonly archiveSlice?: ArchiveSlice;
  readonly boundedPolicy?: { readonly archiveFloor: string; readonly nowMs?: number; readonly validateLanding?: (db: DbExecutor, live: ConnectionRow) => Promise<void> };
  readonly connectionId: string;
  /** Where the last read left off, if any. Ignored for `alwaysFull` Sources. */
  readonly cursor?: string;
  readonly forceFull?: boolean;
  /** Bounds the whole read. The transport has its own per-request timeout inside this. */
  readonly signal?: AbortSignal;
  /** Where each exported file's bytes go, awaited as the read exports it. See {@link StoreFile}. */
  readonly store: StoreFile;
  /** Where what the read has stored so far lands while it runs. See {@link LandPortion}. */
  readonly landPortion?: LandPortion;
}

/**
 * **Lands what a running read has stored since its last portion, upsert-only**. The runtime decides *when* — by clock,
 * after a `store` returns, and once more for the tail of a read that fails — and `RefreshService`
 * decides *what* it writes: `reconcile` with a slice, so no delete, no cursor and no stamp.
 *
 * `false` means the Connection went away while the read ran (disconnected, or reconnected into a new
 * episode). The read then stops with {@link ConnectionNoLongerLive} rather than spend the rest of its
 * quota on a land that would be refused anyway. Absent, nothing lands until the read ends.
 * Independently complete census proofs may accompany a portion; they settle only their guarded
 * document/ownership, never grant connection-wide deletion, cursor advancement or a read stamp.
 */
export type LandPortion = (objects: readonly EnumeratedObject[], memberships?: readonly FileMembership[], guard?: LandingGuard, silentVersions?: readonly ObjectIdentity[], completions?: readonly ParentCompletion[]) => Promise<boolean>;

/**
 * **A portion found the Connection gone, so the read stopped**. Not the
 * provider's failure and not ours: thrown past the classifier like {@link BufferStoreFailed}, and
 * `RefreshService` logs it and stamps nothing, as it does for a final land refused the same way.
 */
export class ConnectionNoLongerLive extends Error {
  constructor(connectionId: string) {
    super(`connection ${connectionId} was disconnected or reconnected while it was read; the read stopped`);
    this.name = "ConnectionNoLongerLive";
  }
}

/** A portion's own land threw — the database, not the provider. Ours, so it fails the job. */
export class PortionLandFailed extends Error {
  constructor(cause: unknown) {
    super(`landing a portion of a running read failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = "PortionLandFailed";
  }
}

/** Manifest reads are ours, including when a Source invokes the scoped facts loader. */
class ManifestFactsReadFailed extends Error {
  constructor(cause: unknown) { super("reading scoped Manifest facts failed", { cause }); }
}

/**
 * **One read's portions: what it stored since the last one, and when the next is due**. Read-scoped, so a retried attempt keeps both the clock and the objects an earlier
 * attempt stored: they are real, and landing them upsert-only is safe. Keyed by identity, so an
 * object a retry stored again lands once, as its latest.
 *
 * ⚠ **Fed per Entity, never per file.** A census stamps every file of an Entity with the entry's
 * version, so a portion that landed an Entity's first file and then saw its second file's store fail
 * would leave the entry *unchanged* to the next diff, and the second file missing until the provider's
 * version moved.
 */
class Portions {
  readonly #pending = new Map<string, EnumeratedObject>();
  readonly #memberships = new Map<string, FileMembership>();
  readonly #silentVersions = new Map<string, ObjectIdentity>();
  readonly #completions = new Map<string, ParentCompletion>();
  readonly #land: LandPortion | undefined;
  readonly #connectionId: string;
  readonly #firstMs: number;
  readonly #everyMs: number;
  #dueAt: number | undefined;
  guard: LandingGuard | undefined;

  constructor(land: LandPortion | undefined, connectionId: string, firstMs: number, everyMs: number) {
    this.#land = land;
    this.#connectionId = connectionId;
    this.#firstMs = firstMs;
    this.#everyMs = everyMs;
  }

  /** Starts the clock, once per read: a walk at its start, a census at its body pass. */
  start(): void {
    this.#dueAt ??= Date.now() + this.#firstMs;
  }

  /**
   * Called once an Entity's files have all been stored. The due time moves **before** the land is
   * awaited, so a census body pass's other workers, storing meanwhile, do not land a second portion
   * on its heels.
   */
  async stored(objects: readonly EnumeratedObject[], memberships: readonly FileMembership[] = [], silentVersions: readonly ObjectIdentity[] = []): Promise<void> {
    if (this.#land === undefined) return;
    for (const identity of silentVersions) this.#silentVersions.set(objectIdentityKey(identity), identity);
    for (const object of objects) {
      this.#pending.set(objectIdentityKey(object), object);
      // A new render invalidates an unlanded completion for an earlier render of this identity.
      this.#completions.delete(objectIdentityKey(object));
    }
    for (const edge of memberships) this.#memberships.set(`${objectIdentityKey(edge.parent)}\n${objectIdentityKey(edge.child)}`, edge);
    // An edge may precede its endpoint. Land it alongside the next stored Entity, or in the tail.
    if (objects.length === 0) return;
    if (this.#dueAt === undefined || Date.now() < this.#dueAt) return;
    this.#dueAt = Date.now() + this.#everyMs;
    if (!(await this.land())) throw new ConnectionNoLongerLive(this.#connectionId);
  }

  /** Called only after Complete AND natural termination, never on an interrupted iterator. */
  async completed(completion: ParentCompletion): Promise<void> {
    if (!this.#land || !completion.checkpoint || completion.settlement === null) return;
    this.#completions.set(objectIdentityKey(completion.parent), completion);
    if (this.#dueAt === undefined || Date.now() < this.#dueAt) return;
    this.#dueAt = Date.now() + this.#everyMs;
    if (!(await this.land())) throw new ConnectionNoLongerLive(this.#connectionId);
  }

  /** Lands what is pending; `true` when there was nothing to land. */
  async land(): Promise<boolean> {
    if (this.#land === undefined || (this.#pending.size === 0 && this.#memberships.size === 0 && this.#completions.size === 0)) return true;
    const slice = [...this.#pending.values()];
    const memberships = [...this.#memberships.values()];
    const completions = [...this.#completions.values()];
    this.#pending.clear();
    this.#memberships.clear();
    this.#completions.clear();
    try {
      return await this.#land(slice, memberships, this.guard, [...this.#silentVersions.values()], completions);
    } catch (error) {
      throw new PortionLandFailed(error);
    }
  }
}

/**
 * **Where a file's bytes go the moment the read exports it**. Awaited for every exported file on all three paths, and the runtime keeps
 * only `file.object` afterwards, so no read holds the bytes of a whole pass. The policy — the size
 * cap, `available`, `reconfirm`, `store` — is `RefreshService`'s, which passes the closure; the
 * runtime has no Buffer dependency.
 *
 * A read that fails after storing lands those objects as its tail [{@link LandPortion}]; one whose
 * land was refused (the Connection went away) leaves unreferenced Buffer objects behind, and that is
 * accepted: every one carries an `expires_at` and the sweep collects it.
 */
export type StoreFile = (file: ExportedFile) => Promise<void>;

/**
 * **A `store` that threw mid-read**.
 * The failure is our Buffer's, not the provider's, so `read` rethrows it ahead of the plugin's
 * classifier and the retry ladder — no plugin may call our MinIO outage `retry` or `fatal` — and
 * `RefreshService` fails the job without stamping a Source failure; the queue retries.
 */
export class BufferStoreFailed extends Error {
  constructor(cause: unknown) {
    super(`storing an exported file in the Buffer failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = "BufferStoreFailed";
  }
}

/** Every `store` call the runtime makes goes through here, so a throw is always a `BufferStoreFailed`. */
function failingAsOurs(store: StoreFile): StoreFile {
  return async (file) => {
    try {
      await store(file);
    } catch (error) {
      throw new BufferStoreFailed(error);
    }
  };
}

/** One item the read stepped over, with the outcome that said to. */
export interface SkippedItem {
  readonly outcome: SourceOutcome;
  readonly ref: ObjectRef | undefined;
  /**
   * How to name the object in a person's words, when the Extractor said [`ObjectReadFailure`]. An
   * enumeration skip has no `ref` — the runtime is handed a throw, not an identity — so this is the
   * only name it has. ⚠ Not printed by `RefreshService`'s skip line, which names the `ref`: a subject
   * carries a title (a mail's subject line, a file's name), and a title is not a log's to keep.
   */
  readonly subject?: string;
}

/**
 * ⚠ **How one pass of the Extractor stopped, which is the difference between a corpus and a
 * prefix of one.**
 *
 * The runtime drives the iteration by hand so that a throw from `next()` can be classified and the
 * iterator asked for the *next* value. That offer is real — a custom iterator takes it — but **a
 * generator that throws is finished**, and every Extractor anyone will actually write is a
 * generator. Its next `next()` answers `{done: true}`, which reads exactly like *"I have shown you
 * the whole corpus"*, and a full read that believed it went on to claim `full-connection` coverage.
 * `ReconciliationService` then treated the truncated list as the complete corpus and
 * `deleteAbsentFromConnection` removed everything after the failure — measured, not reasoned about:
 * a 5 000-file Drive whose hundredth file 404s between the `files.list` page that named it and the
 * `files.export` that fetched it lost ~4 900 Manifest rows off every Device, with
 * `last_full_read_at` stamped and the row looking healthy.
 *
 * So a pass is `complete` only when the iterator **answered** the last time it was asked, and
 * `truncated` otherwise. An iterator that continues after a skip proves it by yielding, and its
 * eventual `{done: true}` is then a real end; one that throws and never answers again has proved
 * nothing.
 *
 * **A coverage downgrade rather than a failed read**, and the choice is deliberate. The objects the
 * pass *did* return are real, their bytes belong in the Buffer, and reconciliation upserts them
 * happily under `incremental` coverage; failing the read would throw all of them away and would
 * also break the continuation contract this class documents and `source-runtime.test.ts` pins. What
 * must never survive is the *deletion* permit, and coverage is exactly the permit. The residual
 * cost is stated rather than hidden: a corpus whose last enumerated object is skipped is downgraded
 * even though the iterator had genuinely finished, which delays a deletion until the next read that
 * covers the Connection — the same trade the journal below already takes, in the same direction, for
 * the same reason.
 *
 * It is carried on the pass rather than as a flag on the journal because it is a fact about **one
 * attempt**, not about the read: a `cursorInvalid` re-invocation discards the attempt that threw
 * and re-crawls in full, and that second attempt's completeness is its own.
 */
type EnumerationEnding = "complete" | "truncated";

/** One pass of the Extractor, and how it stopped. `#completed` cannot be called without one. */
interface EnumerationPass {
  readonly boundedCensus?: Extract<ConnectionEnumeration["result"], { outcome: "completed" }>["boundedCensus"];
  readonly instructionCatalog?: unknown;
  readonly memberships?: readonly FileMembership[];
  readonly parentCompletions?: readonly ParentCompletion[];
  readonly aliases?: readonly GuardedFileAlias[];
  readonly durableReceivedProgress?: boolean;
  readonly silentVersions?: readonly ObjectIdentity[];
  /** What the pass exported, bytes already handed to `store`. */
  readonly objects: EnumeratedObject[];
  readonly cursor: string | undefined;
  readonly ending: EnumerationEnding;
  /**
   * ⚠ **Every object the provider holds, or `undefined`** — and `undefined` is the only thing a
   * pass that is not a completed census walk may carry.
   *
   * A walking pass never has one. A census pass has one **only** when the iterator ended on its own
   * terms, over a session that recorded no incompleteness, without the read having been aborted;
   * everything else — a decline, a throw, an abort, a `markIncomplete` — is this field's absence,
   * because *presence is completeness* and a present-but-truncated census hands the deletion permit
   * to a **prefix** of the corpus. That is the one direction in this design where the failure flips
   * from *refuses to delete* to *deletes wrongly*.
   */
  readonly census: readonly CensusRecord[] | undefined;
  /**
   * **Census only: the body-fetch set did not deliver every object the version diff named**.
   *
   * Two ways, and they are the same fact: the pass **ran out of wall clock or of bytes** (or was
   * aborted) before it reached the tail, or it **skipped a body it means to ask for again** — a
   * per-object `retry`, which §4.2 answers with a skip on the promise that the next pulse re-attempts
   * it.
   *
   * It costs the read nothing that anybody can see — the census already answered what exists, and
   * the objects not reached are simply not in the Manifest *yet* — but it is exactly what must stop
   * the cursor advancing, so it leaves the pass rather than being logged and dropped. For a census
   * Source the stored cursor is a quiescence token, so an advance here is not a lost position but a
   * *decline* on every later pulse, and the unfetched object never gets its next pulse at all. See
   * `#advanceableCursor`.
   */
  readonly bodyFetchTruncated: boolean;
}

/**
 * **What a read noted about its own completeness**, gathered in one mutable value that every
 * attempt of one `read` shares.
 *
 * The two lists are the two ways a read can have seen less than it asked for, and `#coverage` is
 * the only thing that reads them together — beside `EnumerationEnding`, which is the third and is
 * *not* here, because it is a fact about one attempt rather than about the read. They are one
 * object rather than two parameters because they are always passed together and always answer the
 * same question.
 *
 * ⚠ **The ninth outcome did not become a third list, and that is the finding worth keeping.** This
 * comment used to predict that *read but not retrievable* would be a fourth way a read sees less
 * than it asked for. It is not one: an `unretrievable` object is **seen**, in full, minus its body
 * — it is enumerated, it lands in `objects`, its Manifest row is written by this very read — so it
 * subtracts nothing from the read's completeness and belongs in neither list. The only way it
 * reaches the journal at all is the fallback in `source-outcome.ts`, where a plugin named the
 * outcome without naming the object, and there it is one more `skipped` entry.
 */
interface ReadJournal {
  readonly skipped: SkippedItem[];
  /**
   * Every reason an Extractor gave through `session.markIncomplete`. Deliberately
   * **not** folded into `skipped` as a synthetic `forbidden`: that would put a lie in the skip list.
   */
  readonly incomplete: string[];
  /**
   * **How many objects this read has exported, counted over every attempt**.
   *
   * Not a third way a read saw less than it asked for — it is the read's only evidence of
   * *progress*, and it is here because there is nowhere else it can be: `attempt` is a local of
   * `read` and the exported objects are a local of `#enumerateOnce` (`objects`), discarded the instant
   * that method throws. The journal is already the one mutable value both share, which is precisely
   * why 19 M6 names it as the carrier.
   *
   * **A count and not a flag, and mutable where the two lists are `readonly`.** A boolean *made
   * progress since the last failure* has to be cleared by whoever consulted it, and a flag somebody
   * forgets to clear is a flag that is still set at the next failure — which here would mean a
   * ladder that never ends. A monotone count is cleared by nobody: the retry loop snapshots it at
   * the top of an attempt and subtracts, so the arithmetic *is* the "since", and a reader who adds a
   * third consumer cannot break the first two.
   */
  exported: number;
  /**
   * **What the attempt now running was doing, for the log line that ends it**. Replaced
   * at the top of every attempt and written by the pass as it moves — so when the pass throws, the
   * `throttled`/`retry` arm can say *which phase* the provider refused in and *how far* the body pass
   * had got, from the runtime's own knowledge and never from the error's text. Attempt-scoped where
   * the three above are read-scoped, because a phase is a fact about one pass; it rides on the
   * journal for the same reason `exported` does — it is the one mutable value the loop and the pass
   * already share.
   */
  attempt: AttemptRecord;
  /**
   * **The one thing that publishes what this read has got through, and the only thing that decides
   * whether to**.
   *
   * It rides on the journal for the reason `exported` does — the journal is already *"the one
   * mutable value both share"*, and the tick points are spread across the retry loop, the walking
   * pass and the census pass, which have no other object in common. **No plugin participates**: the
   * reporter is never on a `SourceSession`, and the six places it is called from are all in this
   * file.
   */
  readonly progress: ReadProgressReporter;
  /**
   * **The last watermark any attempt of this read observed** [`SourceSession.observeWatermark`].
   *
   * On the journal rather than on the pass for the reason `incomplete` is: the session dies with an
   * attempt and a retried read gets a fresh one, so a fact recorded on a session nobody drained would
   * be silently lost — and here the loss is a card that stops saying how short somebody's archive is.
   * The **last** attempt to observe one wins, because a retry re-walks from the top and its answer
   * describes the corpus this read actually named.
   */
  watermark: string | undefined;
  /**
   * **The notices the last attempt of this read raised**. On the journal for `watermark`'s reason, and the last attempt wins
   * for the same one: a retry re-walks from the top, so its answer is the one about the Connection as
   * it is now — a notice an earlier attempt raised and the retry did not is a cause that went away.
   */
  notices: readonly string[];
}

/**
 * The three places a census read can be when the provider refuses it, and the one a walking read
 * is always in. The names are the log's vocabulary: an operator reading `phase=body` is reading
 * `threads.get`, and `phase=census` is `messages.list`.
 */
type AttemptPhase = "enumerate" | "census" | "diff" | "body";

interface AttemptRecord {
  readonly startedAt: number;
  phase: AttemptPhase | undefined;
  /** Body pass only: how many objects the version diff selected, and how many were fetched. */
  selected: number;
  reached: number;
}

const freshAttempt = (): AttemptRecord => ({ startedAt: Date.now(), phase: undefined, selected: 0, reached: 0 });

export interface SourceReadOutcome {
  readonly landingGuard?: LandingGuard;
  /** Complete catalog only; failed/addressed/truncated reads cannot replace saved metadata. */
  readonly instructionCatalog?: unknown;
  /** The completable unit reconciliation consumes, unchanged [`modules/vault/enumeration.ts`]. */
  readonly enumeration: ConnectionEnumeration;
  /**
   * What to pass as `cursor` next time, or `undefined` when the read did not produce one — because
   * the Extractor recorded none, because the read failed, because what it recorded was over
   * `MAX_CURSOR_BYTES`, or because it is a **census** Source's and this pass did not finish its work
   * [`#advanceableCursor`].
   *
   * **Opaque all the way through.** The runtime does not parse it, `connections.cursor` is `text`
   * for the same reason, and `ReconciliationService` writes it back verbatim as the last statement
   * of the transaction that replaced the Manifest slice. That is what
   * lets one column hold Drive's serialised `driveId → token` map, Gmail's `historyId` and
   * Calendar's `syncToken` with no second migration.
   */
  readonly cursor: string | undefined;
  readonly skipped: readonly SkippedItem[];
  /** `true` when this read moved the Connection to `needs_reconnect`. */
  readonly connectionBroken: boolean;
  /**
   * **How far back this read could see, as a UTC date** — or `undefined` for a read whose Source has
   * no such quantity, which is every Source but Slack.
   *
   * It leaves the runtime for one reason: it is a fact about the **Connection** rather than about
   * this read, so it has to survive the read. `RefreshService.#land` writes it to
   * `connections.coverage_from` on the same branch as `last_read_at`, once, and only when it
   * changed. ⚠ It is deliberately **not** carried through the progress record, which is cleared in a
   * `finally` and gated on a live job: a permanent floor rendered through that would vanish exactly
   * when a person looks at the card.
   *
   * `undefined` is *nothing was observed*, never *the floor is unknown* — the stored value is left
   * alone, the same way an unrecorded cursor leaves `connections.cursor` alone.
   */
  readonly watermark: string | undefined;
  /**
   * ⚠ **The Connection's notices after this read, when it is a pass that completed** — the keys the
   * read raised, `[]` when it raised none.
   * `RefreshService.#land` writes them **in place of** the stored set, in the statement that stamps
   * `last_read_at`, so a notice clears itself once a read no longer raises it.
   *
   * `undefined` for a read that failed and for an addressed read: neither looked at the Connection as
   * a whole, so neither may say a notice has gone. The stored set is then left alone.
   */
  readonly notices: readonly string[] | undefined;
  /**
   * ⚠ **The pass's own `bodyFetchTruncated`, carried out of the runtime**. A pass the byte or time budget cut short lasted as long as **the budget**, not the
   * corpus, so `RefreshService.#land` does not write its duration to `last_pass_ms`: a multiple taken
   * of it would turn Slack's thirty-minute portion into a ten-hour gap before the next one.
   *
   * `false` for everything that is not a completed census pass — a walking pass has no body budget,
   * and a failed or addressed read writes no duration anyway.
   */
  readonly bodyFetchTruncated: boolean;
}

/** Thrown when a read is asked of a Connection that is not `active`. Not an outcome; a refusal. */
export class ConnectionNotReadable extends Error {
  constructor(connectionId: string, state: string) {
    super(`connection ${connectionId} is ${state}; only an active Connection is read`);
    this.name = "ConnectionNotReadable";
  }
}

/**
 * **Which bucket this Connection's calls come out of**  — the provider's own
 * account identity, and never the Vault, because Google meters per user.
 *
 * The `??` is not defensive padding. `provider_account_id` is nullable until `providerAccount` has
 * answered and `bindProviderAccount` has stored it, and an `active` row with a null account is
 * bug-shaped rather than impossible. A read that *threw* over a missing display fact would turn a
 * bookkeeping hole into a Connection that cannot sync at all; a read that falls back to the
 * connection-scoped bucket is paced against itself, which is one Connection's worth of unshared
 * allowance and nothing worse.
 */
function budgetIdentityOf(connection: ConnectionRow): BudgetIdentity {
  return {
    kind: "identified",
    providerAccount: connection.providerAccountId ?? connectionScopedBudgetAccount(connection.id),
    credentialOwner: connection.credentialOwnerId ?? null,
  };
}

/**
 * ⚠ **How long a census read may spend fetching bodies before it stops and completes anyway**.
 *
 * The first read of a large corpus cannot fit in one job: 50 000 Gmail threads at 40 quota units
 * each is ~5 h 34 m of paced fetching, and a read that long is a read that dies to a deploy, a
 * throttle or a dropped connection and starts again from nothing. So the *extent* of the body pass
 * is bounded by wall clock and the read completes with what it got.
 *
 * The census already answered *what exists*, so the deletion permit is intact and every row
 * that should stay stays; the objects not reached are simply not in the Manifest yet, and an object
 * already in it keeps its last good content. A large corpus therefore lands over ~11 reads that
 * **each stand alone**.
 *
 * ⚠ **Thirty minutes, not ten, since sync-by-chunk**. The cap existed because a failed read restarted from nothing; a failed read now lands
 * what it stored and the retry skips those bodies. What remains is lane fairness: census reads ride
 * the ordinary `refresh` lane, and an uncapped five-hour Gmail read would hold a slot every other
 * Vault's short reads need. Removing it needs census reads on `refresh-long`.
 *
 * ⚠ **Armed only for a census-shaped read.** A walking enumeration has no version diff to resume
 * from, so cutting its body pass short would be a truncated corpus wearing a completed read — which
 * is `EnumerationEnding`'s whole subject. There is no clock anywhere near `#enumerateOnce`.
 *
 * And it is precisely what makes the cursor gate in `#advanceableCursor` necessary rather than
 * decorative: without it, a first read exports what fits, stores the quiescence token, and every
 * later pulse declines to census while the dashboard says the Connection is healthy.
 */
const BODY_FETCH_BUDGET_MS = 30 * 60_000;

/**
 * **When a running read lands its first portion, and how often after**. Checked after each `store`, so there is no timer. Every bump
 * makes every pulsing Device re-page the whole Manifest, which is what holds the cadence at five
 * minutes; backlog 28's Manifest delta is what lets it drop to one.
 */
const FIRST_PORTION_MS = 60_000;
const PORTION_EVERY_MS = 5 * 60_000;

/**
 * ⚠ **How many bytes of files a census body pass may land before it stops and completes anyway**
 *  — the clock's
 * sibling, checked at the same place and ending the pass the same way.
 *
 * **It is the size of the portion one pass lands, not a memory bound.** It was one, at 128 MiB, while
 * every body a pass fetched sat in memory until the read handed them to the Delivery Buffer. Bytes now
 * go to the Buffer as each file is exported, and the body pass is a sliding window of
 * `PROVIDER_CONCURRENCY` workers, so a pass holds at most four Entities (and the files each exports)
 * whatever this number is. What is left for it to decide is how much one pass lands before it
 * completes and lets the next census resume from the version diff: at 512 MiB Drive's 576 MB Connection lands in 2 passes instead of 5, and a
 * 16 GiB PostgreSQL in ~32 instead of ~128.
 *
 * **Checked before a worker takes each body, against the bytes landed so far in this pass**, so the
 * first four always start and a pass always lands at least one; the overshoot is at most the files of
 * the three Entities still in flight when the ceiling is reached — `stop` is asked per Entity, and a
 * Normalizer may emit several files for one.
 *
 * Reaching it costs what the clock costs, which is nothing anybody can observe: the portion lands,
 * the rest keep their old or null `source_version`, and the next census selects them again. It costs
 * a Source that never reaches it nothing.
 */
const BODY_FETCH_BUDGET_BYTES = 512 * 1024 * 1024;

/**
 * **The byte bounds a read runs under, when a test needs them smaller**
 * — the body pass's {@link BODY_FETCH_BUDGET_BYTES} and the SQL adapter's 32 MiB COPY ceiling
 * (`DEFAULT_SQL_LIMITS.copyCeilingBytes`). A field absent is the spec's number, and no process binds
 * {@link READ_BOUNDS}: a test builds a runtime with kilobytes where the spec's numbers would need
 * hundreds of megabytes of rows in a database. Never an environment variable — that would be an
 * operator setting the spec does not name.
 */
export interface ReadBounds {
  readonly bodyFetchBudgetBytes?: number;
  readonly copyCeilingBytes?: number;
  /** {@link FIRST_PORTION_MS} and {@link PORTION_EVERY_MS}, for a test that cannot wait minutes. */
  readonly firstPortionMs?: number;
  readonly portionEveryMs?: number;
}

/**
 * The token {@link ReadBounds} is injected under — there because Nest needs one for an optional
 * constructor parameter. Bound by no module; see there.
 */
export const READ_BOUNDS = Symbol.for("moat8:ReadBounds");

/** A Source that declared `prepare: 'byObject'`, which is the only kind `readObjects` will read. */
type AddressableSourcePlugin = Extract<SourcePlugin, { readonly prepare: "byObject" }>;

/** A Source that declared `enumeration: { kind: 'census' }` — the only kind `#censusOnce` will read. */
type CensusSourcePlugin = Extract<SourcePlugin, { readonly enumeration: { readonly kind: "census" } }>;

/** A Source that has an `enumerate` — every declaration that is not a census [`isEnumerating`]. */
type EnumeratingSourcePlugin = Exclude<SourcePlugin, CensusSourcePlugin>;

/**
 * Puts the census's `version` on an object the Exporter has just built, which is where the two halves
 * of a census read meet.
 *
 * The Exporter writes `version: undefined` and says why — it only ever sees an Entity somebody
 * fetched, and a version is an answer about an object nobody did. The census entry that *caused* this
 * fetch is the one thing that holds it, so the stamp happens here, once, on the way out. It is applied
 * to an `unretrievable` file too, and that is not symmetry: a row with no version is one every census
 * calls changed and every read re-attempts, forever.
 */
function stampVersion(file: ExportedFile, version: string | null): ExportedFile {
  return file.content === undefined
    ? { object: { ...file.object, version } }
    : { object: { ...file.object, version }, content: file.content };
}

/**
 * **Which outcome an addressed batch reacts to when its items failed differently**.
 *
 * A batch is several independent calls, so it can come back with a `credentialStale` beside a
 * `fatal`, and *"the first one in ref order"* would let the arbitrary order of a Device's reported
 * misses decide whether a Connection gets its credential renewed. The recoverable reactions
 * therefore outrank the terminal one, and the two that touch the Connection outrank the two that
 * only wait: an expired token is the reason every other item is failing, and curing it is the whole
 * point of reading again.
 *
 * The skipping outcomes are absent because they never reach here — an `itemGone` or a `forbidden`
 * costs its own object and nothing else, which is what bounded concurrency with per-item isolation
 * is for.
 */
const ADDRESSED_OUTCOME_PRECEDENCE: readonly SourceOutcomeKind[] = [
  "needsReconnect",
  "credentialStale",
  "throttled",
  "retry",
  "cursorInvalid",
  "fatal",
];

/** `true` when `candidate` should be reacted to instead of `held`. Unranked kinds never displace. */
function outranks(candidate: SourceOutcomeKind, held: SourceOutcomeKind): boolean {
  const first = ADDRESSED_OUTCOME_PRECEDENCE.indexOf(candidate);
  const second = ADDRESSED_OUTCOME_PRECEDENCE.indexOf(held);
  if (first < 0) return false;
  return second < 0 || first < second;
}

/**
 * ⚠⚠ **What a failure that arrived while one object was being read *is about*** — the whole.2's boundary, decided here and in no other line of this file.
 *
 * Three places hand the runtime such a failure — `#enumerateOnce`'s hand-driven `next()`,
 * `#fetchObjects`'s addressed batch, and `#censusOnce`'s body pass — and each must answer the same
 * two questions before it may react: *what did the provider actually say*, and *is this a statement
 * about the object or about the read*. They answered it three times, in three copies, and the copies
 * drifted: the census isolated on `isSkipping` alone, so a `retry` — a `500` on one document's body
 * — was read-wide. It threw out of the pass, spent `read`'s ladder re-listing the entire corpus, and
 * then failed the read; one document with a permanent `500` therefore failed **every** read of that
 * Connection, for ever. That is the exact defect §4.2 was written to end, reintroduced through a path
 * §4.2 predates. Hence one function, three callers, and a copy is now a visible thing to add.
 *
 * **The reaction stays the caller's, because it is genuinely not the same** — an enumeration skips
 * and keeps walking, a census skips and keeps its census, an addressed batch has the ladder over the
 * refs that have no answer yet. What may never differ again is *which* failures are allowed to be
 * one object's, and that is the single field below.
 */
interface ObjectFailure {
  /** The outcome the plugin's classifier gave the error the Extractor was really holding. */
  readonly outcome: SourceOutcome;
  /**
   * The error to re-throw when the failure is the read's — **unwrapped**, so that `read`'s ladder
   * classifies the provider's own error and `#pauseThrottled` can find the host that refused it.
   */
  readonly thrown: unknown;
  /**
   * How to name the object in a skip, in a person's words, when the Extractor said so
   * [`ObjectReadFailure`]. `undefined` for a failure nobody wrapped — a skip that names nothing is
   * still a skip, and inventing a name would be worse than admitting there is none.
   */
  readonly subject: string | undefined;
  /**
   * ⚠ **`true` when this failure costs this object and nothing else.** Two disjoint reasons, and
   * both are needed:
   *
   * - `isSkipping` — the outcome *is* a statement about one item whoever threw it (`itemGone`,
   *   `forbidden`, `unretrievable`), so no wrapper is required to make it one.
   * - the Extractor wrapped it and the outcome is not one of the five that is never about an object
   *   [`READ_WIDE_OUTCOMES`]. A dead credential, a provider's *stop*, a Connection that needs the
   *   user, a cursor that is no longer a position and *we do not understand this* arrive at a
   *   per-object call site only because that is where the next request happened to be made, and a
   *   plugin does not get a vote on any of them.
   *
   * The second clause adds exactly one kind — `retry` — because it is the only one that is neither
   * skipping nor read-wide, and its absence from `READ_WIDE_OUTCOMES` is deliberate and documented
   * there: *"a per-object `retry` becomes a skip and the next pulse is the retry"*. That one kind is the whole of the regression this function closes.
   */
  readonly perObject: boolean;
}

/**
 * ⚠⚠ **A failure that already carries a verdict is reacted to, not re-classified**.
 *
 * `SourceReadAborted` is the runtime's own class and its `outcome` is already one of the nine — it
 * is how a **Vendored Extractor** reports a failure, because a worker's ending crosses the wire as a
 * named outcome and never as a stack trace [`vendored/worker-protocol.ts`, `outcomeFromWire`]. Until
 * this ticket `read` answered the class one line above its reaction switch with `#failed`, and the
 * cost was every reaction the vocabulary exists for: a worker that reported `throttled` never paused
 * the provider bucket, a `credentialStale` never reached `#renewOrEnd`, a `needsReconnect` never
 * moved the Connection and a `cursorInvalid` never discarded a cursor. A vendored Source
 * *recognised* correctly and the runtime did nothing about it.
 *
 * It is taken verbatim rather than passed through the plugin's classifier because a classifier maps
 * a **provider's** errors and this is not one: asking a plugin to re-recognise a word the runtime
 * itself minted is a second opinion about a decision already made, in a place that can no longer see
 * the response it was made from. Every plugin that can meet one already answers it that way
 * [`vendored/vendored-errors.ts`].
 *
 * ⚠ It says nothing about **scope**. A read-wide outcome carried here into a per-object call site is
 * still read-wide — that is `ObjectFailure.perObject`'s job and `READ_WIDE_OUTCOMES`', and a plugin
 * gets no vote on either.
 */
function classify(classifier: ErrorClassifier, error: unknown): SourceOutcome {
  if (isSourceWorkStopped(error)) throw error;
  return error instanceof SourceReadAborted ? error.outcome : classifier(error);
}

/** Unwrap what the Extractor scoped, classify what it really held, and say who pays for it. */
function objectFailure(classifier: ErrorClassifier, error: unknown): ObjectFailure {
  const wrapped = error instanceof ObjectReadFailure ? error : undefined;
  let thrown = error;
  while (thrown instanceof ObjectReadFailure) thrown = thrown.failure;
  if (thrown instanceof ManifestFactsReadFailed) throw thrown;
  const outcome = classify(classifier, thrown);
  // ⚠⚠ **A `SourceReadAborted` is never one object's, whatever its outcome says**.
  // `isSkipping` reads an outcome as *a statement about one item*, and for `itemGone`, `forbidden`
  // and `unretrievable` that is normally right — but this class is thrown when a **read** ends, and
  // the read that ends this way is a vendored one whose worker is already gone. Skipping it would
  // ask an exhausted iterator for the next value, get `done`, and report a read over a *prefix* of
  // the corpus as `completed` — a Connection that looks healthy while a person's Vault silently
  // loses whatever the refusal cut short, which is the one thing user story 6 asks this Source to
  // say out loud.
  const readScoped = thrown instanceof SourceReadAborted;
  return {
    outcome,
    thrown,
    subject: wrapped?.subject,
    perObject:
      !readScoped && (isSkipping(outcome) || (wrapped !== undefined && !READ_WIDE_OUTCOMES.includes(outcome.kind))),
  };
}

/** How a renewal that ended the Connection reads in `needs_reconnect`'s reason. */
function renewalFailure(error: unknown): string {
  if (error instanceof CredentialRenewalNotBuilt) return error.message;
  return `renewal failed: ${error instanceof Error ? error.message : String(error)}`;
}

/** The probe's own wall clock: it runs under the renewal lock. */
const PROBE_DEADLINE_MS = 10_000;

/** How long `probeAccessToken` may take, and whether it may wait for request budget. */
export interface ProbePatience {
  readonly deadlineMs: number;
  readonly waitForBudget: boolean;
}

/** The renewal's: it probes under its lock, so it neither waits for budget nor outlives this deadline. */
const RENEWAL_PROBE_PATIENCE: ProbePatience = { deadlineMs: PROBE_DEADLINE_MS, waitForBudget: false };

/** How long a `throttled` with no `Retry-After` pauses the provider's whole bucket. */
const DEFAULT_THROTTLE_PAUSE_MS = 60_000;

/**
 * ⚠⚠ **The ceiling on a pause a *provider* asked for, and the reason it is not the provider's own
 * number**.
 *
 * A `retryAfterMs` is a classifier reading a provider's header, and a header is whatever the
 * provider put in it: Linear sends `X-RateLimit-Requests-Reset` as an epoch, and a reset a month out
 * — a clock skew, a provider bug, a header in the wrong unit — arrives here as 2.59 × 10⁹. The
 * *sleep* that follows is already clamped by `RetryPolicy`, but a **pause is not a sleep**: it is a
 * write to the shared `(quota, providerAccountId)` bucket that outlives this read and stops every
 * Connection on that quota, vendored and native alike. Uncapped, one bad header is a month-long
 * outage for an account, written by us.
 *
 * Two minutes, which is the number the vendor's own ladder used to clamp a `Retry-After` to before
 * this effort deleted that ladder — so this restores a bound that existed rather than inventing one.
 * ⚠ And the shorter bound is the safe direction here in a way it usually is not: a pause that ends
 * early costs one refused request, which classifies as `throttled` again and pauses again, while a
 * pause that is too long costs a person's whole Vault its syncing with nothing to say why.
 */
const MAX_THROTTLE_PAUSE_MS = 120_000;

/**
 * **The read-wide outcomes a read would have retried** — and therefore the ones that, arriving in a
 * census body pass after at least one body landed, end the pass once what is in flight lands, instead of
 * restarting it. The failing outcomes are not here on
 * purpose: a read that is going to fail must be seen to fail, and landing a portion under a failed
 * read is a contract the runtime does not have yet.
 */
const PORTION_BOUNDARY_KINDS = ["throttled", "credentialStale", "retry"] as const satisfies readonly SourceOutcome["kind"][];

/** The outcomes a `PortionBoundary` may carry — the list above as a type, so the reaction's switch is exhaustive. */
type PortionBoundaryOutcome = Extract<SourceOutcome, { kind: (typeof PORTION_BOUNDARY_KINDS)[number] }>;

function isPortionBoundaryOutcome(outcome: SourceOutcome): outcome is PortionBoundaryOutcome {
  return (PORTION_BOUNDARY_KINDS as readonly string[]).includes(outcome.kind);
}

/** The bucket clause both attempt lines share. */
function bucketClause(pausedMs: number | undefined): string {
  return pausedMs === undefined ? "bucket not paused" : `bucket paused ${pausedMs} ms`;
}

/**
 * ⚠⚠ **A census body pass that stopped taking bodies because of a read-wide failure, with the
 * portion it had**.
 *
 * Thrown rather than returned, and it is not an error: it carries the pass out of `#censusOnce`
 * past the `finally` that drains incompleteness, to the one place that reacts to outcomes — `read`'s
 * `catch` — where the outcome's reaction is performed exactly as the ladder would perform it and the
 * read then **completes with the portion** instead of taking another attempt. Before this class the
 * bodies lived in the pass and died with the throw, and the next attempt censused again, diffed
 * against Manifest rows that had not moved, fetched the same bodies and was refused at the same
 * place: seventeen throttles in eight minutes on production, zero files landed.
 *
 * `pass.bodyFetchTruncated` is `true` by construction, which is what withholds the quiescence token
 * [`#advanceableCursor` clause 2] so the next pulse censuses again and the version diff resumes
 * where the bodies stopped. The time bound ends a pass through the same field; this is the
 * same ending, reached because the provider said stop rather than because the clock did.
 */
class PortionBoundary {
  constructor(
    readonly pass: EnumerationPass,
    readonly outcome: PortionBoundaryOutcome,
    readonly thrown: unknown,
  ) {}
}

/**
 * **The bound on an opaque column**. `connections.cursor` is `text` and the
 * runtime has promised never to parse it, so nothing else in the system can notice a plugin
 * serialising the wrong thing into it. A user in fifty shared drives produces a few kilobytes;
 * anything past this is a plugin bug, and the failure should be a wasted full crawl rather than a
 * bloated row on every read forever.
 */
const MAX_CURSOR_BYTES = 64 * 1024;

/**
 * What `openSession` is given — the route door's input, and `#session`'s without the adapter.
 *
 * ⚠⚠ **A field added here must be added to `openSession`'s forwarding too.** The public door rebuilds
 * this object key by key, on purpose — so that an object carrying a `received` member cannot smuggle
 * a received-content adapter through it — and the cost of that safety is that a new field reaches
 * `#openSession` only if somebody writes it twice. Nothing catches the omission: the door still
 * compiles, the session still opens, and the field is simply absent at the far end.
 * `accountFingerprint` was lost that way, and the failure surfaced as *every paste of a tl;dv key
 * answers `request_failed`*.
 */
interface OpenSessionInput {
  /** Trusted caller's leased autocommit client; never exposed to an Extractor or the wire. */
  readonly availabilityExecutor?: DbExecutor;
  readonly connectionId: string;
  /** Telegram receipt consent checks and explicit disconnect only; never a Source read. */
  readonly defensive?: boolean;
  /**
   * The Vault the session belongs to — the one whose SSH key a tunnel dials with (§6.2, §6.6). A scope
   * rather than an id, because only a scope may read the Vault's key; every caller holds one.
   */
  readonly scope: VaultScope;
  /**
   * Called once per provider response the transport completes. The one caller that supplies it is
   * a read, and what it bumps is the listing phase's only evidence of life — see
   * `ReadProgressReporter.request`. Absent here means *this session publishes nothing*, which is
   * the honest answer for `browse` and for the session whose job is to discover an account.
   */
  readonly onProviderResponse?: () => void;
  /** Verified quota identity, or explicit pre-identity admission. */
  readonly budgetIdentity: BudgetIdentity;
  readonly plugin: SourcePlugin;
  /**
   * How this session reaches its Source — a signer or an opener, from `credential-authorizer.ts`. Opaque here: `#openSession` branches on its `kind`, and nothing
   * on it holds a secret the runtime can read.
   */
  readonly access: SessionAccess;
  /**
   * The sha-256 of the credential being signed with — see `SourceSession.accountFingerprint`.
   * The account probe's session alone supplies it; a read has the stored account instead.
   */
  readonly accountFingerprint?: string;
  readonly signal: AbortSignal;
  readonly mode?: ReadMode;
  readonly cursor?: string | undefined;
  /**
   * **`false`: this session never waits for a budget token** — a call its bucket cannot pay now fails
   * with `BudgetEmpty`. For a receiving path's owner-gate pair, which answers while the provider
   * waits for its webhook's reply, and for the renewal's probe,
   * which runs under the renewal lock. Absent is `true`.
   */
  readonly waitForBudget?: boolean;
}

@Injectable()
export class SourceRuntime implements OnApplicationBootstrap {
  readonly #logger = new Logger(SourceRuntime.name);
  readonly #registry: SourceRegistry;
  readonly #connections: ConnectionLifecycleService;
  readonly #credentials: CredentialStore;
  readonly #exporter: Exporter;
  readonly #budget: RequestBudget;
  readonly #retry: RetryPolicy;
  readonly #renewal: CredentialRenewal;
  readonly #progress: ReadProgressStore;
  readonly #database: DatabaseService | undefined;
  readonly #received: ReceivedContentStore | undefined;
  readonly #guard: OutboundAddressGuard;
  readonly #tunnels: TunnelOpeners;
  readonly #bodyFetchBudgetBytes: number;
  readonly #firstPortionMs: number;
  readonly #portionEveryMs: number;
  readonly #sqlLimits: Partial<SqlLimits> | undefined;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(
    registry: SourceRegistry,
    connections: ConnectionLifecycleService,
    credentials: CredentialStore,
    exporter: Exporter,
    @Inject(REQUEST_BUDGET) budget: RequestBudget,
    @Inject(RETRY_POLICY) retry: RetryPolicy,
    @Inject(CREDENTIAL_RENEWAL) renewal: CredentialRenewal,
    @Inject(READ_PROGRESS) progress: ReadProgressStore,
    /**
     * **Only so that a discarded cursor leaves a fact somebody can see**  — see
     * `#recordCursorReset`. `@Optional()` because it resolves from the `@Global()` `DatabaseModule`
     * in every real process and because the runtime's own unit tests drive the outcome vocabulary
     * with no database at all; a display fact is not worth a seam they would have to stub.
     */
    @Optional() database?: DatabaseService,
    /**
     * **The store a `pushOnly` Source's Extractor reads through**  — the
     * session's received-content adapter is opened from it, per read, for a `pushOnly` plugin only.
     * `@Optional()` for `database`'s reason: every real process resolves it from `ConnectionsModule`,
     * and the runtime's own unit tests read no push Source and hold no database. What the optionality
     * must not buy is a module graph that boots without it and then fails a push Source's every read:
     * {@link onApplicationBootstrap} refuses that at boot.
     */
    @Optional() received?: ReceivedContentStore,
    /**
     * **What a SQL session dials through**: the outbound
     * address guard, and the tunnel openers that bind one per session to its Vault. Handed to the
     * access's opener at call time and never held beside a secret. `@Optional()` for `database`'s
     * reason — `IngestionModule` binds both in every real process — and the defaults are the strict
     * ones: the guard with no allowlist on the public resolvers, and a tunnel that refuses.
     */
    @Optional() @Inject(OUTBOUND_ADDRESS_GUARD) guard?: OutboundAddressGuard,
    @Optional() @Inject(TUNNEL_OPENERS) tunnels?: TunnelOpeners,
    /** Test-sized byte bounds; absent in every real process [{@link ReadBounds}]. */
    @Optional() @Inject(READ_BOUNDS) bounds?: ReadBounds,
    @Optional() private readonly access?: AccountPlanService,
    @Optional() private readonly sourceWork?: SourceWorkPolicy,
  ) {
    this.#registry = registry;
    this.#connections = connections;
    this.#credentials = credentials;
    this.#exporter = exporter;
    this.#budget = budget;
    this.#retry = retry;
    this.#renewal = renewal;
    this.#progress = progress;
    this.#database = database;
    this.#received = received;
    this.#guard = guard ?? createOutboundAddressGuard();
    this.#tunnels = tunnels ?? refusingTunnelOpeners;
    this.#bodyFetchBudgetBytes = bounds?.bodyFetchBudgetBytes ?? BODY_FETCH_BUDGET_BYTES;
    this.#firstPortionMs = bounds?.firstPortionMs ?? FIRST_PORTION_MS;
    this.#portionEveryMs = bounds?.portionEveryMs ?? PORTION_EVERY_MS;
    this.#sqlLimits = bounds?.copyCeilingBytes === undefined ? undefined : { copyCeilingBytes: bounds.copyCeilingBytes };
    this.#sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  }

  async #admit(scope: VaultScope, connectionId?: string): Promise<void> {
    if (this.sourceWork) await this.sourceWork.assertAllowed(scope, connectionId);
    else await this.access?.assertVault(scope.vaultId);
  }

  /**
   * ⚠ **A registered push Source with no store to read is refused at boot**. By the time every module has initialised, `SourceCatalog` has registered the shipped plugins;
   * if one is `pushOnly` and this process was built without `ReceivedContentStore`, every read of it
   * would fail with `TransportNotAvailable` — a broken process that looks healthy until a pulse. It is
   * an `onApplicationBootstrap` rather than a constructor check because the registry is filled in
   * `onModuleInit`, after construction.
   */
  onApplicationBootstrap(): void {
    if (this.#received !== undefined) return;
    const push = this.#registry.list().filter((plugin) => plugin.enumeration.kind === "pushOnly");
    if (push.length > 0) {
      throw new Error(
        `the Source Runtime has no received-content store, and ${push.map((plugin) => plugin.sourceType).join(", ")} ` +
          "is a pushOnly Source that reads nothing else — this process's module graph is missing ConnectionsModule's ReceivedContentStore",
      );
    }
  }

  /**
   * **One enumeration of one Connection** — the completable thing.
   *
   * It never throws for anything a provider did: every provider failure becomes an outcome, and an
   * outcome that ends the read becomes a `failed` `EnumerationResult`, from which
   * `ReconciliationService` deletes nothing and stamps nothing. It *does* throw for things that are ours — an
   * unknown `sourceType`, a Connection that is not `active`, a config that does not match its own
   * schema — because those are not conditions a retry improves.
   *
   * ⚠ **A read that fails lands its tail first**: what it stored since its
   * last portion, upsert-only, for every failing kind. A Buffer store failure throws past this, so it
   * lands nothing, and neither does a read that stopped because its Connection went away.
   */
  async read(scope: VaultScope, request: SourceReadRequest): Promise<SourceReadOutcome> {
    const portions = new Portions(request.landPortion, request.connectionId, this.#firstPortionMs, this.#portionEveryMs);
    await this.#admit(scope, request.connectionId);
    let outcome: SourceReadOutcome;
    try { outcome = await this.#read(scope, request, portions); } catch (error) {
      if (isSourceWorkStopped(error)) await portions.land();
      throw error;
    }
    if (outcome.enumeration.result.outcome === "failed") {
      // A tail that could not land costs its rows until the next pass, and nothing more: the provider's
      // failure is still what this read reports, so `last_read_failed_at` is stamped as it would be.
      await portions.land().catch((error: unknown) => {
        this.#logger.warn(`connection ${request.connectionId}: the tail of a failed read did not land: ${String(error)}`);
      });
    }
    if (outcome.landingGuard !== undefined) await this.access?.assertVault(scope.vaultId);
    return outcome;
  }

  async #read(scope: VaultScope, request: SourceReadRequest, portions: Portions): Promise<SourceReadOutcome> {
    const connection = await this.#requireActive(scope, request.connectionId);
    const plugin = this.#registry.require(connection.sourceType);
    let current: RenewedCredential = { credential: await this.#requireCredential(scope, connection) };
    const config = plugin.configSchema.parse(boundConfigOf(current.credential, connection.config)) as unknown;
    let landingGuard: LandingGuard | undefined;
    let prepareLandingGuard: (() => Promise<LandingGuard>) | undefined;
    const parentStreams = !isEnumerating(plugin) && (plugin.enumeration.bounded !== undefined || plugin.extractor.fetchParent !== undefined);
    if (parentStreams || plugin.extractor.verifyFileExclusion !== undefined) {
      if (!isEnumerating(plugin) && plugin.enumeration.bounded !== undefined && request.boundedPolicy === undefined) throw new Error("bounded census requires an archive-policy snapshot");
      prepareLandingGuard = async () => {
        if (landingGuard !== undefined) return landingGuard;
        const addresses = this.#database === undefined ? [] : await new ManifestFilesRepository(this.#database.db).identitiesByConnection(scope, connection.id, plugin.sourceType);
        const rows = this.#database === undefined ? new Map() : await new ManifestFilesRepository(this.#database.db).comparableByIdentity(scope, connection.id, addresses);
        const ownership = new Map<string, readonly ObjectIdentity[]>();
        const owners = new Map<string, readonly ObjectIdentity[]>();
        if (this.#database !== undefined) for (let offset = 0; offset < addresses.length; offset += 128) {
          const facts = await new ManifestFilesRepository(this.#database.db).factsByIdentity(scope, connection.id, plugin.sourceType, addresses.slice(offset, offset + 128));
          for (const fact of facts) {
            const key = objectIdentityKey({ ...fact, sourceType: plugin.sourceType });
            ownership.set(key, fact.children.map((child) => ({ ...child, sourceType: plugin.sourceType })));
            owners.set(key, fact.parents.map((parent) => ({ ...parent, sourceType: plugin.sourceType })));
          }
        }
        const decode = !isEnumerating(plugin) ? plugin.enumeration.bounded?.decodeParent : undefined;
        landingGuard = { config: connection.config, converterOcrRevision: connection.converterOcrRevision ?? null, rows, ownership, owners, ...(parentStreams ? { parentRenders: new Map(), landedParents: new Set<string>() } : {}), identities: addresses, decodeParent: decode === undefined ? undefined : (ref) => {
          try { return decode(ref); }
          catch { this.#logger.warn(`connection ${connection.id}: malformed stored parent ${ref.kind}/${ref.sourceObjectId} is preserved`); return undefined; }
        }, validate: request.boundedPolicy?.validateLanding };
        portions.guard = landingGuard;
        return landingGuard;
      };
      if ((plugin.extractor.verifyFileExclusion !== undefined && !parentStreams) || (!isEnumerating(plugin) && plugin.enumeration.bounded !== undefined)) await prepareLandingGuard();
    }
    // A renewal a vendored Source provoked mid-attempt that ended the Connection — see `#renew`.
    let brokenBy: unknown;
    let mode: ReadMode = this.#initialMode(plugin, request);
    let cursor = mode === "full" ? undefined : request.cursor;
    let attempt = 0;
    let cursorDiscarded = false;
    // One journal for the whole read, so every attempt adds to it. A retry that follows an attempt
    // which said "I did not see everything" therefore stays downgraded, which is the conservative
    // direction: over-refusing to delete costs one read's worth of deletion latency, and under-refusing
    // costs a file off somebody's disk.
    const journal: ReadJournal = {
      skipped: [],
      incomplete: [],
      exported: 0,
      watermark: undefined,
      notices: [],
      attempt: freshAttempt(),
      progress: new ReadProgressReporter({
        store: this.#progress,
        vaultId: connection.vaultId,
        connectionId: connection.id,
        // Read at write time rather than copied, so the fifth stored field cannot drift from the
        // list it counts.
        skipped: () => journal.skipped.length,
      }),
    };
    /**
     * **How far the deepest attempt of this read got**, in objects exported — the state that makes
     * the ladder a bound on *consecutive* failure rather than on the length of a read.
     *
     * `attempt` is otherwise never reset, so five throttles fail a read however many hours of work
     * separated them; and because every retry re-invokes `extractor.enumerate` from zero
     * (`#enumerateOnce` builds a fresh iterator and a fresh `objects`), a ~5.6-hour Gmail full read
     * survives at most four throttles and each one costs everything it had read.
     *
     * ⚠ **"Exported at least one object since the last failure" is measured as *reach*, not as *any
     * export*, and the difference is termination.** 18's wording composes badly with the very
     * restart it diagnoses: an attempt that dies at the same object as the last one still exports
     * everything before it, so *any export* resets the ladder on every attempt and a Connection
     * whose daily quota is gone retries forever — 60 s of bucket pause at a time, inside one BullMQ
     * job, looking healthy. So the ladder restarts only for an attempt that got **further than any
     * attempt before it**. That quantity is bounded by the corpus, which keeps the loop well-founded
     * while still meaning exactly what E2 asked for: a read that is getting somewhere is not failed
     * for having been throttled five times on the way.
     */
    let deepestReach = 0;
    const emittedInAttempt = new Set<string>(), excludedInAttempt = new Set<string>();
    const bufferStore = failingAsOurs(request.store);
    const store: StoreFile = async file => {
      const key = objectIdentityKey(file.object);
      if (excludedInAttempt.has(key)) throw new EntityRejected(plugin.sourceType, "excluded file is also emitted");
      emittedInAttempt.add(key);
      await bufferStore(file);
    };

    // ⚠ **The progress record is deleted here, in a `finally` around the whole attempt loop** — not
    // in `#completed` and `#failed` separately. One exit for every way out, including
    // the ways that throw past both: an `EntityRejected`, an aborted read, a `BudgetBackendUnreachable`.
    // A record left behind would be a claim of work in flight surviving the work, which is the
    // durable lie this whole contract is built to make impossible — the second gate would eventually
    // catch it, and *eventually* is exactly the wrong guarantee to rely on when the cheap one is here.
    try {
      for (;;) {
        attempt += 1;
        // Snapshotted here rather than zeroed on the journal, because the journal belongs to the read
        // and this quantity belongs to the attempt; subtracting is what makes "since" a fact rather
        // than a thing to remember.
        const exportedBeforeAttempt = journal.exported;
        journal.attempt = freshAttempt();
        const controller = new AbortController();
        const onOuterAbort = (): void => controller.abort();
        request.signal?.addEventListener("abort", onOuterAbort, { once: true });
        if (request.signal?.aborted) controller.abort();
        const fileExclusions: FileExclusion[] = [];

        try {
          // ⚠ **The declaration decides which read this is, and there is no third shape.** A census
          // Source has no `enumerate` at all, so the branch
          // is a narrowing rather than a flag: `#enumerateOnce` cannot be handed a plugin with no
          // `enumerate`, and `#censusOnce` cannot be handed one that has one. Everything downstream —
          // the retry ladder, the outcome reactions, `#completed`, `#failed` — is shared, because a
          // census differs in *how a pass is produced* and in nothing else.
          emittedInAttempt.clear(); excludedInAttempt.clear();
          const observeFileExclusion = async (observation: ObservedFileExclusion): Promise<void> => {
            if (!observation?.file || typeof observation.file.name !== "string" || typeof observation.file.sourceObjectId !== "string" ||
                observation.file.mime !== undefined && typeof observation.file.mime !== "string" || !excludesHtmlFile(observation.file) ||
                !observation.file.sourceObjectId || !Array.isArray(observation.artifacts) || observation.artifacts.length > 4096 ||
                observation.artifacts.some(ref => typeof ref?.sourceObjectId !== "string" || !ref.sourceObjectId || typeof ref.kind !== "string" || !ref.kind)) throw new EntityRejected(plugin.sourceType, "invalid original file exclusion");
            if (landingGuard === undefined) throw new EntityRejected(plugin.sourceType, "file exclusion requires a pre-observation snapshot");
            const refs = observation.artifacts.map(ref => ({ sourceObjectId: ref.sourceObjectId, kind: ref.kind, sourceType: plugin.sourceType }));
            if (refs.some(ref => emittedInAttempt.has(objectIdentityKey(ref)))) throw new EntityRejected(plugin.sourceType, "emitted file is also excluded");
            const facts = await this.#context(scope, connection, config, mode, cursor).storedFiles!(refs);
            let valid = false;
            try { valid = plugin.extractor.verifyFileExclusion?.(observation, facts) === true; } catch { /* Invalid codec evidence is refused. */ }
            if (!valid || plugin.enumeration.kind === "pushOnly" && (!observation.received || !observation.occurrence)) throw new EntityRejected(plugin.sourceType, "unverified original file exclusion");
            for (const ref of refs) excludedInAttempt.add(objectIdentityKey(ref));
            fileExclusions.push({ artifacts: refs, ...(observation.received ? { received: observation.received } : {}), ...(observation.occurrence ? { occurrence: observation.occurrence } : {}) });
          };
          const attemptInput = {
            scope,
            connection,
            config,
            credential: current.credential,
            mode,
            cursor,
            signal: controller.signal,
            journal,
            store,
            // Fed each Entity once its files are stored — never one whose store has not returned.
            portions,
            boundedPolicy: request.boundedPolicy,
            archiveSlice: request.archiveSlice,
            landingGuard,
            prepareLandingGuard,
            observeFileExclusion,
            excludedFiles: excludedInAttempt,
            // ⚠ A vendored Source can renew *inside* an attempt, so this read's own copy
            // has to move with it — otherwise the ladder's `credentialStale` reaction would later
            // renew from a refresh token a rotating provider had already retired.
            renewed: (next: RenewedCredential): void => {
              current = next;
            },
            broken: (error: unknown): void => {
              brokenBy = error;
            },
          };
          const pass = isEnumerating(plugin)
            ? await this.#enumerateOnce({ ...attemptInput, plugin })
            : await this.#censusOnce({ ...attemptInput, plugin });
          await this.#admit(scope, connection.id);
          return { ...this.#completed(connection, plugin, mode, pass, journal, fileExclusions, controller.signal.aborted, landingGuard), landingGuard };
        } catch (thrown) {
          // **A portion boundary is reacted to and then landed**. Ahead of the classifier
          // because the pass already classified it, and ahead of the ladder because this attempt did
          // not end — it stopped, with its bodies. The reaction is the arm's own (below), and the one
          // reaction that can refuse — a renewal — ends the read the way the arm would.
          if (isSourceWorkStopped(thrown)) throw thrown;
          if (thrown instanceof PortionBoundary) {
            const ended = await this.#reactAtBoundary(scope, connection, plugin, mode, current, brokenBy, journal, exportedBeforeAttempt, thrown);
            return ended ?? { ...this.#completed(connection, plugin, mode, thrown.pass, journal, fileExclusions, controller.signal.aborted, landingGuard), landingGuard };
          }
          // Our Buffer failing is not the provider's to classify, and it fails the job rather than
          // the read: `RefreshService` lets it through without stamping a Source failure, and no
          // attempt is retried here.
          if (thrown instanceof BufferStoreFailed || thrown instanceof ManifestFactsReadFailed) throw thrown;
          // The same for a portion that could not land, and for one that found the Connection gone:
          // neither is the provider's to classify.
          if (thrown instanceof PortionLandFailed || thrown instanceof ConnectionNoLongerLive) throw thrown;
          // Ours, not the provider's: an Entity the Exporter refused fails the read outright. It is
          // not classified, because a classifier maps *provider* errors and this one is a plugin bug.
          if (thrown instanceof EntityRejected) {
            return this.#failed(connection, plugin, mode, thrown.message, journal, false, "internal");
          }
          // **The ladder restarts for an attempt that reached further than every attempt before it**. Placed above the classifier because it is a fact about the attempt that just
          // ended and not about the word the plugin gives its failure: a read that alternates a
          // `throttled` with a `retry` is still one read making progress, and the ladder it shares
          // must see the progress under either name. `attempt` is set to 1 rather than 0 because this
          // failure is the first rung of the new ladder — `RetryPolicy.next` counts *"1 for the first
          // failure"* — so a progressing read keeps the full backoff curve rather than restarting it
          // one rung in.
          const reachedThisAttempt = journal.exported - exportedBeforeAttempt;
          if (reachedThisAttempt > deepestReach) {
            deepestReach = reachedThisAttempt;
            attempt = 1;
          }

          // A worker's own verdict is reacted to rather than re-classified — see `classify`.
          const outcome = classify(plugin.errorClassifier, thrown);

          switch (outcome.kind) {
            case "throttled": {
              // The **whole bucket**, not this call: the provider told us the account is over the
              // limit, and spending from a sibling Source on the same quota is how one throttle
              // becomes four.
              const pausedMs = await this.#pauseThrottled(plugin, connection, thrown, outcome.retryAfterMs);
              const decision = this.#retry.next(attempt, outcome.retryAfterMs);
              this.#logAttemptEnded(connection, plugin, journal, attempt, exportedBeforeAttempt, outcome, decision, pausedMs);
              if (!decision.retry) return this.#failed(connection, plugin, mode, outcome.reason, journal, false, outcome.kind);
              await this.#sleep(decision.delayMs);
              continue;
            }
            case "retry": {
              const decision = this.#retry.next(attempt, outcome.retryAfterMs);
              this.#logAttemptEnded(connection, plugin, journal, attempt, exportedBeforeAttempt, outcome, decision, undefined);
              if (!decision.retry) return this.#failed(connection, plugin, mode, outcome.reason, journal, false, outcome.kind);
              await this.#sleep(decision.delayMs);
              continue;
            }
            case "cursorInvalid": {
              // Discard and re-invoke in full mode — **once**. A full read answering `cursorInvalid`
              // has nothing left to discard, and looping would be a mailbox re-crawl per attempt.
              if (cursorDiscarded || mode === "full") {
                return this.#failed(connection, plugin, mode, outcome.reason, journal, false, outcome.kind);
              }
              cursorDiscarded = true;
              cursor = undefined;
              mode = "full";
              await this.#recordCursorReset(scope, connection, plugin, outcome.reason);
              this.#logger.log(
                `connection ${connection.id}: cursor discarded and the extractor re-invoked in full mode (${outcome.reason})`,
              );
              continue;
            }
            case "credentialStale": {
              const renewed = await this.#renewOrEnd(scope, connection, plugin, mode, current, brokenBy, journal, outcome.reason);
              if ("ended" in renewed) return renewed.ended;
              current = renewed.renewed;
              // Every renewal takes a rung, minted or not: a
              // read may renew as often as its token expires, and the ladder is the loop bound.
              const decision = this.#retry.next(attempt, undefined);
              this.#logAttemptEnded(connection, plugin, journal, attempt, exportedBeforeAttempt, outcome, decision, undefined);
              if (!decision.retry) return this.#failed(connection, plugin, mode, outcome.reason, journal, false, outcome.kind);
              await this.#sleep(decision.delayMs);
              continue;
            }
            case "needsReconnect":
              return this.#broken(scope, connection, plugin, mode, outcome.reason, journal, outcome.kind);
            case "itemGone":
            case "forbidden":
            case "unretrievable":
              // A skipping outcome that escaped the *whole* enumeration rather than one page: there is
              // no item left to skip to, so it ends the read. The per-item form is handled inside
              // `#enumerateOnce`, which is where an iterator can still be asked for the next value.
              //
              // `unretrievable` reaching here is the fallback its own definition names
              // [`source-outcome.ts`]: the plugin said an object is undeliverable without saying which,
              // so the runtime has nothing to list and treats it as `forbidden` did.
              journal.skipped.push({ outcome, ref: undefined });
              return this.#failed(connection, plugin, mode, outcome.reason, journal, false, outcome.kind);
            case "fatal":
              return this.#failed(connection, plugin, mode, outcome.reason, journal, false, outcome.kind);
            default:
              // Unreachable while the vocabulary is closed, and here anyway: a classifier that
              // answered with something outside it would otherwise fall out of the switch and spin
              // this loop forever. `SourceRegistry` probes for the same mistake at startup.
              return this.#failed(
                connection,
                plugin,
                mode,
                `the ${plugin.sourceType} classifier answered with an outcome the runtime does not know`,
                journal,
                false,
                "internal",
              );
          }
        } finally {
          request.signal?.removeEventListener("abort", onOuterAbort);
          controller.abort();
        }
      }
    } finally {
      // ⚠ **The interim reader for the fifth stored field**. `skipped` rides in
      // the stored hash and is deliberately **not on the wire** — the card's vocabulary is a
      // deliberately short closed list and growing it needs its own ruling — so for one release it
      // is a writer with no reader, and that is only tolerable because this line exists: *a fact
      // nobody can observe is a fact nobody will fix*. It is one line per read, at the one place
      // every way out passes through, and it names no account and no credential.
      const last = journal.progress.snapshot();
      if (last !== undefined) {
        this.#logger.log(
          `connection ${connection.id} (${plugin.sourceType}): the read left off in ${last.phase} at ` +
            `${last.done ?? "an uncounted number of"} of ${last.of ?? "an unknown corpus"}, after ` +
            `${last.requests} provider response(s), with ${journal.skipped.length} object(s) skipped`,
        );
      }
      // Awaited by nobody — a read that has finished must not wait on Redis to say so.
      journal.progress.clear();
    }
  }

  /**
   * **An addressed read** — `prepare: 'byObject'`. What a Buffer miss escalates to
   * instead of re-crawling a whole mailbox for one file.
   *
   * Coverage is `addressed-object`: update requested rows, with only the narrow exact-parent-gone
   * retirement exception. Fetching three objects says nothing about the other 1 797.
   *
   * This is where **bounded concurrency with per-item error isolation** actually earns its keep: the
   * items are discrete, so one `forbidden` costs that object and not the batch.
   *
   * ## ⚠ It reacts to the whole vocabulary, exactly as `read` does
   *
   * It did not, and the omission was tolerable only while renewal was an unimplemented stub: every
   * non-skipping outcome was folded into one failure string, so `credentialStale` never reached
   * `CredentialRenewal` and `needsReconnect` never moved the Connection. *"the one that finally makes an `oauth2-refresh` Source
   * outlive its first expiry"*. and it made it real on `read()` **only**. The concrete cost: a
   * Drive Connection idle past its access-token expiry, a Device reporting a Buffer miss,
   * `prepareUnit` → here → `401` → `credentialStale` → an instant failure, three BullMQ attempts,
   * and a Device re-reporting the same miss on every sync until some scheduled refresh happened to
   * renew. The reactions below are `read`'s, arm for arm.
   *
   * **Only the unfinished refs are re-attempted.** An object that landed keeps its stored file and an
   * object that was skipped keeps its skip; a retry re-fetches what has no answer yet, which is
   * what stops a renewal costing a second export of every object that already succeeded.
   */
  async readObjects(
    scope: VaultScope,
    connectionId: string,
    refs: readonly ObjectRef[],
    store: StoreFile,
    landSuspended?: (objects: readonly EnumeratedObject[]) => Promise<void>,
  ): Promise<SourceReadOutcome> {
    await this.#admit(scope, connectionId);
    const connection = await this.#requireActive(scope, connectionId);
    const plugin = this.#registry.require(connection.sourceType);
    if (!isAddressable(plugin)) {
      throw new ConnectionNotReadable(connectionId, `${connection.state} (the ${plugin.sourceType} Source declares prepare: wholeConnection)`);
    }
    let current: RenewedCredential = { credential: await this.#requireCredential(scope, connection) };
    const config = plugin.configSchema.parse(boundConfigOf(current.credential, connection.config)) as unknown;
    let brokenBy: unknown;
    let pending: readonly ObjectRef[] = refs;
    let attempt = 0;
    const objects: EnumeratedObject[] = [];
    const skipped: SkippedItem[] = [];
    const exactParentsGone: ObjectIdentity[] = [];

    const safelyStored: EnumeratedObject[] = [];
    try {
      for (;;) {
        attempt += 1;
        const pass = await this.#fetchObjects({
          scope,
          connection,
          plugin,
          config,
          credential: current.credential,
          refs: pending,
          // A throw escapes `#fetchObjects` (the store is outside its per-item isolation) and so
          // escapes this method before any outcome is recorded.
          store: failingAsOurs(store),
          stored: (objects) => {safelyStored.push(...objects);},
          renewed: (next: RenewedCredential): void => {
            current = next;
          },
          broken: (error: unknown): void => {
            brokenBy = error;
          },
        });
        objects.push(...pass.objects);
        skipped.push(...pass.skipped);
        exactParentsGone.push(...pass.exactParentsGone);

        // Ours, not the provider's, and never classified — the same rule `read` applies to
        // `EntityRejected`: a plugin's own classifier must not get to call its broken Normalizer
        // retryable.
        if (pass.rejected !== undefined) return this.#addressedFailure(connectionId, objects, skipped, pass.rejected, false, "internal");
        if (pass.failure === undefined) return this.#addressedSuccess(connectionId, objects, skipped, exactParentsGone);

        pending = pass.pending;
        const outcome = pass.failure;

        switch (outcome.kind) {
          case "throttled": {
            await this.#pauseThrottled(plugin, connection, pass.thrown, outcome.retryAfterMs);
            const decision = this.#retry.next(attempt, outcome.retryAfterMs);
            if (!decision.retry) return this.#addressedFailure(connectionId, objects, skipped, outcome.reason, false, outcome.kind);
            await this.#sleep(decision.delayMs);
            continue;
          }
          case "retry": {
            const decision = this.#retry.next(attempt, outcome.retryAfterMs);
            if (!decision.retry) return this.#addressedFailure(connectionId, objects, skipped, outcome.reason, false, outcome.kind);
            await this.#sleep(decision.delayMs);
            continue;
          }
          case "credentialStale": {
            // The same reaction as `read`'s, through the same helper, so the two paths cannot drift.
            const renewal = await this.#renew(scope, connection, plugin, current, brokenBy, outcome.reason);
            if ("broken" in renewal) return this.#addressedBroken(scope, connection, plugin, objects, skipped, renewal.broken);
            if ("failed" in renewal) return this.#addressedFailure(connectionId, objects, skipped, renewal.failed, false, "renewal");
            current = renewal.renewed;
            // Every renewal takes a rung, as in `read`.
            const decision = this.#retry.next(attempt, undefined);
            if (!decision.retry) return this.#addressedFailure(connectionId, objects, skipped, outcome.reason, false, outcome.kind);
            await this.#sleep(decision.delayMs);
            continue;
          }
          case "cursorInvalid":
            // An addressed read starts from no position, so there is nothing to discard and nothing
            // to re-invoke. A plugin that answers this to `fetchObject` has said something about a
            // cursor this call never had; it ends the read rather than looping.
            return this.#addressedFailure(connectionId, objects, skipped, outcome.reason, false, outcome.kind);
          case "needsReconnect":
            return this.#addressedBroken(scope, connection, plugin, objects, skipped, outcome.reason);
          case "fatal":
            return this.#addressedFailure(connectionId, objects, skipped, outcome.reason, false, outcome.kind);
          default:
            return this.#addressedFailure(
              connectionId,
              objects,
              skipped,
              `the ${plugin.sourceType} classifier answered with an outcome the runtime does not know`,
              false,
              "internal",
            );
        }
      }
    } catch (error) {
      if (isSourceWorkStopped(error) && safelyStored.length > 0) await landSuspended?.(safelyStored);
      throw error;
    }
  }

  /**
   * One attempt at a batch of addressed objects: what landed, what was skipped, what has no answer
   * yet, and the one outcome the caller must react to.
   *
   * **Which one, when several items failed differently**, is `ADDRESSED_OUTCOME_PRECEDENCE`: the
   * recoverable reactions come first, so a batch holding one `fatal` beside one `credentialStale`
   * renews rather than giving up on the credential because of the order the refs happened to be in.
   */
  async #fetchObjects(input: {
    readonly scope: VaultScope;
    readonly connection: ConnectionRow;
    readonly plugin: AddressableSourcePlugin;
    readonly config: unknown;
    readonly credential: SourceCredential;
    /** See `#session`: a renewal a vendored Source provoked mid-attempt, told to the caller. */
    readonly renewed?: (renewed: RenewedCredential) => void;
    /** See `#session`: such a renewal ending the Connection, told to the caller. */
    readonly broken?: (error: unknown) => void;
    readonly refs: readonly ObjectRef[];
    readonly store: StoreFile;
    readonly stored?: (objects: readonly EnumeratedObject[]) => void;
  }): Promise<{
    readonly objects: EnumeratedObject[];
    readonly skipped: SkippedItem[];
    readonly exactParentsGone: ObjectIdentity[];
    readonly pending: readonly ObjectRef[];
    readonly failure: SourceOutcome | undefined;
    /** The error behind `failure`, so a throttle can be placed on the host that refused it. */
    readonly thrown: unknown;
    /** An Exporter refusal, which is ours and is never classified. */
    readonly rejected: string | undefined;
  }> {
    const { connection, plugin, refs } = input;
    const controller = new AbortController();
    const session = this.#session({ ...input, mode: "full", cursor: undefined, signal: controller.signal });
    const context = this.#context(input.scope, connection, input.config, "full", undefined);

    const objects: EnumeratedObject[] = [];
    const skipped: SkippedItem[] = [];
    const exactParentsGone: ObjectIdentity[] = [];
    const pending: ObjectRef[] = [];
    let failure: SourceOutcome | undefined;
    let thrown: unknown;
    let rejected: string | undefined;

    try {
      // ⚠ **Each worker fetches, exports and stores in its own turn**, as
      // the census body pass does, so an Entity's bytes never outlive that turn. A store that failed
      // stops new refs, lets the ones in flight finish, and is rethrown after — never recorded as a
      // rejection or a per-item failure. An Exporter refusal is per ref, folded below in input order.
      let storeFailed: { readonly error: unknown } | undefined;
      type Fetched = { readonly stored: readonly EnumeratedObject[] } | { readonly rejected: string } | undefined;
      const settled = await mapWithBoundedConcurrency(
        refs,
        PROVIDER_CONCURRENCY,
        async (ref): Promise<Fetched> => {
          try { await this.#admit(input.scope, input.connection.id); }
          catch (error) {storeFailed ??= {error}; throw error;}
          const entity = await plugin.extractor.fetchObject(session, context, ref);
          if (entity === undefined) return undefined;
          let exported: readonly ExportedFile[];
          try {
            await this.#admit(input.scope, input.connection.id);
            exported = this.#exporter.export(entity, plugin.normalizer);
          } catch (error) {
            if (isSourceWorkStopped(error)) throw error;
            return { rejected: error instanceof Error ? error.message : String(error) };
          }
          // Outside the `try` above: a store failure is not an Exporter refusal and must not be named one.
          const stored: EnumeratedObject[] = [];
          try {
            for (const file of exported) {
              if (isSavedHtmlPath(file.object.path)) continue;
              await input.store(file);
              stored.push(file.object);
            }
          } catch (error) {
            storeFailed ??= { error };
            throw error;
          }
          input.stored?.(stored);
          return { stored };
        },
        () => storeFailed !== undefined,
      );
      if (storeFailed !== undefined) throw storeFailed.error;

      for (const result of settled) {
        if (result.error === undefined && result.value !== undefined) {
          if ("rejected" in result.value) rejected ??= result.value.rejected;
          else objects.push(...result.value.stored);
          continue;
        }
        // The same `objectFailure` the two enumerating passes use, so the unwrapping
        // and the *is this about the object* question are asked once for the whole runtime. It also
        // buys this path the `subject`: an addressed skip now names the file it stepped over the way
        // an enumeration's does.
        let cause = result.error;
        while (cause instanceof ObjectReadFailure) cause = cause.failure;
        if (cause instanceof ExactParentGone && cause.requested.sourceObjectId === result.item.sourceObjectId &&
            cause.requested.kind === result.item.kind && session.incompleteReasons.length === 0 && !session.signal.aborted) {
          await this.access?.assertVault(input.scope.vaultId);
          exactParentsGone.push({ sourceType: plugin.sourceType, ...result.item });
          continue;
        }
        const item = objectFailure(plugin.errorClassifier, result.error);
        // `unretrievable` among them, and here it costs nothing extra: an addressed read carries
        // `addressed-object` coverage, which may never delete, so there is no permit to protect —
        // and `PrepareService` answers `gone` from the Manifest row before a job for such an object
        // is ever enqueued, so this arm is the belt beside that brace.
        if (isSkipping(item.outcome)) {
          skipped.push({ outcome: item.outcome, ref: result.item, subject: item.subject });
          continue;
        }
        // ⚠ **`item.perObject` is deliberately *not* the gate here, and this is the one place the
        // three paths react differently on purpose**. §4.2 refuses a *second* retry ladder because the
        // alternative it replaced was N full crawls; an addressed read has no crawl to redo, so the
        // ladder below is one more call for one ref — and `readObjects` re-fetches only what has no
        // answer yet. Skipping instead would answer a Device's Buffer miss for a person who is
        // waiting with *try again in a pulse*, and would spend a whole refresh cycle on a `503` that
        // clears in a second. The isolation §4.2 actually demands is already here and is structural:
        // a per-item failure costs this ref its slot in `pending` and costs no other ref its file.
        pending.push(result.item);
        if (failure === undefined || outranks(item.outcome.kind, failure.kind)) {
          failure = item.outcome;
          thrown = item.thrown;
        }
      }
    } finally {
      controller.abort();
    }

    return { objects, skipped, exactParentsGone, pending, failure, thrown, rejected };
  }

  #addressedSuccess(connectionId: string, objects: EnumeratedObject[], skipped: SkippedItem[], exactParentsGone: readonly ObjectIdentity[]): SourceReadOutcome {
    return {
      enumeration: {
        connectionId,
        result: { outcome: "completed", coverage: "addressed-object", objects, ...(exactParentsGone.length ? { exactParentsGone } : {}) },
      },
      cursor: undefined,
      skipped,
      connectionBroken: false,
      // An addressed read fetches named objects and lists nothing, so it has no floor to report and
      // must not overwrite the one the last pass measured.
      watermark: undefined,
      // Nor does it look at the Connection as a whole, so it may not clear a notice either.
      notices: undefined,
      bodyFetchTruncated: false,
    };
  }

  #addressedFailure(
    connectionId: string,
    objects: EnumeratedObject[],
    skipped: SkippedItem[],
    reason: string,
    connectionBroken: boolean,
    kind: ReadFailureKind,
  ): SourceReadOutcome {
    return {
      enumeration: {
        connectionId,
        result: {
          outcome: "failed",
          coverage: "addressed-object",
          partialObjects: objects,
          reason,
          kind,
        },
      },
      cursor: undefined,
      skipped,
      connectionBroken,
      watermark: undefined,
      notices: undefined,
      bodyFetchTruncated: false,
    };
  }

  /** `#broken`'s addressed twin — the same single writer of `needs_reconnect`, the same rule. */
  async #addressedBroken(
    scope: VaultScope,
    connection: ConnectionRow,
    plugin: SourcePlugin,
    objects: EnumeratedObject[],
    skipped: SkippedItem[],
    reason: string,
  ): Promise<SourceReadOutcome> {
    await this.#connections.markNeedsReconnect(scope, connection.id, reason, plugin.experimental);
    return this.#addressedFailure(connection.id, objects, skipped, reason, true, "needsReconnect");
  }

  /**
   * One pass of the Extractor, with the per-item skip loop.
   *
   * The iteration is driven by hand rather than with `for await`, so that a throw from `next()` can
   * be classified and — for `itemGone` and `forbidden` — the iterator asked for the *next* value.
   * The runtime offers continuation; the Extractor decides whether it has any. A custom iterator
   * takes the offer by yielding again (Drive's `enumerate` wraps its generator in exactly such an
   * iterator, and says why); a bare generator cannot, because a generator that throws is finished.
   *
   * ⚠ **What it may never do is mistake the second case for a corpus.** See `EnumerationEnding`:
   * this method, and only this method, knows whether the iterator answered after it last threw, so
   * this is where the verdict is computed and it leaves on the value `#completed` takes.
   */
  async #enumerateOnce(input: {
    readonly scope: VaultScope;
    readonly connection: ConnectionRow;
    readonly plugin: EnumeratingSourcePlugin;
    readonly config: unknown;
    readonly credential: SourceCredential;
    /** See `#session`: a renewal a vendored Source provoked mid-attempt, told to the read. */
    readonly renewed?: (renewed: RenewedCredential) => void;
    /** See `#session`: such a renewal ending the Connection, told to the read. */
    readonly broken?: (error: unknown) => void;
    readonly mode: ReadMode;
    readonly cursor: string | undefined;
    readonly signal: AbortSignal;
    readonly journal: ReadJournal;
    readonly store: StoreFile;
    readonly portions: Portions;
    readonly observeFileExclusion?: ExtractorContext<unknown>["observeFileExclusion"];
  }): Promise<EnumerationPass> {
    if (input.plugin.enumeration.kind === "pushOnly" && isAddressable(input.plugin) && input.plugin.extractor.enumerateParents !== undefined) {
      return this.#pushParentsOnce(input);
    }
    const { plugin, connection, mode, cursor, signal, journal, store } = input;
    // A walk's portion clock starts with the read; a retry keeps it.
    input.portions.start();
    const session = this.#session({ ...input, connection, plugin, mode, cursor, signal, progress: journal.progress });
    const context = this.#context(input.scope, connection, input.config, mode, cursor, input.observeFileExclusion);
    const iterator = plugin.extractor.enumerate(session, context)[Symbol.asyncIterator]();
    const objects: EnumeratedObject[] = [];
    // The one phase a walking read has, named so its log line says something rather than `unknown`.
    journal.attempt.phase = "enumerate";
    // Tick point 1. The runtime's four internal phases collapse to two product words before they
    // leave, and enumerate is one of the three that are `listing`. **Remembered, not published** —
    // a Connection waiting its turn in the Vault's loop must not flash `listing / 0`.
    journal.progress.enterListing();
    // Whether the iterator has **answered** since the last time it threw. It starts `true` because
    // an enumeration that has not thrown has nothing to prove, and it is the only evidence that a
    // `{done: true}` means the end of the corpus rather than a dead generator [`EnumerationEnding`].
    let answeredSinceThrowing = true;

    try {
      for (;;) {
        let step: IteratorResult<Entity<unknown>>;
        try {
          await this.#admit(input.scope, input.connection.id);
          step = await iterator.next();
        } catch (error) {
          // ⚠⚠ **Per-object isolation**. An Extractor
          // that wrapped the failure has said *this was about the object I was fetching*; the
          // runtime unwraps it, classifies the real error with the plugin's own classifier, and
          // decides — here, and not in the plugin — what that costs. `objectFailure` is that
          // decision, and it is shared with the two `fetchObject` paths so the three cannot drift.
          //
          // The read-wide outcomes are not the Extractor's to isolate: an expired token is why every
          // object is failing, and skipping five thousand of them one at a time is the expensive way
          // to discover a renewal was owed. The same for a throttle, a broken Connection and a
          // cursor that is no longer a position — and for `fatal`, because *we do not understand
          // this* must stay loud or a project-wide refusal is filed as five thousand file problems.
          const failure = objectFailure(plugin.errorClassifier, error);
          if (!failure.perObject) throw failure.thrown;

          // The skip is journalled with no `ref` because a walk is handed a throw and not an
          // identity; `subject` is the only name it can offer, and it is `undefined` unless the
          // Extractor wrapped.
          journal.skipped.push({ outcome: failure.outcome, ref: undefined, subject: failure.subject });
          answeredSinceThrowing = false;
          continue;
        }
        if (step.done === true) break;
        answeredSinceThrowing = true;
        // An Exporter refusal is *ours*; it is thrown past the classifier deliberately. Each file is
        // stored before the Extractor is asked for the next Entity, so a walk holds one Entity's bytes
        // at a time.
        const exportedFrom = objects.length;
        await this.#admit(input.scope, input.connection.id);
        for (const file of this.#exporter.export(step.value, plugin.normalizer)) {
          if (isSavedHtmlPath(file.object.path)) continue;
          await store(file);
          objects.push(file.object);
        }
        await input.portions.stored(objects.slice(exportedFrom));
        // ⚠ **The read's progress ticks here, per *object* and after the export**.
        // Per object rather than per file, because one Entity is one thing the Extractor got
        // through and a Normalizer emitting three files is not three units of progress; and *after*
        // the export, because an Entity the Exporter refused is work this read did not do. This
        // number leaves on the journal because `objects` does not leave at all when this method
        // throws, which is the whole reason the retry ladder could not see progress.
        journal.exported += 1;
        // Tick point 2, on the same line and for the same unit: one Entity is one thing this read
        // got through. A walk has no denominator and never will — what it did not yield is
        // *unknown*, which is `of: null` and an indeterminate indicator, not a missing number.
        journal.progress.tick(journal.exported);
      }
    } finally {
      // In a `finally`, so that a pass which said "I did not see everything" and *then* threw still
      // carries the fact out.
      this.#drainIncompleteness(connection, plugin, session, journal);
    }

    const recorded = session.recordedCursor;
    return {
      objects,
      instructionCatalog: session.observedInstructionCatalog,
      cursor: this.#persistable(connection, plugin, recorded.recorded ? recorded.cursor : undefined),
      // A walk of Entities produces no census and cannot: what it did not yield is *unknown*, which
      // is precisely the sentence `EnumerationCoverage` already carries for it. The field is not a
      // second way to say the same thing — it is the *other* way to earn the permit, and only a
      // Source that declared one has it.
      census: undefined,
      bodyFetchTruncated: false,
      // ⚠ `signal.aborted` is the second way a pass ends early, and it is here rather than in any
      // Extractor because **every** Extractor would otherwise have to remember it. An Extractor that
      // checks the signal and `return`s — which `SourceSession.signal` invites, and which Drive's
      // `#pages` and `#changes` do — ends its generator *gracefully*, and a cancelled read would
      // otherwise be indistinguishable from a complete one. Nothing passes a signal today, so this
      // is closing the door before the shutdown handler that opens it.
      ending: answeredSinceThrowing && !signal.aborted ? "complete" : "truncated",
    };
  }

  /**
   * ⚠⚠ **One census read: list the corpus, diff the versions, fetch what changed**.
   *
   * The shape, whole, because it is the wave's subject:
   *
   * 1. `extractor.census(session, context)`. **`undefined` is a decline** — *the provider says nothing
   *    has changed and I did not enumerate* — and it is a different sentence from an empty iterator,
   *    which says *I walked the corpus and it is empty*. The second **is** a complete census, so it
   *    would earn the deletion permit over nothing and empty the Connection; that is why the port
   *    gives the two answers two types rather than one type and a convention.
   * 2. Drain the iterator. It is **not** a `Resumable` and must not become one:
   *    a census makes no per-object call, so a page failure is read-wide by construction and *presence
   *    is completeness*. A throw therefore leaves this method without setting `census`, which is the
   *    whole of rule 1 in §3c — **an iterator that throws yields no census at all**.
   * 3. Diff each entry's `version` against `manifest_files.source_version` and fetch every address
   *    that is **new or changed**, at `PROVIDER_CONCURRENCY`, bounded by
   *    `BODY_FETCH_BUDGET_MS` and `BODY_FETCH_BUDGET_BYTES`.
   *
   * ## What is *not* here, and each absence is the decision
   *
   * - **No per-object skip in the walk.** A census makes no per-object call, so there is no object to
   *   be `itemGone` and no `unretrievable` to earn; its only failures are listing failures and every
   *   listing failure is the Connection's. The per-item isolation below belongs
   *   to the **body** pass, which is an addressed read wearing a census's clothes.
   * - **No short return on abort.** A census that returned short would be indistinguishable from one
   *   that finished — Drive's `#pages` may `return` on `signal.aborted` because `EnumerationEnding`
   *   catches it, and a census's truncation is caught by *absence* instead. The Extractor is asked to
   *   throw [§3c rule 2]; this method checks the signal anyway, because *every* Extractor would
   *   otherwise have to remember, and that is the same argument `#enumerateOnce` already makes.
   * - **No coverage upgrade.** See `#coverage`: a census read is never `full-connection`, and the
   *   permit is the census's presence and nothing else.
   */
  async #consumeParent(input: {
    scope: VaultScope; connection: ConnectionRow; plugin: SourcePlugin; session: RuntimeSourceSession;
    context: ExtractorContext<unknown>; parent: ObjectRef; results: () => AsyncIterable<ParentResult<unknown>>;
    received?: ReceivedProof; landingGuard?: LandingGuard; store: StoreFile; portions: Portions; journal: ReadJournal;
    memberships: FileMembership[]; expectations: Map<string, FileExpectation>;
    stopped: () => boolean; truncated: () => void; exportedBytes: (bytes: number) => void;
  }): Promise<{ stored: EnumeratedObject[]; aliases: GuardedFileAlias[]; completion?: ParentCompletion;
    pendingParent?: ParentCompletion;
    failure?: ObjectFailure; endedNaturally: boolean; discoveryUnknown: boolean }> {
    const { plugin, session, context, store, journal, portions, memberships, expectations } = input;
    const parent = { ...input.parent, sourceType: plugin.sourceType };
    input.landingGuard?.parentRenders?.set(objectIdentityKey(parent), undefined);
    input.landingGuard?.landedParents?.delete(objectIdentityKey(parent));
    const stored: EnumeratedObject[] = [];
    const aliases: GuardedFileAlias[] = [];
    const childRefs = new Map<string, ObjectIdentity>();
    let expectedParent: FileExpectation | undefined;
    let discoveryUnknown = false;
    let completion: ParentCompletion | undefined;
    let endedNaturally = false;
    let failure: ObjectFailure | undefined;
    let iterator: AsyncIterator<ParentResult<unknown>> | undefined;
    let atomicCompletion: Extract<ParentResult<unknown>, { kind: "complete" }> | undefined;
    let finishingAtomicDocument = false;
    try {
      try { iterator = input.results()[Symbol.asyncIterator](); }
      catch (error) { failure = objectFailure(plugin.errorClassifier, error); }
      while (iterator && !failure) {
        // An atomic document's remaining work is its local proof and natural termination. Do not
        // strand that document at NULL just because its already rendered bytes reached the bound.
        if (input.stopped() && !atomicCompletion && !finishingAtomicDocument) { input.truncated(); break; }
        let next: IteratorResult<ParentResult<unknown>>;
        try {
          if (atomicCompletion) { next = { done: false, value: atomicCompletion }; atomicCompletion = undefined; }
          else { await session.admitWork(); next = await iterator.next(); }
        }
        catch (error) { failure = objectFailure(plugin.errorClassifier, error); break; }
        if (next.done) { endedNaturally = true; break; }
        let event = next.value;
        if (completion !== undefined) throw new EntityRejected(plugin.sourceType, "parent stream emitted another result after Complete");
        if (event.kind === "complete" && event.entity) {
          if (!event.checkpoint || event.settlement === null || input.received) throw new EntityRejected(plugin.sourceType, "atomic document requires an independent census checkpoint");
          atomicCompletion = { ...event, entity: undefined };
          finishingAtomicDocument = true;
          event = { kind: "entity", entity: event.entity, version: null };
        }
        if (event.kind === "failure") {
          const caught = objectFailure(plugin.errorClassifier, new ObjectReadFailure(event.error, event.subject ?? event.ref.sourceObjectId));
          if (!caught.perObject) { failure = caught; break; }
          journal.skipped.push({ outcome: caught.outcome, ref: event.ref, subject: caught.subject });
          if (!isSkipping(caught.outcome)) input.truncated();
        } else if (event.kind === "awaiting") {
          discoveryUnknown ||= event.discoveryUnknown;
          input.truncated();
        } else if (event.kind === "entity") {
          const exportedFrom = stored.length;
          await session.admitWork();
          for (const file of this.#exporter.export(event.entity, plugin.normalizer)) {
            if (isSavedHtmlPath(file.object.path)) continue;
            if (file.object.sourceType !== plugin.sourceType) throw new EntityRejected(plugin.sourceType, "parent result belongs to another Source");
            const stamped = stampVersion(file, objectIdentityKey(file.object) === objectIdentityKey(parent) ? null : event.version);
            await store(stamped);
            stored.push(stamped.object);
            const previous = stamped.object.unretrievable === undefined ? undefined : (await context.storedFiles?.([stamped.object]))?.[0];
            const expected: FileExpectation = { sourceType: stamped.object.sourceType, sourceObjectId: stamped.object.sourceObjectId,
              kind: stamped.object.kind, path: stamped.object.path, contentHash: stamped.object.contentHash ?? previous?.contentHash ?? null,
              sourceVersion: stamped.object.version ?? null, unretrievableCode: stamped.object.unretrievable?.code ?? null };
            expectations.set(objectIdentityKey(expected), expected);
            if (objectIdentityKey(expected) === objectIdentityKey(parent)) {
              expectedParent = expected;
              input.landingGuard?.parentRenders?.set(objectIdentityKey(parent), expected);
              input.landingGuard?.landedParents?.delete(objectIdentityKey(parent));
            }
            input.exportedBytes(file.content?.byteLength ?? 0);
          }
          const rendered = stored.slice(exportedFrom);
          const edges = input.received ? [] : rendered.filter((object) => objectIdentityKey(object) !== objectIdentityKey(parent)).map((child) => ({ parent, child }));
          for (const edge of edges) {
            if (!childRefs.has(objectIdentityKey(edge.child))) { memberships.push(edge); childRefs.set(objectIdentityKey(edge.child), edge.child); }
          }
          await portions.stored(rendered, edges, input.received ? [parent] : []);
          // A received day must be durable before child work can fail or consume the remaining bound.
          if (input.received && expectedParent && !(await portions.land())) throw new ConnectionNoLongerLive(input.connection.id);
          journal.exported += 1;
        } else if (event.kind === "membership") {
          if (event.parent.sourceObjectId !== parent.sourceObjectId || event.parent.kind !== parent.kind) throw new EntityRejected(plugin.sourceType, "membership must belong to the current parent");
          const edge = { parent, child: { ...event.child, sourceType: plugin.sourceType } };
          if (!childRefs.has(objectIdentityKey(edge.child))) {
            memberships.push(edge);
            childRefs.set(objectIdentityKey(edge.child), edge.child);
            await portions.stored([], [edge]);
          }
        } else if (event.kind === "alias") {
          if (!input.received || event.alias.snapshot.expected.length > 1024 || !event.alias.target.version) throw new EntityRejected(plugin.sourceType, "alias requires a bounded received snapshot and canonical version");
          const alias = { ...event.alias, sourceType: plugin.sourceType, received: input.received,
            path: this.#exporter.placement(plugin.sourceType, event.alias.target.sourceObjectId, event.alias.target.segments) };
          if (isSavedHtmlPath(alias.path)) throw new EntityRejected(plugin.sourceType, "HTML alias paths are excluded");
          const donor = alias.snapshot.expected.find((fact) => fact.sourceType === plugin.sourceType && fact.sourceObjectId === alias.donor.sourceObjectId && fact.kind === alias.donor.kind);
          if (!donor || donor.contentHash === null || donor.sourceVersion === null || donor.unretrievableCode !== null || alias.target.kind !== donor.kind) throw new EntityRejected(plugin.sourceType, "alias requires a current compatible donor");
          if (aliases.length >= 1024) throw new EntityRejected(plugin.sourceType, "too many aliases in one parent");
          aliases.push(alias);
          const edge = { parent, child: { sourceType: plugin.sourceType, sourceObjectId: alias.target.sourceObjectId, kind: alias.target.kind } };
          if (!childRefs.has(objectIdentityKey(edge.child))) { childRefs.set(objectIdentityKey(edge.child), edge.child); memberships.push(edge); }
          const expected = { ...donor, sourceObjectId: alias.target.sourceObjectId, kind: alias.target.kind, path: alias.path, sourceVersion: alias.target.version };
          expectations.set(objectIdentityKey(expected), expected);
        } else if (event.kind === "complete") {
          if (event.checkpoint && input.received) throw new EntityRejected(plugin.sourceType, "received streams cannot checkpoint census settlements");
          if (event.parent.sourceObjectId !== parent.sourceObjectId || event.parent.kind !== parent.kind) throw new EntityRejected(plugin.sourceType, "completion must belong to the current parent");
          if (event.settlement !== null && expectedParent === undefined) throw new EntityRejected(plugin.sourceType, "parent settlement requires a current-stream parent render");
          const reused = [...childRefs.values()].filter((child) => !expectations.has(objectIdentityKey(child)));
          for (let from = 0; from < reused.length; from += 128) {
            for (const fact of await context.storedFiles?.(reused.slice(from, from + 128)) ?? []) {
              const expected = { sourceType: plugin.sourceType, sourceObjectId: fact.sourceObjectId, kind: fact.kind,
                path: fact.path, sourceVersion: fact.sourceVersion, contentHash: fact.contentHash, unretrievableCode: fact.unretrievableCode };
              expectations.set(objectIdentityKey(expected), expected);
            }
          }
          const children = [...childRefs.values()].map((child) => expectations.get(objectIdentityKey(child)));
          if (event.retirements && (!input.received || event.retirements.length > 1024)) throw new EntityRejected(plugin.sourceType, "retirement requires a bounded received snapshot");
          const guards = input.received ? { received: input.received, expectedPendingParent: expectedParent, retirements: event.retirements } : {};
          if (event.settlement === null || discoveryUnknown || children.some((child) => child?.sourceVersion == null)) {
            completion = { parent, children: [...childRefs.values()], settlement: null, ...guards };
            input.truncated();
          } else {
            completion = { parent, children: children as FileExpectation[], settlement: { version: event.settlement.version, expectedParent: expectedParent! }, ...guards, ...(event.checkpoint ? { checkpoint: true as const } : {}) };
          }
        }
      }
    } finally { await iterator?.return?.(); }
    if (completion && (!endedNaturally || discoveryUnknown)) completion = { ...completion, settlement: null };
    if (completion && endedNaturally && !discoveryUnknown && !failure) await portions.completed(completion);
    const pendingParent: ParentCompletion | undefined = input.received && expectedParent ? { parent, children: [...childRefs.values()],
      settlement: null, received: input.received, expectedPendingParent: expectedParent } : undefined;
    return { stored, aliases, completion, pendingParent, failure, endedNaturally, discoveryUnknown };
  }

  async #pushParentsOnce(input: {
    readonly scope: VaultScope;
    readonly connection: ConnectionRow;
    readonly plugin: EnumeratingSourcePlugin;
    readonly config: unknown;
    readonly credential: SourceCredential;
    /** See `#session`: a renewal a vendored Source provoked mid-attempt, told to the read. */
    readonly renewed?: (renewed: RenewedCredential) => void;
    /** See `#session`: such a renewal ending the Connection, told to the read. */
    readonly broken?: (error: unknown) => void;
    readonly mode: ReadMode;
    readonly cursor: string | undefined;
    readonly signal: AbortSignal;
    readonly journal: ReadJournal;
    readonly store: StoreFile;
    readonly portions: Portions;
    readonly observeFileExclusion?: ExtractorContext<unknown>["observeFileExclusion"];
  }): Promise<EnumerationPass> {
    const { plugin, connection, mode, cursor, signal, journal, store } = input;
    if (!isAddressable(plugin) || plugin.extractor.enumerateParents === undefined) throw new EntityRejected(plugin.sourceType, "push parent producer is absent");
    const session = this.#session(input);
    const context = this.#context(input.scope, connection, input.config, mode, cursor, input.observeFileExclusion);
    const iterator = plugin.extractor.enumerateParents(session, context)[Symbol.asyncIterator]();
    const objects: EnumeratedObject[] = [];
    const memberships: FileMembership[] = [];
    const parentCompletions: ParentCompletion[] = [];
    const aliases: GuardedFileAlias[] = [];
    const silentVersions: ObjectIdentity[] = [];
    const expectations = new Map<string, FileExpectation>();
    const deadline = Date.now() + BODY_FETCH_BUDGET_MS;
    let storedBytes = 0;
    let ending: EnumerationEnding = "truncated";
    let bodyFetchTruncated = false;
    let checkpoint: { cursor: string; through: number } | undefined;
    const sameDay = (left: ReceivedProof["day"], right: ReceivedProof["day"]): boolean =>
      left.fileKey === right.fileKey && left.topicId === right.topicId && left.day === right.day;
    const hasPendingRender = (day: ReceivedProof["day"]): boolean => parentCompletions.some((completion) =>
      completion.received !== undefined && completion.expectedPendingParent?.sourceVersion === null && sameDay(completion.received.day, day));
    journal.attempt.phase = "enumerate";
    journal.progress.enterListing();
    input.portions.start();
    try {
      for (;;) {
        if (signal.aborted || Date.now() >= deadline || storedBytes >= this.#bodyFetchBudgetBytes) break;
        await session.admitWork();
        const next = await iterator.next();
        if (next.done) { ending = "complete"; break; }
        const entry = next.value;
        silentVersions.push({ ...entry.parent, sourceType: plugin.sourceType });
        const consumed = await this.#consumeParent({ scope: input.scope, connection, plugin, session, context,
          parent: entry.parent, received: entry.received, results: () => entry.results, store, portions: input.portions,
          journal, memberships, expectations,
          stopped: () => signal.aborted || Date.now() >= deadline || storedBytes >= this.#bodyFetchBudgetBytes,
          truncated: () => { bodyFetchTruncated = true; }, exportedBytes: (bytes) => { storedBytes += bytes; },
        });
        objects.push(...consumed.stored);
        aliases.push(...consumed.aliases);
        // A checkpoint may cover durable text while unfinished child work remains NULL-parent debt.
        const completion = consumed.completion ?? (entry.checkpoint && !consumed.endedNaturally ? consumed.pendingParent : undefined);
        if (completion) parentCompletions.push(completion);
        if (consumed.failure) {
          if (!consumed.failure.perObject) throw consumed.failure.thrown;
          journal.skipped.push({ outcome: consumed.failure.outcome, ref: entry.parent, subject: consumed.failure.subject });
        }
        const candidate = entry.checkpoint;
        if (candidate && completion?.expectedPendingParent?.sourceVersion === null) {
          const key = candidate.through;
          if (key === null) {
            if (session.receivedChanges.length === 0) checkpoint = { cursor: candidate.cursor, through: -1 };
          } else {
            const through = session.receivedChanges.findIndex((day) => sameDay(day, key) && day.firstChange === key.firstChange);
            if (through >= Math.max(0, checkpoint?.through ?? 0) && session.receivedChanges.slice(0, through + 1).every(hasPendingRender)) {
              checkpoint = { cursor: candidate.cursor, through };
            }
          }
        }
        if (!consumed.endedNaturally || !completion) break;
        journal.progress.tick(journal.exported);
      }
    } finally {
      await iterator.return?.();
      this.#drainIncompleteness(connection, plugin, session, journal);
    }
    const recorded = session.recordedCursor;
    const allChangedDurable = ending === "complete" && session.changedDays.every(hasPendingRender);
    const prefixDurable = checkpoint !== undefined && session.receivedChanges.slice(0, checkpoint.through + 1).every(hasPendingRender);
    const durableReceivedProgress = !signal.aborted && journal.incomplete.length === 0 && !session.receivedChangesOverflow && (allChangedDurable || prefixDurable);
    return { objects, memberships, parentCompletions, aliases, silentVersions,
      durableReceivedProgress,
      cursor: durableReceivedProgress ? this.#persistable(connection, plugin, allChangedDurable && recorded.recorded ? recorded.cursor : checkpoint?.cursor) : undefined,
      ending, bodyFetchTruncated, census: undefined, instructionCatalog: session.observedInstructionCatalog };
  }

  async #censusOnce(input: {
    readonly scope: VaultScope;
    readonly connection: ConnectionRow;
    readonly plugin: CensusSourcePlugin;
    readonly config: unknown;
    readonly credential: SourceCredential;
    /** See `#session`: a renewal a vendored Source provoked mid-attempt, told to the read. */
    readonly renewed?: (renewed: RenewedCredential) => void;
    /** See `#session`: such a renewal ending the Connection, told to the read. */
    readonly broken?: (error: unknown) => void;
    readonly mode: ReadMode;
    readonly cursor: string | undefined;
    readonly signal: AbortSignal;
    readonly journal: ReadJournal;
    readonly store: StoreFile;
    readonly portions: Portions;
    readonly excludedFiles?: ReadonlySet<string>;
    readonly observeFileExclusion?: ExtractorContext<unknown>["observeFileExclusion"];
    readonly boundedPolicy?: SourceReadRequest["boundedPolicy"];
    readonly archiveSlice?: ArchiveSlice;
    readonly landingGuard?: LandingGuard;
    readonly prepareLandingGuard?: () => Promise<LandingGuard>;
  }): Promise<EnumerationPass> {
    const { scope, plugin, connection, mode, cursor, signal, journal, store } = input;
    let landingGuard = input.landingGuard;
    const session = this.#session({ ...input, connection, plugin, mode, cursor, signal, progress: journal.progress });
    const scopes: BoundedCensusScope[] = [];
    let catalog: readonly string[] | undefined;
    const bounded = plugin.enumeration.bounded;
    const context = {
      ...this.#context(input.scope, connection, input.config, mode, cursor, input.observeFileExclusion),
      archiveSlice: input.archiveSlice,
      nowMs: input.boundedPolicy?.nowMs,
      ...(bounded === undefined ? {} : { boundedCensus: {
        archiveFloor: input.boundedPolicy!.archiveFloor,
        observeScope: (scope: BoundedCensusScope): void => { scopes.push(scope); },
        observeCatalog: (included: readonly string[]): void => { catalog = included; },
      } }),
    };
    // What this pass has landed is `journal.exported` minus this — the same number `read` snapshots
    // under the same name — and it is the one fact that decides whether a read-wide failure below is
    // a portion boundary or a restart.
    const exportedBeforeAttempt = journal.exported;

    let walked: CensusEntry[] | undefined;
    let walkMs = 0;
    journal.attempt.phase = "census";
    // Tick point 3. Census is `listing` too, and remembering rather than publishing is what makes a
    // **declined** read honest: a quiescence token that has not moved costs one call and zero
    // writes, and a progress line over that would be a claim of work where there was none.
    journal.progress.enterListing();
    // One query per attempt, run by whichever asks first: the census,
    // which may read its own facts back out of a stored version (Drive's tab list), or the diff
    // below. A census that declines without asking costs no read at all.
    let stored: Promise<readonly CensusRecord[]> | undefined;
    const storedVersions = (): Promise<readonly CensusRecord[]> =>
      (stored ??= this.#storedVersions(scope, connection, plugin.sourceType));
    const walkStartedAt = Date.now();
    try {
      await this.#admit(scope, connection.id);
      const walk = await plugin.extractor.census(session, { ...context, storedVersions });
      // The decline, and the only thing that distinguishes it from a walk of nothing. Note what is
      // *not* done here: no early return that skips the drain below, because a plugin that declined
      // and also said `markIncomplete` has said two things and the second one still has to be heard.
      if (walk !== undefined) {
        const entries: CensusEntry[] = [];
        // `for await` and not a hand-driven `next()`: there is no continuation to offer. The runtime
        // drives `enumerate` by hand precisely so it can ask again after a per-object throw, and a
        // census has no per-object anything — so a throw here propagates, `census` stays unset, and
        // the read is judged on the absence.
        for await (const entry of walk) {
          await this.#admit(scope, connection.id);
          entries.push(entry);
          // Tick point 4. ⚠ This is the tick that does **not** fire for a plugin whose census sorts
          // across the whole Connection before it yields anything — which is exactly what a Slack
          // census does. That silence is why the transport bumps the record on every provider
          // response it completes [`ReadProgressReporter.request`]; this line is still right for
          // every plugin that yields as it walks, and the two together are what make the listing
          // phase honest for both shapes.
          journal.progress.tick(entries.length);
        }
        walked = entries;
        walkMs = Date.now() - walkStartedAt;
      }
    } finally {
      this.#drainIncompleteness(connection, plugin, session, journal);
    }

    const recorded = session.recordedCursor;
    // Recorded here and gated in **one** place, `#advanceableCursor`: a plugin that captured its
    // quiescence token before the walk  has done nothing wrong, and whether the token
    // may become durable is a fact about the whole pass rather than about the moment it was captured.
    const captured = this.#persistable(connection, plugin, recorded.recorded ? recorded.cursor : undefined);
    const declined: EnumerationPass = {
      instructionCatalog: session.observedInstructionCatalog,
      objects: [],
      cursor: captured,
      ending: "complete",
      census: undefined,
      bodyFetchTruncated: false,
    };

    // **A declined read does nothing at all**, and every downstream consequence follows from the two
    // absences: no objects, no files, no census ⇒ `#coverage` answers `incremental`, `#refusal`
    // answers `read-was-not-a-full-enumeration`, nothing is deleted, nothing is bumped, and the
    // cursor gate below drops the write so the column keeps the value it already had. One call, one
    // unit, zero writes — which is exactly what the quiescence token is sold on.
    if (walked === undefined) return declined;

    // An aborted read stops here rather than spending a provider call per changed object on a read
    // whose result is already `truncated`. The walk may well have returned cleanly — a generator
    // that checks the signal and returns is the shape `SourceSession.signal` invites — and that is
    // exactly why the check is the runtime's.
    if (signal.aborted) return { ...declined, ending: "truncated" };

    // Quiet parent censuses keep the lazy facts contract; named work is guarded before its body read.
    landingGuard ??= await input.prepareLandingGuard?.();

    // ⚠ **The census is constructed here and nowhere else, and only from a walk that ended on its
    // own terms**. `journal.incomplete` is read as well as the
    // signal, because `markIncomplete` means *the listing did not see everything it asked for* — a
    // complete iterator over an admitted prefix of the corpus is the one shape whose failure
    // direction is *deletes wrongly*. It is read off the journal rather than off the session, so a
    // *previous* attempt of this read that said so keeps this one honest too, which is the same
    // conservative direction `#coverage` already takes.
    const census: readonly CensusRecord[] | undefined =
      journal.incomplete.length > 0 || bounded !== undefined
        ? undefined
        : walked.map((entry) => ({ ...entry, sourceType: plugin.sourceType }));

    let boundedCensus: EnumerationPass["boundedCensus"];
    if (bounded !== undefined && journal.incomplete.length === 0) {
      const validDay = (day: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(`${day}T00:00:00.000Z`)) && new Date(`${day}T00:00:00.000Z`).toISOString().slice(0, 10) === day;
      const observed = new Set(walked.map((entry) => objectIdentityKey({ ...entry, sourceType: plugin.sourceType })));
      const valid = validDay(input.boundedPolicy!.archiveFloor) && scopes.every((scope) => scope.containerId.length > 0 && validDay(scope.fromDay) && validDay(scope.throughDay) && scope.fromDay <= scope.throughDay && scope.parents.every((parent) => {
        const decoded = bounded.decodeParent(parent);
        return decoded !== undefined && decoded.containerId === scope.containerId && decoded.day >= scope.fromDay && decoded.day <= scope.throughDay && observed.has(objectIdentityKey({ ...parent, sourceType: plugin.sourceType }));
      }));
      const exact = scopes.every((scope) => {
        const named = new Set(scope.parents.map((parent) => objectIdentityKey({ ...parent, sourceType: plugin.sourceType })));
        const matching = walked.filter((parent) => {
          const decoded = bounded.decodeParent(parent);
          return decoded !== undefined && decoded.containerId === scope.containerId && decoded.day >= scope.fromDay && decoded.day <= scope.throughDay;
        });
        return named.size === scope.parents.length && named.size === matching.length && matching.every((parent) => named.has(objectIdentityKey({ ...parent, sourceType: plugin.sourceType })));
      });
      if (!valid || !exact || catalog?.some((container) => typeof container !== "string" || container.length === 0)) throw new Error("bounded census supplied malformed scope evidence");
      const retiredParents: FileExpectation[] = [];
      for (const row of landingGuard?.identities ?? []) {
        const decoded = landingGuard?.decodeParent?.(row);
        if (decoded === undefined) continue;
        const missing = scopes.some((scope) => decoded.containerId === scope.containerId && decoded.day >= scope.fromDay && decoded.day <= scope.throughDay && !scope.parents.some((parent) => objectIdentityKey({ ...parent, sourceType: plugin.sourceType }) === objectIdentityKey(row)));
        const retired = decoded.day < input.boundedPolicy!.archiveFloor || (catalog !== undefined && !catalog.includes(decoded.containerId)) || missing;
        const expected = landingGuard?.rows.get(objectIdentityKey(row));
        if (retired && expected !== undefined) retiredParents.push({ ...row, ...expected });
      }
      // A successful authorized bounded read can expire the archive even when the scanned scope is empty.
      if (scopes.length > 0 || catalog !== undefined) boundedCensus = { retiredParents, scopes, catalog };
    }

    journal.attempt.phase = "diff";
    const storedByIdentity = new Map((await storedVersions()).map((row) => [objectIdentityKey(row), row.version]));
    // **New or changed, and nothing else.** A key the Manifest does not hold and a row whose
    // `source_version` is null both answer `undefined`, which compares unequal to every version a
    // plugin can name — so a first read fetches everything and a re-read after our own renderer
    // change (which nulls the column) does too. That asymmetry is the law: a version may over-report
    // change and must never under-report it [`CensusEntry`].
    const changed = walked.filter(
      (entry) => !input.excludedFiles?.has(objectIdentityKey({ ...entry, sourceType: plugin.sourceType })) &&
        storedByIdentity.get(objectIdentityKey({ sourceType: plugin.sourceType, sourceObjectId: entry.sourceObjectId, kind: entry.kind })) !==
        entry.version,
    );
    const unresolvedParents = new Set(plugin.extractor.fetchParent === undefined ? [] : changed.map((entry) => objectIdentityKey({ ...entry, sourceType: plugin.sourceType })));

    // One line per census, with the two sizes the repair needs and nothing per object: what the listing named is the cost of the walk, and what the diff kept is the cost of
    // the body pass that follows.
    this.#logger.log(
      `connection ${connection.id} (${plugin.sourceType}): census named ${walked.length} entries, ` +
        `${changed.length} changed after the diff, the walk took ${walkMs} ms`,
    );

    const objects: EnumeratedObject[] = [];
    const membershipByKey = new Map<string, FileMembership>();
    const addMembership = (edge: FileMembership) => membershipByKey.set(`${objectIdentityKey(edge.parent)}\n${objectIdentityKey(edge.child)}`, edge);
    const memberships = () => [...membershipByKey.values()];
    const parentCompletions: ParentCompletion[] = [];
    const expectations = new Map<string, FileExpectation>();
    let completedParents = 0;
    const deadline = Date.now() + BODY_FETCH_BUDGET_MS;
    // The bytes this pass has exported (and stored), which is what `BODY_FETCH_BUDGET_BYTES` bounds.
    // A file with no bytes (`unretrievable`) counts none.
    let storedBytes = 0;
    let bodyFetchTruncated = false;
    journal.attempt.phase = "body";
    journal.attempt.selected = changed.length;
    /**
     * Tick point 5, and the one moment a denominator exists.
     *
     * `of` is what the census **walked** — a number this runtime counted one line above, never a
     * provider's estimate — and `done` is what the version diff says is already held. That makes it
     * a **coverage** statement rather than a progress bar, which is the property that survives the
     * many reads of a first backfill: `changed` is diffed against durable `source_version` rows, so
     * read 20 says `101,080 of 104,220` and read 21 says a bigger number, where a per-pass
     * denominator would say `900 of 900` on the last read of a corpus of 104,220.
     *
     * ⚠ **It is allowed to fall.** A hundred conversations changing upstream drops it, and `walked`
     * itself shrinks when objects are deleted. Clamping to a high-water mark would hide a real
     * regression and would need durable state, which this contract spent its whole argument
     * refusing. It also over-reports by a hair in steady state — an object that genuinely changed
     * counts as *not yet held* for one pass — and that is honest too.
     */
    const heldBeforeBodyPass = walked.length - changed.length;
    journal.progress.enterFetching({ of: walked.length, done: heldBeforeBodyPass });
    // A census's portion clock starts here, not with the listing, which stores nothing.
    input.portions.start();

    // ⚠ **A sliding window, not batches**. Each of the four workers checks
    // the bounds, fetches, exports, stores and only then takes the next, so an Entity's bytes never
    // outlive its own worker's turn — at most four Entities (and the files each exports) in memory —
    // and one slow body holds one slot rather than three idle ones. The checks run before a worker
    // takes an Entity (the map's `stop`), so the first four always start and whatever is in flight
    // always finishes: the byte overshoot is at most the files of the three Entities still in flight
    // when the ceiling is reached (a Normalizer may emit several per Entity).
    //
    // A read-wide failure, or one of ours — an Exporter refusal or a store that failed — is recorded
    // and stops new items; the reaction to
    // the failures is decided once, below, over what finished — exactly as it was once per batch.
    let readWide = false;
    let oursFailed: { readonly error: unknown } | undefined;
    type Body =
      | { readonly stored: readonly EnumeratedObject[]; readonly failure?: ObjectFailure }
      | { readonly failure: ObjectFailure; readonly stored?: undefined };
    const settled = await mapWithBoundedConcurrency(
      changed,
      PROVIDER_CONCURRENCY,
      async (entry): Promise<Body> => {
        try { await this.#admit(scope, connection.id); }
        catch (error) {oursFailed ??= {error}; throw error;}
        if (plugin.extractor.fetchParent !== undefined) {
          const parentMemberships: FileMembership[] = [];
          let consumed;
          try {
            consumed = await this.#consumeParent({ scope, connection, plugin, session, context,
              parent: entry, results: () => plugin.extractor.fetchParent!(session, context, entry),
              store, landingGuard, portions: input.portions, journal, memberships: parentMemberships, expectations,
              stopped: () => readWide || oursFailed !== undefined || signal.aborted || Date.now() >= deadline || storedBytes >= this.#bodyFetchBudgetBytes,
              truncated: () => { bodyFetchTruncated = true; },
              exportedBytes: (bytes) => { storedBytes += bytes; },
            });
          } catch (error) { oursFailed ??= { error }; throw error; }
          for (const edge of parentMemberships) addMembership(edge);
          if (consumed.failure && !consumed.failure.perObject) readWide = true;
          if (consumed.completion) {
            parentCompletions.push(consumed.completion);
            if (consumed.endedNaturally && !consumed.discoveryUnknown) unresolvedParents.delete(objectIdentityKey({ ...entry, sourceType: plugin.sourceType }));
            if (consumed.endedNaturally && !consumed.discoveryUnknown && consumed.completion.settlement !== null) {
              completedParents += 1;
              journal.progress.tick(heldBeforeBodyPass + completedParents);
            }
          }
          return { stored: consumed.stored, ...(consumed.failure ? { failure: consumed.failure } : {}) };
        }
        let entity;
        try {
          await this.#admit(input.scope, input.connection.id);
          entity = await plugin.extractor.fetchObject(session, context, { sourceObjectId: entry.sourceObjectId, kind: entry.kind });
        } catch (error) {
          const failure = objectFailure(plugin.errorClassifier, error);
          if (!failure.perObject) readWide = true;
          return { failure };
        }
        if (entity === undefined) return { failure: objectFailure(plugin.errorClassifier, undefined) };
        // An Exporter refusal and a Buffer failure are *ours*, thrown past the classifier on purpose
        // exactly as in a walking pass; the map records the throw and the line after it rethrows. The
        // version is stamped on the way out — see `stampVersion`.
        const stored: EnumeratedObject[] = [];
        try {
          await this.#admit(input.scope, input.connection.id);
          for (const file of this.#exporter.export(entity, plugin.normalizer)) {
            if (isSavedHtmlPath(file.object.path)) continue;
            const stamped = stampVersion(file, entry.version);
            await store(stamped);
            stored.push(stamped.object);
            storedBytes += file.content?.byteLength ?? 0;
          }
          await input.portions.stored(stored);
        } catch (error) {
          oursFailed ??= { error };
          throw error;
        }
        journal.exported += 1;
        // Tick point 6. Counted against this **attempt**'s exports, because `heldBeforeBodyPass`
        // was computed from rows that are durable and this read's own exports are not yet: a retry
        // recomputes the same base from the same rows and lands the number back where it was
        // rather than at zero, which is why a reset in `fetching` is not a reset at all.
        journal.progress.tick(heldBeforeBodyPass + (journal.exported - exportedBeforeAttempt));
        return { stored };
      },
      () =>
        readWide ||
        oursFailed !== undefined ||
        signal.aborted ||
        Date.now() >= deadline ||
        storedBytes >= this.#bodyFetchBudgetBytes,
    );
    // Every body a worker took was *reached*, whatever the provider answered: the gap between reached
    // and exported is what the log line is for.
    journal.attempt.reached += settled.length;
    // Ours, and it fails the job whatever else happened: never a per-item
    // failure, never a portion boundary. The stores in flight when it happened were allowed to finish.
    if (oursFailed !== undefined) throw oursFailed.error;
    // Stopped by a bound (or by the failure handled below) with bodies left untaken.
    if (settled.length < changed.length) bodyFetchTruncated = true;

    let failure: SourceOutcome | undefined;
    let thrown: unknown;
    // In input order, so the objects, the skips and a precedence tie read as they did per batch.
    for (const result of settled) {
      // A throw the worker did not mean — none is expected — surfaces as itself, not as a TypeError below.
      if (result.error !== undefined) throw result.error;
      const body = result.value as Body;
      if (body.stored !== undefined) {
        objects.push(...body.stored);
      }
      if (body.failure === undefined) continue;
      const item = body.failure;
      const ref: ObjectRef = { sourceObjectId: result.item.sourceObjectId, kind: result.item.kind };
      // ⚠⚠ **`perObject`, and not `isSkipping`** — the same question `#enumerateOnce` and
      // `#fetchObjects` ask, through the same function. It read
      // `isSkipping` alone, and `retry` is not in that set: a `500` on one thread's body therefore
      // threw out of this method, restarted the census on `read`'s ladder, and — three attempts
      // later — failed the read of *every* object on the Connection. One permanently unwell
      // document, one dead Connection, for ever, which is the defect §4.2 exists to prevent
      // arriving through the census. §4.2's answer is the one taken here: skip the object, and the
      // next pulse is the retry  — cheap, because the version diff means everything that
      // already landed is unchanged and is not fetched again.
      //
      // A skipped body costs this object's **bytes** and nothing else, and — this is the part that
      // is only true under a census — it does not cost the deletion permit either: the census named
      // the object, so its row is kept whether or not its bytes arrived, and an object we could not
      // fetch is one not in the Manifest **yet** rather than one that is gone. The permit is about
      // *what exists*, which is the question the census already answered.
      if (item.perObject) {
        journal.skipped.push({ outcome: item.outcome, ref, subject: item.subject });
        // ⚠⚠ **And a skip the read means to *retry* costs the position**, or "the next pulse is the
        // retry" is a sentence with nothing behind it. A census Source's stored cursor is a quiescence token, so a next pulse that finds it
        // unchanged **declines to census** and never reaches this object again — the thread would
        // sit missing from the Vault, with `last_read_failed_at` null and the dashboard ranking the
        // Connection healthy, until something unrelated moved the provider's own token. Arriving by one bad `500`.
        //
        // Only for a `retry`, which is the one skip that means *ask again*. The three skipping
        // outcomes are **settled** answers about the object — it is gone, we may not read it, its
        // bytes will never fit — so re-listing the whole corpus every 45 s to re-ask a question the
        // provider has already answered would spend a census per pulse, for ever, and buy nothing.
        if (!isSkipping(item.outcome)) bodyFetchTruncated = true;
        continue;
      }
      // Read-wide: an expired token is why every body is failing. The precedence table is the same
      // one `#fetchObjects` uses and for the same reason — the arbitrary order in which bodies
      // finished must not decide whether the Connection gets its credential renewed.
      if (failure === undefined || outranks(item.outcome.kind, failure.kind)) {
        failure = item.outcome;
        thrown = item.thrown;
      }
    }
    this.#drainIncompleteness(connection, plugin, session, journal);
    if (journal.incomplete.length > 0) {
      for (let index = 0; index < parentCompletions.length; index += 1) {
        if (!parentCompletions[index]!.checkpoint) parentCompletions[index] = { ...parentCompletions[index]!, settlement: null };
      }
    }
    const finalCensus = unresolvedParents.size > 0 || journal.incomplete.length > 0 ? undefined : census;
    // An incomplete stream can stop before an endpoint exists. Its exact discovery set remains in
    // the completion, but partial additions hand reconciliation only scoped known endpoints.
    const knownEndpoints = new Set(objects.map(objectIdentityKey));
    const missing = new Map<string, ObjectRef>();
    for (const edge of memberships()) for (const endpoint of [edge.parent, edge.child]) {
      if (!knownEndpoints.has(objectIdentityKey(endpoint))) missing.set(objectIdentityKey(endpoint), endpoint);
    }
    const missingAddresses = [...missing.values()];
    for (let from = 0; from < missingAddresses.length; from += 128) {
      for (const fact of await context.storedFiles?.(missingAddresses.slice(from, from + 128)) ?? []) {
        knownEndpoints.add(objectIdentityKey({ ...fact, sourceType: plugin.sourceType }));
      }
    }
    // A missing parent is a publication dependency, not permission to detach its rendered child.
    const landedMemberships = memberships().filter((edge) => knownEndpoints.has(objectIdentityKey(edge.child)));
    if (unresolvedParents.size > 0) bodyFetchTruncated = true;
    if (failure !== undefined) {
      // ⚠⚠ **After progress, a failure the read would retry is a portion boundary**. The pass ends here with the bodies it has — the same
      // ending the deadline produces — and the boundary carries the outcome to `read`'s `catch`,
      // where its reaction is performed and the read completes. The census is whole, so the permit
      // is earned; `bodyFetchTruncated` withholds the token, so the next pulse censuses again and
      // the diff resumes at the first body that did not land.
      //
      // **Without progress it is thrown as before**, to the ladder: a read that landed nothing has
      // to fail, or a Connection whose quota is gone completes *successfully* every pulse, pays a
      // census each time, and ranks healthy on the dashboard for ever.
      if (isPortionBoundaryOutcome(failure) && journal.exported > exportedBeforeAttempt) {
        throw new PortionBoundary(
          { objects, cursor: captured, ending: "complete", census: finalCensus, bodyFetchTruncated: true, memberships: landedMemberships, parentCompletions, instructionCatalog: session.observedInstructionCatalog },
          failure,
          thrown,
        );
      }
      // Thrown rather than returned, so that `read`'s ladder classifies and reacts to it exactly
      // as it would for a walking Source. A retry re-invokes the census from the top, which is one
      // listing pass paid to make the body pass resumable — and the version diff is what makes
      // that second census cheap: everything already landed is unchanged and is not fetched again.
      throw thrown;
    }

    return { objects, cursor: captured, ending: "complete", census: finalCensus, boundedCensus: signal.aborted || unresolvedParents.size > 0 || journal.incomplete.length > 0 ? undefined : boundedCensus, bodyFetchTruncated, memberships: landedMemberships, parentCompletions, instructionCatalog: session.observedInstructionCatalog };
  }

  /**
   * **The versions the census diffs against, and the census is handed**, or none when this runtime has no database.
   *
   * The `@Optional()` `DatabaseService` is the runtime's one concession to its own unit tests, and
   * the degraded answer here is deliberately the *expensive* one rather than the *wrong* one: with no
   * stored versions every census entry compares unequal, so every object is fetched. Over-fetching is
   * quota; under-fetching is a corpus that silently stops updating.
   *
   * A database that is **unwell** is a different matter and is left to throw: the read then fails,
   * writes nothing, and the next pulse is the retry. Swallowing it would turn one bad query into a
   * full re-fetch of every object of every census Connection.
   */
  async #storedVersions(scope: VaultScope, connection: ConnectionRow, sourceType: string): Promise<readonly CensusRecord[]> {
    const database = this.#database;
    if (!database) {
      this.#logger.warn(
        `connection ${connection.id}: this runtime has no database, so the census has no stored versions to diff ` +
          "against and every object it named will be fetched",
      );
      return [];
    }
    return new ManifestFilesRepository(database.db).versionsByIdentity(scope, connection.id, sourceType);
  }

  /**
   * What an Extractor is told about the read it is inside — one construction site for all three
   * paths, so a field added to `ExtractorContext` cannot reach two of them and miss the third.
   */
  /** Called only by Refresh composition, after reconciliation has locked this attachment episode. */
  landingGuards(scope: VaultScope, connectionId: string, sourceType: string, tx: DbExecutor): ReadGuards {
    const plugin = this.#registry.require(sourceType);
    const verifier = plugin.extractor;
    const revisions = new Map<string, Promise<boolean>>();
    return {
      received: (proof) => {
        const key = JSON.stringify(proof);
        let result = revisions.get(key);
        if (!result) {
          result = this.#received === undefined ? Promise.resolve(false) : this.#received.daySnapshotRevision(scope, connectionId, proof.day, tx).then((revision) => revision !== null && revision === proof.snapshotRevision);
          revisions.set(key, result);
        }
        return result;
      },
      occurrence: (proof) => this.#received?.occurrenceMatches(scope, connectionId, proof, tx) ?? Promise.resolve(false),
      verifyFileSnapshot: (facts, proof, target) => {
        try { return verifier.verifyFileSnapshot?.(facts, proof, target) === true; } catch { return false; }
      },
      verifyOccurrenceFile: (file, occurrence) => {
        try { return verifier.verifyOccurrenceFile?.(file, occurrence) === true; } catch { return false; }
      },
    };
  }

  #context(
    scope: VaultScope,
    connection: ConnectionRow,
    config: unknown,
    mode: ReadMode,
    cursor: string | undefined,
    observeFileExclusion?: ExtractorContext<unknown>["observeFileExclusion"],
  ): ExtractorContext<unknown> {
    return {
      config,
      ...(observeFileExclusion === undefined ? {} : { observeFileExclusion }),
      instructionsCatalogMissing: connection.instructionCatalogRevision == null,
      connectionId: connection.id,
      cursor,
      // The folder half of this Connection's path segment, off the same row. `connections.path_name` is `null` for every Source whose paths do not
      // carry one, and the two that do already refuse a `null` or blank value where they build the
      // path.
      pathName: connection.pathName,
      mode,
      // The Connection's own answer to the tenth slot, off the row that is already in scope. Nothing else on this path can produce it: the Extractor is
      // handed a `SourceSession` and no Connection row, so a Source whose *path* needs the account —
      // Gmail's `gmail/<address>/…` — had no way to reach it before this field. The stored answer and
      // never a fresh one, so an addressed read builds the same path the enumeration that listed the
      // object built. `?? undefined` because the column is `null` until the account is bound, and the
      // port says `undefined` — one absence, not two.
      providerAccountId: connection.providerAccountId ?? undefined,
      storedFileFacts: async (addresses) => {
        if (this.#database === undefined) return [];
        try { return await new ManifestFilesRepository(this.#database.db).flatFactsByIdentity(scope, connection.id, connection.sourceType, addresses); }
        catch (error) { throw new ManifestFactsReadFailed(error); }
      },
      storedFilePage: async (query) => {
        if (this.#database === undefined) return { files: [], next: undefined };
        try { return await new ManifestFilesRepository(this.#database.db).filePage(scope, connection.id, connection.sourceType, query); }
        catch (error) { throw new ManifestFactsReadFailed(error); }
      },
      pendingParents: async (query) => {
        if (this.#database === undefined) return { files: [], next: undefined };
        try { return await new ManifestFilesRepository(this.#database.db).filePage(scope, connection.id, connection.sourceType, { ...query, pendingOnly: true }); }
        catch (error) { throw new ManifestFactsReadFailed(error); }
      },
      storedFiles: async (addresses) => {
        if (this.#database === undefined) return [];
        try { return await new ManifestFilesRepository(this.#database.db).factsByIdentity(scope, connection.id, connection.sourceType, addresses); }
        catch (error) { throw new ManifestFactsReadFailed(error); }
      },
    };
  }

  /**
   * Moves what the session was told about its own incompleteness onto the read's journal, and says
   * it once in the log.
   *
   * The session is discarded on the way out of a pass, and a fact recorded on it that nobody drained
   * would be a silent **upgrade** of the read's coverage — which is a deletion permit granted over a
   * listing that admitted it was partial. Both pass shapes call it from a `finally` for that reason.
   */
  #drainIncompleteness(
    connection: ConnectionRow,
    plugin: SourcePlugin,
    session: RuntimeSourceSession,
    journal: ReadJournal,
  ): void {
    // Drained here rather than in a method of its own, because it is the same sentence about the same
    // object: what the session was told, moved to the journal before the session is discarded. An
    // attempt that observed nothing leaves the last observation standing — `undefined` from a walk
    // that threw halfway is *this attempt has nothing to say*, not *the floor has moved up*.
    journal.watermark = session.observedWatermark ?? journal.watermark;
    // Unconditionally, unlike the watermark: an attempt that raised nothing is saying *nothing is
    // wrong*, and only a pass that lands carries this out of the runtime.
    journal.notices = session.raisedNotices;

    for (const reason of session.incompleteReasons) {
      journal.incomplete.push(reason);
      this.#logger.warn(
        `connection ${connection.id} (${plugin.sourceType}): the read did not see everything it asked ` +
          `for, so it may not delete — ${reason}`,
      );
    }
  }

  /**
   * **Renew the credential, or say how the read ends instead** — the `credentialStale` reaction,
   * shared by the ladder's arm and the portion boundary so the two cannot drift.
   */
  async #renewOrEnd(
    scope: VaultScope,
    connection: ConnectionRow,
    plugin: SourcePlugin,
    mode: ReadMode,
    current: RenewedCredential,
    brokenBy: unknown,
    journal: ReadJournal,
    reason: string,
  ): Promise<{ readonly renewed: RenewedCredential } | { readonly ended: SourceReadOutcome }> {
    const renewal = await this.#renew(scope, connection, plugin, current, brokenBy, reason);
    if ("renewed" in renewal) return renewal;
    if ("failed" in renewal) return { ended: this.#failed(connection, plugin, mode, renewal.failed, journal, false, "renewal") };
    return { ended: await this.#broken(scope, connection, plugin, mode, renewal.broken, journal, renewal.kind) };
  }

  /**
   * **The `credentialStale` reaction, for both read paths**.
   *
   * ⚠ **Every `credentialStale` asks the renewal** — not only the first in a read. A provider that
   * kills the old access token on refresh gives every read in flight a `401` whenever another process
   * renews, and that token is not dead, only replaced; the renewal's re-read hands the replacement
   * back without spending anything. Whether a refused token is renewed again, and whether the
   * Connection ends, is the renewal's decision: only `invalid_grant` or
   * the probe refusing a token just minted end it.
   *
   * "Renewal is impossible" is a valid declaration  — an `apiKey` that the provider
   * rejected is a Connection that needs the user, not a call that needs a retry.
   */
  async #renew(
    scope: VaultScope,
    connection: ConnectionRow,
    plugin: SourcePlugin,
    current: RenewedCredential,
    /**
     * What ended the Connection inside a renewal a vendored Source provoked mid-attempt, if one did.
     * The worker can only say `credentialStale`; renewing again from this read's copy would spend a
     * grant the provider has just refused.
     */
    brokenBy: unknown,
    reason: string,
  ): Promise<
    | { readonly renewed: RenewedCredential }
    | { readonly failed: string }
    | { readonly broken: string; readonly kind: ReadFailureKind }
  > {
    // Only a stale credential that may not be renewed ends here, so the word is the classifier's.
    if (!isRenewable(plugin.authKind)) return { broken: reason, kind: "credentialStale" };
    if (brokenBy !== undefined) return { broken: renewalFailure(brokenBy), kind: "renewal" };
    try {
      await this.#admit(scope, connection.id);
      const renewed = await this.#renewal.renew({
        scope,
        connectionId: connection.id,
        // ⚠ The attachment episode this read began under, carried the same way
        // `RefreshService.#land` carries it to reconciliation: a renewal
        // that lands after a *Disconnect and reconnect* would otherwise overwrite the new grant's
        // credential with one minted from the old grant's refresh token.
        episode: connection.connectedAt,
        authKind: plugin.authKind,
        current: current.credential,
        probe: this.#probeFor(scope, connection, current.credential),
        admit: () => this.#admit(scope, connection.id),
      });
      await this.#admit(scope, connection.id);
      return { renewed };
    } catch (renewalError) {
      if (isSourceWorkStopped(renewalError)) throw renewalError;
      // ⚠ **Only a short list ends the Connection**  —
      // `renewalEndsConnection`. Everything else ends the *read* and leaves the Connection `active`,
      // and the next pulse is the retry: an outage, a `429`, a refusal of our own client,
      // a lock wait that ran out — and faults of ours (a missing OAuth client, the database, key
      // custody), which are logged at error level because no retry will fix them.
      if (renewalEndsConnection(renewalError)) return { broken: renewalFailure(renewalError), kind: "renewal" };
      const message = renewalError instanceof Error ? renewalError.message : String(renewalError);
      if (!(renewalError instanceof CredentialRenewalUnavailable)) {
        this.#logger.error(
          `connection ${connection.id}: the renewal failed on our side (${renewalError instanceof Error ? renewalError.name : "unknown"}): ` +
            `${message}; the Connection stays active`,
        );
      }
      return { failed: message };
    }
  }

  /**
   * **The reaction at a portion boundary, and then nothing**. Each outcome gets the
   * reaction its ladder arm gives it — the bucket paused, the credential renewed *now* rather than
   * left to a next pulse that would spend a census to discover it, nothing for a `retry` — and the
   * step after the reaction is the one thing that differs from the arm: the caller completes the
   * read with the portion instead of sleeping and trying again. Answers an outcome only when the
   * reaction itself ended the read, which only a refused renewal can do.
   */
  async #reactAtBoundary(
    scope: VaultScope,
    connection: ConnectionRow,
    plugin: SourcePlugin,
    mode: ReadMode,
    current: RenewedCredential,
    brokenBy: unknown,
    journal: ReadJournal,
    exportedBeforeAttempt: number,
    boundary: PortionBoundary,
  ): Promise<SourceReadOutcome | undefined> {
    const { outcome, thrown } = boundary;
    let pausedMs: number | undefined;
    let ended: SourceReadOutcome | undefined;
    // Exhaustive over `PortionBoundaryOutcome` and without a `default`, so a kind added to
    // `PORTION_BOUNDARY_KINDS` is a compile error here rather than a boundary with no reaction.
    switch (outcome.kind) {
      case "throttled":
        pausedMs = await this.#pauseThrottled(plugin, connection, thrown, outcome.retryAfterMs);
        break;
      case "credentialStale": {
        const renewed = await this.#renewOrEnd(scope, connection, plugin, mode, current, brokenBy, journal, outcome.reason);
        if ("ended" in renewed) ended = renewed.ended;
        break;
      }
      case "retry":
        break;
      default: {
        const unreachable: never = outcome;
        throw new Error(`a portion boundary carried an outcome it cannot: ${JSON.stringify(unreachable)}`);
      }
    }
    const bucket = bucketClause(pausedMs);
    const landing = ended === undefined ? "the portion lands and the next pulse continues" : "the reaction ended the read, so the portion is lost";
    this.#logger.warn(
      `connection ${connection.id} (${plugin.sourceType}): the body pass ended ${outcome.kind} after ` +
        `${Date.now() - journal.attempt.startedAt} ms in ${this.#attemptProgress(journal, exportedBeforeAttempt)} — ` +
        `${outcome.reason} — ${bucket}, ${landing}`,
    );
    return ended;
  }

  /**
   * **Which bucket a throttle pauses, now that a Source has one per API — and,, one per method**.
   *
   * The outcome does not carry a destination — a classifier maps an error to a word — but the error
   * often does: `HttpResponseError` holds the request it answered. So the pause lands on the quota of
   * the lane that actually said no, and a Sheets throttle does not stop a Drive crawl, which is the
   * isolation the per-API bucket was for.
   *
   * ⚠ **It routes by `budgetForRequest`, the same rule as the spend, and that is load-bearing rather
   * than tidy.** A bare-host lookup here would find whichever declaration happened to be keyed on the
   * host — with lanes declared, that is the catch-all — so a `conversations.replies` throttle would
   * pause a bucket nothing spends from while the replies bucket kept spending into a limit the
   * provider had already refused. The pause and the spend must name the same bucket or neither is a
   * bucket.
   *
   * **When the error names no destination** — a network failure, a plugin throwing its own type —
   * every one of the Source's buckets is paused. That is deliberately the conservative direction:
   * over-pausing costs latency on a read that is already failing, while under-pausing spends into a
   * limit the provider has already refused.
   *
   * The callers in fact passed `scope.vaultId`, and
   * the row merely happened to be in lexical scope at both. It is still a swap, and it is the one
   * that matters: pausing `(quota, vaultId)` while every spend debits `(quota, providerAccountId)`
   * would be a throttle reaction landing in a bucket nothing reads.
   *
   * **Awaited**, because `pause` may be a write to the shared bucket and the runtime's next act is to
   * sleep and try again — the sibling process must be able to see the pause before the retry that
   * follows it.
   *
   * ⚠ **And bounded** — see `MAX_THROTTLE_PAUSE_MS`. What a provider asks for is a header, and a
   * header a month out pauses a shared bucket for a month.
   */
  async #pauseThrottled(
    plugin: SourcePlugin,
    connection: ConnectionRow,
    thrown: unknown,
    retryAfterMs: number | undefined,
  ): Promise<number> {
    const pauseMs = Math.min(retryAfterMs ?? DEFAULT_THROTTLE_PAUSE_MS, MAX_THROTTLE_PAUSE_MS);
    const untilMs = Date.now() + pauseMs;
    const answered =
      thrown instanceof HttpResponseError ? (budgetForRequest(plugin.budget, thrown.request.url) ?? plugin.budget[CONNECTION_HTTP_BUDGET]) : undefined;
    const declarations = answered ? [answered] : Object.values(plugin.budget);
    await this.#pauseDeclarations(declarations, budgetIdentityOf(connection), untilMs);
    return pauseMs;
  }

  /**
   * **One WARN line per attempt the ladder ends**, because until it existed the log
   * between a job's start and `RefreshService`'s closing line was empty: five attempts, four bucket
   * pauses and four sleeps, and not one word about which of Gmail's calls the `403` arrived in or how
   * far the body pass had got. Those are the facts that decide the repair, and they are the runtime's
   * own — `attempt` after the deepest-reach reset, the journal's phase and counts, the policy's
   * decision — so nobody else can say them. Never the account, never the credential: the Connection
   * and the Source identify the read.
   */
  #logAttemptEnded(
    connection: ConnectionRow,
    plugin: SourcePlugin,
    journal: ReadJournal,
    attempt: number,
    exportedBeforeAttempt: number,
    outcome: { readonly kind: "throttled" | "retry" | "credentialStale"; readonly reason: string },
    decision: RetryDecision,
    pausedMs: number | undefined,
  ): void {
    const elapsedMs = Date.now() - journal.attempt.startedAt;
    const bucket = bucketClause(pausedMs);
    const next = decision.retry ? `next attempt in ${decision.delayMs} ms` : "no further attempt follows, so the read fails";
    this.#logger.warn(
      `connection ${connection.id} (${plugin.sourceType}): attempt ${attempt} ended ${outcome.kind} after ${elapsedMs} ms ` +
        `in ${this.#attemptProgress(journal, exportedBeforeAttempt)} — ${outcome.reason} — ${bucket}, ${next}`,
    );
  }

  /** The phase-and-counts clause both attempt lines share, so the two cannot describe progress differently. */
  #attemptProgress(journal: ReadJournal, exportedBeforeAttempt: number): string {
    const record = journal.attempt;
    const exported = `exported=${journal.exported - exportedBeforeAttempt}`;
    return record.phase === "body"
      ? `phase=body selected=${record.selected} reached=${record.reached} ${exported}`
      : `phase=${record.phase ?? "unknown"} ${exported}`;
  }

  /**
   * Builds the session, the transports and the session access. The one place a credential is used.
   *
   * ⚠ **And the one place the received-content adapter is attached**:
   * for a plugin whose enumeration is `pushOnly` — a branch on the declaration, as `#coverage` makes,
   * never on a source type — opened for this read's scope and Connection and dropped with its signal.
   * `openSession`, the route door, never attaches it: a route session has no scope, and no route
   * renders.
   *
   * ## ⚠ The credential is a **cell**, and the reason is not tidiness
   *
   * A renewal used to happen only *between* attempts, so a fixed signing closure was correct by
   * construction: the attempt that met the `401` was already over, and its transport with it. A
   * Vendored Extractor breaks that — the vendor's own Sources retry a `401` **inside** one call,
   * asking their token provider for a new token first — so a renewal now lands in the middle of an
   * attempt, with this session's transport still signing. `CredentialCell` is what lets the two move
   * together: the transport keeps one stable closure and reads the cell on every request.
   *
   * `input.renewed` carries the same news back to the *read*, so the ladder's own `credentialStale`
   * reaction does not later renew from a copy the worker's renewal already spent — which for a
   * rotating provider is a refresh token the provider has retired.
   *
   * ## Why every session gets an authority, and not only a vendored one
   *
   * Because the runtime does not know which Sources are vendored and should not learn: a plugin
   * fills thirteen slots and nothing in them says *my Extractor runs in another process*
   * [`linear.ts`]. The authority is reachable only through `vendored-authority.ts`'s own private
   * map, so attaching one to Gmail's session costs an object and grants nothing.
   */
  #session(input: {
    readonly scope: VaultScope;
    readonly connection: ConnectionRow;
    readonly plugin: SourcePlugin;
    readonly credential: SourceCredential;
    readonly mode: ReadMode;
    readonly cursor: string | undefined;
    readonly signal: AbortSignal;
    /**
     * The read's reporter, when there is a read. **Absent for `readObjects`**, which publishes
     * nothing: it is a bounded fetch of named objects rather than a read of a corpus, and a progress
     * line over it would describe the wrong thing.
     */
    readonly progress?: ReadProgressReporter;
    /** Told when a renewal landed mid-read, so the caller's own credential does not go stale. */
    readonly renewed?: (renewed: RenewedCredential) => void;
    /** Told when such a renewal ended the Connection, so the read breaks it rather than renewing again. */
    readonly broken?: (error: unknown) => void;
  }): RuntimeSourceSession {
    const { scope, connection, plugin, signal, progress } = input;
    const credentials = new CredentialCell(plugin.authKind, input.credential);
    const received =
      plugin.enumeration.kind === "pushOnly" && this.#received
        ? this.#received.open(scope, connection.id, signal)
        : undefined;
    const authority = new CredentialVendoredAuthority({
        admit: () => this.#admit(scope, connection.id),
        runtimeSigned: vendoredWorkerPolicyOf(plugin.extractor)?.runtimeSigned,
        cell: credentials,
        probe: this.#probeFor(scope, connection, credentials.credential),
        // `SingleFlightCredentialRenewal` in a real process, which is where "one exchange per
        // Credential however many reads meet a 401 at once" comes from.
        renewal: this.#renewal,
        scope,
        connectionId: connection.id,
        // The attachment episode this read began under — the same guard `#renewOrEnd` carries, and
        // for the same reason.
        episode: connection.connectedAt,
        ...(input.renewed ? { onRenewed: input.renewed } : {}),
        ...(input.broken ? { onBroken: input.broken } : {}),
      });

    const session = this.#openSession({
      sourceWork: true,
      ...(received ? { received, trackReceivedChanges: plugin.enumeration.kind === "pushOnly" && isEnumerating(plugin) && isAddressable(plugin) && plugin.extractor.enumerateParents !== undefined } : {}),
      ...(progress ? { onProviderResponse: () => progress.request() } : {}),
      connectionId: connection.id,
      scope,
      // The Connection's stored account, which is the bucket Google itself meters.
      // The Vault stays on the input beside it and is not a substitute: it scopes everything else
      // this session belongs to, and it is precisely *not* what a quota is metered per.
      budgetIdentity: budgetIdentityOf(connection),
      plugin,
      // The credential becomes a closure here and is never a value the session holds.
      access: credentials.access,
      ...(authority.runtimeSigned ? { workerAuthority: authority } : {}),
      mode: input.mode,
      cursor: input.cursor,
      signal,
    });

    attachVendoredAuthority(session, authority);
    return session;
  }

  /**
   * ⚠ **A session for a Connection that is not being read**  — the
   * one public door onto the transports, added because two slots take a `SourceSession` and are
   * called from outside a read.
   *
   * `providerAccount` runs at `/api/oauth/callback`, **before** a credential exists to open; `browse`
   * runs on `GET /api/dashboard/connections/:id/browse`, where there is no enumeration at all. `#session` above is now a caller of this method, so a plugin
   * asked for its provider account gets **the same authorized, host-restricted, budgeted transport
   * an Extractor gets and no more**. A second construction site would be a second set of rules to
   * keep in step, and the first thing to fall out of step would be the host allowlist.
   *
   * It takes a `SessionAccess` rather than a `SourceCredential` for the reason
   * `credential-authorizer.ts`'s `pastedAccess` exists: at the callback the token has not been
   * stored, so there is no credential to hand over — and this signature is what keeps that from
   * becoming a third door onto `SourceCredentialValue`. It also means **this method reaches no
   * secret**: a signer and an opener are both opaque to it.
   *
   * `mode` and `cursor` default to a full read with no position, which is the honest answer for a
   * session that enumerates nothing — the fields exist on `SourceSession` for an Extractor, and a
   * `browse` implementation that branched on them would be reading a read that is not happening.
   *
   * **The caller owns the `AbortSignal`** and must abort it when it is done, exactly as `read` does
   * in its `finally`: the budgeted transport holds it, and a session left open holds a listener.
   *
   * The caller supplies verified account/principal identity, or explicit discovery admission. The
   * declaration selects the quota subject; an active owner-subject lane without an owner fails
   * before HTTP. Discovery remains Connection-scoped until the provider identifies the grant.
   */
  async openOperation(input: {
    readonly scope: VaultScope; readonly connection: ConnectionRow; readonly signal: AbortSignal;
    readonly admit: () => Promise<void>;
  }): Promise<HttpTransport & {readonly credentialRevision: string}> {
    const {scope, connection, signal} = input;
    const plugin = this.#registry.require(connection.sourceType);
    let exchanges = 0;
    const beforeExchange = async () => {
      signal.throwIfAborted();
      await input.admit();
      if (++exchanges > SOURCE_EXCHANGES) throw new ApiError(503, "provider_unavailable", "Source exchange limit exceeded");
    };
    await input.admit();
    const database = this.#database;
    if (!database) throw new ApiError(503, "source_operations_unavailable", "Source operations are unavailable");
    const openCaptured = async () => {
      const repository = new CredentialsRepository(database.db);
      const before = await repository.attachmentIdentity(scope, connection.id);
      const opened = await this.#credentials.openAttachable(scope, connection.id, connection.connectedAt);
      const after = await repository.attachmentIdentity(scope, connection.id);
      if (!opened || !before || after?.revision !== before.revision) throw new ApiError(409, "connection_needs_reconnect", "Connection needs reconnect");
      return {credential: opened, revision: after.revision};
    };
    let {credential, revision} = await openCaptured();
    await input.admit();
    const transport = (access: SessionAccess, capturedRevision?: string): HttpTransport => {
      const http = this.#openSession({scope, connectionId: connection.id, plugin, access, signal,
        budgetIdentity: budgetIdentityOf(connection), sourceWork: true, operationAdmission: input.admit,
        budgetWaitMs: SOURCE_BUDGET_WAIT_MS,
      }).http();
      return {send: async (request, hooks) => {
        await beforeExchange();
        try {
          const response = await http.send({...request, timeoutMs: Math.min(request.timeoutMs ?? SOURCE_EXCHANGE_MS, SOURCE_EXCHANGE_MS)}, hooks);
          const text = () => new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(response.body);
          return {...response, text, json: <T>() => JSON.parse(text()) as T};
        }
        catch (error) {
          const outcome = classify(plugin.errorClassifier, error);
          if (outcome.kind === "throttled") await this.pauseAfterThrottle(plugin, budgetIdentityOf(connection), outcome.retryAfterMs);
          if (capturedRevision !== undefined && (outcome.kind === "credentialStale" || outcome.kind === "needsReconnect")) await this.#operationNeedsReconnect(scope, connection, plugin, "Source credential refused", capturedRevision);
          throw error;
        }
      }};
    };
    if (credential.expiresAt && credential.expiresAt.getTime() <= Date.now()) {
      if (!isRenewable(plugin.authKind)) {
        await this.#operationNeedsReconnect(scope, connection, plugin, "Source credential expired", revision);
      }
      const origin = sealedOriginOf(credential);
      try {
        await this.#renewal.renew({scope, connectionId: connection.id, episode: connection.connectedAt,
          current: credential, authKind: plugin.authKind, admit: input.admit, signal, beforeExchange,
          probe: (token, fields) => this.#assertProviderAccount(connection, plugin, async () => {
            const session = new RuntimeSourceSession({sourceType: plugin.sourceType, connectionId: connection.id,
              mode: "full", cursor: undefined, signal, http: transport(pastedAccess(plugin.authKind, token, undefined, origin)),
            });
            return plugin.providerAccount(session, fields, boundConfigOf(credential!, connection.config));
          }),
        });
        ({credential, revision} = await openCaptured());
      } catch (error) {
        if (!renewalEndsConnection(error)) throw error;
        await this.#operationNeedsReconnect(scope, connection, plugin, "Source credential renewal refused", error instanceof CredentialProbeRefused ? error.credentialRevision ?? revision : revision);
      }
      await input.admit();
    }
    return {...transport(new CredentialCell(plugin.authKind, credential).access, revision), credentialRevision: revision};
  }

  /** Only the Source classifier can prove a terminal credential refusal; never resend demand. */
  async operationFailure(scope: VaultScope, connection: ConnectionRow, error: unknown, credentialRevision: string): Promise<void> {
    if (isSourceWorkStopped(error)) return;
    const plugin = this.#registry.require(connection.sourceType);
    const outcome = classify(plugin.errorClassifier, error);
    if (outcome.kind !== "credentialStale" && outcome.kind !== "needsReconnect") return;
    await this.#operationNeedsReconnect(scope, connection, plugin, "Source credential refused", credentialRevision);
  }

  async #operationNeedsReconnect(scope: VaultScope, connection: ConnectionRow, plugin: SourcePlugin, reason: string, credentialRevision: string): Promise<never> {
    try {await this.#connections.markNeedsReconnect(scope, connection.id, reason, plugin.experimental, connection.connectedAt, credentialRevision);}
    catch (error) {if (!(error instanceof ConnectionChangedUnderneath) && !(error instanceof NoSuchConnection)) throw error;}
    throw new ApiError(409, "connection_needs_reconnect", "Connection needs reconnect");
  }

  openSession(input: OpenSessionInput): RuntimeSourceSession {
    // ⚠ Never with a received-content adapter — rebuilt field by field rather than passed on, so an
    // object that happens to carry a `received` member cannot smuggle one through this door. ⚠⚠ And
    // *field by field* means every field: `accountFingerprint` was declared on `OpenSessionInput`,
    // set by `provider-account-probe.ts` and dropped here, so a tl;dv key reached its own
    // `providerAccount` slot with no digest of itself and every paste connect answered
    // `request_failed`.
    return this.#openSession({
      connectionId: input.connectionId,
      scope: input.scope,
      ...(input.availabilityExecutor ? {availabilityExecutor: input.availabilityExecutor} : {}),
      ...(input.defensive ? {defensive: true} : {}),
      ...(input.onProviderResponse ? { onProviderResponse: input.onProviderResponse } : {}),
      budgetIdentity: input.budgetIdentity,
      plugin: input.plugin,
      access: input.access,
      ...(input.accountFingerprint === undefined ? {} : { accountFingerprint: input.accountFingerprint }),
      signal: input.signal,
      ...(input.mode === undefined ? {} : { mode: input.mode }),
      cursor: input.cursor,
      ...(input.waitForBudget === undefined ? {} : { waitForBudget: input.waitForBudget }),
    });
  }

  /**
   * ⚠ **A throttle met on a route session pauses the buckets a read's would**
   * — for the one route session that has no ladder behind it and meets a provider's `429` all the same:
   * a receiving path's owner-gate pair, whose caller classifies its own failure. Every quota
   * the plugin declares, under its resolved budget subject, until the provider's Retry-After (taken verbatim) or the
   * runtime's default — so the next call on that account, a read's included, waits it out or, if it may
   * not wait, fails at once.
   */
  async pauseAfterThrottle(plugin: SourcePlugin, identity: BudgetIdentity, retryAfterMs: number | undefined): Promise<void> {
    const untilMs = Date.now() + Math.min(retryAfterMs ?? DEFAULT_THROTTLE_PAUSE_MS, MAX_THROTTLE_PAUSE_MS);
    await this.#pauseDeclarations(Object.values(plugin.budget), identity, untilMs);
  }

  async #pauseDeclarations(declarations: readonly RequestBudgetDeclaration[], identity: BudgetIdentity, untilMs: number): Promise<void> {
    const keys = new Map(declarations.map((declaration) => {
      const key = { quota: declaration.quota, providerAccountId: budgetSubjectOf(declaration, identity) };
      return [budgetKeyOf(key), key];
    }));
    await Promise.all([...keys.values()].map((key) => this.#budget.pause(key, untilMs)));
  }

  #openSession(input: OpenSessionInput & { readonly received?: ReceivedStore; readonly sourceWork?: boolean; readonly trackReceivedChanges?: boolean; readonly workerAuthority?: CredentialVendoredAuthority; readonly operationAdmission?: () => Promise<void>; readonly budgetWaitMs?: number }): RuntimeSourceSession {
    const { plugin, signal } = input;
    const connection = { id: input.connectionId };
    const mode: ReadMode = input.mode ?? "full";
    const cursor = input.cursor;

    let http: HttpTransport | undefined;
    let sql: SqlTransport | undefined;
    const { access } = input;
    const admit = async () => {
      if (input.operationAdmission) await input.operationAdmission();
      if (input.sourceWork) await this.#admit(input.scope, input.connectionId);
      else await this.access?.assertConnectionSettings(input.scope.vaultId, input.connectionId, input.availabilityExecutor);
    };

    // ⚠ On the access, never on the AuthKind; the two must agree, and a
    // mismatch is a door built wrong, refused before any transport exists.
    if ((access.kind === "sql") !== (plugin.authKind.kind === "directConn")) {
      throw new Error(`a ${access.kind} session access cannot open a session for a ${plugin.authKind.kind} Source`);
    }

    let origin: string | undefined;
    if (access.kind === "http") {
      // The origin comes from the Credential, sealed and
      // validated at connect — never from config — so a key cannot be sent anywhere its Connection
      // was not made for. A Source that asks for one and has none is a door built wrong.
      if (bindsHttpOrigin(plugin.authKind)) {
        if (access.origin === undefined) throw new Error(`a ${plugin.sourceType} session needs the origin sealed with its key, and has none`);
        origin = access.origin;
      }
      const host = origin === undefined ? undefined : new URL(origin).host;
      const declaration = plugin.budget[CONNECTION_HTTP_BUDGET];
      const budgets = host === undefined ? plugin.budget : { [host]: declaration! };
      // The bucket is chosen **per request** rather than per session: a Source can call two APIs
      // with two ceilings inside one enumeration, so the transport reads the destination's host and
      // spends against that host's declaration.
      http = new BudgetedHttpTransport({
        admit: input.defensive ? undefined : admit,
        inner: new FetchHttpTransport({
          ...(input.operationAdmission ? {admit: input.operationAdmission} : {}),
          allowedHosts: host === undefined ? apiHostsOf(plugin.authKind) : [host],
          // Operator-admitted development destinations apply to fixed APIs as well as customer
          // origins. The guard has no exceptions in production; all other DNS answers stay checked.
          admitsAddress: (address: string) => this.#guard.admits(address),
          ...(origin === undefined ? {} : {
            allowedOrigin: origin,
            validateLiteralAddress: true,
          }),
          authorize: input.workerAuthority?.authorize ?? access.authorize,
        }),
        ...(input.budgetWaitMs === undefined ? {} : {budgetWaitMs: input.budgetWaitMs}),
        budget: this.#budget,
        budgetIdentity: input.budgetIdentity,
        declarations: budgets,
        signal,
        ...(input.onProviderResponse ? { onProviderResponse: input.onProviderResponse } : {}),
        ...(input.waitForBudget === undefined ? {} : { waitForBudget: input.waitForBudget }),
      });
      if (vendoredWorkerPolicyOf(plugin.extractor)?.deferredFiles) http = metadataOnlyTransport(plugin.sourceType, http);
    } else {
      // The SQL adapter: one connection per session, opened by the
      // access's opener on the first call with this runtime's guard and a tunnel opener bound to the
      // Vault, closed when the session's signal aborts. It has no host to key on, so it spends from
      // the single declaration `SourceRegistry` requires of a `directConn` plugin.
      const declaration = soleBudget(plugin.budget);
      sql = new BudgetedSqlTransport({
        admit,
        inner: new SessionSqlTransport({
          admit,
          access,
          guard: this.#guard,
          tunnel: this.#tunnels.forSession(input.scope),
          signal,
          limits: this.#sqlLimits,
        }),
        budget: this.#budget,
        key: { quota: declaration.quota, providerAccountId: budgetSubjectOf(declaration, input.budgetIdentity) },
        declaration,
        signal,
      });
    }

    const session = new RuntimeSourceSession({
      admitWork: admit,
      sourceType: plugin.sourceType,
      connectionId: connection.id,
      cursor,
      mode,
      signal,
      ...(http ? { http } : {}),
      ...(sql ? { sql } : {}),
      ...(input.received ? { received: input.received, trackReceivedChanges: input.trackReceivedChanges } : {}),
      // Absent for every read: only the session whose job is to *discover* an account has a reason
      // to know which credential it is holding one of [`SourceSession.accountFingerprint`].
      ...(input.accountFingerprint === undefined ? {} : { accountFingerprint: input.accountFingerprint }),
      ...(origin === undefined ? {} : { origin }),
      // Route sessions and read sessions alike: the connect probe raises the same notices a read does.
      declaredNotices: new Set(Object.keys(plugin.display.notices ?? {})),
    });
    if (access.kind === "http" && vendoredWorkerPolicyOf(plugin.extractor)?.deferredFiles) {
      const budgeted = (inner: HttpTransport, contentSignal: AbortSignal, attributionUrl?: string) => new BudgetedHttpTransport({
        inner, admit: () => session.admitWork(), budget: this.#budget, budgetIdentity: input.budgetIdentity, declarations: plugin.budget,
        signal: contentSignal, ...(attributionUrl ? { attributionUrl } : {}),
        ...(input.onProviderResponse ? { onProviderResponse: input.onProviderResponse } : {}),
      });
      attachVendoredContent(session, createVendoredContent({
        signal,
        authenticated: (contentSignal) => budgeted(new FetchHttpTransport({ allowedHosts: apiHostsOf(plugin.authKind), authorize: access.authorize, validateLiteralAddress: true }), contentSignal),
        unsigned: (url, attributionUrl, contentSignal) => budgeted(new FetchHttpTransport({ allowedHosts: [url.host], allowedOrigin: url.origin, validateLiteralAddress: true, authorize: (request) => request }), contentSignal, attributionUrl),
      }));
    }
    return session;
  }

  #initialMode(plugin: SourcePlugin, request: SourceReadRequest): ReadMode {
    if (plugin.enumeration.kind === "alwaysFull") return "full";
    if (request.forceFull === true) return "full";
    return request.cursor === undefined ? "full" : "incremental";
  }

  /**
   * **Coverage, which is what decides whether reconciliation may delete**.
   *
   * - `pushOnly` never claims the whole Connection: what a webhook did not push is unknown.
   * - An incremental read never claims it either — a cursor cannot distinguish "unchanged" from
   *   "deleted".
   * - **A `forbidden` skip downgrades a full read to `incremental`.** The object exists and we could
   *   not see it, so treating its absence as a deletion would remove a file from the user's disk
   *   because a permission changed. An `itemGone` skip does *not* downgrade: the object is gone, and
   *   feeding that into the Manifest is exactly what the outcome is for.
   * - **Every other skip downgrades too, and `itemGone` being the sole exception is the point**
   *   [`PERMISSIVE_SKIPS`]. A per-object `retry` — a `500` on one file's export, a timeout — is a
   *   skip.2's isolation, and it is an object this read did not see: absences are
   *   not evidence, so the permit goes.
   * - **An `unretrievable` *skip* downgrades as well, and that is not a contradiction.** The ninth
   *   outcome's whole purpose is to *stop* downgrading
   *   — one permanently oversized Doc suspending deletion for a Connection forever is what it was
   *   built to end — but it achieves that by the Extractor **listing** the object without a body, in
   *   which case it is an object in `objects` and never a skip at all. One that arrives here as a
   *   skip is a plugin that named an undeliverable object without naming which, and an object the
   *   read cannot name is one it cannot keep: `deleteAbsentFromConnection` would take it for a
   *   deletion, which is precisely the vendor defect the outcome exists to refuse.
   * - **And so does `session.markIncomplete`**, which is read here *beside* the
   *   `forbidden` check because it is the same statement about the same read: Drive answering
   *   `incompleteSearch: true` means it could not search every corpus it was asked about, so this
   *   read's absences are not evidence either. The prototype never read the field, and an ignored
   *   `true` reaches reconciliation's completeness gate looking exactly like a complete answer —
   *   the one input that gate must never be given.
   * - **And a pass that did not end on its own terms never claims it** [`EnumerationEnding`]. That
   *   is the fourth input and the one the other three could not stand in for: an `itemGone` skip
   *   deliberately does *not* downgrade, so a generator that died on a mid-crawl `404` produced a
   *   `full-connection` read over a prefix of the corpus and reconciliation deleted the rest.
   *
   * `ending` is a required parameter rather than a field on the journal, so that **no call site can
   * compute a coverage without answering the question** — and the only value of it anyone can
   * obtain for a completed read is the one `#enumerateOnce` derived from the iterator itself.
   *
   * A handful out of a corpus. so calling that pass `full-connection` would hand
   * `deleteAbsentFromConnection` a kept set of *what changed today*. Worse, and this is the arm's real
   * reason: a census that **declined** or **threw** in `full` mode also ends on its own terms with no
   * skips, so without this line it would answer `full-connection` over **zero** objects and delete
   * every row of the Connection — the same catastrophe `enumerate?: never` refuses at the author's
   * desk, arriving through the other door. So the permit for a census Source is
   * the census's *presence* and nothing else, computed once in `ReconciliationService.#refusal`.
   *
   * - **An `experimental` plugin never claims it either**. Nobody
   *   has seen its reads against live data, so a read that came back short — a vendor quirk, a
   *   truncated listing — looks complete here and would delete files. Its files leave only on
   *   disconnect; an item deleted at the provider stays in the Vault until then. The second input
   *   is shut too: `#completed` drops a census and a bounded census of an experimental plugin, so
   *   `ReconciliationService.#refusal` cannot read a permit off their presence.
   */
  #coverage(
    plugin: SourcePlugin,
    mode: ReadMode,
    journal: ReadJournal,
    ending: EnumerationEnding,
  ): EnumerationCoverage {
    if (plugin.enumeration.kind === "census") return "incremental";
    if (plugin.enumeration.kind === "pushOnly") return "incremental";
    if (plugin.experimental) return "incremental";
    if (mode !== "full") return "incremental";
    if (ending !== "complete") return "incremental";
    return journal.incomplete.length > 0 || journal.skipped.some((item) => skipCostsDeletionPermit(item.outcome.kind))
      ? "incremental"
      : "full-connection";
  }

  /**
   * **The cursor bound**. Over `MAX_CURSOR_BYTES` the read is treated as though
   * it had recorded no cursor at all: the column keeps whatever it held, the refusal is logged, and
   * the next read is full for the ordinary reason (a Connection whose first incremental read
   * overflowed has a `null` cursor and `#initialMode` answers `full`).
   *
   * Refusing rather than truncating is the whole point: the runtime never parses this string, so a
   * truncated one would be handed back to the plugin as a *valid* position it would then read from.
   */
  #persistable(connection: ConnectionRow, plugin: SourcePlugin, cursor: string | undefined): string | undefined {
    if (cursor === undefined) return undefined;
    const bytes = Buffer.byteLength(cursor, "utf8");
    if (bytes <= MAX_CURSOR_BYTES) return cursor;
    this.#logger.warn(
      `connection ${connection.id}: the ${plugin.sourceType} Source recorded a ${bytes}-byte cursor, over the ` +
        `${MAX_CURSOR_BYTES}-byte bound — it is discarded and the next read starts from the stored position`,
    );
    return undefined;
  }

  /**
   * The one place a `completed` enumeration is built — and it takes an `EnumerationPass`, not a
   * files-and-cursor pair, so a caller cannot assemble one without the ending
   * [`EnumerationEnding`] and without the census [`EnumerationResult.census`].
   */
  #completed(
    connection: ConnectionRow,
    plugin: SourcePlugin,
    mode: ReadMode,
    pass: EnumerationPass,
    journal: ReadJournal,
    observedExclusions: readonly FileExclusion[] = [],
    aborted = false,
    landingGuard?: LandingGuard,
  ): SourceReadOutcome {
    const { objects } = pass;
    // Census presence must also survive budget/provider boundaries that withhold policy deletion.
    const census = pass.census === undefined ? undefined : [...pass.census, ...observedExclusions.flatMap(fact =>
      fact.artifacts.map(ref => ({ ...ref, version: "!excluded-presence" })))];
    const fileExclusions = !aborted && pass.ending === "complete" && !pass.bodyFetchTruncated && journal.incomplete.length === 0 && journal.skipped.length === 0 &&
      !pass.parentCompletions?.some(completion => completion.settlement === null) ? observedExclusions : undefined;
    // Withheld policy evidence must not become a deletion through ready-parent orphan cleanup.
    const heldParents = new Set(fileExclusions === undefined ? observedExclusions.flatMap(fact => fact.artifacts
      .flatMap(ref => landingGuard?.owners?.get(objectIdentityKey(ref)) ?? [])).map(objectIdentityKey) : []);
    const parentCompletions = pass.parentCompletions?.map(completion => heldParents.has(objectIdentityKey(completion.parent))
      ? { ...completion, settlement: null } : completion);
    const coverage = this.#coverage(plugin, mode, journal, pass.ending);
    if (pass.ending !== "complete") {
      this.#logger.warn(
        `connection ${connection.id} (${plugin.sourceType}): the enumeration stopped before it ended on its own ` +
          `terms, so this read is ${coverage} and may not delete — ${objects.length} object(s) were seen`,
      );
    }
    return {
      enumeration: {
        connectionId: connection.id,
        // The census travels **derived from the pass**, exactly as `ending` does and for the same
        // reason: no call site anywhere else can assemble one, so nothing can hand reconciliation a
        // deletion permit it did not earn.
        // ⚠ An `experimental` plugin's census never leaves the runtime: its presence is the second input of the
        // deletion permit (`ReconciliationService.#refusal`), and `#coverage`'s experimental clause is never
        // reached by a census Source.
        // Only here, not in `#censusOnce`: `#advanceableCursor` still needs `pass.census` to store the quiescence token.
        result: { outcome: "completed", coverage, objects, fileExclusions, census: plugin.experimental ? undefined : census, boundedCensus: plugin.experimental ? undefined : pass.boundedCensus, memberships: pass.memberships, parentCompletions, aliases: pass.aliases, durableReceivedProgress: pass.durableReceivedProgress, silentVersions: pass.silentVersions },
      },
      cursor: this.#advanceableCursor(connection, plugin, { ...pass, parentCompletions }),
      skipped: journal.skipped,
      connectionBroken: false,
      // ⚠ **Not gated on the coverage the way the cursor is.** A truncated pass still saw as far back
      // as it saw, and the number is a **minimum over the channels it named** — so a pass that read
      // half a workspace reports a floor that is later than the truth, which under-claims. That is the
      // safe direction: the failure this whole disclosure exists to prevent is a Vault presenting as
      // *more* complete than it is.
      watermark: journal.watermark,
      // Not gated on the coverage either: a notice is about the Connection's own setup, which the
      // read established before it walked anything.
      notices: journal.notices,
      bodyFetchTruncated: pass.bodyFetchTruncated,
      ...(pass.ending === "complete" && !pass.bodyFetchTruncated && pass.instructionCatalog !== undefined
        ? { instructionCatalog: pass.instructionCatalog } : {}),
    };
  }

  /**
   * ⚠⚠ **Whether this read's cursor may become durable — the gate that stops a Connection stalling
   * while it looks healthy**.
   *
   * For every Source that walks, the answer is *yes* and always was: a cursor is a change-feed
   * position, a partially-applied read's objects **are** in the Manifest, and re-reading them next
   * time would spend quota rewriting rows that are already right.
   *
   * For a **census** Source the stored value is not a position at all — it is a quiescence token
   * whose only power is to let the *next* read decline to census. So it is a claim
   * about a read that finished its work, and it takes two clauses to be true:
   *
   * 1. **The census completed**, i.e. this pass earned the deletion permit. Storing the token a read
   *    started from when the walk was truncated would certify a corpus nobody ever listed: the next
   *    pulse compares equal, declines, and the un-enumerated tail is never reconciled.
   * 2. **Every object the version diff named as changed was actually fetched** — the budget reached
   *    the tail, and no body was skipped on a `retry` the read promised to re-attempt. A first read of a large corpus exports what fits, stores the token, and **every later
   *    pulse declines to census**. the Vault holds a fraction of the corpus, `last_read_failed_at`
   *    is null, and the dashboard ranks the Connection healthy. The tail then arrives only if
   *    something unrelated happens to move the provider's own version, and an archive mailbox — which
   *    is exactly the mailbox somebody connects and stops using — never gets one.
   *
   * **Self-healing in both directions, and it needs no new state.** On a first read the column stays
   * null, so `#initialMode` answers `full` and the next read censuses. On a later read the column
   * keeps the *older* token, which no longer matches the provider's current one, so the next read
   * censuses too. and makes another `BODY_FETCH_BUDGET_MS` of progress.
   *
   * `reconcile` is handed a `ConnectionEnumeration`. `{connectionId,
   * result}` and nothing else. so it holds no `plugin` and cannot derive census-ness, and a census
   * Source whose census truncated is *indistinguishable* there from an ordinary incremental Source. `plugin`, the coverage and the pass's own truncation flag are all in scope here.
   */
  #advanceableCursor(connection: ConnectionRow, plugin: SourcePlugin, pass: EnumerationPass): string | undefined {
    if (plugin.enumeration.kind === "pushOnly" && isEnumerating(plugin) && isAddressable(plugin) && plugin.extractor.enumerateParents !== undefined) return pass.durableReceivedProgress ? pass.cursor : undefined;
    if (plugin.enumeration.kind !== "census") return pass.cursor;
    if (pass.census !== undefined && !pass.bodyFetchTruncated) return pass.cursor;
    if (pass.cursor !== undefined) {
      this.#logger.log(
        `connection ${connection.id} (${plugin.sourceType}): the position this read captured is not stored — ` +
          (pass.census === undefined
            ? "its census did not complete, so it certifies nothing about the corpus"
            : "its body fetch did not deliver every changed object, so the next read must census again and finish the work"),
      );
    }
    return undefined;
  }

  #failed(
    connection: ConnectionRow,
    plugin: SourcePlugin,
    mode: ReadMode,
    reason: string,
    journal: ReadJournal,
    connectionBroken: boolean,
    kind: ReadFailureKind,
  ): SourceReadOutcome {
    return {
      enumeration: {
        connectionId: connection.id,
        // A failed read carries what it *had* under a name no caller can mistake for `objects`:
        // reconciliation writes none of it [`modules/vault/enumeration.ts`].
        result: {
          outcome: "failed",
          // `truncated`, always: a read that failed did not finish enumerating anything, whatever
          // its mode said. Reconciliation refuses a failed read before it looks at coverage, so
          // this is honesty in a log line rather than a gate — but a `full-connection` coverage on
          // a failed read is a sentence nobody should have to reason about twice.
          coverage: this.#coverage(plugin, mode, journal, "truncated"),
          partialObjects: [],
          reason,
          kind,
        },
      },
      // ⚠ **A failed read never advances the cursor**, and this `undefined` is
      // where that is true rather than in the persisting layer: a cursor durable ahead of the rows
      // it describes means the next read starts after objects whose files never landed, and no
      // later read ever mentions them again.
      cursor: undefined,
      skipped: journal.skipped,
      connectionBroken,
      // ⚠ **A failed read reports no floor either, and for a sharper reason than the cursor's.** The
      // failure is what truncated the walk, so any floor it measured is a floor over the channels it
      // happened to reach before it died — and writing that would move the card's date up and down
      // with the provider's weather. The stored value stays, and the next read that lands replaces it.
      watermark: undefined,
      // ⚠ And no notices: a read that could not finish looking has no standing to clear one, and a
      // Connection that failed its health check keeps the warnings it had.
      notices: undefined,
      bodyFetchTruncated: false,
    };
  }

  /**
   * ⚠ **The runtime discarded a cursor, so the runtime says so**.
   *
   * `connections.table.ts` describes `cursor_reset` as *"written by the runtime at the moment it
   * discards a cursor"*, and until this method existed the only writers were the connect path's two
   * widening cases — so a `cursorInvalid` discarded the position in memory and produced no
   * user-visible fact at all. That is the failure the same file warns against in one line: *"a fact
   * nobody can observe is a fact nobody will fix."* `GET /api/dashboard/connections/:id/config` derives
   * `sync_mode_reason: "cursor_lost"` from this column, and `recordReadPosition` clears it the moment
   * a cursor is stored again, so the display fact stops being true exactly when it stops being true.
   *
   * ⚠⚠ **Which Sources can reach it: none of them**. Drive was the example this comment used and is one no longer — no change feed, no
   * `driveId → token` cursor, no `changes.list`. Gmail never calls `history.list`, so it has no
   * position to be refused. And **Calendar, which this comment named as the exemplar, sends no
   * `syncToken`**. The provider can say it; no plugin here can provoke it
   * [`sources/google-calendar/errors.ts` carries the demoted row as a commented absence].
   *
   * So this method is **unreachable in production today**, and it is kept whole rather than deleted:
   * the reaction below is written for the Source that holds a real change-feed position, the census
   * Sources are excluded one line down because what they store is not one, and the day a Source
   * stores a position the display fact is already correct rather than being invented under time
   * pressure. `test/integration/incremental-reads.test.ts` is where the arm is exercised.
   *
   * ⚠ **Telegram reaches it now**: a stored cursor ahead of its store's
   * horizon — a logical restore into a new cluster — is `cursorInvalid`, and this write explains the one
   * full re-render that follows (`test/integration/telegram-read-passes.test.ts`).
   *
   * **It nulls the column as well as writing the reason**, because the runtime has genuinely
   * discarded the position: a `cursor_reset` beside a stored cursor would be a display fact
   * contradicting the row it describes, and a read that then *fails* would hand the same invalid
   * position back to the next read forever. Nulling it makes the next read full, which is what
   * "discarded" means.
   *
   * **A display fact never costs a read.** The write is best-effort: a Connection disconnected
   * mid-read answers no row and a database that is unwell must not turn a recoverable
   * `cursorInvalid` into a failed read, when the read's own re-invocation in full mode is already
   * under way. `test/integration/incremental-reads.test.ts` holds the column end to end.
   */
  async #recordCursorReset(
    scope: VaultScope,
    connection: ConnectionRow,
    plugin: SourcePlugin,
    reason: string,
  ): Promise<void> {
    // ⚠ **Not for a census Source, and the column stays null**. `cursor_reset` exists to explain a *lost position*, and a census Source has no
    // position to lose: its stored cursor is a quiescence token, so discarding it costs one extra
    // listing — about a thousandth of a read — and changes nothing about what the next read sees.
    // `GET /api/dashboard/connections/:id/config` would turn this row into `sync_mode_reason:
    // "cursor_lost"` and the sentence *"the saved position was lost on 3 August"*, which is a
    // degradation that did not happen and which an operator would act on. The view answers `census`
    // instead, unconditionally [`connections-view.ts`].
    if (plugin.enumeration.kind === "census") return;
    const database = this.#database;
    if (!database) return;
    try {
      await new ConnectionsRepository(database.db).recordCursorReset(scope, connection.id, {
        reason,
        at: new Date(),
      });
    } catch (error) {
      this.#logger.warn(
        `connection ${connection.id}: the cursor was discarded but cursor_reset could not be written — ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** The runtime is the **only** writer of `needs_reconnect`. This is that write. */
  async #broken(
    scope: VaultScope,
    connection: ConnectionRow,
    plugin: SourcePlugin,
    mode: ReadMode,
    reason: string,
    journal: ReadJournal,
    kind: ReadFailureKind,
  ): Promise<SourceReadOutcome> {
    await this.#connections.markNeedsReconnect(scope, connection.id, reason, plugin.experimental);
    return this.#failed(connection, plugin, mode, reason, journal, true, kind);
  }

  /**
   * ⚠ **The probe**  — see `CredentialProbe`. The
   * plugin's `providerAccount`, asked with `accessToken` through the same session the connect flow
   * builds [`provider-account-probe.ts`]; a refusal the plugin classifies as `credentialStale` or
   * `needsReconnect`, or an answer for an account other than `connection.providerAccountId`, throws
   * `CredentialProbeRefused`. Anything else it throws means *could not tell*.
   *
   * The renewal calls it on every token it mints. The operator's `needs_reconnect → active` calls it
   * on the stored one: `probeAccessToken(scope, connection, accessTokenOf(credential))`.
   */
  async probeAccessToken(
    scope: VaultScope,
    connection: ConnectionRow,
    accessToken: string,
    tokenFields?: TokenResponseFields,
    /** The origin sealed with the stored key, for a Source whose person supplies one. */
    origin?: string,
    /**
     * The renewal's bound unless the caller holds no lock: the operator's `revive` waits as the dashboard's
     * repair does, so a probe of two requests (IBKR's Flex) can spend its second one [ibkr acceptance item 3].
     */
    patience: ProbePatience = RENEWAL_PROBE_PATIENCE,
  ): Promise<void> {
    const plugin = this.#registry.require(connection.sourceType);
    await this.#assertProviderAccount(connection, plugin, () => probeProviderAccount({
        runtime: this,
        plugin,
        connectionId: connection.id,
        scope,
        accessToken,
        ...(tokenFields ? { tokenFields } : {}),
        ...(origin === undefined ? {} : { origin }),
        // The stored row's own config  — document360's region, read
        // by nothing else this re-probe has: it is handed a `SourceSession`, never a Connection.
        config: connection.config,
        // Bounded, because the renewal asks it under its lock: past the deadline, or with no budget
        // to spend now, the probe could not tell — which stores the token rather than breaking.
        deadlineMs: patience.deadlineMs,
        waitForBudget: patience.waitForBudget,
      }));
  }

  async #assertProviderAccount(connection: ConnectionRow, plugin: SourcePlugin, probe: () => Promise<ProviderAccount>): Promise<void> {
    let account: ProviderAccount;
    try {
      account = await probe();
    } catch (thrown) {
      const outcome = classify(plugin.errorClassifier, thrown);
      if (outcome.kind === "credentialStale" || outcome.kind === "needsReconnect") {
        throw new CredentialProbeRefused(connection.id, outcome.reason);
      }
      throw thrown;
    }
    if (connection.providerAccountId !== null && account.account !== connection.providerAccountId) {
      throw new CredentialProbeRefused(connection.id, "the provider answered for an account other than the one this Connection is bound to");
    }
    if (connection.credentialOwnerId !== null && account.credentialOwner !== connection.credentialOwnerId) {
      throw new CredentialProbeRefused(connection.id, "the provider answered for a principal other than the one this Connection is bound to");
    }
  }

  /** The origin is the one sealed with `credential`: a person-supplied address is probed where it was checked [D14]. */
  #probeFor(scope: VaultScope, connection: ConnectionRow, credential: SourceCredential): CredentialProbe {
    const origin = sealedOriginOf(credential);
    const boundConnection = { ...connection, config: boundConfigOf(credential, connection.config) };
    return (accessToken, tokenFields) => this.probeAccessToken(scope, boundConnection, accessToken, tokenFields, origin);
  }

  async #requireActive(scope: VaultScope, connectionId: string): Promise<ConnectionRow> {
    const connection = await this.#connections.find(scope, connectionId);
    if (!connection) throw new ConnectionNotReadable(connectionId, "absent");
    if (connection.state !== "active") throw new ConnectionNotReadable(connectionId, connection.state);
    return connection;
  }

  async #requireCredential(scope: VaultScope, connection: ConnectionRow): Promise<SourceCredential> {
    const credential = await this.#credentials.open(scope, connection.id);
    if (!credential) {
      throw new ConnectionNotReadable(connection.id, "active with no credential attached");
    }
    return credential;
  }
}
