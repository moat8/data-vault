import type { SourceOperation } from "./source-operation.js";
import type { SourceInstructions } from "../vault/instructions.js";
import type { SourceAdmissionWordsWire, SourceInstallGuideWire, SourcePairingWordsWire } from "@moat8/contract";
import type { z } from "zod";
import type { Normalizer } from "../export/vault-file.js";
import type { AuthKind } from "./auth-kind.js";
import type { Entity } from "./entity.js";
import type { RequestBudgetDeclarations } from "./request-budget.js";
import type { Resumable } from "./resumable.js";
import type { ErrorClassifier } from "./source-outcome.js";
import type { ReadMode, SourceSession } from "./source-session.js";
import type { ManifestFileFacts, ManifestFlatFile, ManifestFilePage, ManifestFilePageQuery } from "../vault/manifest-files.repository.js";
import type { ReceivedDayRef, ReceivedDayChange } from "../connections/received-store.js";
import type { FileAlias, OccurrenceRetirement } from "../vault/enumeration.js";

/**
 * **A Source is one object with fourteen slots, and omitting one does not compile**.
 *
 * That last clause is exit criterion 2, and it is the difference between a registry and a
 * convention. A convention is a list in a document that a reviewer checks; a registry is a type the
 * compiler checks, and the failure lands on the author who forgot rather than on the user whose
 * Source enumerated nothing. `source-runtime-type-invariants.ts` holds one `@ts-expect-error` per
 * slot — fourteen of them — so *every* slot's requiredness is proved individually, and
 * `pnpm typecheck` goes red the day one becomes optional.
 *
 * | Slot | What it is |
 * |---|---|
 * | `sourceType` | the catalog key |
 * | `display` | the name and the one line a connect screen renders [ruled 2026-08-06] |
 * | `authKind` | which strategy, plus its parameters — never its own flow |
 * | `configSchema` | a Zod object; drives validation, types and the connect form |
 * | `extractor` | knows the provider's API; produces `Entity`; **never holds a credential** |
 * | `normalizer` | `Entity` → vault File(s), path and content **fused** |
 * | `enumeration` | `alwaysFull` \| `incremental` \| `census` \| `pushOnly` |
 * | `prepare` | `byObject` \| `wholeConnection` |
 * | `errorClassifier` | provider error → the runtime's outcome vocabulary |
 * | `budget` | the numbers, **one declaration per API host** |
 * | `providerAccount` | which account at the provider this Connection reads  |
 * | `selection` | its in-Source browse tree, or `null`  |
 * | `minReadInterval` | how often it is willing to be read  |
 * | `longReads` | whether its reads get the `refresh-long` lane — **temporary**  |
 *
 * **The set is open by design**. A fifteenth slot is a property added
 * to `SourcePluginSlots` below and a directive added to the invariants file — not a redesign, not a
 * new base class, and not a change to the runtime's shape. The boundary rule that keeps it that
 * way is checkable in a diff: *adding a Source must require zero edits to the runtime*.
 *
 * ⚠ **The thirteenth arrived, and it is `display`**.  The owner reversed the refusal, so the warning came due and was discharged rather
 * than waived: the shape **was** re-read against this addition and left as it is, because `display`
 * is the one kind of slot that argues for the design instead of against it — it is data with no
 * behaviour, read by one route, and it exists so that adding a Source stays *zero edits outside the
 * plugin*, which is the property the whole port is for.  **A fourteenth is the next signal, and it does not get this defence.**
 *
 * ## ⚠ The fourteenth arrived, and it is `minReadInterval`
 *
 * The signal came due and the warning above is **spent**. `minReadInterval` does not claim
 * `display`'s defence and does not need to — it claims the other one. The only other place a
 * per-Source read interval can live is a table of source types inside `RefreshService`, and
 * *adding a Source must require zero edits to the runtime* is the boundary rule the whole port is
 * checkable by: static data read at one call site is a smaller thing than the first Source-shaped
 * `switch` in the refresh path. **A fifteenth gets neither defence — both are now used up** — and
 * that still holds after the recount below, which leaves the port at fourteen.
 *
 * The
 * fourteenth is now `longReads`. It claims
 * `minReadInterval`'s defence — static data read at the fan-out's one registry lookup, instead of a
 * list of source types in `RefreshService` — and one more: **it carries its own removal condition**,
 * written on the slot.
 *
 * ## One of the fourteen is required **with an explicit `null`**
 *
 * `selection` is `T | null` and not optional, which is the section below applied to one more slot:
 * an optional one makes *"forgot"* and *"decided not to"* the same diff.
 *
 * ## A declaration is a discriminant, not a label — and there are now two of them
 *
 * Because under that rule "forgot" and "decided not to" are indistinguishable in
 * review. So the union below runs the implication the *other* way: declaring `prepare: 'byObject'`
 * is what makes `extractor.fetchObject` required, and declaring `wholeConnection` is what makes it
 * absent. The declaration decides, and the compiler enforces the consequence.
 *
 * `enumeration: { kind: 'census' }` is the same idiom applied a second time, and it is the reason
 * `SourcePlugin` below is three arms rather than two: it makes `extractor.census` required,
 * `extractor.fetchObject` required, `prepare: 'byObject'` required and `extractor.enumerate`
 * **absent**. Nothing was added to `SourcePluginSlots` to do it, so
 * it cost the port no slot and spent no warning — the fourteenth was spent by `minReadInterval`,
 * and by nothing before it.
 */

