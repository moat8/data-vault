import { READ_FAILURE_KINDS, type UnretrievableReasonWire } from "@moat8/contract";
// The one thing this file imports from a Source's world, and it is imported rather than restated for
// `Unretrievable.code`'s reason one line down: a census entry is an address plus an opaque string,
// the value the port defines and the runtime compares, and a second spelling of it here would be a
// type two files have to be kept in agreement about.
import type { ObjectIdentity, StoredObjectFacts } from "./manifest-files.repository.js";
import type { CensusEntry, ObjectRef, ReceivedProof, OccurrenceProof } from "../ingestion/source-plugin.js";

/**
 * **A read as a bounded, completable thing with a completeness outcome**. It exists here, as a
 * type, because reconciliation's three gates are decisions about *this value* and nothing else.
 *
 * In the prototype `createExportRun` lived inside `exportEntities`, which ran per **batch** of
 * entities arriving at `/internal/export/entity-batch` — so no component anywhere owned the
 * boundary of a sync, and "4 289 export runs, p50 0.0 s" was counting batches. The boundary is
 * owned here instead, and by L4 it will be produced by the Source Runtime, which owns
 * the read and its outcome vocabulary. Nothing in this file knows what a Source is; that is the
 * point.
 */

/**
 * **A census entry as the runtime hands it on: the plugin's address and version, stamped with the
 * `sourceType` the delete matches on**.
 *
 * `CensusEntry` is the *port's* spelling and is deliberately narrower — a plugin names an object
 * inside its own Source and has no business restating which Source that is, exactly as `ObjectRef`
 * does not. But `deleteAbsentFromConnection` matches on `(source_type, source_object_id, kind)`, and
 * `ReconciliationService` is handed a `ConnectionEnumeration` and no plugin, so the one place that
 * knows both the census and the `sourceType` is `SourceRuntime` — which is already the only thing
 * allowed to construct the field below. The stamp therefore happens where the knowledge is, and this
 * type is what makes a census entry satisfy `ObjectIdentity` without inventing a `path` it does not
 * have.
 */
export type CensusRecord = CensusEntry & { readonly sourceType: string };

/** Identity-only edges are resolved inside the guarded reconciliation transaction. */
export interface FileExclusion {
  readonly artifacts: readonly ObjectIdentity[];
  readonly received?: ReceivedProof;
  readonly occurrence?: OccurrenceProof;
}
export interface FileMembership {
  readonly parent: ObjectIdentity;
  readonly child: ObjectIdentity;
}
export type FileExpectation = ObjectIdentity & StoredObjectFacts;
export interface FileAlias {
  readonly target: ObjectRef & { readonly segments: readonly string[]; readonly version: string };
  readonly donor: ObjectRef;
  readonly snapshot: { readonly prefix: string; readonly expected: readonly FileExpectation[]; readonly proof: unknown };
  readonly occurrence: OccurrenceProof;
}
export interface GuardedFileAlias extends FileAlias {
  readonly sourceType: string;
  readonly path: string;
  readonly received: ReceivedProof;
}
export interface OccurrenceRetirement {
  readonly expected: FileExpectation;
  readonly occurrence: OccurrenceProof;
}
interface ParentGuards {
  /** Replayable proof for an independently completed census parent, including portion landing. */
  readonly checkpoint?: true;
  readonly received?: ReceivedProof;
  readonly expectedPendingParent?: FileExpectation;
  readonly retirements?: readonly OccurrenceRetirement[];
}
export type ParentCompletion =
  | (ParentGuards & { readonly parent: ObjectIdentity; readonly children: readonly ObjectIdentity[]; readonly settlement: null })
  | (ParentGuards & { readonly parent: ObjectIdentity; readonly children: readonly FileExpectation[]; readonly settlement: { readonly version: string; readonly expectedParent: FileExpectation } });

