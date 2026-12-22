import { z } from "zod";
import type { VaultFile } from "../../src/modules/export/vault-file.js";
import { stableIdToken } from "../../src/modules/export/path-rules.js";
import type { Entity } from "../../src/modules/ingestion/entity.js";
import { providerObjectId } from "../../src/modules/ingestion/provider-object-id.js";
import { type Step, resumable } from "../../src/modules/ingestion/resumable.js";
import type { ErrorClassifier, SourceOutcome } from "../../src/modules/ingestion/source-outcome.js";
import type {
  AddressableExtractor,
  CensusEntry,
  ExtractorContext,
  FetchObject,
  CensusExtractor,
  PushDelivery,
  SourcePlugin,
} from "../../src/modules/ingestion/source-plugin.js";
import type { SourceSession } from "../../src/modules/ingestion/source-session.js";
import { ResponseTooLarge } from "../../src/modules/ingestion/transport.js";

/**
 * **A registrable Source plugin, for tests that need one to exist.**
 *
 * It is not the Fixture Source. This is the smallest object that satisfies
 * `SourcePlugin`, so a registry test can register something and a runtime test can drive the
 * outcome vocabulary without a provider.
 *
 * Every slot is overridable, because the runtime tests are exactly "what does the runtime do when
 * *this* slot behaves like *that*".
 */

export const testConfigSchema = z.object({ folder: z.string().default("fixture") });

export interface TestRaw {
  readonly note: string;
}

export function anEntity(id: string, body = `body of ${id}`): Entity<TestRaw> {
  return {
    stableId: providerObjectId(id),
    sourceType: "test-source",
    title: `Note ${id}`,
    kind: "note",
    contentAt: new Date("2026-08-04T00:00:00Z"),
    breadcrumbs: [],
    sourceUrl: undefined,
    body,
    raw: { note: body },
  };
}

/** A well-behaved Normalizer: one file, leaf carrying the id, path and content fused. */
export function normalizeToOneFile(entity: Entity<TestRaw>): readonly VaultFile[] {
  return [
    {
      segments: ["test-source", `${entity.title}-${stableIdToken(entity.stableId)}.md`],
      content: new TextEncoder().encode(entity.body ?? ""),
      kind: entity.kind,
    },
  ];
}

/**
 * The default classifier: everything it does not recognise is `fatal`, which is the honest answer.
 *
 * ⚠ **Except the transport's own `ResponseTooLarge`, which every Source that reaches a host must
 * answer `unretrievable`**.
 * One object too big to fetch is a listed object, not a dead Connection: `fatal` would end every
 * read of the Connection permanently over one file. The registry refuses a plugin without this arm
 * at boot, so a double that lacked it would no longer be registrable.
 */
export function classifyAsFatal(error: unknown): SourceOutcome {
  if (error instanceof ResponseTooLarge) return { kind: "unretrievable", reason: error.message, code: "too_large" };
  return { kind: "fatal", reason: error instanceof Error ? error.message : String(error) };
}

/**
 * **The A9 arm, supplied once for every double that overrides `errorClassifier`.**
 *
 * A runtime test's classifier is a *pin*: `() => ({ kind: "retry" })` exists to drive one branch of
 * `SourceRuntime`, and it says nothing about the plugin's classification table. The registry's
 * boot check is about the table — a real Source that cannot name a `ResponseTooLarge` is one
 * oversized object away from a permanently dead Connection  — so applying it to the
 * pins would mean writing the same arm into two dozen doubles that are not about it.
 *
 * `aTestPlugin` therefore composes this over whatever classifier it is handed, and the obligation
 * lives in one place instead of nowhere. It is deliberately **not** applied to a plugin built by
 * spreading `aTestPlugin()` and replacing the slot, which is how `source-registry.test.ts` proves
 * the tooth itself bites.
 */
export function withTooLargeArm(classifier: ErrorClassifier): ErrorClassifier {
  return (error) =>
    error instanceof ResponseTooLarge
      ? { kind: "unretrievable", reason: error.message, code: "too_large" }
      : classifier(error);
}