/**
 * **How a Source discovers what exists**.
 *
 * - **`alwaysFull`** — every read walks the whole corpus, and pays the corpus for the privilege.
 * - **`incremental`** — a cursor-driven read. A cursor cannot distinguish *not returned because
 *   unchanged* from *not returned because deleted*, so what it did not return is unknown rather than
 *   absent, and such a read never earns the deletion permit on its own.
 * - **`census`** — the Source can **list** its corpus far more cheaply than it can **render** it, so
 *   a read names every object the Connection holds with a `version` and fetches only what the
 *   version diff says changed. Declaring it is what makes `extractor.census` and
 *   `extractor.fetchObject` required, `prepare: "byObject"` required, and `extractor.enumerate`
 *   absent — `CensusExtractor` below is where each of those is argued.
 * - **`pushOnly`** — the provider tells us; we never walk the provider, we walk what it pushed to us,
 *   through the session's received-content adapter. It carries a
 *   {@link PushDelivery}: how the provider is pointed at this server, which is what the connect path
 *   registers.
 *
 * ## ⚠⚠ `incremental` has no deletion clock, and has not had one since `fullEveryMs` was deleted
 *
 * A Source declaring it reads full **exactly once** — `#initialMode` with a null cursor — and
 * thereafter reads incrementally for ever, so it never earns the deletion permit again unless
 * somebody narrows its selection (`force_full_next_read` is the only remaining input to
 * `RefreshService.#mustReadInFull`, and its one writer is the config write). `fullEveryMs` was the
 * thing that made a later read full without anybody asking. **Do not declare this arm until a
 * replacement exists**: `census` earns the permit on every read, and `alwaysFull` earns it on every
 * read at no extra provider cost when a Source's listing *is* its content.
 *
 * Nothing shipped declares `incremental` today, so nothing is broken — but the arm is wired,
 * integration-tested and inviting [`test/integration/incremental-reads.test.ts`, whose own comment
 * names the cost: *"a deletion it did not see waits for something to **ask** for a full read"*].
 * *Rejected: refusing the arm at registration* — it is correct for a provider whose listing is not
 * its content, and a paragraph read at the point of declaration does the same job without
 * foreclosing it.
 *
 * ## ⚠ There is no `fullEveryMs`, and deleting it *was* the answer
 *
 * The `incremental` arm carried `fullEveryMs: number` — *"re-read this Source in full every N
 * milliseconds"* — and Drive set it to 24 hours. The field is **gone**, not retuned, and the ruling
 * that removed it is the one worth keeping in front of whoever wants it back: **a periodic full
 * re-download is insurance against our own bugs, not a mechanism.** It was only ever load-bearing
 * because it did four jobs at once, and three of them now have an owner that is not a clock:
 *
 * | What the timer was doing | What does it now |
 * |---|---|
 * | the deletion clock | the census, on every read — so deletion latency is the pulse interval. ⚠ **For a Source that declares `incremental` rather than `census` or `alwaysFull`: nothing, and that is the hole named above**  |
 * | discovering a new object | the census diff: an address the Manifest does not hold |
 * | detecting a changed object | the version diff, recomputed from the provider, depending on no stored cursor still being alive |
 * | repairing **our own** stale rendering | ⬇ the only residue |
 *
 * *"our own changes clear it via a
 * one-line migration, not a slot nobody would remember to bump"*. Attached to the commit that
 * caused it, greppable and dated; a clock pays it every N hours forever whether or not anything is
 * owed, and cannot pay it *sooner* when something is.
 *
 * ## ⚠ The prescription is **two** statements for a census Source, and one of them is the cursor
 *
 * This paragraph read *"a change to a renderer nulls `manifest_files.source_version` for that
 * `source_type`"* and stopped there, and that repairs **nothing** on the very Source it was written
 * for. A census Source's `connections.cursor` is a **quiescence token**, not
 * a position: `census` compares it against the provider's current one and returns `undefined` when
 * they agree — one call, zero writes, no listing at all. So a quiet mailbox declines to census, the nulled versions are never compared against
 * anything, and not one file is re-rendered. Nothing else would have caught it either:
 * `#mustReadInFull` reads only `force_full_next_read`, and no migration sets that.
 *
 * **A renderer change therefore ships both of these, in the migration that ships it:**
 *
 * ```sql
 * update manifest_files set source_version = null where source_type = '<source>';
 * update connections set cursor = null where source_type = '<source>';
 * ```
 *
 * The first is *what the diff compares*; the second is *whether the diff runs at all*. Dropping the
 * token costs exactly one extra census — a listing pass, no bodies — because the read re-captures it
 * before the walk, and `toConnectionView` answers `census` for such a Source ahead of every
 * cursor-shaped reason, so it owes the dashboard no `cursor_reset` beside it.
 *
 * **Gmail exception:** Gmail now pairs a Source-local renderer
 * revision in its quiescence token and parent versions. Old tokens force a census, and old parent
 * versions force bounded discovery while current attachment versions remain reusable. Its CID fix
 * therefore needs no reset migration. This is not a shared revision protocol for other Sources.
 *
 * **For a Source with no census the first statement is the no-op**, and it is the arm this table's
 * residue row actually came from: an ordinary enumerating read writes no `source_version` at all, so
 * every one of its Manifest rows already holds `null` and nulling it again changes nothing. Its
 * repair is the second statement alone — a null cursor is what `#initialMode` reads as `full`, and a
 * full walk re-renders every object it returns. Such a migration should stamp `connections.cursor_reset`
 * in the same statement, or the dashboard will say `never_read` about a Connection that has been
 * read for months.
 *
 * *Rejected: `update connections set force_full_next_read = true`.* It works, and it costs the
 * column its one-writer property: `updateConfig` is the only writer by design, `cursor_reset`'s
 * comment and `syncModeReason`'s `selection_changed` both say so, and a migration writing it would
 * tell a person they had narrowed a selection they never touched.
 *
 * *Rejected: `fullEveryMs` → 7 days.* It keeps a number nobody can derive, which is a number
 * somebody guesses; and with the project deployed nowhere there is no compatibility reason to keep a
 * field whose job has been taken away.
 *
 * The consequence for a Source that is still `incremental`: it re-reads in full when
 * `connections.force_full_next_read` says so — `RefreshService.#mustReadInFull`'s whole remaining
 * rule, and that class no longer holds a clock at all — or when a migration of ours has taken its
 * position away.
 */
export type EnumerationDeclaration =
  | { readonly kind: "alwaysFull" }
  | { readonly kind: "incremental" }
  | { readonly kind: "census"; readonly bounded?: BoundedCensusDeclaration }
  | { readonly kind: "pushOnly"; readonly delivery: PushDelivery };

/** Opt-in authority over dated parents; identity syntax stays in the Source. */
export interface BoundedCensusDeclaration {
  readonly decodeParent: (ref: ObjectRef) => { readonly containerId: string; readonly day: string; readonly retainedDay?: string } | undefined;
}
export interface BoundedCensusScope {
  readonly containerId: string;
  readonly fromDay: string;
  readonly throughDay: string;
  readonly parents: readonly ObjectRef[];
}
export interface ArchiveSlice {
  readonly channelId?: string;
  readonly fromDay: string;
  readonly throughDay: string;
  readonly onDiscovered: (scope: { readonly fromDay: string; readonly throughDay: string; readonly nextThroughDay: string | null; readonly providerLimited: boolean }) => void;
}

/**
 * ⚠ **How a push Source's provider is pointed at this server — a member of the `pushOnly` arm, not a
 * slot**.
 *
 * A delivery exists only because the enumeration is push, so it lives on that arm and costs the port
 * no fifteenth slot. Every member but the two constants takes a `SourceSession` — the same authorized,
 * host-restricted, budgeted transport an Extractor gets — so the plugin makes the provider calls and
 * never holds the credential, and the Connections module writes every row [a plugin is a value with
 * no database, below].
 *
 * The connect path calls them in one order and that order is the property: `registeredEndpoint`
 * inside the probe, before anything is written; `register` between short admission commits under
 * provider-account serialization, with a sealed pending operation for uncertain outcomes.
 *
 * The disconnect calls the other pair, **after its transaction commits** and on the credential it read
 * under the Connection's lock: `registeredEndpoint`, then
 * `unregister` only when the provider still delivers to this deployment's origin. Both are best-effort:
 * the archive is already gone, and a failure is one warning.
 */
export interface PushDelivery {
  /** The path the provider delivers to, on this server's public origin. One constant, mounted by the webhook route. */
  readonly endpointPath: string;
  /** Will the provider deliver to this origin at all? Telegram: `https:` on port 443, 80, 88 or 8443. */
  readonly acceptsOrigin: (origin: URL) => boolean;
  /** Where the provider delivers now, or `null` when nowhere. Read-only. */
  readonly registeredEndpoint: (session: SourceSession) => Promise<string | null>;
  /** The provider write that points delivery at `endpoint`, with `secret` as its shared secret. */
  readonly register: (session: SourceSession, to: { readonly endpoint: string; readonly secret: string }) => Promise<void>;
  /**
   * Undo our registration after disconnect or fenced compensation. Explicit disconnect drops queued
   * updates; registration compensation preserves them. Never unregister another holder.
   */
  readonly unregister: (session: SourceSession, options?: {readonly preservePendingUpdates: boolean}) => Promise<void>;
}

/** A provider's definitive rejection, distinct from a registration whose response was lost. */
export class PushRegistrationRejected extends Error {
  constructor(cause: unknown) { super("Provider rejected push registration", {cause}); }
}

/**
 * The push delivery a Source declares, or `undefined` for every Source whose read is not push —
 * the one reader, so the connect path, the catalog and the registry branch on the declaration and
 * never on a source type.
 */
export function pushDeliveryOf(enumeration: EnumerationDeclaration): PushDelivery | undefined {
  return enumeration.kind === "pushOnly" ? enumeration.delivery : undefined;
}

/**
 * ⚠ **Where a push Source's provider delivers on this server: the endpoint path on the public origin**
 * — the one place that URL is spelled. The connect path registers it and
 * a Telegram read compares Telegram's registered webhook with it **byte for byte**, so the two must be
 * built by one function or a harmless spelling difference would put every Connection in
 * `needs_reconnect`.
 */
export function pushEndpointUrl(endpointPath: PushDelivery["endpointPath"], publicOrigin: URL | string): string {
  return new URL(endpointPath, publicOrigin).href;
}

/** Every declaration whose read is a walk of Entities — i.e. every one that has an `enumerate`. */
type WalkingEnumeration = Exclude<EnumerationDeclaration, { readonly kind: "census" }>;

