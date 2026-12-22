import { z } from "zod";
import type { Normalizer } from "../export/vault-file.js";
import type { SourceCredential } from "../connections/source-credential.js";
import type { CensusRecord } from "../vault/enumeration.js";
import type { ObjectIdentity } from "../vault/manifest-files.repository.js";
import type { AuthKind } from "./auth-kind.js";
import type { Entity } from "./entity.js";
import type { RequestBudgetDeclarations } from "./request-budget.js";
import { type Resumable, type Step, resumable } from "./resumable.js";
import type { ErrorClassifier } from "./source-outcome.js";
import type {
  AddressableExtractor,
  CensusEntry,
  CensusExtractor,
  DisplayDeclaration,
  Extractor,
  FetchObject,
  MinReadInterval,
  ProviderAccount,
  SelectionDeclaration,
  SourcePlugin,
  ParentResult,
  PushParent,
} from "./source-plugin.js";
import type { SourceSession } from "./source-session.js";

/**
 * **The type-level half of L4's structural invariants, and it runs on every build.**
 *
 * Same arrangement, same file layout and the same reason as
 * `platform/db/scope/scope-type-invariants.ts`: `apps/api/tsconfig.json` scopes `include` to
 * `src/**`, so a `@ts-expect-error` written under `test/` would be type-checked by nothing at all.
 * These assertions therefore live in `src/`, where `pnpm build` / `pnpm typecheck` (`tsc -b`) checks
 * them — if any one of the calls below ever *stops* being an error, TypeScript reports the directive
 * as unused (TS2578) and the build goes red.
 * `apps/api/test/source-plugin-type-invariants.test.ts` runs this same file through the compiler API
 * so the suite carries the proof too, in both directions: clean as written, and red with the
 * directives stripped.
 *
 * Nothing here is exported and no function is ever called; the file exists to be compiled.
 *
 * ## Invariant 1 — a plugin missing any required slot fails to compile
 *
 * Exit criterion 2, and the difference between a registry and a convention.
 * There is **one directive per slot**, thirteen of them, because "the type has thirteen required
 * properties" and "every one of the thirteen is individually required" are different claims and only
 * the second is the one anybody relies on.
 *
 * The last two arrived together, and one of them — `selection` — is required with
 * an explicit `null`. That is the claim the directive below proves is real: an *optional* `selection`
 * would make "forgot" and "decided not to" the same diff.
 *
 * Beside it sits **invariant 1b**. "byObject"` ⇒ `fetchObject`, and now
 * `enumeration. "census" }` ⇒ `census`, ⇒ `prepare.
 *
 * ## Invariant 2 — an Extractor cannot obtain a credential
 *
 * Exit criterion 3. The compiler half is below; the reachability half —
 * that nothing in `SourceSession`'s transitive type graph is credential-bearing — is
 * `test/extractor-cannot-reach-a-secret.test.ts`, because a type graph is walked rather than
 * asserted.
 *
 * ## Invariant 3 — an enumeration must be able to answer again after it has thrown
 *
 * The third arrived with the Google map,
 * and it is the same kind of claim as the first two: what the runtime needs from every Source is
 * carried by a type rather than by a paragraph. Its section is `anEnumerationMustBeResumable`.
 */

const configSchema = z.object({ folder: z.string() });
type Config = z.infer<typeof configSchema>;
type Raw = { readonly note: string };

declare const authKind: AuthKind;
declare const extractor: Extractor<Config, Raw>;
declare const addressableExtractor: AddressableExtractor<Config, Raw>;
declare const censusExtractor: CensusExtractor<Config, Raw>;
declare const fetchObject: FetchObject<Config, Raw>;
declare const censusEntry: CensusEntry;
declare const normalizer: Normalizer<Raw>;
declare const errorClassifier: ErrorClassifier;
declare const budget: RequestBudgetDeclarations;
declare const credential: SourceCredential;
declare const session: SourceSession;
declare const providerAccount: (session: SourceSession) => Promise<ProviderAccount>;
declare const selection: SelectionDeclaration | null;
declare const display: DisplayDeclaration;
declare const minReadInterval: MinReadInterval;
declare const longReads: boolean;
declare const experimental: boolean;
declare const entity: Entity<Raw>;