type Plugin = SourcePlugin<typeof testConfigSchema, TestRaw>;
type TestConfig = z.infer<typeof testConfigSchema>;

/**
 * ⚠ **A double's `enumerate` may be a bare `async function*`. A Source's may not**.
 *
 * `Extractor.enumerate` returns a branded `Resumable`, so an author who writes the obvious generator
 * is stopped at their desk — that is the obligation, and it is exactly what the runtime tests here
 * must be able to break. Half of `source-runtime.test.ts` exists to drive the runtime's behaviour
 * when an iterator **cannot** resume: *"a bare generator that throws is finished, so the very next
 * `next()` answers `done` and the read must not be called complete"* is a property of the runtime,
 * and it is untestable through a helper whose whole job is to make that impossible.
 *
 * So the loosening lives here, in one type, applied by one cast in `aTestPlugin` — rather than as
 * two dozen `as never`s at the call sites, or as a second constructor in `resumable.ts` that a real
 * plugin could reach for. A test double is not a Source, and this is the line that says so.
 */
export interface TestExtractor {
  readonly verifyFileExclusion?: AddressableExtractor<TestConfig, TestRaw>["verifyFileExclusion"];
  readonly enumerateParents?: AddressableExtractor<TestConfig, TestRaw>["enumerateParents"];
  readonly verifyFileSnapshot?: AddressableExtractor<TestConfig, TestRaw>["verifyFileSnapshot"];
  readonly verifyOccurrenceFile?: AddressableExtractor<TestConfig, TestRaw>["verifyOccurrenceFile"];
  readonly enumerate: (session: SourceSession, context: ExtractorContext<TestConfig>) => AsyncIterable<Entity<TestRaw>>;
  readonly fetchObject?: AddressableExtractor<TestConfig, TestRaw>["fetchObject"];
}

export type TestPluginOverrides = Partial<Omit<Plugin, "extractor">> & { readonly extractor?: TestExtractor };

/**
 * **A census Source's Extractor, for the runtime tests that drive one**.
 *
 * No loosening is needed and that is the point: `census` returns a **bare** `AsyncIterable` on
 * purpose, because a census has no per-object call to survive and *presence is completeness* — so the
 * shape a test writes is exactly the shape a Source writes, unlike `enumerate` above.
 */
export interface TestCensusExtractor {
  readonly verifyFileExclusion?: CensusExtractor<TestConfig, TestRaw>["verifyFileExclusion"];
  readonly fetchParent?: CensusExtractor<TestConfig, TestRaw>["fetchParent"];
  readonly census: (
    session: SourceSession,
    context: ExtractorContext<TestConfig>,
  ) => Promise<AsyncIterable<CensusEntry> | undefined>;
  readonly fetchObject: FetchObject<TestConfig, TestRaw>;
}

export type TestCensusPluginOverrides = Partial<Omit<Plugin, "extractor" | "enumeration" | "prepare">> & {
  readonly extractor?: Partial<TestCensusExtractor>;
};

/**
 * **The smallest plugin that declares `enumeration: { kind: "census" }`.**
 *
 * `enumeration` and `prepare` are not overridable, and that is the declaration's own rule rather than
 * a convenience: a census requires `census`, requires `fetchObject`, requires `prepare: "byObject"`
 * and refuses an `enumerate`. A test that wants a walking
 * Source wants `aTestPlugin`.
 *
 * The default census names one object at version `v1` and `fetchObject` returns the Entity for
 * whatever address it is handed, so a test that cares about the diff overrides the first and a test
 * that cares about failure overrides the second.
 */
export function aCensusPlugin(overrides: TestCensusPluginOverrides = {}): Plugin {
  const extractor: TestCensusExtractor = {
    census: async () =>
      (async function* (): AsyncGenerator<CensusEntry, void> {
        yield { sourceObjectId: "a", kind: "note", version: "v1" };
      })(),
    fetchObject: async (_session, _context, ref) => anEntity(ref.sourceObjectId),
    ...overrides.extractor,
  };
  const { extractor: _ignored, ...slots } = overrides;
  return aTestPlugin({
    ...slots,
    enumeration: { kind: "census" },
    prepare: "byObject",
    extractor: extractor as unknown as TestExtractor,
  });
}