/** How a Source produces the content of something already known. */
export type PrepareDeclaration = "byObject" | "wholeConnection";

/** What an Extractor is told about the read it is inside. The credential is deliberately not here. */
export interface ExtractorContext<TConfig> {
  /** One sampled production attempt clock, shared by bounded refresh and archive floors. */
  readonly nowMs?: number;
  readonly archiveSlice?: ArchiveSlice;
  readonly boundedCensus?: {
    readonly archiveFloor: string;
    readonly observeScope: (scope: BoundedCensusScope) => void;
    readonly observeCatalog: (includedContainerIds: readonly string[]) => void;
  };
  /** Missing durable metadata owes one catalog acquisition through an ordinary read. */
  readonly instructionsCatalogMissing?: boolean;
  /** The Connection's own configuration, already parsed by this plugin's `configSchema`. */
  readonly config: TConfig;
  readonly connectionId: string;
  readonly cursor: string | undefined;
  /**
   * **The readable half of this Connection's path segment** — `connections.path_name`, as the row
   * holds it. **Not a display name**: the card's title and
   * account line are `plugin.display.name` and `connections.account_label`, read on the dashboard
   * side and never here.
   *
   * Here for the same reason `providerAccountId` is: a **path** can need it. tl;dv's is
   * `tldv/<name>__<12 hex of the key's fingerprint>/…`. Two Owners' keys in one Vault list the same
   * meetings, so an account segment is forced; and tl;dv has no call that names the caller — Slack
   * reads its workspace name from `auth.test` and tl;dv has no counterpart — so the name the person
   * typed is the only half of that segment anyone could recognise.
   *
   * **`null` for almost every Connection**. The column is nullable and
   * is written **only** for a Source that declares {@link DisplayDeclaration.accountNameInPaths} —
   * frozen at connect — so every other Source's is `null` and the runtime hands this the column
   * verbatim. The two Sources that read it (tl;dv, the Vendored Normalizer) refuse a `null` or blank
   * value, which is the whole handling it needs. Every other shipped Source ignores the field.
   *
   * ⚠ **A Source whose path reads this has promised the person it will never be renamed.** No rename
   * route exists, and this is the reason to think twice before building one: the Manifest addresses a
   * file by identity, so a rename that changed nothing but the row would move **every** file the
   * Connection ever landed into a second folder. Whoever builds a rename either refuses it for the
   * Sources whose paths include the name. Renaming a path can move the exported files.
   */
  readonly pathName: string | null;
  readonly mode: ReadMode;
  /**
   * **Which account at the provider this Connection reads, if it is known yet**.
   *
   * The value the `providerAccount` slot answered, as `connections.provider_account_id` stored it —
   * *not* a second computation of it, so the Connection's identity and the Extractor's cannot
   * disagree.
   *
   * It is here because a path can need it. Gmail's is `gmail/<address>/<yyyy>/<mm>/…`, and the
   * mailbox address is a fact **only the Connection knows**: it appears in no Gmail response the
   * read makes, so an Extractor with no way to reach it would have to either invent a segment or
   * spend a call re-asking the provider who it is on every read.
   *
   * **`undefined` is honest and is not a hole.** The column is nullable until `providerAccount` has
   * run and bound it (`connections.table.ts`, `bindProviderAccount`), and the one session whose job
   * is to *discover* the account is by definition running before it is known. A Source whose path
   * needs the address fails the read on absence rather than inventing one — a refused read costs a
   * pulse, a made-up path segment costs a person's folder layout permanently.
   */
  readonly providerAccountId: string | undefined;
  /**
   * **What the Manifest holds for this Connection: every object with a stored version**. Given to `census` only; `undefined` for every other call.
   *
   * A loader and not the rows, so a census that declines without asking (Gmail's quiescence token)
   * costs no database read. It runs one query per attempt however often it is called, and the
   * runtime's diff reuses that same answer. The rows are data, not a database handle: a Source may
   * read a fact it put into its own version back out of it, so a census can skip a call whose answer
   * an unchanged object already carries (Drive's tab list). A missing or unparseable row must fall
   * back to asking the provider, so the census still depends on no stored value being alive.
   */
  readonly storedVersions?: () => Promise<readonly CensusEntry[]>;
  /** Original ordinary-file observation, awaited before reuse/naming; absent during addressed Prepare. */
  readonly observeFileExclusion?: (observation: ObservedFileExclusion) => Promise<void>;
  /** Scoped nullable paths, versions and ownership; no database handle crosses the Source boundary. */
  readonly storedFiles?: (addresses: readonly ObjectRef[]) => Promise<readonly ManifestFileFacts[]>;
  readonly storedFileFacts?: (addresses: readonly ObjectRef[]) => Promise<readonly ManifestFlatFile[]>;
  readonly storedFilePage?: (query: ManifestFilePageQuery) => Promise<ManifestFilePage>;
  readonly pendingParents?: (query: { readonly kinds: readonly string[]; readonly after?: string; readonly limit: number }) => Promise<ManifestFilePage>;
}

export interface ReceivedProof {
  readonly day: ReceivedDayRef;
  readonly snapshotRevision: string;
}

export interface OccurrenceProof {
  readonly chatId: number;
  readonly messageId: number;
  readonly familyKey: string | null;
}

/** Opaque continuation through an exact received-page key; null preserves receiving position for debt-only progress. */
export interface ReceivedPrefixCheckpoint {
  readonly cursor: string;
  readonly through: ReceivedDayChange | null;
}

export interface PushParent<TRaw> {
  readonly parent: ObjectRef;
  readonly received: ReceivedProof;
  readonly results: AsyncIterable<ParentResult<TRaw>>;
  readonly checkpoint?: ReceivedPrefixCheckpoint;
}

/** A Source supplies original provider metadata, never download-response MIME or inferred paths. */
export interface ObservedFileExclusion {
  readonly file: { readonly sourceObjectId: string; readonly name: string; readonly mime?: string };
  readonly artifacts: readonly ObjectRef[];
  /** Source codec evidence for historical derivatives, not a new conversion's output. */
  readonly proof?: unknown;
  readonly received?: ReceivedProof;
  readonly occurrence?: OccurrenceProof;
}

/** Provider codecs and renderer revisions stay pure Source knowledge. */
export interface FileProofVerifier {
  /** Validate provider provenance and exact artifact identities against saved facts. Fail closed. */
  readonly verifyFileExclusion?: (observation: ObservedFileExclusion, facts: readonly ManifestFileFacts[]) => boolean;
  readonly verifyFileSnapshot?: (facts: readonly ManifestFlatFile[], proof: unknown, target: ObjectRef & { readonly version: string }) => boolean;
  readonly verifyOccurrenceFile?: (file: ObjectRef, occurrence: OccurrenceProof) => boolean;
}

/** Addressing one object  — the Manifest's routing triple minus the Connection. */
export interface ObjectRef {
  readonly sourceObjectId: string;
  readonly kind: string;
}

/**
 * **One line of a census: an address, and a version that says whether its bytes are still ours**.
 *
 * A census is the listing-only pass a Source makes when it can enumerate cheaply and fetch dearly:
 * it produces every object the Connection holds, with no per-object call and therefore no body. The
 * runtime compares each `version` against the one stored on the Manifest row
 * (`manifest_files.source_version`) and fetches only what is new or different, which is what turns
 * *"what exists"* into *"what changed"* without a cursor.
 *
 * ## What a version is
 *
 * **Opaque, and compared only for inequality.** The runtime never parses it, never orders it, never
 * asks whether one is newer than another — the only question it puts to two versions is *are these
 * the same string*. So a provider's `modifiedTime`, an `etag`, and a digest we computed ourselves
 * are all equally good values, and none of them commits us to a meaning.
 *
 * ## What a version is not, and this is the law
 *
 * **It may only be computed from things that cannot change while the Connection lives**. A version is a promise about *the file the Normalizer would produce*, so its
 * inputs have to be the same inputs: immutable properties of the object, plus values fixed for the
 * Connection's life. Three ways to break it, and they do not cost the same:
 *
 * - **An input the file does not render.** A label set, a read flag, an autosaved draft: the version
 *   moves, the read re-fetches and re-upserts a byte-identical file, and every Device re-pages a
 *   Manifest that did not change. Expensive, and visible.
 * - **⚠ An input the file renders that the census cannot see.** The bytes change, the version does
 *   not, no read ever fetches the object again, and it is **silently stale forever**. Nothing
 *   downstream can notice — opacity is the whole point of the value — so this law is the only thing
 *   standing there. Hence the asymmetry to design against: *a version may over-report change; it
 *   must never under-report it.*
 * - **An input belonging to this read rather than to the object.** A timestamp, a page number, the
 *   order a listing happened to return in: a version that never compares equal, which turns the
 *   census into a full re-fetch of the corpus on every pulse. If a version is a digest of a set,
 *   sort the set first — the promise is about the file, not about the order a page arrived in.
 */