function parentResultsKeepErrorsRawAndPrepareAddressed(): void {
  const rawFailure: ParentResult<Raw> = { kind: "failure", ref: { sourceObjectId: "child", kind: "csv" }, error: new Error("provider") };
  // @ts-expect-error — Source emits raw errors, never a preclassified transport outcome.
  const classified: ParentResult<Raw> = { kind: "failure", ref: { sourceObjectId: "child", kind: "csv" }, outcome: { kind: "retry" } };
  // @ts-expect-error — opting into an ordinary stream does not replace addressed fetchObject.
  const noPrepare: CensusExtractor<Config, Raw> = { census: censusExtractor.census, fetchParent: async function* () { yield { kind: "entity", entity, version: null }; } };
  // @ts-expect-error — push discovery still owes the one-Entity addressed repair method.
  const pushWithoutPrepare: AddressableExtractor<Config, Raw> = { enumerate: extractor.enumerate, enumerateParents: async function* () {} };
  // @ts-expect-error — a parent receipt without its snapshot revision proves no current render.
  const unguardedParent: PushParent<Raw> = { parent: { sourceObjectId: "day", kind: "day" }, received: { day: { fileKey: 1, topicId: null, day: "2026-10-16" } }, results: (async function* () {})() };
  const pushWithPrepare: AddressableExtractor<Config, Raw> = { enumerate: extractor.enumerate, fetchObject,
    enumerateParents: async function* () { yield { parent: { sourceObjectId: "day", kind: "day" },
      received: { day: { fileKey: 1, topicId: null, day: "2026-10-16" }, snapshotRevision: "revision" }, results: (async function* () {})() }; } };
  void rawFailure; void classified; void noPrepare; void pushWithoutPrepare; void unguardedParent; void pushWithPrepare;
}
void parentResultsKeepErrorsRawAndPrepareAddressed;
/** A live async iterator, so invariant 3's near-miss literal fails on the *brand* and nothing else. */
declare const steps: AsyncIterator<Entity<Raw>>;

/** Every slot present. The only object literal in this file that compiles. */
const complete = {
  sourceType: "invariant-probe",
  display,
  authKind,
  configSchema,
  extractor,
  normalizer,
  enumeration: { kind: "alwaysFull" },
  prepare: "wholeConnection",
  errorClassifier,
  budget,
  providerAccount,
  selection,
  minReadInterval,
  longReads,
  experimental,
} satisfies SourcePlugin<typeof configSchema, Raw>;

type Plugin = SourcePlugin<typeof configSchema, Raw>;

