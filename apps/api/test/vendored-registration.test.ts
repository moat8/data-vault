import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { OauthClientRegistry } from "../src/modules/connections/oauth-clients.js";
import { SourceCatalog } from "../src/modules/ingestion/source-catalog.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { NOTION_SOURCE_TYPE } from "../src/modules/ingestion/sources/notion/config.js";
import { LINEAR_SOURCE_TYPE } from "../src/modules/ingestion/sources/linear/config.js";
import { SLAB_SOURCE_TYPE } from "../src/modules/ingestion/sources/slab/slab.js";
import { EXPERIMENTAL_SOURCES } from "../src/modules/ingestion/vendored/experimental-source.js";
import { VendoredWorkerCheck, VendoredWorkerUnusable } from "../src/modules/ingestion/vendored/vendored-worker-check.js";
import type { SourceCatalog as Catalog } from "../src/modules/ingestion/source-catalog.js";
import type { AppConfig } from "../src/platform/config/config.schema.js";
import { parseConfig } from "../src/platform/config/config.schema.js";
import type { ConfigService } from "../src/platform/config/config.service.js";
import { airweaveBackendDir, describeWithFork } from "./support/airweave-fork.js";
import { workerPython } from "./support/vendored-worker.js";

/**
 * **How a Vendored Extractor is registered, and what a boot refuses**.
 *
 * Three things are held here that live in three different files and only mean something together:
 * the flag that registers `linear`, the catalog row it produces, and the boot check that refuses a
 * configured vendored Source whose class the image cannot import. Only the last block needs a fork
 * checkout: the rest run a *real* worker against no fork, or against a two-file fake one whose
 * `linear` module imports or raises — the misconfigurations the check exists to catch.
 */

/** The catalog the composition root builds, without Nest and without an environment. */
function catalogOf(overrides: Partial<AppConfig>): SourceCatalog {
  const registry = new SourceRegistry();
  const config = { config: { fixtureSourceEnabled: false, vendoredSourcesEnabled: false, ...overrides } } as ConfigService;
  const catalog = new SourceCatalog(config, registry);
  catalog.onModuleInit();
  return catalog;
}

function shippedSources(overrides: Partial<AppConfig>): SourceRegistry {
  const registry = new SourceRegistry();
  const config = { config: { fixtureSourceEnabled: false, vendoredSourcesEnabled: false, ...overrides } } as ConfigService;
  new SourceCatalog(config, registry).onModuleInit();
  return registry;
}

/** A catalog that registered nothing vendored, and one that registered `linear`. */
function catalogSaying(vendored: readonly string[]): Catalog {
  return { vendoredSourceTypes: vendored } as Catalog;
}

/**
 * Every OAuth client configured, or none. `linear` has no `OAUTH_CLIENT_CONFIG_KEYS` row, so the real
 * registry can never call it configured; this stands in for Notion's configured client.
 */
function clientsConfigured(configured: boolean): OauthClientRegistry {
  return {
    find: (key: string) => (configured ? { key, clientId: "id", clientSecret: "secret" } : undefined),
  } as unknown as OauthClientRegistry;
}

/**
 * A `backend/` directory holding an `airweave` package whose `linear` Source module is `source` —
 * enough for the worker to announce `linear` [`sources/vendored.py`] and then import (or fail to
 * import) its class, with no fork and no dependencies. Notion's module always imports: it registers
 * in every boot, so a check that proves `linear` proves it too.
 *
 * `slab` — the experimental row these tests switch on and off — defaults to a working module
 * too, so the two existing callers (which only ever meant to say something about `linear`) keep
 * proving nothing about it.
 */
async function fakeFork(source: string, experimentalSource = "class SlabSource:\n    pass\n"): Promise<string> {
  const backend = await mkdtemp(join(tmpdir(), "moat8-fake-fork-"));
  const sources = join(backend, "airweave", "platform", "sources");
  await mkdir(sources, { recursive: true });
  for (const dir of ["airweave", "airweave/platform", "airweave/platform/sources"]) {
    await writeFile(join(backend, dir, "__init__.py"), "");
  }
  await writeFile(join(sources, "linear.py"), source);
  await writeFile(join(sources, "notion.py"), "class NotionSource:\n    pass\n");
  await writeFile(join(sources, "slab.py"), experimentalSource);
  return backend;
}

/** The boot check as `IngestionModule` builds it, over the catalog this configuration registers. */
function bootCheck(config: Partial<AppConfig>, clients: OauthClientRegistry): VendoredWorkerCheck {
  return new VendoredWorkerCheck({ config } as unknown as ConfigService, catalogOf(config), clients);
}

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