/** The test double's own words, shared by `aTestPlugin` and {@link A_PUSH_SOURCE}. */
const A_TEST_DISPLAY = { name: "A test source", blurb: "The smallest object that satisfies the plugin type." } as const;

export function aTestPlugin(overrides: TestPluginOverrides = {}): Plugin {
  const base: Plugin = {
    sourceType: "test-source",
    // The thirteenth [ruled 2026-08-06], written out rather than defaulted for the same reason
    // `selection` is: a double that skipped it would stop proving the slot required.
    display: A_TEST_DISPLAY,
    authKind: { kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: ["api.test"] },
    configSchema: testConfigSchema,
    // The default goes through the one door, so the shape a copy-pasting author sees first is the
    // one a real Source has to write [`ingestion/resumable.ts`].
    extractor: {
      enumerate: () =>
        resumable(
          (async function* (): AsyncGenerator<Step<Entity<TestRaw>>, void> {
            yield { kind: "entity", entity: anEntity("a") };
          })(),
        ),
    },
    normalizer: normalizeToOneFile,
    enumeration: { kind: "alwaysFull" },
    prepare: "wholeConnection",
    errorClassifier: classifyAsFatal,
    // Keyed by API host, and the one key is the one host the `AuthKind` above
    // declares — `SourceRegistry` refuses a map that does not match it in either direction.
    // ⚠ `capacity` is a quarter of `refillPerMinute` and not equal to it: the bucket
    // is seeded at `capacity` on every process start, so a declaration that holds a whole minute's
    // allowance is an unpaced opening burst, and `SourceRegistry` refuses one at boot. The refill
    // is raised rather than the capacity lowered, so no runtime test starts waiting on a bucket.
    budget: { "api.test": { quota: "test-provider", capacity: 100, refillPerMinute: 400, costPerCall: 1 } },
    providerAccount: async () => ({ account: "person@example.test", credentialOwner: null, accountName: null }),
    // `null`, and it is the declaration a real Source with no in-Source tree also writes:
    // a test double that took the *optional* road would stop proving the slot is required at the one
    // place a plugin is actually built.
    selection: null,
    // The zero pair, for the double's own reason: a test that pulses twice must not be a test about
    // a clock. A test that wants the gate declares its own pair through `overrides`.
    minReadInterval: { floorMs: 0, passMultiple: 0 },
    longReads: false,
    experimental: false,
  };
  // See `TestExtractor`: the one place a double's unbranded iterator becomes the port's branded one.
  const merged = { ...base, ...overrides } as unknown as Plugin;
  // See `withTooLargeArm`: an overriding double pins one outcome, and the registry's A9 tooth is
  // about the classification table rather than about the branch under test.
  return { ...merged, errorClassifier: withTooLargeArm(merged.errorClassifier) } as Plugin;
}

/**
 * **A push delivery that points nothing anywhere** — what a test Source declaring `pushOnly` carries
 * when the test is not about connecting it. Every provider call throws, so a test that did
 * reach one would fail loudly rather than register somewhere by accident.
 */
export const A_PUSH_DELIVERY: PushDelivery = {
  endpointPath: "/api/test/push",
  acceptsOrigin: () => true,
  registeredEndpoint: async () => {
    throw new Error("the test push delivery has no provider behind it");
  },
  register: async () => {
    throw new Error("the test push delivery has no provider behind it");
  },
  unregister: async () => {
    throw new Error("the test push delivery has no provider behind it");
  },
};

/**
 * **What a test `pushOnly` Source declares, spread into `aTestPlugin`'s overrides** — the delivery
 * above and a disconnect note beside the double's own words.
 */
export const A_PUSH_SOURCE = {
  enumeration: { kind: "pushOnly", delivery: A_PUSH_DELIVERY },
  display: { ...A_TEST_DISPLAY, disconnectNote: "What this source kept cannot be fetched again." },
} as const satisfies Partial<SourcePlugin>;