function everySlotIsIndividuallyRequired(): void {
  // The fourteen. Each literal writes out thirteen slots and **omits one**, spelled in full rather than
  // spread from `complete`, because "a property is missing" is the error this criterion is about
  // and a spread cannot express an omission. A directive that stopped suppressing would name
  // exactly which slot had quietly become optional.

  // @ts-expect-error — a plugin without `sourceType` is not a plugin: the registry is keyed on it.
  const noSourceType: Plugin = {
    display, authKind, configSchema, extractor, normalizer, enumeration: { kind: "alwaysFull" },
    prepare: "wholeConnection", errorClassifier, budget, providerAccount, selection, minReadInterval, longReads, experimental,
  };

  // @ts-expect-error — without `authKind`, the runtime cannot know whether renewal is even possible.
  const noAuthKind: Plugin = {
    sourceType: "probe", display, configSchema, extractor, normalizer, enumeration: { kind: "alwaysFull" },
    prepare: "wholeConnection", errorClassifier, budget, providerAccount, selection, minReadInterval, longReads, experimental,
  };

  // @ts-expect-error — without `configSchema` there is nothing to validate a Connection's config with.
  const noConfigSchema: Plugin = {
    sourceType: "probe", display, authKind, extractor, normalizer, enumeration: { kind: "alwaysFull" },
    prepare: "wholeConnection", errorClassifier, budget, providerAccount, selection, minReadInterval, longReads, experimental,
  };

  // @ts-expect-error — without `extractor` the Source reads nothing.
  const noExtractor: Plugin = {
    sourceType: "probe", display, authKind, configSchema, normalizer, enumeration: { kind: "alwaysFull" },
    prepare: "wholeConnection", errorClassifier, budget, providerAccount, selection, minReadInterval, longReads, experimental,
  };

  // @ts-expect-error — without `normalizer` an Entity lands as no file.
  const noNormalizer: Plugin = {
    sourceType: "probe", display, authKind, configSchema, extractor, enumeration: { kind: "alwaysFull" },
    prepare: "wholeConnection", errorClassifier, budget, providerAccount, selection, minReadInterval, longReads, experimental,
  };

  // Without `enumeration` there is no default to fall back to, because a default would make the
  // expensive path the one you get for forgetting.
  // @ts-expect-error — a plugin without `enumeration` is not a plugin.
  const noEnumeration: Plugin = {
    sourceType: "probe", display, authKind, configSchema, extractor, normalizer,
    prepare: "wholeConnection", errorClassifier, budget, providerAccount, selection, minReadInterval, longReads, experimental,
  };

  // Nor does `prepare` have one, for the same reason.
  // @ts-expect-error — a plugin without `prepare` is not a plugin.
  const noPrepare: Plugin = {
    sourceType: "probe", display, authKind, configSchema, extractor, normalizer, enumeration: { kind: "alwaysFull" },
    errorClassifier, budget, providerAccount, selection, minReadInterval, longReads, experimental,
  };

  // @ts-expect-error — without `errorClassifier` a provider error reaches no outcome at all.
  const noClassifier: Plugin = {
    sourceType: "probe", display, authKind, configSchema, extractor, normalizer, enumeration: { kind: "alwaysFull" },
    prepare: "wholeConnection", budget, providerAccount, selection, minReadInterval, longReads, experimental,
  };

  // @ts-expect-error — without `budget` there is no bucket to spend from.
  const noBudget: Plugin = {
    sourceType: "probe", display, authKind, configSchema, extractor, normalizer, enumeration: { kind: "alwaysFull" },
    prepare: "wholeConnection", errorClassifier, providerAccount, selection, minReadInterval, longReads, experimental,
  };

  // The tenth. And it is checked *before* a credential is attached, so what it guards
  // is a Connection's whole slice of the Vault.
  // @ts-expect-error. without `providerAccount` nothing says which account at the provider this is.
  const noProviderAccount: Plugin = {
    sourceType: "probe", display, authKind, configSchema, extractor, normalizer, enumeration: { kind: "alwaysFull" },
    prepare: "wholeConnection", errorClassifier, budget, selection, minReadInterval, longReads, experimental,
  };

  // The eleventh, required with an explicit `null` on the same discipline.
  // @ts-expect-error — a plugin without `selection` is not a plugin; write `selection: null`.
  const noSelection: Plugin = {
    sourceType: "probe", display, authKind, configSchema, extractor, normalizer, enumeration: { kind: "alwaysFull" },
    prepare: "wholeConnection", errorClassifier, budget, providerAccount, minReadInterval, longReads, experimental,
  };

  // Required rather than optional for the reason the ruling exists: a Source with no words
  // is a card the SPA would have to invent words for, out of a presentation map that disagrees with
  // this registry the day somebody registers a Source and forgets it.
  // @ts-expect-error — a plugin without `display` is not a plugin: a connect screen has nothing to say.
  const noDisplay: Plugin = {
    sourceType: "probe", authKind, configSchema, extractor, normalizer, enumeration: { kind: "alwaysFull" },
    prepare: "wholeConnection", errorClassifier, budget, providerAccount, selection, minReadInterval, longReads, experimental,
  };

  // Required rather than optional because an optional interval
  // is *no floor* for whoever forgot it — silently, on the Source whose pass takes hours, which is
  // the only kind of Source that has ever needed one. `{floorMs: 0, passMultiple: 0}` is how a
  // Source says it holds a cheaper gate than a clock, and it is a sentence somebody wrote.
  // @ts-expect-error — a plugin without `minReadInterval` is not a plugin; write the zero pair.
  const noReadInterval: Plugin = {
    sourceType: "probe", display, authKind, configSchema, extractor, normalizer, enumeration: { kind: "alwaysFull" },
    prepare: "wholeConnection", errorClassifier, budget, providerAccount, selection, longReads, experimental,
  };

  // The fourteenth, and temporary:
  // it goes with the `refresh-long` lane. Required because a forgotten `true` is six long reads
  // holding every ordinary read slot, and `false` is a sentence somebody wrote.
  // @ts-expect-error — a plugin without `longReads` is not a plugin; write `longReads: false`.
  const noLongReads: Plugin = {
    sourceType: "probe", display, authKind, configSchema, extractor, normalizer, enumeration: { kind: "alwaysFull" },
    prepare: "wholeConnection", errorClassifier, budget, providerAccount, selection, minReadInterval, experimental,
  };

  void [noSourceType, noAuthKind, noConfigSchema, noExtractor, noNormalizer];
  void [noEnumeration, noPrepare, noClassifier, noBudget];
  // The fifteenth: a forgotten `true` is an untested Source holding the
  // deletion permit, and `false` is a sentence somebody wrote.
  // @ts-expect-error — a plugin without `experimental` is not a plugin; write `experimental: false`.
  const noExperimental: Plugin = {
    sourceType: "probe", display, authKind, configSchema, extractor, normalizer, enumeration: { kind: "alwaysFull" },
    prepare: "wholeConnection", errorClassifier, budget, providerAccount, selection, minReadInterval, longReads,
  };

  void [noProviderAccount, noSelection, noDisplay, noReadInterval, noLongReads, noExperimental];
}