/** What every enumerated object knows about itself, whether or not its content was handed over. */
interface EnumeratedObjectIdentity {
  /** The plugin that produced it. Half of the identity tuple. */
  readonly sourceType: string;
  /**
   * The provider-side object id. **Provider-derived, never generated**: the
   * prototype's `crypto.randomUUID()` fallback made the identity index unmatchable, which silently
   * degraded identity to path-keyed and turned a changed title into delete-plus-create on the
   * user's disk. A Source that cannot produce one is thereby declaring `prepare: wholeConnection`.
   */
  readonly sourceObjectId: string;
  readonly kind: string;
  /** Where it lands in the Vault folder. Unique within the Vault, enforced by the database. */
  readonly path: string;
  /**
   * ⚠ **The provider's version of this object at the moment it was read — the census's whole change
   * detection, and the field that was missing under it**.
   *
   * A census is a listing-only pass: it names every object the Connection holds and fetches none of
   * them, and it decides what to fetch by comparing each `CensusEntry.version`
   * (`ingestion/source-plugin.ts`, where the value's opacity and its purity law are written out)
   * against the version stored beside the object's last-known bytes.  Without this field a census finds every
   * *new* object and every *absent* one and **never a changed one** — a mailbox that quietly stops
   * updating, which is the exact failure the census was built to prevent, arriving through the
   * census.
   *
   * It rides on the identity rather than on the delivered arm, so an `UnretrievableObject` carries
   * one too. That is not symmetry for its own sake: a thread too large to fetch is named, stored
   * with its version, and thereafter compares *unchanged* — where a row with no version is one every
   * census calls changed and every read re-attempts, forever.
   *
   * **`undefined` means this read had no version to offer**, and it is the honest answer for every
   * read that is not a census's: a walking Source produces bytes and no version, and an addressed
   * repair fetches one object without having listed anything. It is **not** the same as `null` in the
   * column — `upsertByIdentity` leaves a stored version alone when the read has none, because a
   * repair that erased it would cost a re-fetch of that object on every later census.
   */
  readonly version: string | null | undefined;
}

/** The ordinary case: the read has the bytes, and the Manifest can hold their identity. */
export type DeliveredObject = EnumeratedObjectIdentity & {
  readonly contentHash: string;
  readonly sizeBytes: number;
  readonly unretrievable?: undefined;
};

/**
 * ⚠ **An object we listed and will never be handed** — the Manifest's side of the Source Runtime's
 * ninth outcome.
 *
 * A Google Doc past Drive's 10 MB export cap is enumerated like any other file: it has a name, a
 * folder, a kind and a provider id. What it does not have, and can never be given, is a
 * **`contentHash`** — the read never saw a byte of it, and there is no honest number to write. So
 * the field is *absent from the type*, not filled with a sentinel: a placeholder hash would be
 * compared against a real one on the next read, would key a `buffer_objects` row nothing can store,
 * and would be served to a Device as a diff key for content that does not exist.
 *
 * `sizeBytes` goes with it, and for the same reason twice over: it is `content.byteLength` and
 * there is no content, and **native Google files carry no `size` at all** in Drive's own file
 * resource, so even the provider cannot supply one.
 *
 * What this variant buys is the difference between *undeliverable* and *deleted* — the exact
 * confusion the vendor we are leaving shipped, where a document that outgrew the limit stopped
 * being emitted and the next full sync's cleanup called it an orphan. Here it is emitted, it stays
 * in the Manifest, reconciliation keeps its row, and `POST /api/device/prepare` answers `gone` for it: the
 * person can see the file exists and why it is not on their disk.
 */
export type UnretrievableObject = EnumeratedObjectIdentity & {
  readonly contentHash?: undefined;
  readonly sizeBytes?: undefined;
  readonly unretrievable: Unretrievable;
};

/**
 * **Why an object's content will never arrive — a verdict and a sentence, and they have different
 * readers**.
 *
 * `detail` is the provider's own words, kept verbatim because an operator reading a log wants
 * exactly that, and because it is where a reason nobody has classified yet is found and named.
 * `code` is the closed verdict, and it is the only half a **Device** is ever given: a client that
 * rendered a provider's string would render text we do not control, cannot translate, cannot keep
 * stable across the provider's copy changes, and cannot stop from carrying somebody's file name
 * into a terminal and a log file on disk.
 */
export interface Unretrievable {
  /**
   * The wire's own type, imported rather than restated [`@moat8/contract`,
   * `unretrievableReasonSchema`]. One spelling, checked by the compiler: a second enum here and a
   * test asserting the two agree would be a rule a refactor can break between releases, and this
   * value crosses to a Device unchanged, so there is no domain-versus-wire distinction to preserve.
   */
  readonly code: UnretrievableReasonWire;
  /** The provider's own sentence. Never empty; never sent to a Device. */
  readonly detail: string;
}

/** One object a read returned, in the Manifest's vocabulary and no wider. */
export type EnumeratedObject = DeliveredObject | UnretrievableObject;

/** Narrows to the variant that has bytes behind it. The one branch every consumer of a read makes. */
export function isDelivered(object: EnumeratedObject): object is DeliveredObject {
  return object.unretrievable === undefined;
}

/**
 * **How much of the Connection this read covered** — reconciliation's second gate, as data.
 *
 * - `full-connection` — every object the Connection holds was enumerated. The only value that may
 *   reconcile.
 * - `incremental` — a cursor-driven read. A cursor cannot distinguish "not returned because
 *   unchanged" from "not returned because deleted", so what it did not return is *unknown*, not
 *   absent.
 * - `addressed-object` — `prepare: byObject` returned one object. It is not an enumeration at all, and the ADR notes this one is "checkable in code" — this union is where.
 */
export type EnumerationCoverage = "full-connection" | "incremental" | "addressed-object";