describe("the flag that registers a Vendored Extractor", () => {
  it("is off by default, and a boot that did not ask has no linear — only the Sources for everyone", () => {
    expect(parseConfig({}).vendoredSourcesEnabled).toBe(false);
    expect(shippedSources({}).has(LINEAR_SOURCE_TYPE)).toBe(false);
    expect(shippedSources({}).has(NOTION_SOURCE_TYPE)).toBe(true);
  });

  it("registers every experimental Source in every boot, flag or none [airweave-all-sources spec §1]", () => {
    for (const overrides of [{}, { vendoredSourcesEnabled: true, airweaveBackendDir: "/nowhere/backend" }]) {
      const registry = shippedSources(overrides);
      for (const row of EXPERIMENTAL_SOURCES) expect(registry.find(row.sourceType)?.experimental, row.sourceType).toBe(true);
      expect(registry.find(NOTION_SOURCE_TYPE)?.experimental).toBe(false);
    }
  });

  it("registers linear when a development boot asks for it", () => {
    const registry = shippedSources({ vendoredSourcesEnabled: true, airweaveBackendDir: "/nowhere/backend" });
    expect(registry.has(LINEAR_SOURCE_TYPE)).toBe(true);
    // ⚠ And it changes nothing else: the three Google Sources are registered exactly as before.
    expect(registry.list().map((plugin) => plugin.sourceType)).toContain("google_drive");
  });

  it("stops a boot outside development, by presence and not by value", () => {
    expect(() => parseConfig(production)).not.toThrow();
    expect(() => parseConfig({ ...production, VENDORED_SOURCES_ENABLED: "false" })).toThrow(/VENDORED_SOURCES_ENABLED/);
  });

  it("takes the fork's two paths in every environment, because the image carries the fork [spec Part 2 §2]", () => {
    // The runtime image sets both as `ENV` [`Dockerfile`], so refusing them outside development would
    // refuse every production boot of the image that carries Notion.
    const config = parseConfig({
      ...production,
      AIRWEAVE_BACKEND_DIR: "/opt/airweave/backend",
      AIRWEAVE_WORKER_PYTHON: "/opt/airweave-venv/bin/python",
    });
    expect(config.airweaveBackendDir).toBe("/opt/airweave/backend");
    expect(config.airweaveWorkerPython).toBe("/opt/airweave-venv/bin/python");
    expect(config.vendoredSourcesEnabled).toBe(false);
  });

  it("refuses a registration with nowhere to find the fork, at boot rather than at the first read", () => {
    // The two halves are declared in different variables and this is the only
    // place they can be held against each other.
    expect(() => parseConfig({ VENDORED_SOURCES_ENABLED: "true" })).toThrow(/AIRWEAVE_BACKEND_DIR/);
    expect(() =>
      parseConfig({ VENDORED_SOURCES_ENABLED: "true", AIRWEAVE_BACKEND_DIR: "/opt/airweave/backend" }),
    ).not.toThrow();
  });
});

describe("what the catalog says about a Source nobody has configured a client for", () => {
  it("marks it unavailable rather than hiding it", () => {
    // The registry-driven half of `linear-plugin.test.ts`'s same assertion: it is not enough that
    // the plugin *would* be marked — it has to be in the list the catalog describes.
    const registry = shippedSources({ vendoredSourcesEnabled: true, airweaveBackendDir: "/nowhere/backend" });
    const config = { config: { fixtureSourceEnabled: false, vendoredSourcesEnabled: false } } as ConfigService;
    const described = new SourceCatalog(config, registry).describe({
      hasOauthClient: (key: string): boolean => key === "google",
      publicOrigin: undefined,
    });

    const linear = described.find((entry) => entry.sourceType === LINEAR_SOURCE_TYPE);
    expect(linear, "a registered Source is described, never hidden").toBeDefined();
    expect(linear?.available).toBe(false);
    expect(linear?.unavailableReason).toBe("not_configured");
    // And the Sources whose client *is* configured are unaffected by the neighbour that is not.
    expect(described.find((entry) => entry.sourceType === "gmail")?.available).toBe(true);
  });
});