function prepareDecidesWhetherAnAddressedReadExists(): void {
  // The union runs the implication the other way, and these two are that:

  // @ts-expect-error — declaring `byObject` without `fetchObject` does not compile.
  const addressableWithoutFetch: Plugin = { ...complete, prepare: "byObject" };

  // ...and declaring it *with* one does.
  const addressable: Plugin = {
    ...complete,
    prepare: "byObject",
    extractor: addressableExtractor,
  };

  void [addressableWithoutFetch, addressable];
}

/**
 * ## Invariant 1b — declaring a census is what makes its three consequences required
 *
 * The same amendment, applied to the second declaration that carries methods. `enumeration: { kind: "census" }` requires `extractor.census`, requires
 * `prepare: "byObject"` and **refuses** an `extractor.enumerate` — and each of those is a separate
 * claim, so each gets its own directive rather than one literal that is wrong in three ways.
 *
 * The last of the three is the one worth the directive most: an `enumerate` on a census Source is a
 * method that is never called, and the shape an author reaches for to satisfy a type they cannot
 * satisfy honestly — an iterator that yields nothing — is a complete full pass over zero objects,
 * which deletes every row of the Connection. The type refuses it here, at the desk.
 */
function aCensusDeclarationCarriesItsOwnConsequences(): void {
  // @ts-expect-error — a census Source that declares no `census` does not compile; `enumerate` is
  // not a substitute for it, and this literal is what "I added the arm and kept my old Extractor"
  // looks like.
  const censusWithoutACensus: Plugin = {
    ...complete,
    enumeration: { kind: "census" },
    prepare: "byObject",
    extractor: addressableExtractor,
  };

  // @ts-expect-error — a census produces addresses, so `fetchObject` is the ordinary content path
  // and `wholeConnection` is not an option.
  const censusPreparedWholesale: Plugin = {
    ...complete,
    enumeration: { kind: "census" },
    prepare: "wholeConnection",
    extractor: censusExtractor,
  };

  // @ts-expect-error — and a census Source may not carry an `enumerate` at all: `enumerate?: never`
  // is *absent*, not optional, because an `enumerate` that yields nothing earns `full-connection`
  // coverage over zero objects and deletes the whole Connection.
  const censusThatAlsoEnumerates: Plugin = {
    ...complete,
    enumeration: { kind: "census" },
    prepare: "byObject",
    extractor: { ...censusExtractor, enumerate: extractor.enumerate },
  };

  // ...and this is the shape that compiles, which is the point of the three above.
  const census: Plugin = {
    ...complete,
    enumeration: { kind: "census" },
    prepare: "byObject",
    extractor: censusExtractor,
  };

  // A **bare** `async function*` is an acceptable `census`, and that is the deliberate asymmetry with
  // `enumerate`. A census has no per-object call to survive, so *presence is
  // completeness*: a census that throws is absent, which is precisely what a bare generator does.
  // Branding it `Resumable` would let a skipped page end the walk "on its own terms" over a corpus
  // with a hole in it and hand the deletion permit to a kept set missing everything on that page.
  const bareGeneratorIsACensus: CensusExtractor<Config, Raw> = {
    census: async () =>
      (async function* (): AsyncGenerator<CensusEntry, void> {
        yield censusEntry;
      })(),
    fetchObject,
  };

  // And the decline is a return, not a shorter walk: `undefined` says *the provider told me nothing
  // changed and I did not enumerate*, which an empty iterator cannot say, because an empty iterator
  // is a complete census over an empty corpus.
  const aCensusMayDecline: CensusExtractor<Config, Raw> = {
    census: async () => undefined,
    fetchObject,
  };

  void [censusWithoutACensus, censusPreparedWholesale, censusThatAlsoEnumerates];
  void [census, bareGeneratorIsACensus, aCensusMayDecline];
}