export type CensusEntry = ObjectRef & { readonly version: string };

/** Every exported non-parent artifact belongs to this parent; Membership also names reused children.
 * Errors remain raw for the runtime's classifier. */
export type ParentResult<TRaw> =
  | { readonly kind: "entity"; readonly entity: Entity<TRaw>; readonly version: string | null }
  | { readonly kind: "membership"; readonly parent: ObjectRef; readonly child: ObjectRef }
  | { readonly kind: "failure"; readonly ref: ObjectRef; readonly error: unknown; readonly subject?: string }
  | { readonly kind: "awaiting"; readonly discoveryUnknown: boolean }
  | { readonly kind: "alias"; readonly alias: FileAlias }
  | { readonly kind: "complete"; readonly parent: ObjectRef; readonly settlement: { readonly version: string } | null; readonly retirements?: readonly OccurrenceRetirement[];
      /** An independently complete census document may checkpoint before the whole pass ends.
       * The runtime waits for natural iterator termination and reconciliation validates every file.
       * Does not grant connection-wide deletion or apply to received/push streams. */
      readonly checkpoint?: true;
      /** Final independent document and its proof are one atomic unit at a byte boundary.
       * Requires checkpoint; no provider work or later results may follow this event. */
      readonly entity?: Entity<TRaw> };

/**
 * **The Extractor** — endpoints, pagination shape, cursor semantics, entity construction. And
 * nothing else: it does not fetch through its own client, retry, rate-limit, renew a credential or
 * decide that a Connection is broken.
 *
 * Every member here and on the two Extractor shapes below is declared as a **function-typed property
 * rather than a method**, and that is
 * load-bearing. TypeScript checks method parameters bivariantly, so an author who declared
 * `enumerate(session: SourceCredential)` would slip through; a function-typed property is checked
 * contravariantly under `strict`, so the same declaration is a type error. The one place the
 * invariant is stated is this syntax choice, which is why it is written down here.
 *
 * An iterable rather than a paged return: the runtime wants to bound memory over a 1 800-object
 * mailbox, and a cursor is recorded through `session.recordCursor` per page rather than returned
 * once at the end — where a failure would lose it, which is the failure a cursor exists to survive.
 *
 * ⚠ **And a `Resumable` rather than a bare `AsyncIterable`**. The runtime offers continuation after a per-object failure and a bare
 * `async function*` cannot take it, because a generator that throws is finished — so the obvious
 * implementation is a Source whose enumeration is truncated by its first `404` and which therefore
 * **never earns the deletion permit**: files the person deleted at the provider stay on their disk
 * for good. `resumable.ts` is the only constructor of the type, so the compiler asks the question at
 * the author's desk instead of the user discovering the answer. It goes on `enumerate` and
 * deliberately not on a census — see `Resumable`'s own comment for why a resumable census is the one
 * shape whose failure direction is *deletes wrongly*.
 */
export interface Extractor<TConfig, TRaw> extends FileProofVerifier {
  readonly enumerate: (session: SourceSession, context: ExtractorContext<TConfig>) => Resumable<Entity<TRaw>>;
}

/**
 * **One object, by the address something else produced** — a `prepare` route's, or a census entry's. One spelling, because two Extractor shapes require it and a second copy is a
 * signature that can drift from the one the runtime actually calls.
 */
export type FetchObject<TConfig, TRaw> = (
  session: SourceSession,
  context: ExtractorContext<TConfig>,
  ref: ObjectRef,
) => Promise<Entity<TRaw>>;

/** What `prepare: 'byObject'` requires in addition — the second Extractor method. */
export interface AddressableExtractor<TConfig, TRaw> extends Extractor<TConfig, TRaw> {
  readonly fetchObject: FetchObject<TConfig, TRaw>;
  readonly enumerateParents?: (session: SourceSession, context: ExtractorContext<TConfig>) => AsyncIterable<PushParent<TRaw>>;
}

/**
 * **A census Source's Extractor: it lists, and it fetches — and it does not enumerate**.
 *
 * Required by `enumeration: { kind: "census" }` rather than by its own presence, exactly the way
 * `prepare: "byObject"` requires `fetchObject`. A census read is **census → version diff →
 * `fetchObject` over the changed set**, which is why the same declaration also forces
 * `prepare: "byObject"`: a census produces addresses, `fetchObject` is what turns an address into
 * bytes, and so the addressed read stops being the repair path and becomes the ordinary content path.
 *
 * ## `enumerate` is **absent**, not optional, and the reason is a whole-Connection deletion
 *
 * `enumerate` is never called for a census Source, so leaving it required would leave one owing a
 * method it can never usefully implement — and both fillings an author reaches for are wrong, one of
 * them catastrophically:
 *
 * - ⚠ **An `enumerate` that yields nothing and returns cleanly** is a `full`-mode pass that ended on
 *   its own terms over zero objects. `SourceRuntime.#coverage` therefore answers `full-connection`,
 *   `deletionCapable` is true, and `deleteAbsentFromConnection` removes **every row of the
 *   Connection** — the prototype's 780 destroyed artifacts, arriving through the mechanism built to
 *   stop them, on the Source's very first read.
 * - **An `enumerate` that throws** is correct behaviour carried by a runtime tripwire instead of by
 *   a type. It is right only for as long as nobody edits it, and it moves the discovery of the
 *   mistake from the author's desk to a user's Vault.
 *
 * `enumerate?: never` is how a TypeScript object type spells *absent*: a plugin that supplies one
 * does not compile, whether or not the literal was fresh enough for an excess-property check to
 * catch it — and an Extractor built by a factory function never is.
 *
 * ## `census` returns a **bare** `AsyncIterable`, deliberately not a `Resumable`
 *
 * ⚠  The brand is
 * `enumerate`'s alone. A census makes no per-object call, so a page failure is read-wide by
 * construction and *presence is completeness*: a census that threw is **absent**, which is exactly
 * what a bare generator does. A *resumable* census would journal the failed page as a skip, resume,
 * end on its own terms over a corpus with a hole in it, and hand the deletion permit to a kept set
 * missing every object on that page — the one direction in this design where the failure flips from
 * *refuses to delete* to *deletes wrongly*. See `resumable.ts`.
 *
 * ## `undefined` means *I declined*, and an empty iterator may never be used to say it
 *
 * `undefined` is the decline: **the provider says nothing has changed and I did not enumerate**
 * (Gmail's quiescence token is one call and one unit, and it answers this). An iterator that yields
 * nothing says something else entirely — *I walked the corpus and it is empty* — and that sentence
 * **is** a complete census, so the runtime constructs the field, the permit is earned over nothing,
 * and reconciliation empties the Connection. *three sentences, three types,
 * no comments*.
 *
 * *Rejected: declining via `session.markIncomplete` — it means "the listing was incomplete", and
 * "nothing changed" is not that; it would put a lie where an operator reads one.*
 * *Rejected: a `session.declineCensus()` — a port change for a fact the return type already carries.*
 */