describe("EXPERIMENTAL_SOURCES_OFF — the semantic half [airweave-all-sources spec §2]", () => {
  it("marks a switched-off experimental Source unavailable, and leaves every other Source untouched", () => {
    const catalog = catalogOf({ experimentalSourcesOff: [SLAB_SOURCE_TYPE] });

    const described = catalog.describe({ hasOauthClient: () => true, publicOrigin: undefined });
    expect(described.find((entry) => entry.sourceType === SLAB_SOURCE_TYPE)).toMatchObject({
      available: false,
      unavailableReason: "switched_off",
    });
    // Overrides whatever the entry would otherwise have said, not just the always-available default:
    // Google Drive would answer `not_configured` with no client, and this list never touched it.
    expect(described.find((entry) => entry.sourceType === "google_drive")?.available).toBe(true);
  });

  it("starting a Connection of a switched-off Source is refused the same way any unavailable one is", () => {
    // `SourceCatalog.describe` is the one seam `ConnectService#requireConnectable` reads
    // [`connect.service.ts`] — proven generically for `not_configured` by
    // `integration/telegram-connect.test.ts`. This is the same mechanism, so the enforcement needs
    // no route of its own: `available: false` here is `409 source_not_available` there.
    const catalog = catalogOf({ experimentalSourcesOff: [SLAB_SOURCE_TYPE] });
    const entry = catalog
      .describe({ hasOauthClient: () => true, publicOrigin: undefined })
      .find((candidate) => candidate.sourceType === SLAB_SOURCE_TYPE);

    expect(entry?.available).toBe(false);
  });

  it("refuses the boot for a name that names no registered Source", () => {
    expect(() => catalogOf({ experimentalSourcesOff: ["not-a-real-source"] })).toThrow(
      /EXPERIMENTAL_SOURCES_OFF names "not-a-real-source", which is not a registered Source/,
    );
  });

  it("refuses the boot for a real, non-experimental Source", () => {
    expect(() => catalogOf({ experimentalSourcesOff: ["google_drive"] })).toThrow(
      /EXPERIMENTAL_SOURCES_OFF names "google_drive", which is not an experimental Source/,
    );
  });

  it("switchOffExperimental — the runtime half a failed import calls — has the identical effect", () => {
    const registry = new SourceRegistry();
    const config = { config: { fixtureSourceEnabled: false, vendoredSourcesEnabled: false } } as ConfigService;
    const catalog = new SourceCatalog(config, registry);
    catalog.onModuleInit();

    expect(catalog.isSwitchedOff(SLAB_SOURCE_TYPE)).toBe(false);
    catalog.switchOffExperimental(SLAB_SOURCE_TYPE);
    expect(catalog.isSwitchedOff(SLAB_SOURCE_TYPE)).toBe(true);
    expect(
      catalog.describe({ hasOauthClient: () => true, publicOrigin: undefined }).find((entry) => entry.sourceType === SLAB_SOURCE_TYPE),
    ).toMatchObject({ available: false, unavailableReason: "switched_off" });
  });
});