/**
 * ## Invariant 1c — a census entry is not a kept set until the runtime has stamped it
 *
 * The wave-4 half of the same idiom. `deleteAbsentFromConnection` matches
 * on `(source_type, source_object_id, kind)`, and a `CensusEntry` carries only the last two — a plugin
 * names an object *inside its own Source* and has no business restating which Source that is, exactly
 * as `ObjectRef` does not. So the census cannot become the kept set until `SourceRuntime` — the one
 * place that holds both the walk and the plugin — has stamped it, and that obligation is carried here
 * rather than by whoever next writes a `kept` array.
 */
function aCensusEntryIsNotAKeptSetUntilItIsStamped(): void {
  // @ts-expect-error — a bare `CensusEntry` has no `sourceType`, so it is not an `ObjectIdentity` and
  // reconciliation cannot delete against it. Were this to compile, a census would be handed to the
  // delete with one third of the identity tuple missing.
  const unstamped: ObjectIdentity = censusEntry;

  // ...and this is what the runtime constructs instead: the same entry, plus the one fact only it
  // knows. `satisfies` proves the stamped shape is exactly `CensusRecord` and not merely compatible.
  const stamped: ObjectIdentity = { ...censusEntry, sourceType: "invariant-probe" } satisfies CensusRecord;

  void [unstamped, stamped];
}

function anExtractorCannotObtainACredential(): void {
  // The session is everything an Extractor is handed, and none of these members exist.

  // @ts-expect-error — a session carries no credential.
  void session.credential;

  // @ts-expect-error — nor a token by another name.
  void session.accessToken;

  // @ts-expect-error — nor the store that could produce one.
  void session.credentials;

  // @ts-expect-error — nor the Connection row, which is the other way to reach one.
  void session.connection;

  // A `SourceCredential` is nominal, so "I have an object with a secret in it" is not one.
  // @ts-expect-error — no public constructor and no structural back door.
  const forged: SourceCredential = { kind: "apiKey", connectionId: "x", secret: "hunter2", expiresAt: undefined };

  // And an Extractor cannot *declare* its way into one. `enumerate` is a function-typed **property**
  // rather than a method, so `strictFunctionTypes` checks its parameter contravariantly and this is
  // an error — where a method declaration would have been checked bivariantly and let it through.
  const sneaky: Extractor<Config, Raw> = {
    // @ts-expect-error — an Extractor's first parameter is a SourceSession and cannot be widened.
    enumerate: (_credential: SourceCredential): Resumable<Entity<Raw>> => {
      throw new Error("unreachable");
    },
  };

  void [forged, sneaky, credential];
}

