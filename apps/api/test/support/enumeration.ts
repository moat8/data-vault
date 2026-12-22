import { createHash } from "node:crypto";
import type { UnretrievableReasonWire } from "@moat8/contract";
import type { ReadFailureKind,
  CensusRecord,
  ConnectionEnumeration,
  EnumeratedObject,
  EnumerationCoverage,
} from "../../src/modules/vault/enumeration.js";

/**
 * **The factory that plays the part of a Source**.
 *
 * It builds `ConnectionEnumeration` values and nothing else. It does **not** write rows, does not
 * open a transaction, and knows nothing about the Manifest — it produces the same value L4's
 * Fixture Source will produce, and hands it to the same `ReconciliationService.reconcile`. That is
 * the seam this ticket was measured on: if the Fixture needs a second, parallel path into the
 * Manifest, this layer was built wrong.
 */

/** A plausible content hash for a body of text. Real hashing, so two different bodies differ. */
export function contentHashOf(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}

export interface ObjectOptions {
  readonly sourceObjectId: string;
  readonly path: string;
  /** Hashed into `content_hash`; changing it is what a *content* change looks like to a Device. */
  readonly body?: string;
  readonly kind?: string;
  readonly sourceType?: string;
  readonly sizeBytes?: number;
  /** The census's opaque version, `undefined` for every read that fetched the bytes. */
  readonly version?: string;
}

export function anObject(options: ObjectOptions): EnumeratedObject {
  const body = options.body ?? `body of ${options.sourceObjectId}`;
  return {
    sourceType: options.sourceType ?? "fixture",
    sourceObjectId: options.sourceObjectId,
    kind: options.kind ?? "note",
    path: options.path,
    contentHash: contentHashOf(body),
    sizeBytes: options.sizeBytes ?? Buffer.byteLength(body),
    // What every enumerating read supplies today: a version is a census's answer, and this factory
    // stands in for a Source that fetched the bytes.
    version: options.version,
  };
}

/**
 * **An object a read listed and will never be handed** — the Source Runtime's ninth outcome, as it
 * reaches the Manifest.
 *
 * It takes no `body` and returns no `contentHash`, and that absence is the whole shape: a Google
 * Doc past Drive's export cap was enumerated with a path and a kind and not one byte of content, so
 * there is no hash to write and nothing to invent one from.
 */
export function anUnretrievableObject(
  options: Omit<ObjectOptions, "body" | "sizeBytes"> & {
    readonly detail?: string;
    readonly code?: UnretrievableReasonWire;
  },
): EnumeratedObject {
  return {
    sourceType: options.sourceType ?? "fixture",
    sourceObjectId: options.sourceObjectId,
    kind: options.kind ?? "note",
    path: options.path,
    version: options.version,
    unretrievable: {
      code: options.code ?? "too_large",
      detail: options.detail ?? "Drive answered 403 exportSizeLimitExceeded — This file is too large to be exported.",
    },
  };
}

/**
 * A read that **completed** and covered the **whole Connection** — the only shape reconciliation
 * may act destructively on.
 */
export function aCompletedFullEnumeration(
  connectionId: string,
  objects: readonly EnumeratedObject[],
): ConnectionEnumeration {
  return { connectionId, result: { outcome: "completed", coverage: "full-connection", objects } };
}

/**
 * ⚠ **A read whose coverage is `incremental` and which may delete anyway** — a **census**.
 *
 * The second sufficient input to the deletion permit: the read named every object the Connection
 * holds without fetching any of them, so it is evidence about *what exists* even though it rendered
 * almost none of it. `SourceRuntime.#coverage` never answers `full-connection` for a census Source,
 * so this pairing — `incremental` beside a present `census` — is what every census read really looks
 * like, and a factory that produced `full-connection` here would be testing a shape nothing emits.
 *
 * ⚠ In production this value is **unconstructable outside the runtime**, and deliberately so: a
 * census that is present but truncated grants the permit over a prefix of the corpus. This factory is
 * the test's licence to forge one, which is exactly what a test of reconciliation needs and exactly
 * what no other caller may have.
 */
export function aCompletedCensusEnumeration(
  connectionId: string,
  census: readonly CensusRecord[],
  objects: readonly EnumeratedObject[] = [],
): ConnectionEnumeration {
  return { connectionId, result: { outcome: "completed", coverage: "incremental", objects, census } };
}

/** One line of a census: an address, a version, and the `sourceType` the delete matches on. */
export function aCensusEntry(options: {
  readonly sourceObjectId: string;
  readonly version?: string;
  readonly kind?: string;
  readonly sourceType?: string;
}): CensusRecord {
  return {
    sourceType: options.sourceType ?? "fixture",
    sourceObjectId: options.sourceObjectId,
    kind: options.kind ?? "note",
    version: options.version ?? "v1",
  };
}

/**
 * A read that completed but covered less than the Connection — an incremental page, or an
 * addressed single-object read. It may update rows; it may never delete one, because a cursor
 * cannot distinguish "unchanged" from "deleted" and an addressed read is not an enumeration.
 */
export function aCompletedPartialEnumeration(
  connectionId: string,
  coverage: Exclude<EnumerationCoverage, "full-connection">,
  objects: readonly EnumeratedObject[],
): ConnectionEnumeration {
  return { connectionId, result: { outcome: "completed", coverage, objects } };
}

/**
 * A read that **failed part-way**, carrying the objects it had got. Reconciliation writes none of
 * them. reconciling half an enumeration deletes half the Manifest, and a fully-managed client
 * folder then deletes half the user's files.
 */
export function aFailedEnumeration(
  connectionId: string,
  partialObjects: readonly EnumeratedObject[],
  reason = "the provider stopped answering half way through",
  kind: ReadFailureKind = "fatal",
): ConnectionEnumeration {
  return {
    connectionId,
    result: { outcome: "failed", coverage: "full-connection", partialObjects, reason, kind },
  };
}