export interface CensusExtractor<TConfig, TRaw> extends FileProofVerifier {
  /**
   * Every object the Connection holds, each with the `version` the diff compares — or `undefined`
   * for *nothing changed and I did not look*. Never an empty iterator to mean the latter.
   */
  readonly census: (
    session: SourceSession,
    context: ExtractorContext<TConfig>,
  ) => Promise<AsyncIterable<CensusEntry> | undefined>;
  readonly fetchObject: FetchObject<TConfig, TRaw>;
  /** Opt-in ordinary read only. Addressed Prepare continues to use fetchObject. */
  readonly fetchParent?: (session: SourceSession, context: ExtractorContext<TConfig>, parent: CensusEntry) => AsyncIterable<ParentResult<TRaw>>;
  /** Absent, and the type says so out loud. See this interface's own comment for what it costs. */
  readonly enumerate?: never;
}

/**
 * **What a person is shown before they connect this Source**.
 *
 * So it arrives with
 * the warning discharged rather than ignored.
 *
 * The rule it buys is checkable in a diff. **adding a Source must require zero edits to
 * `apps/web`**. The rejected alternative
 * was a presentation map in the SPA keyed by `sourceType`, which is a second source list that
 * silently disagrees with this one the day somebody registers a Source and forgets it. `apps/web`
 * keeps **icons only**, and a missing icon degrades visually rather than functionally.
 *
 * One slot rather than two, because a name without a blurb is half a card: they are one screen's
 * worth of words and they are written together or not at all.
 */
export interface DisplayDeclaration {
  /** The provider's own name for itself, as a person would say it: `Google Drive`, not `google_drive`. */
  readonly name: string;
  /**
   * One line: **what this Source puts in a Vault**, not what the provider is famous for. It is
   * rendered next to the name on the connect screen, so it says nothing about `connections`,
   * `credentials` or `scopes`.
   */
  readonly blurb: string;
  /**
   * **Provider-specific setup steps**, optional on both redirect and pasted-token Sources.
   * A shared OAuth app may explain account requirements, consent and content selection without
   * asking the person to create credentials. A Source with `needs_own_oauth_client` also explains
   * app registration; only that Source's screen draws a redirect URI and client fields.
   * A `pasted_token` Source has no consent screen, so its guide teaches the person how to build
   * the grant in the provider's own console.
   *
   * It is declared here, on the slot whose charter is already *what a person is shown before they
   * connect this Source*, rather than as a fifteenth slot: **the count stays fourteen**, and this is
   * the thirteenth slot doing more of the one job it has.
   *
   * ⚠ **Typed as the wire shape (`snake_case`), on purpose.** `GET /api/dashboard/catalog`
   * hand-writes its body and forwards values verbatim (`catalogEntryToWire`), so a guide declared in
   * `camelCase` here would reach the SPA in `camelCase` and fail `catalogSourceSchema`. Typing it as
   * the contract's own `SourceInstallGuideWire` makes that a compile error rather than a runtime
   * parse failure, and says the honest thing: this is copy destined for exactly one screen.
   *
   * ⚠ **It is deliberately outside `catalog-blurbs.test.ts`'s banned-word scan**, and
   * {@link sourceInstallGuideSchema} carries the argument: these sentences quote **buttons and
   * labels on somebody else's screen**, and renaming *Install to Workspace* to obey our house style
   * would make the instruction wrong. The ban is against our vocabulary leaking, not against a
   * provider's own label.
   */
  readonly install?: SourceInstallGuideWire;
  /**
   * ⚠⚠ **What a disconnect costs, for a Source whose provider cannot be read again** — required for a
   * `pushOnly` plugin and refused for any other, by a boot tooth.
   *
   * The disconnect dialog's generic clauses say *nothing changes inside the account* and *connecting
   * the same account again downloads everything from the start*. Both are false for a Source that keeps
   * only what was pushed to it: the archive is gone for good, and the disconnect undoes our delivery at
   * the provider. This note replaces those two clauses, in the plugin's own words — served by the
   * catalog as `disconnect_note`, because `apps/web` may not type a provider's words.
   *
   * Tied to the declaration that makes re-reading impossible, so it cannot be forgotten on the one kind
   * of Source that needs it, and cannot wander onto one whose generic clauses are true.
   */
  readonly disconnectNote?: string;
  /**
   * ⚠ **`true`: `provider_account_id` may be shown to a person** when the Connection has no
   * `account_label` — absent means `false`.
   *
   * One question and no longer two. Until this split it also meant *ask the person for a name*, so
   * declaring it answered a question about the connect form as well as one about the card; that half
   * is now {@link DisplayDeclaration.accountNameless}.
   *
   * Declared `true` by Gmail, Drive and Calendar, whose account happens to be a mailbox address, and
   * by nobody else. **Absent means `false`, because that is the default that cannot put a machine key
   * on a screen**: a forgotten `true` costs a card its second line until somebody declares it, where
   * a forgotten `false` reads *"Slack · T024BE7LD"* to a person and nothing anywhere says so.
   *
   * The account is unchanged everywhere else — guards, budget keys and paths still read it. This
   * field only decides whether a person is shown it.
   */
  readonly accountReadable?: boolean;
  /**
   * ⚠ **`true`: this Source can name no account, so the connect form must ask the person for a
   * name** — absent means `false`.
   *
   * The other half of what `accountReadable` used to mean. Fathom's account is a bare user id and
   * tl;dv's is a fingerprint of the key itself: neither provider has a call that names the account,
   * so the only label a card can carry is the one the person typed. Every other Source is named by
   * its provider — Notion's workspace, Jira's Atlassian account, Slack's team — and asks for nothing.
   *
   * **Absent means `false`, because a name asked for when it need not be is a field with no reader**:
   * a forgotten `true` leaves a Connection with no second line, which is visible, where defaulting
   * the other way would put an invented name on every Source that already had a real one.
   *
   * A Source declaring it must not declare {@link DisplayDeclaration.accountReadable} — the two
   * together are what makes the person's name the only label, and the registry refuses the pair at
   * boot.
   */
  readonly accountNameless?: boolean;
  /**
   * **What a *reconnect needed* costs while it lasts, for a Source whose key is pasted — or absent**. Served by the
   * catalog as `repair_note`, and shown under the card's *reconnect needed* line and in the repair
   * panel, because `apps/web` may not type a provider's words.
   *
   * Telegram's says what is at stake: a revoked token's messages are lost, not kept, until the new one
   * is pasted. A Source with nothing to add says nothing.
   */
  readonly repairNote?: string;
  /**
   * **What to send an administrator when the provider may refuse a person's consent**
   * — `text` is the words, `copyablePath` the path on this server whose full link the connect screen
   * offers to copy. Shown on the connect screen of a redirect Source, beside the button, because the
   * person who must approve is somebody else. It is not `install`: that is steps for the person
   * connecting, and nothing here is theirs to do. The catalog serves it as `connect_note`.
   */
  readonly connectNote?: { readonly text: string; readonly copyablePath: string };
  /**
   * ⚠ **`false`: a dead credential cannot be replaced in place** — absent means `true`.
   *
   * Every Source before tl;dv could be repaired: a key that expired is pasted again, a consent that
   * lapsed is given again, and the Connection keeps its archive and its paths. tl;dv's provider has
   * no identity of its own — no `/me`, nothing in any header — so what is stored in
   * `provider_account_id` is a fingerprint of the credential itself. A repair could then only
   * succeed with the very key that died: a fresh key hashes to another account, and the generic
   * reconnect guard refuses it `different_account`. That is a trap for the person who has just made
   * one, so the repair is removed rather than left to fail.
   *
   * Declaring `false` does two things, both outside the plugin: the catalog row carries
   * `repairable: false`, so the card draws no *Reconnect* and the page no repair panel, and the
   * token reconnect route refuses the Source `not_repairable` **before the probe**, so the API
   * cannot bypass the screen. `repairNote` is untouched and is what a person is told instead.
   *
   * Optional with a default, like {@link DisplayDeclaration.accountReadable}, because forgetting it
   * fails safe: the repair is offered, which is what every Source before tl;dv wanted.
   */
  readonly repairable?: boolean;
  /**
   * ⚠⚠ **This Source files its objects under a folder that carries the account's readable name, so
   * that name is written on the row at connect and frozen there**.
   *
   * ```
   * tldv/<the account's name>__<first 12 hex of the key fingerprint>/<yyyy>/<mm>/…
   * linear|notion|jira/<the account's name>__<provider account id>/<kind>/…
   * ```
   *
   * Declared by tl;dv and the three vendored Sources, and by nobody else. Slack's folder has the
   * identical shape and does **not** declare it, deliberately: it takes its readable half from the
   * provider's answer on every read, which is why a Slack folder follows a workspace rename and a
   * tl;dv one cannot.
   *
   * **Optional, defaulting to `false`, and that is the safe default** — see {@link
   * isAccountNameInPaths}. Forgetting it on a Source that needs it is loud and costs nothing: the
   * row's folder column stays `null` and the read refuses at its existing check
   * (`VendoredConnectionUnidentified`, `TldvConnectionUnidentified`) before one file is placed.
   * Defaulting the other way would freeze a folder name onto every Source that never wanted one, and
   * a frozen name nobody meant is the one mistake this column cannot take back: a Manifest addresses
   * a file by identity, so moving it later re-downloads every file on every Device.
   *
   * ⚠ Here rather than in a list of source types inside the connect path, for the reason the slot
   * itself exists: *adding a Source must require zero edits to the runtime*.
   */
  readonly accountNameInPaths?: boolean;
  /**
   * **The pairing panel's words, for a Source whose Owner links their own account to it — or absent**. Served by the catalog as `pairing`; the bot's
   * page draws the panel only when it is there, so `apps/web` learns no provider word and no source
   * type. Typed as the wire shape, as `install` is, because it is forwarded verbatim. Telegram's is the
   * only one; the pairing routes answer `404` for a Connection with nothing to pair either way.
   */
  readonly pairing?: SourcePairingWordsWire;
  /**
   * **The group list's words, for a Source whose Connection lists the groups it collects — or absent**. Served by the catalog as `admissions`: the footnote
   * and the discarded line. The bot's page draws the list only when they are there. Each group's own
   * sentences are not here — the list's route resolves them on the server — so this is only what the
   * page says around the rows. Typed as the wire shape, as `pairing` is.
   */
  readonly admissions?: SourceAdmissionWordsWire;
  /**
   * ⚠ **The notices this Source may raise, keyed, with the words the Connection view serves for each**. Absent for a Source that
   * raises none, which is every Source but Telegram.
   *
   * A notice is something the person should fix **outside Moat8** while the Connection keeps working
   * — Telegram's `privacy_mode_on`: the bot connects and reads, and sees almost nothing until privacy
   * mode is turned off in @BotFather. It carries no action and it is not a state: a session raises a
   * declared key (`SourceSession.raiseNotice`), the key is stored on the Connection, and the view
   * resolves these words **when it is read**, so a copy change reaches every stored notice at once.
   * ⚠ Raising a key this map does not declare is a programming error, thrown where it is raised.
   *
   * Words, like `install`, on the slot whose charter is *what a person is shown* — no fifteenth slot.
   */
  readonly notices?: Readonly<Record<string, NoticeWords>>;
}