/**
 * ## Invariant 3 — an enumeration that cannot be resumed is not an enumeration
 *
 * Obligation A8, landed as `resumable.ts`. `SourceRuntime.#enumerateOnce` offers an
 * Extractor continuation after a per-object failure, and a bare `async function*` cannot take it,
 * because a generator that throws is finished. The cost of writing one is not a rough edge: the
 * pass ends `truncated` on the read's first `404`, `#coverage` refuses `full-connection`, and the
 * Connection therefore **never earns the deletion permit** — a file the person deleted at the
 * provider stays on their disk for good, and nothing anywhere says why.
 *
 * The two directives below are that obligation, proved rather than described — the shape an author
 * writes first, and the near miss that would pass any check made of runtime inspection — with the
 * one literal that compiles beneath them. The brand is on
 * `enumerate` alone and deliberately not on a census: a census has no
 * per-object call to survive, so a *resumable* census would be one that journals a failed listing
 * page, resumes, ends on its own terms over a corpus with a hole in it, and hands the deletion
 * permit to a kept set that is missing everything on that page.
 */
function anEnumerationMustBeResumable(): void {
  // The failure the obligation exists for, in the shape every author writes first.
  const bareGenerator: Extractor<Config, Raw> = {
    // @ts-expect-error — a bare `async function*` is not a `Resumable`, so it is not an `enumerate`.
    enumerate: async function* () {
      yield entity;
    },
  };

  // Nor is the near miss: a hand-written iterator that *is* structurally resumable still has to
  // come through the one door, because the type cannot tell the two apart by looking and the
  // difference between them is a whole Connection's deletions.
  const handRolled: Extractor<Config, Raw> = {
    // @ts-expect-error — a hand-rolled `AsyncIterable` carries no brand; call `resumable`.
    enumerate: () => ({ [Symbol.asyncIterator]: (): AsyncIterator<Entity<Raw>> => steps }),
  };

  // ...and this is what compiles. One expression in the codebase produces the type.
  const throughTheHelper: Extractor<Config, Raw> = {
    enumerate: () =>
      resumable(
        (async function* (): AsyncGenerator<Step<Entity<Raw>>, void> {
          yield { kind: "entity", entity };
          // The point of the shape: a per-object failure is *yielded* from a generator that stays
          // suspended, so the runtime's next `next()` resumes the crawl at the following object.
          yield { kind: "skip", error: new Error("404 on one object") };
        })(),
      ),
  };

  void [bareGenerator, handRolled, throughTheHelper];
}

/**
 * Where the type system's reach ends, stated rather than pretended — the same paragraph
 * `scope-type-invariants.ts` writes about `VaultScope`, and it is just as true here.
 *
 * A *deliberate* two-step assertion compiles:
 *
 * ```ts
 * const stolen = someObject as unknown as SourceCredential;   // compiles
 * ```
 *
 * Nothing in a type system can prevent it, and neither can this file. What the structure buys is
 * that there is **no accident** — no default, no convenience overload, no session member that hands
 * one over. `requireSourceCredential` re-checks at the runtime boundary, and a plugin module that
 * imported `CredentialStore` would be a plugin module with a database handle in it, which is a
 * reviewable line in a diff rather than an oversight.
 */
function theLimitOfTheTypeSystem(): void {
  void 0;
}

void everySlotIsIndividuallyRequired;
void prepareDecidesWhetherAnAddressedReadExists;
void aCensusDeclarationCarriesItsOwnConsequences;
void aCensusEntryIsNotAKeptSetUntilItIsStamped;
void anExtractorCannotObtainACredential;
void anEnumerationMustBeResumable;
void theLimitOfTheTypeSystem;
