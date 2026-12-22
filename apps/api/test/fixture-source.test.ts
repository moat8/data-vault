import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import { leafCarriesStableId } from "../src/modules/export/path-rules.js";
import type { Entity } from "../src/modules/ingestion/entity.js";
import type { CensusEntry } from "../src/modules/ingestion/source-plugin.js";
import { isAddressable, isEnumerating } from "../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import {
  FIXTURE_ALWAYS_FULL_SOURCE_TYPE,
  FIXTURE_SOURCE_TYPE,
  type FixtureConfig,
  type FixtureRaw,
  classifyFixtureError,
  fixtureAlwaysFullSource,
  fixtureConfigSchema,
  fixtureSource,
  normalizeFixtureEntity,
} from "../src/modules/ingestion/sources/fixture-source.js";
import { parseConfig } from "../src/platform/config/config.schema.js";
import { RuntimeSourceSession } from "../src/modules/ingestion/source-session.js";

/**
 * **The Fixture Source's own decisions**, away from the end-to-end path that
 * `test/integration/fixture-source.test.ts` walks.
 *
 * The one worth reading is the classifier's: an unreadable *directory* is `fatal`, not `itemGone`.
 * `itemGone` skips and lets the read complete, a completed `alwaysFull` read claims
 * `full-connection` coverage, and reconciliation then deletes everything that did not come back —
 * so an unmounted volume would erase a person's folder. This file is what stops that being a
 * one-character change nobody notices.
 */

const encoder = new TextDecoder();

function session(signal: AbortSignal): RuntimeSourceSession {
  return new RuntimeSourceSession({
    sourceType: FIXTURE_SOURCE_TYPE,
    connectionId: "connection-under-test",
    cursor: undefined,
    mode: "full",
    signal,
  });
}

/** The context every one of the three Extractor entry points is handed. */
function context(directory: string): {
  readonly config: FixtureConfig;
  readonly connectionId: string;
  readonly cursor: undefined;
  readonly pathName: string | null;
  readonly mode: "full";
  readonly providerAccountId: undefined;
} {
  return {
    config: fixtureConfigSchema.parse({ directory }),
    connectionId: "connection-under-test",
    cursor: undefined,
    // Carried because the port requires it and ignored because no Fixture path reads it, which is
    // what every shipped Source does with it.
    pathName: null,
    mode: "full",
    // The Fixture's "provider" is the filesystem, which has no accounts, so nothing here needs the
    // address the slot exists to carry.
    providerAccountId: undefined,
  };
}

/**
 * The **walking** variant's enumeration. It is `fixtureAlwaysFullSource` and not
 * `fixtureSource`, and the guard below is the claim rather than a formality: a census Source has no
 * `enumerate` at all, so the method does not exist on the value until the `enumeration` declaration
 * has been read off it.
 */
async function collect(directory: string): Promise<Entity<FixtureRaw>[]> {
  const controller = new AbortController();
  const entities: Entity<FixtureRaw>[] = [];
  if (!isEnumerating(fixtureAlwaysFullSource)) throw new Error("the alwaysFull variant must have an enumerate");
  for await (const entity of fixtureAlwaysFullSource.extractor.enumerate(session(controller.signal), context(directory))) {
    entities.push(entity as Entity<FixtureRaw>);
  }
  return entities;
}

/** The **census** variant's listing — every object named, none of them fetched. */
async function census(directory: string, signal?: AbortSignal): Promise<CensusEntry[] | undefined> {
  const controller = new AbortController();
  if (isEnumerating(fixtureSource)) throw new Error("the registered Fixture must declare a census");
  const walk = await fixtureSource.extractor.census(session(signal ?? controller.signal), context(directory));
  if (walk === undefined) return undefined;
  const entries: CensusEntry[] = [];
  for await (const entry of walk) entries.push(entry);
  return entries;
}

