import { AccountPlanService } from "../billing/access.service.js";
import { Optional } from "@nestjs/common";
import { Injectable } from "@nestjs/common";
import { DatabaseService } from "../../platform/db/database.module.js";
import type { ConnectionScope } from "../../platform/db/scope/connection-scope.js";
import type { FileFilters } from "../../platform/db/scope/file-filter.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { MAX_RESPONSE_BYTES } from "../ingestion/transport.js";
import { DeliveryBufferService } from "./delivery-buffer.service.js";
import { ManifestFilesRepository } from "./manifest-files.repository.js";

/**
 * **What `GET /api/device/files/download` is allowed to answer**, decided away from HTTP.
 *
 * The four outcomes are a union rather than four thrown exceptions so that the one property this
 * ticket is most likely to break is visible in the type: **nothing here enqueues anything**. A
 * download is a pure read — it consults the Manifest, consults the Buffer, and reports. The miss is
 * *reported* by the Device through `POST /api/device/prepare` and *priced* by the server. which is why that
 * call exists separately at all. and a server seeing misses one at a time cannot tell the
 * first of one from the first of 1 800.
 */

/**
 * **100 MiB**. Over it the file **stays in the Manifest with its size** and
 * the Buffer never stores it: silently omitting the row would leave a person unable to tell an
 * oversized file from one we never saw, which is a worse answer than a refusal that names itself.
 */
export const MAX_DOWNLOADABLE_BYTES = 104_857_600;

/**
 * ⚠ **The system has two size ceilings, they are a pair, and the pair has an invariant: `fetch ≤
 * deliver`.**
 *
 * - **`MAX_RESPONSE_BYTES`** (32 MiB, `ingestion/transport.ts`) — the largest response a Source may
 *   assemble, and therefore the largest object this system can *obtain*. Drive's Extractor refuses
 *   a listed file over it before opening a socket [`sources/google-drive/extractor.ts`].
 * - **`MAX_DOWNLOADABLE_BYTES`** (100 MiB, above) — the largest file a Device may be *handed*, and
 *   therefore the largest the Delivery Buffer will hold.
 *
 * Invert them and the product acquires a permanent dead row: a file we can fetch, hash, export and
 * list in the Manifest, and then refuse to buffer — so `GET /api/device/files/download` answers
 * `file_too_large` forever, on content we already spent a provider's quota to read, and no Prepare
 * can ever clear it. That is not a degraded download, it is a Manifest entry no Device can satisfy
 * and no operator can act on.
 *
 * **Today `32 < 100`, and until now nothing said so and nothing checked it** — the invariant held by
 * coincidence across two files in two modules, either of which could be tuned alone. This asserts it
 * **at import**, so the two numbers are a declared pair and a deploy that breaks it does not boot:
 * `files.controller.ts` loads this module in the api process and `refresh.service.ts` loads it in
 * the worker, so both halves of the failure are covered by the same three lines.
 *
 * ## Why the check lives here rather than beside `MAX_RESPONSE_BYTES`
 *
 * The import has to point one way, and it points the way the invariant reads: the *deliverer* must
 * be able to hold whatever the *fetcher* may produce, so the constraint is a property of delivery
 * and delivery is what reads the other number. The reverse — `ingestion/transport.ts` importing the
 * Vault's ceiling — would make the lowest-level adapter in the read path depend on the module that
 * answers downloads, to check something the adapter neither enforces nor can repair.
 *
 * A `tsc` assertion was preferred and is not available: TypeScript can compare numeric *literals*
 * for equality but has no ordering over them, and encoding 10⁸ as a tuple length is not a check, it
 * is a hostage. `test/size-ceilings.test.ts` holds the falsifiable half — that an inverted pair
 * throws — because the true pair cannot fail while it is true.
 *
 * ⚠ **Drive's 10 MB export cap is not a third member of this family.** It is Google's limit on
 * exporting *native* files, which report no `size` at all, so no pre-check can ever fire for them;
 * it is prose in `drive-api.ts` plus `errors.ts`'s `fileNotExportable → forbidden` mapping, and
 * turning it into a constant here would be a number this code cannot act on.
 */
export function assertFetchCeilingFitsInsideDelivery(fetchBytes: number, deliverBytes: number): void {
  if (fetchBytes > deliverBytes) throw new SizeCeilingsDisagree(fetchBytes, deliverBytes);
}