/** What the person reads for one notice: a heading, and the paragraph that says what to do. */
export interface NoticeWords {
  readonly title: string;
  readonly body: string;
}

/** One stored notice with its words resolved — what the Connection view serves. */
export interface ResolvedNotice extends NoticeWords {
  readonly key: string;
}

/**
 * **A Connection's stored notice keys, with the plugin's words, resolved now**. The one place a key becomes words, so every view that serves notices says the same thing.
 *
 * In stored order. A key the plugin no longer declares — a release that retired a notice, or a Source
 * this build does not register — is dropped rather than served without words: the next read that lands
 * replaces the stored set anyway.
 */
export function resolveNotices(
  stored: readonly string[],
  declared: DisplayDeclaration["notices"],
): readonly ResolvedNotice[] {
  if (declared === undefined) return [];
  return stored.flatMap((key) => {
    const words = Object.hasOwn(declared, key) ? declared[key] : undefined;
    return words === undefined ? [] : [{ key, title: words.title, body: words.body }];
  });
}

/**
 * **Whether a Source's provider account may be shown to a person** — the display slot's
 * `accountReadable`, defaulted to `false`. One function, so the catalog
 * and the dashboard cannot default it differently.
 */
export function isAccountReadable(display: DisplayDeclaration): boolean {
  return display.accountReadable === true;
}

/**
 * **Whether this Source can name no account, so the connect form must ask the person for a name** —
 * the display slot's {@link DisplayDeclaration.accountNameless}, defaulted to `false`. One function, so the connect screen and the boot tooth cannot
 * default it differently.
 */
export function isAccountNameless(display: DisplayDeclaration): boolean {
  return display.accountNameless === true;
}

/**
 * **Whether a dead credential for this Source can be replaced in place** — the display slot's
 * `repairable`, defaulted. One function, so the catalog and the reconnect route cannot default it
 * differently.
 */
export function isRepairable(display: DisplayDeclaration): boolean {
  return display.repairable !== false;
}

/**
 * **Whether this Source's Vault folders carry the account's readable name** — the display slot's
 * {@link DisplayDeclaration.accountNameInPaths}, defaulted to `false`. One function, so the connect
 * path and everything after it cannot default it differently.
 */
export function isAccountNameInPaths(display: DisplayDeclaration): boolean {
  return display.accountNameInPaths === true;
}

/**
 * ⚠ **What a connect or a reconnect passes as `nameEntersPath`**: `false` for a Source whose paths
 * read no name, else the name to freeze into the folder when the account names nothing — the Source
 * type's own, `notion/Notion__<id>/…`, the shape old Linear folders already have. A folder with no name is a Connection no read can place a file
 * for and no reconnect could heal. It is the **folder's** last resort only: `account_label` stays
 * `null`, and the card never shows the type twice.
 */
export function nameEntersPathFor(display: DisplayDeclaration): false | { readonly orElse: string } {
  return isAccountNameInPaths(display) && { orElse: display.name };
}

/**
 * **What the tenth slot answers: the account this Connection reads, and the principal the credential
 * acts as**.
 *
 * ⚠ **This is a widened return type and not a fifteenth slot. The count stays fourteen.**
 *
 * `account` is what it always was — the provider's own identity for the account, stored in
 * `connections.provider_account_id` and compared on every reconnect.
 *
 * `credentialOwner` is the second guard input, and it exists because a credential can be **narrower
 * than the account it names**. Every Source built so far had a credential that *was* the account: a
 * Google credential is the mailbox, and Google issues no identity below it. A pasted user token is
 * the first that is not. one workspace, one person inside it.
 *
 * ⚠⚠ **What the second half prevents is a deletion, not a mix-up.** Where the account identity is a
 * workspace rather than a person, a colleague's narrower token answers the *same* account and a
 * *different* owner. Under §3 as written that is a **successful** reconnect: same Connection, swapped
 * credential, no file moved — and then the next read enumerates a different visible corpus, because
 * that person sees different private containers. A container the new token cannot see is
 * indistinguishable from one that was deleted, so reconciliation retires it and the archive leaves
 * the person's disk. With the second input the reconnect is refused with nothing written and no read
 * run: **the deletion is unreachable rather than tolerated.**
 *
 * **`null` is required and explicit**, following this port's idiom for `selection` and
 * for that idiom's reason: an optional field makes *"forgot"* and *"decided not to"* the same diff,
 * and here forgetting silently disables a guard. A Source whose provider has no identity below the
 * account writes `null` and says so in a line.
 *
 * The owner is stored in `connections.credential_owner_id` and read by the **reconnect guard and
 * nothing else** — never displayed, never logged, never a path segment, never a budget key. A fact
 * with exactly one reader is the shape this repo asks for; a fact with none is the shape it refuses.
 *
 * `accountName` is the account's readable name where `account` is an opaque code — a Slack
 * workspace's name beside its `T…` id. **Every connect path reads it** and writes it to
 * `connections.account_label`. which is the card's second line. `null` where `account` is already
 * readable (a mailbox) or the provider has no name to give — and then the label is the name the
 * person typed, or nothing at all. Nothing falls back to the catalog: the Source's *type* is the
 * card's first line and comes from the registry, never from a row.
 */
