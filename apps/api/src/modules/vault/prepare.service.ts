import { isSavedHtmlPath } from "../../platform/file-content/html-file-policy.js";
import { SourceWorkPolicy, SourceWorkBlocked } from "../billing/source-work-policy.js";
import { AccountPlanService } from "../billing/access.service.js";
import { Optional } from "@nestjs/common";
import { type PrepareOutcomeWire, type UnretrievableReasonWire, unretrievableReasonSchema } from "@moat8/contract";
import { Injectable } from "@nestjs/common";
import { DatabaseService } from "../../platform/db/database.module.js";
import { SourceCatalog } from "../ingestion/source-catalog.js";
import { SourceRegistry } from "../ingestion/source-registry.js";
import type { ConnectionScope } from "../../platform/db/scope/connection-scope.js";
import type { FileFilters } from "../../platform/db/scope/file-filter.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { DeliveryBufferService } from "./delivery-buffer.service.js";
import { MAX_DOWNLOADABLE_BYTES } from "./file-delivery.service.js";
import { ManifestFilesRepository } from "./manifest-files.repository.js";
import { PREPARATION_RETRY_AFTER_SECONDS, PreparationQueue, type PreparationUnit } from "./preparation-queue.js";

/**
 * **A miss is reported by the Device and priced by the server**.
 *
 * The body inverts: the prototype's `{force_full_sync: boolean}` was a *policy* chosen by the only
 * party that does not know what a read costs, and this takes `{paths}` — a set of **facts** the
 * Device already had and never sent (`cli/moat8.js:881-889`). What disappears from the client is
 * not the call but the loop, the escalation and the granularity decision.
 *
 * ## Three answers, one per path
 *
 * | Outcome | Meaning | What the Device does |
 * |---|---|---|
 * | `queued` | absent; wait for the server, which may be blocked | waits `retry_after_seconds` |
 * | `available` | present after all | retries the download now |
 * | `gone` | nothing to prepare | deletes it locally, ending the retry loop immediately |
 *
 * `gone` has grown a third meaning since, and all three are the same sentence — *there is no work
 * to do here and no amount of asking will change that*: the path is not in this Device's Manifest,
 * the file is over the 100 MiB cap, or the object is **`unretrievable`**, listed by a read that the provider would not hand the content of.
 *
 * `available` also **re-confirms the Buffer window**: this is the moment a Device tells us it is
 * reading, and it is a POST, so it is where the refresh that used to sit inside the download can
 * honestly live [see `delivery-buffer.service.ts`, `reconfirm`].
 *
 * ## The list is validated, not acted on
 *
 * Every path is intersected with the Device's own Vault **and** its own Connections, server-side,
 * in one place — the repository's `where`, so the check cannot be forgotten at a call site. A path
 * that is present enqueues nothing, which closes the cheap way to provoke third-party reads; a path
 * that is not in this Device's slice of the Manifest enqueues nothing either, and says `gone`.
 */

/** It costs nothing real: misses collapse into units of preparation. */
export const MAX_PREPARE_PATHS = 1000;

export type PrepareOutcome = PrepareOutcomeWire;

export interface PrepareResult {
  readonly path: string;
  readonly outcome: PrepareOutcome;
  /** Present on `queued` only: the bounded server wait. */
  readonly retryAfterSeconds?: number;
  /** Present on `unretrievable` only — the closed verdict, never the provider's own words. */
  readonly unretrievableReason?: UnretrievableReasonWire;
}

/**
 * The stored verdict, narrowed to the wire's set. It is written by one call site against the same
 * type, so a value outside the set means a hand-edited row or a rolled-back release — and the wide
 * value is the honest answer to both, because it is true of every refusal there is.
 */
function verdictOf(stored: string | null): UnretrievableReasonWire {
  const parsed = unretrievableReasonSchema.safeParse(stored);
  return parsed.success ? parsed.data : "refused_by_source";
}

export interface PrepareReport {
  readonly results: readonly PrepareResult[];
  /**
   * The interval for the **pass**, not for a file — "the Device defers the whole sync, not each
   * file". The longest wait this call named; `null` when nothing was queued.
   */
  readonly retryAfterSeconds: number | null;
}

@Injectable()
export class PrepareService {
  readonly #database: DatabaseService;
  readonly #buffer: DeliveryBufferService;
  readonly #queue: PreparationQueue;
  readonly #registry: SourceRegistry;
  readonly #catalog: SourceCatalog;

  constructor(
    database: DatabaseService,
    buffer: DeliveryBufferService,
    queue: PreparationQueue,
    registry: SourceRegistry,
    catalog: SourceCatalog,
    @Optional() private readonly access?: AccountPlanService,
    @Optional() private readonly sourceWork?: SourceWorkPolicy,
  ) {
    this.#database = database;
    this.#buffer = buffer;
    this.#queue = queue;
    this.#registry = registry;
    this.#catalog = catalog;
  }