/** Thrown at import when the pair is inverted. A boot that cannot deliver what it can fetch. */
export class SizeCeilingsDisagree extends Error {
  constructor(fetchBytes: number, deliverBytes: number) {
    super(
      `a Source may assemble ${fetchBytes} bytes but a Device may only be handed ${deliverBytes} — every file ` +
        "between the two would be listed in the Manifest, cost a provider's quota to read, and answer " +
        "file_too_large forever",
    );
    this.name = "SizeCeilingsDisagree";
  }
}

assertFetchCeilingFitsInsideDelivery(MAX_RESPONSE_BYTES, MAX_DOWNLOADABLE_BYTES);

/**
 * What a Device is told to wait before asking again for content that is absent.
 *
 * And on this
 * route there is no job, by construction. the download did not enqueue one. So this number is a
 * hint meaning "go and report this through Prepare, which will tell you the real interval", and the
 * real interval is the one `POST /api/device/prepare` answers from the job it enqueued or joined.
 */
export const MISS_RETRY_AFTER_SECONDS = 30;

export type FileDelivery =
  | {
      readonly outcome: "streaming";
      readonly path: string;
      readonly sizeBytes: number;
      /** Unconsumed, and it must stay that way until it reaches the socket. */
      readonly body: ReadableStream<Uint8Array>;
    }
  /** No such row in this Device's slice of the Manifest — a `404`, and nothing to prepare. */
  | { readonly outcome: "not-in-manifest" }
  /**
   * In the Manifest, and with no content identity to deliver — the ninth outcome's row. A `404` like `not-in-manifest`, and a **separate arm** so the two are
   * distinguishable in a log: one says *we have never heard of this path*, the other says *we know
   * exactly which object this is and the provider will not give us its content*. A Device does not
   * normally reach it — `GET /api/device/manifest` does not list a row with no hash — so an occurrence is
   * a Device asking after a path it remembers from before the object became undeliverable.
   */
  | { readonly outcome: "not-deliverable" }
  /** Listed, sized, and undeliverable — `file_too_large`, permanently, and never a `503`. */
  | { readonly outcome: "too-large"; readonly sizeBytes: number }
  /** In the Manifest, not in the Buffer — the ordinary miss, `503` + `Retry-After`. */
  | { readonly outcome: "not-buffered"; readonly retryAfterSeconds: number };

@Injectable()
export class FileDeliveryService {
  readonly #database: DatabaseService;
  readonly #buffer: DeliveryBufferService;

  constructor(database: DatabaseService, buffer: DeliveryBufferService, @Optional() private readonly access?: AccountPlanService) {
    this.#database = database;
    this.#buffer = buffer;
  }

  /**
   * The Manifest first, the Buffer second, and the size check between them.
   *
   * The order is load-bearing in one place: **an oversized file is refused before the Buffer is
   * consulted**, so it answers `file_too_large` rather than the `503` its permanent absence from
   * the Buffer would otherwise produce. A `503` would be an invitation to prepare something that
   * can never be prepared.
   */
  async open(
    scope: VaultScope,
    connections: ConnectionScope,
    fileFilters: FileFilters,
    path: string,
  ): Promise<FileDelivery> {
    await this.access?.assertVault(scope.vaultId);
    const file = await new ManifestFilesRepository(this.#database.db).findByPath(scope, connections, path, fileFilters);
    if (!file) return { outcome: "not-in-manifest" };
    // ⚠ **Listed and undeliverable**. A row with no content identity
    // has no Buffer object to open and never will, so the `503` the miss path would answer is an
    // invitation to prepare something that can never be prepared — the eternal-retry loop again.
    // `not-buffered` is still the answer for a row that carries a *stale* hash beside its reason,
    // because that one really is a miss and `POST /api/device/prepare` is where it gets its permanent `gone`.
    if (file.contentHash === null || file.sizeBytes === null) return { outcome: "not-deliverable" };
    if (file.sizeBytes > MAX_DOWNLOADABLE_BYTES) return { outcome: "too-large", sizeBytes: file.sizeBytes };

    const opened = await this.#buffer.open(scope, file.contentHash);
    if (!opened) return { outcome: "not-buffered", retryAfterSeconds: MISS_RETRY_AFTER_SECONDS };

    // `sizeBytes` is the Manifest's, not the store's: it is what the Device was listed and what it
    // is diffing against. They agree unless something went wrong, and when they disagree the
    // Manifest is the one a Device can check.
    return { outcome: "streaming", path: file.path, sizeBytes: file.sizeBytes, body: opened.body };
  }
}