export interface ProviderAccount {
  /** Actual scopes returned by a read-only provider probe, never requested defaults. */
  readonly grantedScopes?: readonly string[];
  /** The provider's own identity for the account — a mailbox address, a workspace id. */
  readonly account: string;
  /** The principal the credential acts as inside that account, or `null` where the provider has none. */
  readonly credentialOwner: string | null;
  /** The account's readable name, or `null` where `account` already is one or there is none. */
  readonly accountName: string | null;
}

/**
 * **The token response's other fields — every field of its JSON body beyond `access_token`,
 * `refresh_token`, `expires_in` and `scope`**, as the provider sent them.
 *
 * Untyped on purpose: the names and shapes are the provider's, and only the plugin that reads one
 * knows what it means. Fathom's carries an undocumented `user_id` and nothing else identifies the
 * caller. `token_type` is here too; nothing reads it.
 *
 * ⚠ **It is the provider's JSON, and a provider may put a second secret in it** — Google's
 * `id_token` when `openid` is asked, Slack's OAuth v2 `authed_user.access_token`. The two tokens
 * the flow stores never appear here, but nothing strips what else a provider sends. So a plugin
 * reads what names the account and keeps nothing, and nothing logs this record.
 */
export type TokenResponseFields = Readonly<Record<string, unknown>>;

/**
 * **How often a Source is willing to be read — the fourteenth slot**.
 *
 * Nothing throttled a read before this: a warm Vault re-read every Connection back to back for ever,
 * and the only thing that made that tolerable was that every pass so far was cheap. The runtime
 * computes **`max(floorMs, passMultiple × the last completed pass's duration)`** and declines a read
 * demanded inside it. A floor **refuses** work; it never causes any, which is the whole of the
 * distinction from the deleted `fullEveryMs`.
 *
 * ## ⚠⚠ Why it is a **pair** and not the single number first declared
 *
 * The first interval anybody actually needed is `max(15 minutes, 20 × the duration of the last
 * completed pass)` — **per-Connection and runtime-dependent**, because a 500-message workspace and a
 * 100 000-message one never shared a pass duration. A static number cannot express it, and both
 * obvious escapes are refused by the commitments that bought the slot in the first place:
 *
 * Which is the only
 *   defence this slot has.
 * - *A table of source types inside `RefreshService`* would be the first Source-shaped branch in the
 *   refresh path. which is the thing the slot exists to avoid.
 *
 * The pair keeps both refusals intact: it stays plugin data the runtime reads, and the arithmetic
 * that makes it per-Connection is the runtime's.
 *
 * ## `{floorMs: 0, passMultiple: 0}` is a gate that is arithmetically absent
 *
 * `0` rather than `null`, deliberately breaking with `selection`: requiredness already
 * separates *"forgot"* from *"decided not to"*, and `0` is a number in the same units as every other
 * value the slot takes rather than a shape a reader mistakes for an oversight. `now − last ≥ 0` is
 * true always, and a zero multiple never reads the stored duration at all — so the zero pair is
 * exactly today's behaviour and costs no branch.
 *
 * **A Source that already holds a cheaper gate than a clock declares the zero pair, and that is the
 * slot working rather than the slot being pointless**: each one that does says which gate beside its
 * declaration.
 */
export interface MinReadInterval {
  /** The shortest gap between two reads of one Connection, whatever its corpus. `0` = no floor. */
  readonly floorMs: number;
  /** Multiplied by the last completed pass's duration; the larger of the two wins. `0` = no multiple. */
  readonly passMultiple: number;
}

/** One node of a Source's own tree, as the plugin produces it. */
export interface BrowseNode {
  /** The provider's own object id, unwrapped. A Drive id is already opaque; wrapping it invents a structure a client will decode. */
  readonly id: string;
  readonly name: string;
  readonly kind: "root" | "folder" | "file";
  readonly hasChildren: boolean;
  /**
   * **Per-node choices, served beside the checkbox**. Optional, so a
   * plugin that serves none (every Source but PostgreSQL) says nothing; the route serves `[]` then.
   * Each key must be in {@link SelectionDeclaration.nodeSettingKeys}, or the route drops it.
   */
  readonly settings?: readonly NodeSetting[];
}

/**
 * **One per-node choice, enum only**. `value` is the plugin's default;
 * the browse route overlays what `config.nodeSettings` holds for this node and key. A stored value
 * that is not among `options` is served as it is stored, and the SPA shows it as *gone* (§17 C38).
 */
export interface NodeSetting {
  readonly key: string;
  readonly label: string;
  readonly options: readonly { readonly value: string; readonly label: string }[];
  readonly value: string;
}

/** One page of children. `nextPageToken` is the provider's, passed back verbatim. */
export interface BrowsePage {
  readonly nodes: readonly BrowseNode[];
  readonly nextPageToken: string | undefined;
}

/**
 * **A Source's in-Source selection, or `null` for one that has none**.
 *
 * A selection is a set of the provider's own ids with inheritance — a folder means its subtree, now
 * and later — and it lives in `connections.config`, which is why nothing about it appears here
 * except the browse tree that lets a user pick one.
 *
 * `browse` is handed a `SourceSession` and a node, and **not the Connection's config**. That is
 * deliberate and it decides the return shape: a plugin cannot say whether a node is *selected*,
 * because it cannot see the selection, so the two booleans the wire carries
 * (`selected`, `selected_via_ancestor`) are the route's overlay on top of this. The plugin answers
 * one question only — what is under this node — and the route stays generic: it resolves the
 * plugin, refuses when `selection` is `null`, and knows nothing about Drive.
 */
export interface SelectionDeclaration {
  readonly browse: (
    session: SourceSession,
    /** `null` asks for the roots — a synthetic *My Drive* plus one per shared drive, for Drive. */
    nodeId: string | null,
    pageToken: string | undefined,
  ) => Promise<BrowsePage>;
  /**
   * **The node-setting keys this tree may serve**. Absent
   * means none. Static because the registry never calls `browse` and so cannot see what it serves:
   * a non-empty list must sit beside a `nodeSettings` list in `configSchema`, and the browse route
   * passes only these keys, both from the plugin and from the stored config.
   */
  readonly nodeSettingKeys?: readonly string[];
  /**
   * **One line served under the picker, in the plugin's own words**.
   * Absent for every Source but Notion, whose consent screen — not this tree — is where the grant
   * was actually narrowed: the picker only narrows *within* what was shared, and the sentence says
   * so. Served on the Connection's config view (`ConnectionView.selectionNote`,
   * `connect.service.ts`'s `#viewContext`) rather than typed on the client, the way a node's own
   * `name` is served data rather than authored English — and scanned by `test/catalog-blurbs.test.ts`
   * for the same reason `display.name`/`display.blurb` are.
   */
  readonly note?: string;
}