  async prepare(
    scope: VaultScope,
    connections: ConnectionScope,
    fileFilters: FileFilters,
    paths: readonly string[],
  ): Promise<PrepareReport> {
    await this.access?.assertVault(scope.vaultId);
    const files = new ManifestFilesRepository(this.#database.db);
    // Deduplicated with the order preserved: a Device that reports one path twice in a list gets
    // one answer, and coalescing is then a property of the queue rather than of the caller's care.
    const unique = [...new Set(paths)];

    const results: PrepareResult[] = [];
    let longest: number | null = null;

    for (const path of unique) {
      await this.access?.assertVault(scope.vaultId);
      const file = await files.findByPath(scope, connections, path, fileFilters);

      // Not in this Device's Manifest — including "in another Connection's slice", which for this
      // Device is the same thing. `gone` closes the eternal-retry loop from the client side without
      // waiting for the next reconciliation.
      if (!file) {
        results.push({ path, outcome: "gone" });
        continue;
      }

      // ⚠⚠ **Listed, and the provider will never hand it over**.
      // This is where that outcome becomes a fact a person can see: the row is in the Manifest with
      // its path and its kind, and the answer to *"may I have this file?"* is a permanent no rather
      // than a queued job that runs on every pulse and fails on every pulse.
      //
      // **It is its own outcome and emphatically not `gone`, and that is a correctness fix rather
      // than a nicety.** It *was* `gone`, and `gone` means *this path is not in your Manifest*,
      // which a Device answers by **deleting the local copy** — so a document sitting safely in
      // somebody's Drive was erased from their disk, and the CLI told them *"the server no longer
      // has this file"*. Both halves false. That is the exact substitution this whole outcome was
      // built to refuse, shipped one layer up from where it was fixed.
      //
      // **It is checked before the size cap and before the Buffer**, and the order is the argument.
      // A row of this kind may carry no `content_hash` at all, so consulting the Buffer would be
      // asking after an object no `buffer_objects` row can key; and a row that *does* carry one —
      // the document that synced for a year and then outgrew Drive's export cap — would answer
      // `available` from a Buffer entry that is about to expire and can never be refilled, sending
      // the Device back here forever.
      if (isSavedHtmlPath(file.path)) {
        results.push({ path, outcome: "unretrievable", unretrievableReason: "refused_by_source" });
        continue;
      }
      if (file.unretrievableReason !== null) {
        results.push({ path, outcome: "unretrievable", unretrievableReason: verdictOf(file.unretrievableCode) });
        continue;
      }

      // Over the limit, and therefore permanently unpreparable: the Buffer never stores it. `queued` would promise work
      // nobody will do and `available` would send the Device straight back to a `413`. The file
      // stays in the Manifest with its size, which is where a person can still see it exists.
      if (file.sizeBytes !== null && file.sizeBytes > MAX_DOWNLOADABLE_BYTES) {
        results.push({ path, outcome: "gone" });
        continue;
      }

      // Unreachable with a null hash: the branch above has already answered for every row that has
      // one, because the check constraint makes "no hash" and "no reason" mutually exclusive
      // [`manifest-files.table.ts`].
      if (file.contentHash !== null && (await this.#buffer.reconfirm(scope, file.contentHash))) {
        results.push({ path, outcome: "available" });
        continue;
      }

      // **A switched-off experimental Source's miss is answered exactly like any other queued one,
      // and nothing is actually enqueued**: no read of a switched-off
      // Source's Connection may run, queued or not. Neither of the other two outcomes will do —
      // `gone` would have the Device delete a file that has not gone anywhere, and `available` would
      // send it straight to a download nothing refilled — so `queued` is the one answer that costs
      // the Device nothing and promises nothing false; it simply asks again later, forever, until an
      // operator switches the Source back on.
      if (this.#catalog.isSwitchedOff(file.sourceType)) {
        longest = Math.max(longest ?? 0, PREPARATION_RETRY_AFTER_SECONDS);
        results.push({ path, outcome: "queued", retryAfterSeconds: PREPARATION_RETRY_AFTER_SECONDS });
        continue;
      }

      try { await this.sourceWork?.assertAllowed(scope, file.connectionId); }
      catch (error) {
        if (!(error instanceof SourceWorkBlocked)) throw error;
        longest = Math.max(longest ?? 0, PREPARATION_RETRY_AFTER_SECONDS);
        results.push({path, outcome: "queued", retryAfterSeconds: PREPARATION_RETRY_AFTER_SECONDS});
        continue;
      }

      const experimental = this.#registry.find(file.sourceType)?.experimental === true;
      const { job } = await this.#queue.enqueue(scope, this.#unitOf(file), experimental);
      longest = Math.max(longest ?? 0, job.retryAfterSeconds);
      results.push({ path, outcome: "queued", retryAfterSeconds: job.retryAfterSeconds });
    }

    return { results, retryAfterSeconds: longest };
  }

  /**
   * ⚠⚠ **The Source's `prepare` declaration picks the unit**. A `wholeConnection` Source has no addressed read, so preparing any of its files is a
   * full pass of the Connection — and every miss on it must be the **same** job, or 1 800 misses
   * are 1 800 corpus reads.
   *
   * A Source this build does not register keeps the object unit: nothing here can read it either
   * way, and the worker is where that fails [`SourceRegistry.require`].
   */
  #unitOf(file: {
    readonly connectionId: string;
    readonly sourceType: string;
    readonly sourceObjectId: string;
    readonly kind: string;
  }): PreparationUnit {
    const { connectionId, sourceType, sourceObjectId, kind } = file;
    if (this.#registry.find(sourceType)?.prepare === "wholeConnection") {
      return { connectionId, sourceType };
    }
    // `kind` is the fourth field of the Manifest's identity tuple, and it is keyed [`ObjectUnit.kind`].
    return { connectionId, sourceType, sourceObjectId, kind };
  }
}