describe("the boot check that a registered vendored Source can actually run", () => {
  it("does nothing when no vendored Source is registered", async () => {
    // ⚠ The list comes from the composition root rather than from a second list here, so
    // *nothing registered* is the whole of the condition and no flag is consulted twice.
    const config = { config: { vendoredSourcesEnabled: false } } as ConfigService;
    await expect(
      new VendoredWorkerCheck(config, catalogSaying([]), clientsConfigured(true)).onApplicationBootstrap(),
    ).resolves.toBeUndefined();
  });

  it("asks the catalog what was registered: experimental always, linear only when the flag is on", () => {
    const experimental = EXPERIMENTAL_SOURCES.map((row) => row.sourceType);
    expect(catalogOf({}).vendoredSourceTypes).toEqual(experimental);
    expect(
      catalogOf({ vendoredSourcesEnabled: true, airweaveBackendDir: "/nowhere/backend" }).vendoredSourceTypes,
    ).toEqual([...experimental, LINEAR_SOURCE_TYPE]);
  });

  it("refuses a worker that starts and does not know the Source that was registered", async () => {
    // The interpreter and
    // the worker tree are here, the fork is not, so the worker starts cleanly and registers no
    // vendored Source at all. Without this check the first evidence would be a person's failed read.
    const check = new VendoredWorkerCheck({} as ConfigService, catalogSaying([LINEAR_SOURCE_TYPE]), clientsConfigured(true));
    const fork = { backendDir: "/nowhere/backend", python: workerPython() };
    await expect(check.check(fork, [LINEAR_SOURCE_TYPE])).rejects.toThrow(VendoredWorkerUnusable);
    await expect(check.check(fork, [LINEAR_SOURCE_TYPE])).rejects.toThrow(new RegExp(LINEAR_SOURCE_TYPE));
  });

  it("proves nothing and spawns nothing for a vendored Source that is registered but not configured", async () => {
    // ⚠  `notion` registers in every boot, so a laptop or a test without
    // their keys must boot with no fork and no Python. Neither exists here: a spawn would refuse.
    const nowhere = { vendoredSourcesEnabled: true, airweaveBackendDir: "/nowhere/backend", airweaveWorkerPython: "/nowhere/python" };
    const check = bootCheck(nowhere, clientsConfigured(false));
    await expect(check.onApplicationBootstrap()).resolves.toBeUndefined();
  });

  it("⚠ does not refuse a boot over an experimental Source, which is available everywhere with nothing configured — and switches it off instead", async () => {
    // An experimental Source must never
    // refuse the boot. With no checkout at all — the common laptop and CI shape — the import can only
    // ever fail, so every experimental Source lands `switched_off` rather than crashing the process.
    const nowhere = { airweaveBackendDir: "/nowhere/backend", airweaveWorkerPython: "/nowhere/python" };
    const catalog = catalogOf(nowhere);
    const check = new VendoredWorkerCheck({ config: nowhere } as unknown as ConfigService, catalog, clientsConfigured(false));

    await expect(check.onApplicationBootstrap()).resolves.toBeUndefined();

    const described = catalog.describe({ hasOauthClient: () => false, publicOrigin: undefined });
    for (const row of EXPERIMENTAL_SOURCES) {
      expect(described.find((entry) => entry.sourceType === row.sourceType), row.sourceType).toMatchObject({
        available: false,
        unavailableReason: "switched_off",
      });
    }
  });

  it("switches an experimental Source off when its fork class fails to import, and leaves a healthy native one alone", async () => {
    // A fork whose slab module raises on import, and whose linear module is fine: the native
    // Source keeps today's boot, and the experimental one is marked instead of taking it down.
    const backendDir = await fakeFork("class LinearSource:\n    pass\n", 'raise ImportError("the fork broke its slab module")');
    const configured = { vendoredSourcesEnabled: true, airweaveBackendDir: backendDir, airweaveWorkerPython: workerPython() };
    const catalog = catalogOf(configured);
    const check = new VendoredWorkerCheck({ config: configured } as unknown as ConfigService, catalog, clientsConfigured(true));

    await expect(check.onApplicationBootstrap()).resolves.toBeUndefined();

    const described = catalog.describe({ hasOauthClient: () => true, publicOrigin: undefined });
    expect(described.find((entry) => entry.sourceType === SLAB_SOURCE_TYPE)).toMatchObject({
      available: false,
      unavailableReason: "switched_off",
    });
    expect(described.find((entry) => entry.sourceType === LINEAR_SOURCE_TYPE)).toMatchObject({ available: true });
  });

  it("refuses the boot when a configured vendored Source's class does not import, naming it and the error", async () => {
    // A fork whose package is there — so the worker announces `linear` — and whose Source module
    // raises on import: the regression the old `isdir` check let through to a person's first read.
    const backendDir = await fakeFork('raise ImportError("the fork broke its linear module")');
    const configured = { vendoredSourcesEnabled: true, airweaveBackendDir: backendDir, airweaveWorkerPython: workerPython() };
    const check = bootCheck(configured, clientsConfigured(true));
    const refusal = await check.onApplicationBootstrap().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(VendoredWorkerUnusable);
    expect(String(refusal)).toMatch(/linear/);
    expect(String(refusal)).toMatch(/the fork broke its linear module/);
  });

  it("lets the boot through when every configured vendored Source's class imports", async () => {
    const backendDir = await fakeFork("class LinearSource:\n    pass\n");
    const configured = { vendoredSourcesEnabled: true, airweaveBackendDir: backendDir, airweaveWorkerPython: workerPython() };
    const check = bootCheck(configured, clientsConfigured(true));
    await expect(check.onApplicationBootstrap()).resolves.toBeUndefined();
  });

  it("refuses an interpreter that is not there, and says so rather than hanging", async () => {
    await expect(
      new VendoredWorkerCheck({} as ConfigService, catalogSaying([LINEAR_SOURCE_TYPE]), clientsConfigured(true)).check(
        { backendDir: "/nowhere/backend", python: "/nowhere/bin/python-that-is-not-here" },
        [LINEAR_SOURCE_TYPE],
      ),
    ).rejects.toThrow(VendoredWorkerUnusable);
  });
});

describeWithFork("the boot check against the real fork", () => {
  it("imports linear's and notion's real classes under the fork's own interpreter", async () => {
    const backendDir = airweaveBackendDir() ?? "";
    const check = new VendoredWorkerCheck({} as ConfigService, catalogSaying([]), clientsConfigured(true));
    const known = await check.check({ backendDir }, [LINEAR_SOURCE_TYPE, NOTION_SOURCE_TYPE, SLAB_SOURCE_TYPE]);
    expect(known).toContain(SLAB_SOURCE_TYPE);
    expect(known).toContain(LINEAR_SOURCE_TYPE);
    expect(known).toContain(NOTION_SOURCE_TYPE);
  });
});