/**
 * The result of one read. A discriminated union rather than a `completed: boolean` beside an
 * object list, so "failed half-way, and here are the objects it did get" cannot be handed to
 * reconciliation as though it were an answer — the shape refuses before the code does.
 */
export type EnumerationResult =
  | {
      readonly outcome: "completed";
      readonly coverage: EnumerationCoverage;
      readonly objects: readonly EnumeratedObject[];
      /**
       * ⚠ **Every object the provider holds, named and not fetched — and its presence is the claim
       * that the list is complete**.
       *
       * A census Source (`enumeration: { kind: "census" }`) lists its whole corpus far more cheaply
       * than it renders it, so a read of one produces two things: the objects it actually fetched,
       * in `objects`, and the addresses of *everything*, here. It is what lets reconciliation know
       * what exists without the read having carried the corpus, which is the second sufficient input
       * to the deletion permit — `full-connection` coverage is no longer the only way to earn one.
       *
       * **Presence is completeness.** There is no `censusComplete: boolean` beside the array to
       * disagree with it: a census that broke part-way is **absent**, which is this union's own
       * discipline applied a second time (the same reason the failed arm's list is named
       * `partialObjects` and not `objects`).
       *
       * ⚠⚠ **Only the runtime may construct this field, and only from an iterator that ended on its
       * own terms.** This is the one place in the design where the direction of failure flips from
       * *refuses to delete* to *deletes wrongly*: a census that is present but truncated grants the
       * permit over a **prefix** of the corpus, and reconciliation then removes every row the walk
       * had not reached — the prototype's 780 destroyed artifacts, arriving through the mechanism
       * built to stop them. So it is carried the way `EnumerationEnding` already is: derived by
       * `SourceRuntime` from the pass, never passed in beside it, so no call site can assemble one
       * without having answered the question — `SourceRuntime.#censusOnce` builds it from an
       * iterator that ended on its own terms and `#completed` is the only thing that puts it here.
       *
       * **`undefined` is every read that is not a census's**, and it is also a census Source's read
       * that **declined** (the provider said nothing has changed), that **threw** part-way, or that
       * was **aborted**. All four are the same sentence to a reader — *this read is not evidence
       * about what exists* — which is why they are one absence rather than four flags.
       */
      readonly census?: readonly CensusRecord[];
      /** Runtime-validated exact retirement candidates; no Connection-wide absence inference. */
      readonly boundedCensus?: { readonly retiredParents: readonly FileExpectation[]; readonly scopes: readonly import("../ingestion/source-plugin.js").BoundedCensusScope[]; readonly catalog?: readonly string[] };
      /** Exact ordinary-file exclusions validated by Runtime; never inferred from absence. */
      readonly fileExclusions?: readonly FileExclusion[];
      readonly memberships?: readonly FileMembership[];
      readonly parentCompletions?: readonly ParentCompletion[];
      readonly aliases?: readonly GuardedFileAlias[];
      readonly durableReceivedProgress?: boolean;
      /** Runtime-derived received parent identities whose internal NULL/canonical transition is not a Device change. */
      readonly silentVersions?: readonly ObjectIdentity[];
      /** Exact requested parents proven absent by complete addressed discovery, never a census. */
      readonly exactParentsGone?: readonly ObjectIdentity[];
    }
  | {
      readonly outcome: "failed";
      readonly coverage: EnumerationCoverage;
      /**
       * What the read *had* when it broke. **Reconciliation writes none of it**, and it is named
       * `partialObjects` so no call site can mistake it for `objects`: reconciling half an
       * enumeration deletes half the Manifest, and a fully-managed client folder then deletes half
       * the user's files. It is here for a log line and for the run accounting L4 will want.
       */
      readonly partialObjects: readonly EnumeratedObject[];
      readonly reason: string;
      /**
       * **Why, as one closed word** — the classifier's own `kind`, or one of two of ours for
       * failures no classifier saw. `reason` beside it is prose for a log line; this is what a
       * column, a metric and a board can hold. The vocabulary is `READ_FAILURE_KINDS` and a test
       * keeps it equal to the classifiers' [`source-outcome.ts`].
       */
      readonly kind: ReadFailureKind;
    };

/**
 * Every word a failed read can be filed under — defined in `@moat8/contract` beside the analytics
 * catalogue that sends it, so there is one list. The first nine are the
 * classifiers' `SourceOutcome` kinds, a copy rather than an import so `vault/` does not reach into
 * `ingestion/`; `test/read-failure-kinds.test.ts` asserts the copy equals the original.
 */
export { READ_FAILURE_KINDS };

export type ReadFailureKind = (typeof READ_FAILURE_KINDS)[number];

/** One Connection's read, which is the unit reconciliation replaces. */
export interface ConnectionEnumeration {
  readonly connectionId: string;
  readonly result: EnumerationResult;
}