/** The twelve slots that do not vary with `prepare`. */
export interface SourcePluginSlots<TSchema extends z.ZodType, TRaw> {
  /** The catalog key. `manifest_files.source_type` holds it, and the registry is keyed on it. */
  readonly sourceType: string;
  readonly operations?: Readonly<Record<string, SourceOperation>>;
  /** Local Vault guidance, rendered on demand from Device-visible metadata only. */
  readonly instructions?: SourceInstructions;
  /** The name and the line a connect screen renders. Required: a Source with no words is unconnectable. */
  readonly display: DisplayDeclaration;
  readonly authKind: AuthKind;
  /** One `z.object({...})`; drives validation, the TypeScript type and the generated connect form. */
  readonly configSchema: TSchema;
  readonly normalizer: Normalizer<TRaw>;
  readonly enumeration: EnumerationDeclaration;
  readonly errorClassifier: ErrorClassifier;
  /** One declaration per API host; the transport spends against the host it calls. */
  readonly budget: RequestBudgetDeclarations;
  /**
   * **Which account at the provider this Connection reads**.
   *
   * Takes a `SourceSession` and **not a credential**, so the tenth slot does not become the hole the
   * other nine were shaped to avoid: the connect flow builds the session exactly as `SourceRuntime`
   * does, and the plugin gets the same authorized transport an Extractor gets and no more.
   *
   * And the answer
   * is checked before a credential is attached, so what it protects is a Connection's whole slice of
   * the Vault.
   *
   * For all three Google Sources the value is the account's **primary email, lowercased**: the one
   * identity each of them can produce under its own minimal scope. `sub` from an `id_token` would
   * need `openid`, which is Limited Use surface bought for our own bookkeeping, and Drive's
   * `permissionId` is Drive-only — a rule that held for one of three is not a rule.
   *
   * ⚠ **It answers a pair, and the pair is not a fifteenth slot**. See {@link ProviderAccount}: the second member is the principal the credential acts
   * as, required with an explicit `null`, and it is the reconnect guard's second input rather than
   * anything a person or a path or a log line ever sees. `ExtractorContext.providerAccountId` is
   * unchanged and still carries the **account**.
   *
   * ⚠ **It takes an optional second argument, and that is not a fifteenth slot either**. See
   * {@link TokenResponseFields}: the token response's fields beyond the standard four, handed over
   * **only from the OAuth callback**. The pasted-token path has no token response and passes none;
   * renewal never calls this slot. A provider with no `/me` — Fathom names the caller only in its
   * token response — reads its account from there and makes no HTTP call. Every other shipped Source
   * ignores the argument.
   *
   * ⚠ **It takes a third argument too, and it is not a fifteenth slot either**. The Connection's own config, as `probeProviderAccount` was handed it — never a wire
   * slot, never typed per `TSchema`, because the callers that supply it (the connect routes, the
   * renewal re-probe) hold it as a plain `Record<string, unknown>` and a plugin reads it the same way
   * `ExtractorContext.config` is read. document360 is the first Source that reads it — its region
   * lives in `config.base_url`, and its identity probe has no other way to learn which host to ask;
   * every other shipped Source ignores the argument, exactly as most ignore `tokenFields`.
   */
  readonly providerAccount: (
    session: SourceSession,
    tokenFields?: TokenResponseFields,
    config?: Record<string, unknown>,
  ) => Promise<ProviderAccount>;
  /** In-Source selection, or `null` for a Source that has none. */
  readonly selection: SelectionDeclaration | null;
  /**
   * **How often this Source is willing to be read**.
   *
   * `RefreshService` skips a Connection whose last attempt is newer than
   * `max(floorMs, passMultiple × its last completed pass's duration)`. The zero pair is no gate at
   * all — see {@link MinReadInterval} for why it is a pair, and why `0` rather than `null`.
   */
  readonly minReadInterval: MinReadInterval;
  /**
   * **Whether this Source's reads ride the `refresh-long` lane**. `true` for Notion and Slack, `false` for
   * every other Source.
   *
   * It says *a first read of a large corpus runs for an hour or more and cannot be cut short* — a
   * walking read accumulates in memory, so a cap without resume would restart it from zero for ever.
   * It is **not** derived from `enumeration.kind`: Calendar and Linear walk too and read in seconds,
   * and a Calendar pass behind a Jira backfill in a two-slot lane would be a regression bought for
   * nothing. The fan-out reads it at the same registry lookup that evaluates the floor.
   *
   * Required rather than optional, for the reason every other slot is: `false` is a sentence
   * somebody wrote, and a forgotten `true` is six Jira backfills holding every ordinary read slot.
   *
   * The slot, both `true`s and the lane. a walk that can land a
   * portion and resume is bounded like a census and needs no lane (`queue-names.ts`).
   */
  readonly longReads: boolean;
  /**
   * **Whether this Source ships without a live pass**. `true` only for the rows of `EXPERIMENTAL_SOURCES`, through `defineExperimentalSource`;
   * `false` for every other Source, vendored or native.
   *
   * The catalog serves it so the person is told; the lane, the hard limits, the never-delete rule and
   * the off switch key off it and off nothing else — never off *is vendored*. Required, for
   * `longReads`' reason: a forgotten `true` is an untested Source with the deletion permit.
   */
  readonly experimental: boolean;
}

/**
 * The plugin. Fourteen slots; a missing one is a compile error, and **two** of the fourteen decide
 * which of the three shapes `extractor` takes.
 *
 * The first arm is `enumeration. declaring a census requires `census`, requires `fetchObject`, requires `prepare. write `wholeConnection` beside a census and no arm matches. It is
 * written **first** so that a plugin that declares a census and gets one of the consequences wrong
 * fails against the arm it meant rather than against `prepare`'s.
 */
export type SourcePlugin<TSchema extends z.ZodType = z.ZodType, TRaw = unknown> =
  | (SourcePluginSlots<TSchema, TRaw> & {
      readonly enumeration: { readonly kind: "census"; readonly bounded?: BoundedCensusDeclaration };
      readonly prepare: "byObject";
      readonly extractor: CensusExtractor<z.infer<TSchema>, TRaw>;
    })
  | (SourcePluginSlots<TSchema, TRaw> & {
      readonly enumeration: WalkingEnumeration;
      readonly prepare: "byObject";
      readonly extractor: AddressableExtractor<z.infer<TSchema>, TRaw>;
    })
  | (SourcePluginSlots<TSchema, TRaw> & {
      readonly enumeration: WalkingEnumeration;
      readonly prepare: "wholeConnection";
      readonly extractor: Extractor<z.infer<TSchema>, TRaw>;
    });

/**
 * Registering a Source is **one** call, and this is it.
 *
 * It exists for inference rather than for validation: written as a bare object literal, `TSchema`
 * and `TRaw` would have to be spelled out at every slot, and a Normalizer's `entity.raw` would be
 * `unknown`. Through here, the schema's inferred type flows into `ExtractorContext['config']` and
 * `TRaw` flows from the Extractor into the Normalizer — so a Gmail Normalizer reading
 * `entity.raw.messages` is checked without anyone writing a type argument.
 *
 * It is deliberately **not** a base class, a decorator or a `registerSource()` side effect. A
 * plugin is a value; the module that owns it exports it, and `SourceRegistry` is handed it.
 */
export function defineSourcePlugin<TSchema extends z.ZodType, TRaw>(
  plugin: SourcePlugin<TSchema, TRaw>,
): SourcePlugin<TSchema, TRaw> {
  return plugin;
}

/**
 * Whether a Source's declaration says an addressed read exists — the runtime's only branch on it.
 *
 * The narrowed type is written as an `Extract` rather than as a hand-spelled arm, because there are
 * now **two** arms that declare `prepare: "byObject"` and only one of them has an `enumerate`.
 * Spelling `AddressableExtractor` here would tell every caller that a census Source has one, which is
 * the exact claim the census arm exists to refuse; what `byObject` actually promises, and all it
 * promises, is `fetchObject`.
 */
export function isAddressable<TSchema extends z.ZodType, TRaw>(
  plugin: SourcePlugin<TSchema, TRaw>,
): plugin is Extract<SourcePlugin<TSchema, TRaw>, { readonly prepare: "byObject" }> {
  return plugin.prepare === "byObject";
}

/**
 * Whether a Source's read is a **walk of Entities** — which is the same question as *does this
 * plugin have an `extractor.enumerate`*, because a census Source's does not.
 *
 * The mirror of `isAddressable`, and it exists for the same reason: the union is what carries the
 * declaration's consequence, so reaching a method that only some arms have goes through a guard
 * rather than through a cast. Written as the negative — *not a census* — because `enumerate` is what
 * three of the four declarations have and the census is the exception.
 */
export function isEnumerating<TSchema extends z.ZodType, TRaw>(
  plugin: SourcePlugin<TSchema, TRaw>,
): plugin is Exclude<SourcePlugin<TSchema, TRaw>, { readonly enumeration: { readonly kind: "census" } }> {
  return plugin.enumeration.kind !== "census";
}