describe("the Fixture Source", () => {
  let directory: string;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "moat8-fixture-unit-"));
    await writeFile(join(directory, "roof.md"), "the roof is fine", "utf8");
  });

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("is one registration, and the registry accepts it as written", () => {
    const registry = new SourceRegistry();
    registry.register(fixtureSource);
    expect(registry.require(FIXTURE_SOURCE_TYPE).sourceType).toBe(FIXTURE_SOURCE_TYPE);
    // The two declarations exit criterion 5 is about, on the plugin rather than in a comment.
    expect(fixtureSource.enumeration).toEqual({ kind: "census" });
    expect(fixtureSource.prepare).toBe("byObject");
  });

  it("keeps an alwaysFull variant, and the registry accepts that one too", () => {
    // The pre-census path has no shipped producer once Drive declares a census, and
    // an unproduced path is one a refactor deletes without knowing what it deleted. `SourceCatalog`
    // does not register it — offering two Fixtures would be a second development-only card on a
    // connect screen for one directory read two ways — so *this* is where the registry's boot checks
    // run against it, which is the whole of what registration would have bought.
    const registry = new SourceRegistry();
    registry.register(fixtureAlwaysFullSource);
    expect(fixtureAlwaysFullSource.sourceType).toBe(FIXTURE_ALWAYS_FULL_SOURCE_TYPE);
    expect(fixtureAlwaysFullSource.enumeration).toEqual({ kind: "alwaysFull" });
    // One declaration apart, and nothing else: two variants that differed in more than the thing
    // under test would make a test of the difference a test of something else.
    expect(fixtureAlwaysFullSource.normalizer).toBe(fixtureSource.normalizer);
    expect(fixtureAlwaysFullSource.errorClassifier).toBe(fixtureSource.errorClassifier);
  });

  describe("its census", () => {
    it("names every file with a version, and fetches none of them", async () => {
      // The whole point of the shape: an address and an opaque string per object, and not one byte
      // of content. `roof.md` is the only file in this directory.
      const entries = await census(directory);
      expect(entries).toEqual([{ sourceObjectId: "roof.md", kind: "note", version: expect.any(String) }]);
    });

    it("moves the version when the file changes, and only then", async () => {
      // A version's law: it may over-report change and must never under-report it
      // [`source-plugin.ts`, `CensusEntry`]. The runtime's whole diff is this inequality.
      // Its own directory, because this test *writes*, and every other test in this file reads the
      // shared one.
      const edited = await mkdtemp(join(tmpdir(), "moat8-fixture-version-"));
      await writeFile(join(edited, "roof.md"), "the roof is fine", "utf8");

      const before = (await census(edited))?.[0]?.version;
      expect((await census(edited))?.[0]?.version).toBe(before);

      await writeFile(join(edited, "roof.md"), "the roof needs a tile after all", "utf8");
      expect((await census(edited))?.[0]?.version).not.toBe(before);

      await rm(edited, { recursive: true, force: true });
    });

    it("throws rather than returning short when the read is cancelled", async () => {
      // A census's truncation is caught by **absence**, so a walk that returned early would be
      // indistinguishable from one that finished — and reconciliation would hand the deletion permit
      // to a prefix of the corpus. `enumerate` above may `return` on the same signal, because
      // `EnumerationEnding` catches that; this one may not.
      const cancelled = new AbortController();
      cancelled.abort();
      await expect(census(directory, cancelled.signal)).rejects.toThrow(/cancelled/);
    });

    it("never declines, because a directory offers nothing to decline on", async () => {
      // `undefined` says *the provider told me nothing has changed and I did not enumerate*, and a
      // filesystem has no such signal to offer. The decline is driven in `source-runtime.test.ts`.
      expect(await census(directory)).not.toBeUndefined();
    });
  });

  it("reaches no host: its AuthKind declares an empty allowlist", () => {
    // A Source with no provider must not be one edit away from being able to call one. The
    // transport refuses any destination not on this list, and this list is empty.
    expect(fixtureSource.authKind).toMatchObject({ kind: "apiKey", apiHosts: [] });
  });

  it("budgets nothing, because a budget is declared per API host and it reaches none", () => {
    // It used to carry the smallest numbers the registry would accept as coherent,
    // which was a measurement of nothing wearing a type. An empty map says *no quota* and the
    // registry holds it against the empty host list above, so the two cannot drift apart.
    expect(fixtureSource.budget).toEqual({});
  });

  it("answers the two slots the Google map added, and one of them is `null` on purpose", async () => {
    // `null` is a declaration and an absence is not: this Source has no in-Source
    // selection — a Connection's whole directory is its selection.
    expect(fixtureSource.selection).toBeNull();

    const controller = new AbortController();
    expect(await fixtureSource.providerAccount(session(controller.signal), undefined, { directory })).toEqual({
      account: directory,
      credentialOwner: null,
      accountName: null,
    });
  });

  it("gives different directories distinct accounts and normalizes equivalent paths", async () => {
    const probe = (directory: string) => fixtureSource.providerAccount(session(new AbortController().signal), undefined, { directory });
    const first = await probe(directory);
    const second = await probe(join(directory, "other"));
    expect(second.account).not.toBe(first.account);
    expect((await probe(join(directory, "other", ".."))).account).toBe(first.account);
    expect((await probe(relative(process.cwd(), directory))).account).toBe(resolve(directory));
  });

  it("derives the stable object id from the file's path, so a retitle is a move", async () => {
    const [entity] = await collect(directory);
    expect(entity?.stableId).toBe("roof.md");
    expect(entity?.sourceType).toBe(FIXTURE_SOURCE_TYPE);
    expect(entity?.body).toBe("the roof is fine");
  });

  it("addresses one object by id — the method `prepare: byObject` is what makes exist", async () => {
    // The guard *is* the claim this test's title makes. `defineSourcePlugin` hands back the
    // `SourcePlugin` union, so `fetchObject` does not exist on the value until `prepare` has been
    // read off it. `isAddressable` is the same
    // door `SourceRuntime.readObjects` goes through before an addressed read, so a Fixture that
    // ever declared `wholeConnection` fails here, loudly, instead of at the call below.
    if (!isAddressable(fixtureSource)) throw new Error("the Fixture must declare `prepare: byObject`");

    const controller = new AbortController();
    const entity = await fixtureSource.extractor.fetchObject(
      session(controller.signal),
      {
        config: { directory },
        connectionId: "connection-under-test",
        cursor: undefined,
        pathName: null,
        mode: "full",
        providerAccountId: undefined,
      },
      { sourceObjectId: "roof.md", kind: "note" },
    );
    expect(entity.stableId).toBe("roof.md");
  });

  it("normalises to a leaf that carries the stable id, which is what the Exporter validates", async () => {
    const [entity] = await collect(directory);
    if (!entity) throw new Error("the fixture directory produced no entity");

    const [file] = normalizeFixtureEntity(entity);
    const leaf = file?.segments[file.segments.length - 1] ?? "";
    expect(leafCarriesStableId(leaf, entity.stableId)).toBe(true);

    // And the Exporter agrees — it refuses a leaf that does not, so this is the acceptance.
    const [exported] = new Exporter().export(entity, normalizeFixtureEntity);
    expect(exported?.object.path.startsWith(`${FIXTURE_SOURCE_TYPE}/`)).toBe(true);
    expect(encoder.decode(exported?.content)).toContain("the roof is fine");
  });

  describe("its classifier", () => {
    it("calls an unreadable directory fatal, because a completed empty read deletes the Manifest", async () => {
      await expect(collect(join(directory, "does-not-exist"))).rejects.toThrow(/could not be listed/);
      const thrown = await collect(join(directory, "does-not-exist")).catch((error: unknown) => error);
      expect(classifyFixtureError(thrown).kind).toBe("fatal");
    });

    it("kills the census rather than shortening it when the directory cannot be listed", async () => {
      // The same failure, one layer over: a census that answered with the
      // files it *could* see would be a complete-looking listing over a prefix of the corpus, and
      // *presence is completeness* — so the permit would be granted and everything unreached deleted.
      // It throws before the generator exists, so no entry is ever yielded.
      await expect(census(join(directory, "does-not-exist"))).rejects.toThrow(/could not be listed/);
    });

    it("calls a vanished file itemGone and an unopenable one forbidden", () => {
      expect(classifyFixtureError(Object.assign(new Error("gone"), { code: "ENOENT" })).kind).toBe("itemGone");
      expect(classifyFixtureError(Object.assign(new Error("denied"), { code: "EACCES" })).kind).toBe("forbidden");
    });

    it("answers fatal for anything it does not recognise — the honest answer, and the registry's probe", () => {
      expect(classifyFixtureError(new Error("something new")).kind).toBe("fatal");
    });
  });

  describe("the flag that registers it", () => {
    it("is off by default", () => {
      expect(parseConfig({}).fixtureSourceEnabled).toBe(false);
    });

    it("is on only when a development boot asks for it", () => {
      expect(parseConfig({ FIXTURE_SOURCE_ENABLED: "true" }).fixtureSourceEnabled).toBe(true);
    });

    it("stops a boot outside development, by presence and not by value", () => {
      const production = {
        NODE_ENV: "production",
        DATABASE_URL: "postgres://localhost/db",
        REDIS_URL: "redis://localhost:6379",
        SESSION_SECRET: "a-session-secret-that-is-long-enough",
        CREDENTIAL_ENCRYPTION_KEY: "a-credential-key-that-is-long-enough",
        GOOGLE_OIDC_CLIENT_ID: "client",
        GOOGLE_OIDC_CLIENT_SECRET: "secret",
        GOOGLE_SOURCE_CLIENT_ID: "source-client",
        GOOGLE_SOURCE_CLIENT_SECRET: "source-secret",
        PUBLIC_ORIGIN: "https://vault.example",
        OBJECT_STORAGE_ENDPOINT: "https://s3.example",
        OBJECT_STORAGE_BUCKET: "bucket",
        OBJECT_STORAGE_ACCESS_KEY_ID: "key",
        OBJECT_STORAGE_SECRET_ACCESS_KEY: "secret",
      };
      expect(() => parseConfig(production)).not.toThrow();
      // Even `false`: a variable tolerated when false is one deploy script away from being true.
      expect(() => parseConfig({ ...production, FIXTURE_SOURCE_ENABLED: "false" })).toThrow(
        /FIXTURE_SOURCE_ENABLED/,
      );
      expect(() => parseConfig({ ...production, FIXTURE_SOURCE_ENABLED: "true" })).toThrow(/FIXTURE_SOURCE_ENABLED/);
    });
  });
});
