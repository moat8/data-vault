import { resumable } from "../src/modules/ingestion/resumable.js";
import { AccountDeleting, type AccountPlanService } from "../src/modules/billing/access.service.js";
import { createServer } from "node:http";
import { Logger } from "@nestjs/common";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReceivedContentStore } from "../src/modules/connections/received-content.store.js";
import { type ExportedFile, Exporter } from "../src/modules/export/exporter.js";
import { stableIdToken } from "../src/modules/export/path-rules.js";
import type { AuthKind } from "../src/modules/ingestion/auth-kind.js";
import { metabaseSource } from "../src/modules/ingestion/sources/metabase/metabase.js";
import { sourceCredentialForTest } from "../src/modules/connections/source-credential.testing.js";
import type { SourceCredential } from "../src/modules/connections/source-credential.js";
import {
  type CredentialRenewal,
  CredentialRenewalNotBuilt,
  type CredentialRenewalRequest,
  CredentialProbeRefused,
  CredentialRenewalUnavailable,
  type RenewedCredential,
} from "../src/modules/ingestion/credential-renewal.js";
import {
  InMemoryReadProgress,
  type ReadProgressRecord,
  type ReadProgressStore,
  progressForCard,
} from "../src/modules/ingestion/read-progress.js";
import { InMemoryRequestBudget, type RequestBudget, budgetKeyOf } from "../src/modules/ingestion/request-budget.js";
import { ExponentialBackoffRetryPolicy } from "../src/modules/ingestion/retry-policy.js";
import { ObjectReadFailure, type SourceOutcome, SourceReadAborted } from "../src/modules/ingestion/source-outcome.js";
import type { SourcePlugin } from "../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import {
  BufferStoreFailed,
  ConnectionNoLongerLive,
  ConnectionNotReadable,
  type ReadBounds,
  SourceRuntime,
  type SourceReadOutcome,
} from "../src/modules/ingestion/source-runtime.js";
import { ManifestFilesRepository } from "../src/modules/vault/manifest-files.repository.js";
import { HttpResponseError, toHttpResponse } from "../src/modules/ingestion/transport.js";
import { vendoredAuthorityOf } from "../src/modules/ingestion/vendored/vendored-authority.js";
import { vendoredExtractor } from "../src/modules/ingestion/vendored/vendored-extractor.js";
import { listenOnEphemeralPort } from "./support/ephemeral-server.js";
import { vaultScopeForTest } from "../src/platform/db/scope/vault-scope.testing.js";
import { aCensusPlugin, aTestPlugin, anEntity, A_PUSH_SOURCE, normalizeToOneFile, type TestPluginOverrides } from "./support/source-plugin.js";

/**
 * **The Source Runtime's reactions to the outcome vocabulary**.
 *
 * Driven through the real `SourceRuntime` with a real `Exporter`, a real budget and a real retry
 * policy; only the two things that need a database — the Connection lookup and the credential store
 * — are stood in for, because they are the seam this class holds rather than the behaviour under
 * test.
 *
 * Every assertion is about what the *runtime* does, never about what an Extractor remembered to do.
 * That division is the whole: the plugin recognises, the runtime reacts.
 */

const VAULT_ID = "018f5b3c-0000-7000-8000-000000000001";
/** The half of every budget key that is the provider's own account identity. */
const PROVIDER_ACCOUNT = "person@example.test";
const CONNECTION_ID = "018f5b3c-0000-7000-8000-000000000002";
/** What the person called this Connection, and the one thing a tl;dv path segment is built from. */
const CONNECTION_NAME = "A test connection";
const scope = { vaultId: VAULT_ID } as never;
/** An `AuthKind` the runtime may renew. */
const RENEWABLE: AuthKind = {
  kind: "oauth2-refresh",
  authorizationEndpoint: "https://auth.test/a",
  tokenEndpoint: "https://auth.test/t",
  scopes: ["read"],
  oauthClient: { from: "config", key: "example" },
  apiHosts: ["api.test"],
};

interface Harness {
  readonly runtime: SourceRuntime;
  readonly registry: SourceRegistry;
  readonly needsReconnect: { reason: string }[];
  readonly renewals: number[];
  /** What the runtime asked the renewal, in order. */
  readonly renewalRequests: CredentialRenewalRequest[];
  readonly progress: ReadProgressStore;
  /** Every file the runtime handed `store`, in order — what `RefreshService` would have buffered. */
  readonly stored: ExportedFile[];
  readonly store: (file: ExportedFile) => Promise<void>;
  connectionState: string;
}

/**
 * **A renewal that answers a runtime the way the real one does when nobody else is renewing**: it mints `fresh`, and when `fresh` itself is refused, the
 * stored token is still that one and has not expired, so the read ends and nothing is renewed.
 */
const mintingRenewal =
  (fresh: SourceCredential) =>
  async (request: CredentialRenewalRequest): Promise<RenewedCredential> => {
    if (request.current === fresh) throw new CredentialRenewalUnavailable(CONNECTION_ID, "refused before it expired");
    return { credential: fresh };
  };

function harness(
  options: {
    renew?: (request: CredentialRenewalRequest) => Promise<RenewedCredential>;
    budget?: RequestBudget;
    credentialOwner?: string | null;
    maxAttempts?: number;
    progress?: ReadProgressStore;
    /** Stands in for `DatabaseService`; absent is the runtime's own no-database degradation. */
    database?: unknown;
    received?: ReceivedContentStore;
    /** Test-sized byte bounds [`ReadBounds`]; absent is the spec's numbers. */
    bounds?: ReadBounds;
    access?: Pick<AccountPlanService, "assertVault">;
  } = {},
): Harness {
  const registry = new SourceRegistry();
  const needsReconnect: { reason: string }[] = [];
  const renewals: number[] = [];
  const state = { current: "active" };

  const connections = {
    find: async () => ({
      id: CONNECTION_ID,
      vaultId: VAULT_ID,
      sourceType: "test-source",
      pathName: CONNECTION_NAME,
      accountLabel: CONNECTION_NAME,
      config: { folder: "fixture" },
      state: state.current,
      providerAccountId: PROVIDER_ACCOUNT,
      credentialOwnerId: options.credentialOwner ?? null,
      connectedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
    markNeedsReconnect: async (_scope: unknown, _id: string, reason: string) => {
      needsReconnect.push({ reason });
      state.current = "needs_reconnect";
      return undefined as never;
    },
  };

  const credentials = {
    open: async () => sourceCredentialForTest({ connectionId: CONNECTION_ID, secret: JSON.stringify({ accessToken: "t" }) }),
  };

  const renewalRequests: CredentialRenewalRequest[] = [];
  const renewal: CredentialRenewal = {
    renew: async (request) => {
      renewals.push(renewals.length + 1);
      renewalRequests.push(request);
      if (options.renew) return options.renew(request);
      throw new CredentialRenewalNotBuilt("oauth2-refresh");
    },
  };

  const progress = options.progress ?? new InMemoryReadProgress();
  const stored: ExportedFile[] = [];
  const runtime = new SourceRuntime(
    registry,
    connections as never,
    credentials as never,
    new Exporter(),
    options.budget ?? new InMemoryRequestBudget({ now: () => 0, sleep: async () => undefined }),
    new ExponentialBackoffRetryPolicy({ maxAttempts: options.maxAttempts ?? 3, baseDelayMs: 0, random: () => 0 }),
    renewal as never,
    progress,
    options.database as never,
    options.received,
    undefined,
    undefined,
    options.bounds,
    options.access as AccountPlanService,
  );

  return {
    runtime,
    registry,
    needsReconnect,
    renewals,
    renewalRequests,
    progress,
    stored,
    store: async (file) => {
      stored.push(file);
    },
    get connectionState() {
      return state.current;
    },
    set connectionState(value: string) {
      state.current = value;
    },
  };
}

let h: Harness;
beforeEach(() => {
  h = harness();
});

const read = () => h.runtime.read(scope, { connectionId: CONNECTION_ID, store: h.store });

/** The objects a completed read lands — what `files` used to carry, minus the bytes `store` took. */
const objectsOf = (outcome: SourceReadOutcome) => {
  const result = outcome.enumeration.result;
  if (result.outcome !== "completed") throw new Error(`the read failed: ${result.reason}`);
  return result.objects;
};

describe("verified quota subjects", () => {
  const lane = { quota: "bitbucket", capacity: 2, refillPerMinute: 10, costPerCall: 1, maxInFlight: 1, subject: "credentialOwner" as const };

  it("an active owner-subject read without an owner fails before spending or HTTP", async () => {
    const spent: string[] = [];
    h = harness({ budget: { spend: async (key) => { spent.push(budgetKeyOf(key)); }, pause: () => undefined } });
    h.registry.register(aTestPlugin({ budget: { "api.test": lane }, extractor: { enumerate: async function* (session) {
      await session.http().send({ method: "GET", url: "https://api.test/2.0/user" });
      yield anEntity("a");
    } } }));
    const outcome = await read();
    expect(outcome.enumeration.result).toMatchObject({ outcome: "failed", reason: expect.stringContaining("verified provider identity") });
    expect(spent).toEqual([]);
  });

  it("read and route throttles pause the same owner bucket used by different workspaces", async () => {
    const paused: string[] = [];
    h = harness({ credentialOwner: "principal-uuid", maxAttempts: 1, budget: {
      spend: async () => undefined,
      pause: (key) => { paused.push(budgetKeyOf(key)); },
    } });
    const plugin = aTestPlugin({ budget: { "api.test": lane }, errorClassifier: () => ({ kind: "throttled", reason: "provider throttle", retryAfterMs: 1000 }), extractor: { enumerate: async function* () {
      throw new HttpResponseError({ method: "GET", url: "https://api.test/2.0/repositories" }, toHttpResponse(429, {}, new Uint8Array()));
    } } });
    h.registry.register(plugin);
    await read();
    await h.runtime.pauseAfterThrottle(plugin as SourcePlugin, { kind: "identified", providerAccount: "another-workspace:principal", credentialOwner: "principal-uuid" }, 1000);
    expect(paused).toEqual(["bitbucket:principal-uuid", "bitbucket:principal-uuid"]);
  });
});

describe("instruction catalog acquisition", () => {
  it("carries a complete normalized catalog from an ordinary read", async () => {
    const catalog = { channels: [{ id: "C1", name: "general" }] };
    h.registry.register(aCensusPlugin({ extractor: {
      census: async (session, context) => {
        expect(context.instructionsCatalogMissing).toBe(true);
        session.observeInstructionCatalog(catalog);
        return (async function* () {})();
      },
    } }));
    expect((await read()).instructionCatalog).toEqual(catalog);
  });

  it("does not publish a catalog from a failed or aborted acquisition", async () => {
    h.registry.register(aCensusPlugin({ extractor: { census: async (session) => {
      session.observeInstructionCatalog({ channels: [] });
      throw new Error("listing failed");
    } } }));
    expect((await read()).instructionCatalog).toBeUndefined();

    h = harness();
    const controller = new AbortController();
    h.registry.register(aCensusPlugin({ extractor: { census: async (session) => {
      session.observeInstructionCatalog({ channels: [] });
      controller.abort();
      return (async function* () {})();
    } } }));
    const outcome = await h.runtime.read(scope, { connectionId: CONNECTION_ID, store: h.store, signal: controller.signal });
    expect(outcome.instructionCatalog).toBeUndefined();
  });

  it("publishes authoritative empty catalog independently of provider data coverage", async () => {
    h.registry.register(aCensusPlugin({ extractor: { census: async (session) => {
      session.markIncomplete("read no channels; preserve existing files");
      session.observeInstructionCatalog({ channels: [] });
      return (async function* () {})();
    } } }));
    const outcome = await read();
    expect(outcome.enumeration.result.coverage).toBe("incremental");
    expect(outcome.instructionCatalog).toEqual({ channels: [] });
  });

  it("does not replace the saved catalog when later discovery marks the pass incomplete", async () => {
    h.registry.register(aCensusPlugin({ extractor: { census: async (session) => {
      session.observeInstructionCatalog({ channels: [{ id: "C1" }] });
      session.markIncomplete("one channel could not be fully discovered");
      return (async function* () {})();
    } } }));
    expect((await read()).instructionCatalog).toBeUndefined();
  });

  it("does not carry an abandoned attempt's catalog into a successful retry", async () => {
    let attempts = 0;
    h.registry.register(aCensusPlugin({
      errorClassifier: () => ({ kind: "retry", reason: "temporary listing failure" }),
      extractor: { census: async (session) => {
        if (attempts++ === 0) {
          session.observeInstructionCatalog({ channels: [{ id: "obsolete" }] });
          throw new Error("retry");
        }
        return (async function* () {})();
      } },
    }));
    expect((await read()).instructionCatalog).toBeUndefined();
  });

  it("retains the saved catalog when the body-fetch budget truncates the pass", async () => {
    h = harness({ bounds: { bodyFetchBudgetBytes: 1 } });
    h.registry.register(aCensusPlugin({ extractor: {
      census: async (session) => {
        session.observeInstructionCatalog({ channels: [{ id: "C1" }] });
        return (async function* () {
          yield { sourceObjectId: "a", kind: "note", version: "v1" };
          yield { sourceObjectId: "b", kind: "note", version: "v1" };
          yield { sourceObjectId: "c", kind: "note", version: "v1" };
          yield { sourceObjectId: "d", kind: "note", version: "v1" };
          yield { sourceObjectId: "e", kind: "note", version: "v1" };
        })();
      },
      fetchObject: async (_session, _context, ref) => anEntity(ref.sourceObjectId),
    } }));
    const outcome = await read();
    expect(outcome.bodyFetchTruncated).toBe(true);
    expect(outcome.instructionCatalog).toBeUndefined();
  });
});

describe("a person-supplied origin", () => {
  const open = (origin?: string) => harness().runtime.openSession({
    connectionId: CONNECTION_ID,
    scope,
    budgetIdentity: { kind: "identified", providerAccount: CONNECTION_ID, credentialOwner: null },
    plugin: metabaseSource as SourcePlugin,
    access: { kind: "http", authorize: (request) => request, ...(origin === undefined ? {} : { origin }) },
    signal: new AbortController().signal,
  });

  it("opens a session only on the origin sealed with the key", () => {
    expect(() => open()).toThrow(/origin sealed with its key/);
    expect(open("https://analytics.example.com").origin).toBe("https://analytics.example.com");
  });
});

describe("the Runtime's private worker authority", () => {
  it("uses the extractor's declared mode even when registration wraps the plugin", async () => {
    let presented: string | undefined;
    const extractor = vendoredExtractor({ sourceType: "test-source", corpusSegment: "test-source", permalinkField: "url", bodyFields: {} },
      { backendDir: "" }, true, { runtimeSigned: true });
    Object.assign(extractor, { enumerate: async function* (session: Parameters<typeof vendoredAuthorityOf>[0]) {
      presented = await vendoredAuthorityOf(session)?.token();
      yield anEntity("a");
    } });
    const plugin = aTestPlugin({ extractor: extractor as never });
    h.registry.register({ ...plugin });
    await read();
    expect(presented).toMatch(/^moat8-generation:/);
    expect(presented).not.toBe("t");
  });
});

describe("bytes go to the Buffer as they are read", () => {
  it("stores each file of a walk before the Extractor is asked for the next Entity", async () => {
    // The bytes of a walk used to pile up in `files` for the whole pass —
    // unbounded for Jira and Notion. Now the only thing between two `next()` calls is one store.
    const events: string[] = [];
    h.registry.register(
      aTestPlugin({
        extractor: {
          enumerate: async function* () {
            for (const id of ["a", "b"]) {
              events.push(`yield ${id}`);
              yield anEntity(id);
            }
          },
        },
      }),
    );
    const store = async (file: ExportedFile): Promise<void> => {
      events.push(`store ${file.object.sourceObjectId}`);
    };

    const outcome = await h.runtime.read(scope, { connectionId: CONNECTION_ID, store });

    expect(events).toEqual(["yield a", "store a", "yield b", "store b"]);
    expect(outcome).not.toHaveProperty("files");
    const result = outcome.enumeration.result;
    if (result.outcome !== "completed") throw new Error(result.reason);
    expect(result.objects.map((object) => object.sourceObjectId)).toEqual(["a", "b"]);
  });

  it("stores each body a census fetched, version stamped", async () => {
    h.registry.register(
      aCensusPlugin({
        extractor: {
          census: async () =>
            (async function* () {
              yield { sourceObjectId: "a", kind: "note", version: "v1" };
              yield { sourceObjectId: "b", kind: "note", version: "v2" };
            })(),
          fetchObject: async (_session, _context, ref) => anEntity(ref.sourceObjectId),
        },
      }),
    );

    const outcome = await read();

    expect(outcome).not.toHaveProperty("files");
    expect(h.stored.map((file) => `${file.object.sourceObjectId}@${file.object.version}`).sort()).toEqual(["a@v1", "b@v2"]);
  });

  it("stores each object an addressed read fetched", async () => {
    h.registry.register(
      aTestPlugin({
        prepare: "byObject",
        extractor: {
          enumerate: async function* () {
            yield anEntity("a");
          },
          fetchObject: async (_session, _context, ref) => anEntity(ref.sourceObjectId),
        },
      }),
    );

    const outcome = await h.runtime.readObjects(
      scope,
      CONNECTION_ID,
      [
        { sourceObjectId: "x", kind: "note" },
        { sourceObjectId: "y", kind: "note" },
      ],
      h.store,
    );

    expect(outcome).not.toHaveProperty("files");
    expect(h.stored.map((file) => file.object.sourceObjectId)).toEqual(["x", "y"]);
  });

  it("stores each addressed object in its worker's turn, before a later ref's fetch resolves", async () => {
    // Storing only after every fetch settled held every ref's Entity at
    // once. `n0` is held until the other seven are stored; a batch would store nothing before it.
    let releaseSlow: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let slowResolved = false;
    const storedBeforeSlow: string[] = [];
    h.registry.register(
      aTestPlugin({
        prepare: "byObject",
        extractor: {
          enumerate: async function* () {
            yield anEntity("a");
          },
          fetchObject: async (_session, _context, ref) => {
            if (ref.sourceObjectId === "n0") {
              await slow;
              slowResolved = true;
            }
            return anEntity(ref.sourceObjectId);
          },
        },
      }),
    );
    const refs = Array.from({ length: 8 }, (_, index) => ({ sourceObjectId: `n${index}`, kind: "note" }));
    const fallback = setTimeout(releaseSlow, 200);
    const store = async (file: ExportedFile): Promise<void> => {
      if (!slowResolved) storedBeforeSlow.push(file.object.sourceObjectId);
      if (storedBeforeSlow.length === 7) releaseSlow();
    };

    const outcome = await h.runtime.readObjects(scope, CONNECTION_ID, refs, store).finally(() => clearTimeout(fallback));

    expect(storedBeforeSlow.sort()).toEqual(["n1", "n2", "n3", "n4", "n5", "n6", "n7"]);
    expect(objectsOf(outcome).map((object) => object.sourceObjectId)).toEqual(refs.map((ref) => ref.sourceObjectId));
  });

  it("has already stored what a walk exported when the walk then fails", async () => {
    // The bytes stay in the Buffer unreferenced and the sweep collects
    // them; the read still fails and still carries no objects to land.
    h.registry.register(
      aTestPlugin({
        extractor: {
          enumerate: async function* () {
            yield anEntity("a");
            throw new Error("the provider fell over");
          },
        },
      }),
    );

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("failed");
    expect(h.stored.map((file) => file.object.sourceObjectId)).toEqual(["a"]);
  });

  describe("a store that fails mid-read fails the read past the classifier and the ladder", () => {
    // Our MinIO failing is not the provider's to name: the plugin's
    // classifier would call it `retry` and the ladder would re-crawl, or `fatal` and the read would
    // stamp a Source failure. Neither is consulted; the read rejects and the job fails.
    const brokenBuffer = new Error("minio is down");
    const failingStore = async (): Promise<void> => {
      throw brokenBuffer;
    };

    it("on a walk", async () => {
      const errorClassifier = vi.fn((): SourceOutcome => ({ kind: "retry", reason: "503" }));
      let walks = 0;
      h.registry.register(
        aTestPlugin({
          errorClassifier,
          extractor: {
            enumerate: async function* () {
              walks += 1;
              yield anEntity("a");
            },
          },
        }),
      );
      errorClassifier.mockClear(); // the registry probes every classifier once at registration

      const reading = h.runtime.read(scope, { connectionId: CONNECTION_ID, store: failingStore });

      await expect(reading).rejects.toBeInstanceOf(BufferStoreFailed);
      await expect(reading).rejects.toMatchObject({ cause: brokenBuffer });
      expect(errorClassifier).not.toHaveBeenCalled();
      expect(walks).toBe(1);
    });

    it("on a census", async () => {
      const errorClassifier = vi.fn((): SourceOutcome => ({ kind: "fatal", reason: "no idea" }));
      h.registry.register(
        aCensusPlugin({
          errorClassifier,
          extractor: {
            census: async () =>
              (async function* () {
                yield { sourceObjectId: "a", kind: "note", version: "v1" };
                yield { sourceObjectId: "b", kind: "note", version: "v1" };
              })(),
            fetchObject: async (_session, _context, ref) => anEntity(ref.sourceObjectId),
          },
        }),
      );
      errorClassifier.mockClear();

      await expect(h.runtime.read(scope, { connectionId: CONNECTION_ID, store: failingStore })).rejects.toBeInstanceOf(
        BufferStoreFailed,
      );
      expect(errorClassifier).not.toHaveBeenCalled();
    });

    it("on an addressed read", async () => {
      const errorClassifier = vi.fn((): SourceOutcome => ({ kind: "retry", reason: "503" }));
      h.registry.register(
        aTestPlugin({
          prepare: "byObject",
          errorClassifier,
          extractor: {
            enumerate: async function* () {
              yield anEntity("a");
            },
            fetchObject: async (_session, _context, ref) => anEntity(ref.sourceObjectId),
          },
        }),
      );
      errorClassifier.mockClear();

      await expect(
        h.runtime.readObjects(scope, CONNECTION_ID, [{ sourceObjectId: "x", kind: "note" }], failingStore),
      ).rejects.toBeInstanceOf(BufferStoreFailed);
      expect(errorClassifier).not.toHaveBeenCalled();
    });
  });
});

describe("a read that completes", () => {
  it("returns a completed full enumeration — the unit reconciliation consumes", async () => {
    h.registry.register(aTestPlugin());

    const outcome = await read();

    expect(outcome.enumeration.connectionId).toBe(CONNECTION_ID);
    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(outcome.enumeration.result.coverage).toBe("full-connection");
    expect(objectsOf(outcome)).toHaveLength(1);
    expect(objectsOf(outcome)[0]?.path).toBe("test-source/Note a-a.md");
  });

  it("keeps the cursor the Extractor recorded, and only when the read finished", async () => {
    h.registry.register(
      aTestPlugin({
        enumeration: { kind: "incremental" },
        extractor: {
          enumerate: async function* (session) {
            yield anEntity("a");
            session.recordCursor("page-2");
          },
        },
      }),
    );

    expect((await read()).cursor).toBe("page-2");
  });

  it("refuses to carry a cursor over the 64 KiB bound, and treats the read as having recorded none", async () => {
    // The column is opaque and nothing downstream can notice a plugin
    // serialising the wrong thing into it, so the bound is the only thing that can. Discarded
    // rather than truncated: the runtime never parses this string, so a truncated one would be
    // handed back to the plugin as a *valid* position it would then read from.
    h.registry.register(
      aTestPlugin({
        enumeration: { kind: "incremental" },
        extractor: {
          enumerate: async function* (session) {
            yield anEntity("a");
            session.recordCursor("x".repeat(64 * 1024 + 1));
          },
        },
      }),
    );

    const outcome = await read();

    expect(outcome.cursor).toBeUndefined();
    // The read itself is untouched — a plugin bug costs a full crawl, not a person's refresh.
    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(outcome.enumeration.result.coverage).toBe("full-connection");
  });

  it("calls an incremental read incremental, so reconciliation may not delete from it", async () => {
    // A cursor cannot distinguish "not returned because unchanged" from "not
    // returned because deleted".
    h.registry.register(aTestPlugin({ enumeration: { kind: "incremental" } }));

    const outcome = await h.runtime.read(scope, { connectionId: CONNECTION_ID, cursor: "page-1", store: h.store });

    expect(outcome.enumeration.result.coverage).toBe("incremental");
  });

  it("never lets a pushOnly Source claim the whole Connection", async () => {
    // What a webhook did not push is unknown, so reconciliation may never run by enumeration here.
    h.registry.register(aTestPlugin({ ...A_PUSH_SOURCE }));

    expect((await read()).enumeration.result.coverage).toBe("incremental");
  });

  it.each([
    [true, "incremental"],
    [false, "full-connection"],
  ] as const)("gives a complete full read of a plugin with experimental: %s %s coverage", async (experimental, coverage) => {
    // A Source nobody verified against live data may read short
    // without knowing it, and a short read must never remove a file — so an experimental plugin
    // never earns the deletion permit. The same read of a verified plugin still does.
    h.registry.register(aTestPlugin({ experimental }));

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(outcome.enumeration.result.coverage).toBe(coverage);
  });

  it.each([
    [true, "census: undefined"],
    [false, "all the entries"],
  ] as const)("⚠ a complete census read of a plugin with experimental: %s hands reconciliation %s", async (experimental, handed) => {
    // A census's presence is the second way into the deletion permit (`ReconciliationService.#refusal`),
    // so an experimental plugin's census must never leave the runtime.
    h.registry.register(
      aCensusPlugin({
        experimental,
        extractor: {
          census: async () =>
            (async function* () {
              yield { sourceObjectId: "a", kind: "note", version: "v1" };
              yield { sourceObjectId: "b", kind: "note", version: "v1" };
            })(),
        },
      }),
    );

    const result = (await read()).enumeration.result;

    if (result.outcome !== "completed") throw new Error("the read did not complete");
    if (handed === "census: undefined") {
      expect(result.census).toBeUndefined();
      expect(result.boundedCensus).toBeUndefined();
    } else expect(result.census?.map((entry) => entry.sourceObjectId)).toEqual(["a", "b"]);
  });

  it("an experimental census read still diffs, fetches what changed and stores its quiescence cursor", async () => {
    h = harness({ database: { db: {} } });
    const versions = vi
      .spyOn(ManifestFilesRepository.prototype, "versionsByIdentity")
      .mockResolvedValue([{ sourceType: "test-source", sourceObjectId: "a", kind: "note", version: "v1" }]);
    h.registry.register(
      aCensusPlugin({
        experimental: true,
        extractor: {
          census: async (session) => {
            session.recordCursor("quiet-1");
            return (async function* () {
              yield { sourceObjectId: "a", kind: "note", version: "v1" };
              yield { sourceObjectId: "b", kind: "note", version: "v1" };
            })();
          },
          fetchObject: async (_session, _context, ref) => anEntity(ref.sourceObjectId),
        },
      }),
    );

    const outcome = await read();
    versions.mockRestore();

    expect(h.stored.map((file) => file.object.sourceObjectId)).toEqual(["b"]);
    expect(outcome.cursor).toBe("quiet-1");
  });

  it("ignores a cursor for an alwaysFull Source", async () => {
    h.registry.register(aTestPlugin());

    const outcome = await h.runtime.read(scope, { connectionId: CONNECTION_ID, cursor: "stale", store: h.store });

    expect(outcome.enumeration.result.coverage).toBe("full-connection");
  });
});

describe("the Connection's name, which the Extractor cannot ask the provider for", () => {
  /**
   * **One construction site, three paths, and this is what holds it to three**.
   *
   * tl;dv's Vault path is `tldv/<the Connection's name>__<12 hex of the fingerprint>/…`, and tl;dv
   * has no call that says who the caller is — Slack reads its workspace name from `auth.test` and
   * tl;dv has no counterpart. So the name is a fact **only the Connection row holds**, exactly as
   * the mailbox address is for Gmail, and an Extractor with no way to reach it would have to invent
   * a segment.
   *
   * A field added to `ExtractorContext` that reaches two of the three paths and misses the third is
   * a Source that renders one folder layout on a pulse and a different one on a Buffer miss, so each
   * path is asserted separately rather than through whichever one is convenient.
   */
  let names: (string | null)[];
  beforeEach(() => {
    names = [];
  });

  it("reaches a walking Extractor on the pulse path", async () => {
    h.registry.register(
      aTestPlugin({
        extractor: {
          enumerate: async function* (_session, context) {
            names.push(context.pathName);
            yield anEntity("a");
          },
        },
      }),
    );

    await read();

    expect(names).toEqual([CONNECTION_NAME]);
  });

  it("reaches a census Extractor on the pulse path — the listing pass and the body pass alike", async () => {
    h.registry.register(
      aCensusPlugin({
        extractor: {
          census: async (_session, context) => {
            names.push(context.pathName);
            return (async function* () {
              yield { sourceObjectId: "a", kind: "note", version: "v1" };
            })();
          },
          fetchObject: async (_session, context, ref) => {
            names.push(context.pathName);
            return anEntity(ref.sourceObjectId);
          },
        },
      }),
    );

    await read();

    expect(names).toEqual([CONNECTION_NAME, CONNECTION_NAME]);
  });

  it("reaches an addressed Extractor on the Prepare path", async () => {
    h.registry.register(
      aTestPlugin({
        prepare: "byObject",
        extractor: {
          enumerate: async function* () {
            yield anEntity("a");
          },
          fetchObject: async (_session, context, ref) => {
            names.push(context.pathName);
            return anEntity(ref.sourceObjectId);
          },
        },
      }),
    );

    await h.runtime.readObjects(scope, CONNECTION_ID, [{ sourceObjectId: "x", kind: "note" }], h.store);

    expect(names).toEqual([CONNECTION_NAME]);
  });
});

describe("the credential's fingerprint, which one session alone is told", () => {
  /**
   * ⚠⚠ **The door `openSession` is, and the field it used to drop**.
   *
   * `openSession` rebuilds its input field by field so that nothing can smuggle a received-content
   * adapter through it — and `accountFingerprint`, declared on the input and set by
   * `provider-account-probe.ts`, was left out of the rebuild. The cost was invisible until a Source
   * needed it: tl;dv's account **is** the sha-256 of the key, so its `providerAccount` slot fails
   * closed rather than store an empty identity, and every paste of a tl;dv key answered
   * `request_failed` with nothing stored. Asserted here, cheaply, rather than only through
   * `integration/tldv.test.ts`, which is where it was caught.
   */
  const sessionFor = (accountFingerprint?: string) =>
    h.runtime.openSession({
      connectionId: CONNECTION_ID,
      scope,
      budgetIdentity: { kind: "identified", providerAccount: PROVIDER_ACCOUNT, credentialOwner: null },
      // The registry narrows a plugin on the way in; `openSession` takes the union, which is
      // invariant in the raw type — the same cast every file registering a built plugin makes.
      plugin: aTestPlugin({}) as SourcePlugin,
      access: { kind: "http", authorize: (request) => request },
      ...(accountFingerprint === undefined ? {} : { accountFingerprint }),
      signal: new AbortController().signal,
    });

  it("carries it onto the session the account probe opens", () => {
    expect(sessionFor("a".repeat(64)).accountFingerprint).toBe("a".repeat(64));
  });

  it("⚠ never reaches an Extractor being read — the one session that has it is not a read's", async () => {
    let seen: string | undefined | "not asked" = "not asked";
    h.registry.register(
      aTestPlugin({
        extractor: {
          enumerate: async function* (session) {
            seen = session.accountFingerprint;
            yield anEntity("a");
          },
        },
      }),
    );

    await read();

    expect(seen).toBeUndefined();
  });
});

describe("cursorInvalid — the reaction this vocabulary exists for", () => {
  it("discards the cursor and re-invokes the Extractor in full mode", async () => {
    // Exactly what the vendor's Gmail connector never did: the 404 an expired
    // `startHistoryId` returns means "resync in full", and here the *runtime* does it, so an
    // Extractor author cannot forget.
    const modes: string[] = [];
    h.registry.register(
      aTestPlugin({
        enumeration: { kind: "incremental" },
        errorClassifier: () => ({ kind: "cursorInvalid", reason: "startHistoryId expired" }),
        extractor: {
          enumerate: async function* (session) {
            modes.push(session.mode);
            if (session.mode === "incremental") throw new Error("404 on history.list");
            yield anEntity("a");
          },
        },
      }),
    );

    const outcome = await h.runtime.read(scope, { connectionId: CONNECTION_ID, cursor: "history-1", store: h.store });

    expect(modes).toEqual(["incremental", "full"]);
    expect(outcome.enumeration.result.outcome).toBe("completed");
    // And the re-invocation upgrades the coverage, so this read *may* reconcile — which is the
    // whole point of resyncing rather than failing.
    expect(outcome.enumeration.result.coverage).toBe("full-connection");
  });

  it("does it once — a full read answering cursorInvalid has nothing left to discard", async () => {
    let invocations = 0;
    h.registry.register(
      aTestPlugin({
        errorClassifier: () => ({ kind: "cursorInvalid", reason: "still invalid" }),
        extractor: {
          // eslint-disable-next-line require-yield
          enumerate: async function* () {
            invocations += 1;
            throw new Error("410");
          },
        },
      }),
    );

    const outcome = await read();

    expect(invocations).toBe(1);
    expect(outcome.enumeration.result.outcome).toBe("failed");
  });
});

describe("retry and throttling", () => {
  it("retries a retryable failure and completes on a later attempt", async () => {
    let attempts = 0;
    h.registry.register(
      aTestPlugin({
        errorClassifier: () => ({ kind: "retry", reason: "503" }),
        extractor: {
          enumerate: async function* () {
            attempts += 1;
            if (attempts < 3) throw new Error("503");
            yield anEntity("a");
          },
        },
      }),
    );

    const outcome = await read();

    expect(attempts).toBe(3);
    expect(outcome.enumeration.result.outcome).toBe("completed");
  });

  it("gives up at the policy's limit and fails the read rather than looping", async () => {
    h.registry.register(
      aTestPlugin({
        errorClassifier: () => ({ kind: "retry", reason: "503 forever" }),
        extractor: {
          // eslint-disable-next-line require-yield
          enumerate: async function* () {
            throw new Error("503");
          },
        },
      }),
    );

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("failed");
    expect(outcome.enumeration.result).toMatchObject({ reason: "503 forever", partialObjects: [] });
  });

  it("pauses the provider bucket on a throttle", async () => {
    let attempts = 0;
    h.registry.register(
      aTestPlugin({
        errorClassifier: () => ({ kind: "throttled", reason: "rateLimitExceeded", retryAfterMs: 1_000 }),
        extractor: {
          enumerate: async function* () {
            attempts += 1;
            if (attempts === 1) throw new Error("429");
            yield anEntity("a");
          },
        },
      }),
    );

    const outcome = await read();

    expect(attempts).toBe(2);
    expect(outcome.enumeration.result.outcome).toBe("completed");
  });

  /**
   * **The ladder bounds consecutive failure, not the length of a read**.
   *
   * The defect these two pin: `attempt` was never reset, so five throttles failed a read however
   * much work separated them — and since every retry re-invokes `enumerate` from zero, a Gmail full
   * read of ~5.6 hours survived at most four throttles and each one cost everything it had. The
   * fix's own tooth is the second test: progress means *further than before*, because an attempt
   * that dies at the same object still re-exports everything ahead of it, and a ladder that reset on
   * that would never end.
   */
  describe("progress and the retry ladder", () => {
    it("restarts the ladder for an attempt that reached further, so a long read survives more throttles than the policy has rungs", async () => {
      let attempts = 0;
      h.registry.register(
        aTestPlugin({
          errorClassifier: () => ({ kind: "throttled", reason: "quota exceeded, no reason field", retryAfterMs: 0 }),
          extractor: {
            enumerate: async function* () {
              attempts += 1;
              // A retry restarts the enumeration at the first object, so an attempt is described by
              // how far it got — one object further each time, which is a read making progress
              // through a provider that keeps throttling it.
              for (let i = 0; i < attempts; i += 1) yield anEntity(`a${i}`);
              if (attempts < 5) throw new Error("403 Quota exceeded for quota metric");
            },
          },
        }),
      );

      const outcome = await read();

      // The policy has three rungs, and the read took five attempts: before the reset, the third
      // failure ended it and threw away four objects' worth of work.
      expect(attempts).toBe(5);
      expect(outcome.enumeration.result.outcome).toBe("completed");
      expect(objectsOf(outcome)).toHaveLength(5);
    });

    it("does not restart it for an attempt that only re-exported what the one before it had", async () => {
      // ⚠ The termination guarantee. Under a literal "exported at least one object since the last
      // failure" this read never ends: every attempt exports `a` again, resets the ladder, and waits
      // out another bucket pause, forever, inside one job.
      let attempts = 0;
      h.registry.register(
        aTestPlugin({
          errorClassifier: () => ({ kind: "throttled", reason: "quota exceeded", retryAfterMs: 0 }),
          extractor: {
            enumerate: async function* () {
              attempts += 1;
              yield anEntity("a");
              throw new Error("403 Quota exceeded for quota metric");
            },
          },
        }),
      );

      const outcome = await read();

      expect(attempts).toBe(3);
      expect(outcome.enumeration.result.outcome).toBe("failed");
    });
  });

  /**
   * **Which bucket, now that a Source has one per API**. A Sheets throttle must not
   * stop a Drive crawl — that isolation is the whole reason the bucket stopped being per-provider —
   * and the outcome vocabulary carries no host, so the host comes from the error the provider threw.
   */
  describe("which bucket a throttle pauses", () => {
    const twoApis = {
      authKind: {
        kind: "apiKey",
        header: "authorization",
        scheme: "Bearer",
        apiHosts: ["api.test", "sheets.test"],
      } satisfies AuthKind,
      // The refills are four times the capacities because `SourceRegistry` refuses a bucket that
      // holds a whole minute's allowance; nothing here spends, so only the ratio matters.
      budget: {
        "api.test": { quota: "test-drive", capacity: 1_000, refillPerMinute: 4_000, costPerCall: 200 },
        "sheets.test": { quota: "test-sheets", capacity: 60, refillPerMinute: 240, costPerCall: 1 },
      },
      errorClassifier: () => ({ kind: "throttled" as const, reason: "rateLimitExceeded" }),
    };

    function recording(): { readonly budget: RequestBudget; readonly paused: string[] } {
      const paused: string[] = [];
      return {
        paused,
        budget: {
          spend: async () => undefined,
          pause: (key) => {
            paused.push(budgetKeyOf(key));
          },
        },
      };
    }

    it("pauses only the quota of the host that actually said no", async () => {
      const { budget, paused } = recording();
      const throttled = harness({ budget });
      throttled.registry.register(
        aTestPlugin({
          ...twoApis,
          extractor: {
            // eslint-disable-next-line require-yield
            enumerate: async function* () {
              throw new HttpResponseError(
                { method: "GET", url: "https://sheets.test/v4/spreadsheets/1" },
                toHttpResponse(429, {}, new Uint8Array()),
              );
            },
          },
        }),
      );

      await throttled.runtime.read(scope, { connectionId: CONNECTION_ID, store: throttled.store });

      // ⚠ The account, not the Vault  — a pause keyed by anything the spend does
      // not key by is a throttle reaction landing in a bucket nothing reads.
      expect([...new Set(paused)]).toEqual([`test-sheets:${PROVIDER_ACCOUNT}`]);
    });

    it("pauses every one of them when the error names no host, which is the conservative direction", async () => {
      // Over-pausing costs latency on a read that is already failing; under-pausing spends into a
      // limit the provider has already refused.
      const { budget, paused } = recording();
      const throttled = harness({ budget });
      throttled.registry.register(
        aTestPlugin({
          ...twoApis,
          extractor: {
            // eslint-disable-next-line require-yield
            enumerate: async function* () {
              throw new Error("the socket went away");
            },
          },
        }),
      );

      await throttled.runtime.read(scope, { connectionId: CONNECTION_ID, store: throttled.store });

      expect([...new Set(paused)].sort()).toEqual([
        `test-drive:${PROVIDER_ACCOUNT}`,
        `test-sheets:${PROVIDER_ACCOUNT}`,
      ]);
    });

    it("pauses the *lane* that said no, by the same rule the spend uses", async () => {
      // ⚠  Once a host is metered per method, a bare-host lookup here would find
      // the catch-all — so a `conversations.replies` throttle would pause a bucket nothing spends
      // from while the replies bucket carried on spending into a limit the provider had already
      // refused. The pause and the spend must name the same bucket or neither is a bucket.
      const { budget, paused } = recording();
      const throttled = harness({ budget });
      throttled.registry.register(
        aTestPlugin({
          ...twoApis,
          budget: {
            "api.test": { quota: "test-web", capacity: 5, refillPerMinute: 20, costPerCall: 1 },
            "api.test/v1/conversations.replies": {
              quota: "test-replies",
              capacity: 10,
              refillPerMinute: 50,
              costPerCall: 1,
            },
            "sheets.test": { quota: "test-sheets", capacity: 60, refillPerMinute: 240, costPerCall: 1 },
          },
          extractor: {
            // eslint-disable-next-line require-yield
            enumerate: async function* () {
              throw new HttpResponseError(
                { method: "GET", url: "https://api.test/v1/conversations.replies?channel=C1" },
                toHttpResponse(429, {}, new Uint8Array()),
              );
            },
          },
        }),
      );

      await throttled.runtime.read(scope, { connectionId: CONNECTION_ID, store: throttled.store });

      expect([...new Set(paused)]).toEqual([`test-replies:${PROVIDER_ACCOUNT}`]);
    });
  });
});

describe("credentialStale, and who may write needs_reconnect", () => {
  it("moves the Connection immediately when the AuthKind cannot be renewed", async () => {
    // "Renewal is impossible" is a valid declaration: a revoked API key moves the
    // Connection instead of being retried forever.
    h.registry.register(
      aTestPlugin({
        errorClassifier: () => ({ kind: "credentialStale", reason: "401 invalid key" }),
        extractor: {
          enumerate: async function* () {
            throw new Error("401");
          },
        },
      }),
    );
    expect(h.registry.require("test-source").authKind.kind).toBe("apiKey");

    const outcome = await h.runtime.read(scope, { connectionId: CONNECTION_ID, store: h.store });

    expect(h.renewals).toEqual([]);
    expect(h.needsReconnect).toEqual([{ reason: "401 invalid key" }]);
    expect(outcome.connectionBroken).toBe(true);
    expect(outcome.enumeration.result.outcome).toBe("failed");
  });

  it("asks the renewal on every stale answer, and a fresh token refused ends the read, not the Connection", async () => {
    // The runtime does not count stale answers: the second
    // one is handed to the renewal too, and it is the renewal — under its lock — that says the
    // refused token has not expired, so renewing again would not help.
    const fresh = sourceCredentialForTest({ connectionId: CONNECTION_ID, secret: JSON.stringify({ accessToken: "new" }) });
    const withRenewal = harness({ renew: mintingRenewal(fresh) });
    let attempts = 0;
    withRenewal.registry.register(
      aTestPlugin({
        authKind: RENEWABLE,
        errorClassifier: () => ({ kind: "credentialStale", reason: "401" }),
        extractor: {
          enumerate: async function* () {
            attempts += 1;
            throw new Error("401");
          },
        },
      }),
    );

    const outcome = await withRenewal.runtime.read(scope, { connectionId: CONNECTION_ID, store: withRenewal.store });

    expect(withRenewal.renewals).toHaveLength(2);
    expect(withRenewal.renewalRequests[1]?.current).toBe(fresh);
    expect(attempts).toBe(2);
    expect(withRenewal.needsReconnect).toEqual([]);
    expect(outcome.connectionBroken).toBe(false);
    expect(outcome.enumeration.result.outcome).toBe("failed");
  });

  it("keeps reading on a token another renewal stored, however many times it was refused before", async () => {
    // Read A renewed, process B renewed after it, and A's next call got a 401 on A's own token. The
    // renewal hands back B's token without a POST, and A continues on it.
    const mine = sourceCredentialForTest({ connectionId: CONNECTION_ID, secret: JSON.stringify({ accessToken: "a1" }) });
    const theirs = sourceCredentialForTest({ connectionId: CONNECTION_ID, secret: JSON.stringify({ accessToken: "b2" }) });
    const answers: RenewedCredential[] = [{ credential: mine }, { credential: theirs }];
    const withRenewal = harness({ renew: async () => answers.shift() ?? { credential: theirs } });
    let attempts = 0;
    withRenewal.registry.register(
      aTestPlugin({
        authKind: RENEWABLE,
        errorClassifier: () => ({ kind: "credentialStale", reason: "401" }),
        extractor: {
          enumerate: async function* () {
            attempts += 1;
            if (attempts < 3) throw new Error("401");
            yield anEntity("a");
          },
        },
      }),
    );

    const outcome = await withRenewal.runtime.read(scope, { connectionId: CONNECTION_ID, store: withRenewal.store });

    expect(withRenewal.renewalRequests.map((request) => request.current)).toEqual([expect.anything(), mine]);
    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(outcome.connectionBroken).toBe(false);
    expect(withRenewal.needsReconnect).toEqual([]);
  });

  it("bounds a read that keeps renewing by the ladder, and leaves the Connection active", async () => {
    // Every renewal takes a rung, minted or not  — otherwise
    // a token that expires on every call, or two processes trading renewals, could hold a read in
    // this loop for ever.
    const theirs = sourceCredentialForTest({ connectionId: CONNECTION_ID, secret: JSON.stringify({ accessToken: "b" }) });
    const withRenewal = harness({ renew: async () => ({ credential: theirs }), maxAttempts: 3 });
    withRenewal.registry.register(
      aTestPlugin({
        authKind: RENEWABLE,
        errorClassifier: () => ({ kind: "credentialStale", reason: "401" }),
        extractor: {
          // eslint-disable-next-line require-yield
          enumerate: async function* () {
            throw new Error("401");
          },
        },
      }),
    );

    const outcome = await withRenewal.runtime.read(scope, { connectionId: CONNECTION_ID, store: withRenewal.store });

    expect(withRenewal.renewals).toHaveLength(3);
    expect(outcome.enumeration.result.outcome).toBe("failed");
    expect(outcome.connectionBroken).toBe(false);
    expect(withRenewal.needsReconnect).toEqual([]);
  });

  it("fails the read and leaves the Connection active when the renewal is unavailable", async () => {
    // A 429 from the token endpoint, our own client refused, a lock wait that ran out, an outage:
    // none is the person's to fix.
    const withRenewal = harness({
      renew: async () => {
        throw new CredentialRenewalUnavailable(CONNECTION_ID, "the token endpoint answered 429");
      },
    });
    withRenewal.registry.register(
      aTestPlugin({
        authKind: RENEWABLE,
        errorClassifier: () => ({ kind: "credentialStale", reason: "401" }),
        extractor: {
          // eslint-disable-next-line require-yield
          enumerate: async function* () {
            throw new Error("401");
          },
        },
      }),
    );

    const outcome = await withRenewal.runtime.read(scope, { connectionId: CONNECTION_ID, store: withRenewal.store });

    expect(outcome.enumeration.result.outcome).toBe("failed");
    expect(outcome.enumeration.result.outcome === "failed" && outcome.enumeration.result.kind).toBe("renewal");
    expect(outcome.connectionBroken).toBe(false);
    expect(withRenewal.needsReconnect).toEqual([]);
  });

  it("fails the read and leaves the Connection active when the renewal fails on our side", async () => {
    // A missing OAuth client, the database, key custody:
    // none is the person's grant refused, so none breaks the Connection.
    const errors = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const withRenewal = harness({
      renew: async () => {
        throw new Error("the database went away");
      },
    });
    withRenewal.registry.register(
      aTestPlugin({
        authKind: RENEWABLE,
        errorClassifier: () => ({ kind: "credentialStale", reason: "401" }),
        extractor: {
          // eslint-disable-next-line require-yield
          enumerate: async function* () {
            throw new Error("401");
          },
        },
      }),
    );

    const outcome = await withRenewal.runtime.read(scope, { connectionId: CONNECTION_ID, store: withRenewal.store });

    expect(outcome.enumeration.result.outcome).toBe("failed");
    expect(outcome.connectionBroken).toBe(false);
    expect(withRenewal.needsReconnect).toEqual([]);
    expect(errors.mock.calls.some((call) => String(call[0]).includes("the database went away"))).toBe(true);
    errors.mockRestore();
  });

  it("breaks the Connection when a vendored Source's own renewal was refused, and renews nothing more", async () => {
    // The worker can only say `credentialStale`; the ladder must not
    // renew again from a grant the provider has just refused.
    const withRenewal = harness({
      renew: async () => {
        throw new CredentialProbeRefused(CONNECTION_ID, "401");
      },
    });
    withRenewal.registry.register(
      aTestPlugin({
        authKind: RENEWABLE,
        errorClassifier: () => ({ kind: "credentialStale", reason: "401" }),
        extractor: {
          // eslint-disable-next-line require-yield
          enumerate: async function* (session) {
            await vendoredAuthorityOf(session)
              ?.renew()
              .catch(() => undefined);
            throw new Error("401");
          },
        },
      }),
    );

    const outcome = await withRenewal.runtime.read(scope, { connectionId: CONNECTION_ID, store: withRenewal.store });

    expect(withRenewal.renewals).toHaveLength(1);
    expect(outcome.connectionBroken).toBe(true);
    expect(withRenewal.needsReconnect).toHaveLength(1);
    expect(withRenewal.needsReconnect[0]?.reason).toMatch(/probed/);
  });

  it("reads a renewal that is not built as needs_reconnect, not as a crash", async () => {
    // ⚠ The stub's behaviour, asserted as *correct* rather than tolerated: with no OAuth callback,
    // a dead token is a Connection that needs the user in a browser.
    h.registry.register(
      aTestPlugin({
        authKind: {
          kind: "oauth2-refresh",
          authorizationEndpoint: "https://auth.test/a",
          tokenEndpoint: "https://auth.test/t",
          scopes: [],
          oauthClient: { from: "config", key: "example" },
          apiHosts: ["api.test"],
        },
        errorClassifier: () => ({ kind: "credentialStale", reason: "401" }),
        extractor: {
          // eslint-disable-next-line require-yield
          enumerate: async function* () {
            throw new Error("401");
          },
        },
      }),
    );

    const outcome = await read();

    expect(h.renewals).toHaveLength(1);
    expect(outcome.connectionBroken).toBe(true);
    expect(h.needsReconnect[0]?.reason).toMatch(/renewing a oauth2-refresh credential is not built/);
  });

  it("moves the Connection on needsReconnect and aborts the read", async () => {
    h.registry.register(
      aTestPlugin({
        errorClassifier: () => ({ kind: "needsReconnect", reason: "invalid_grant" }),
        extractor: {
          enumerate: async function* () {
            throw new Error("the provider revoked this grant");
          },
        },
      }),
    );

    const outcome = await read();

    expect(h.needsReconnect).toEqual([{ reason: "invalid_grant" }]);
    expect(outcome.enumeration.result.outcome).toBe("failed");
  });
});

describe("the skipping outcomes", () => {
  it("skips an item and lets the enumeration continue", async () => {
    // The runtime asks the iterator for the *next* value after a skipping outcome. A generator ends
    // gracefully; an iterator that can continue does. The runtime offers continuation, the Extractor
    // decides whether it has any.
    let served = 0;
    const iterator = {
      async next(): Promise<IteratorResult<ReturnType<typeof anEntity>>> {
        served += 1;
        if (served === 1) throw new Error("404 on one item");
        if (served === 2) return { done: false, value: anEntity("b") };
        return { done: true, value: undefined as never };
      },
    };
    h.registry.register(
      aTestPlugin({
        errorClassifier: () => ({ kind: "itemGone", reason: "404" }),
        extractor: { enumerate: () => ({ [Symbol.asyncIterator]: () => iterator }) as never },
      }),
    );

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(objectsOf(outcome).map((object) => object.sourceObjectId)).toEqual(["b"]);
    expect(outcome.skipped.map((item) => item.outcome.kind)).toEqual(["itemGone"]);
  });

  it("keeps full coverage when the skip was itemGone and the iterator carried on", async () => {
    // A deletion is what the Manifest wants: the object is gone, and feeding that into the Manifest
    // is exactly what the outcome is for. ⚠ But the permit is only honest because this iterator
    // **answered again** after it threw — see the block below for what happens when it cannot.
    const iterator = {
      calls: 0,
      async next(): Promise<IteratorResult<ReturnType<typeof anEntity>>> {
        this.calls += 1;
        if (this.calls === 1) throw new Error("404");
        if (this.calls === 2) return { done: false, value: anEntity("b") };
        return { done: true, value: undefined as never };
      },
    };
    h.registry.register(
      aTestPlugin({
        errorClassifier: () => ({ kind: "itemGone", reason: "404" }),
        extractor: { enumerate: () => ({ [Symbol.asyncIterator]: () => iterator }) as never },
      }),
    );

    const outcome = await read();

    expect(outcome.enumeration.result.coverage).toBe("full-connection");
    expect(outcome.skipped.map((item) => item.outcome.kind)).toEqual(["itemGone"]);
  });

  it("downgrades coverage when the skip was forbidden — the object exists and we could not see it", async () => {
    // Treating an unreadable object's absence as a deletion would remove a file from the user's
    // disk because a permission changed. So the read stays honest and reconciliation may not delete.
    const iterator = {
      calls: 0,
      async next(): Promise<IteratorResult<ReturnType<typeof anEntity>>> {
        this.calls += 1;
        if (this.calls === 1) throw new Error("403");
        return { done: true, value: undefined as never };
      },
    };
    h.registry.register(
      aTestPlugin({
        errorClassifier: () => ({ kind: "forbidden", reason: "403" }),
        extractor: { enumerate: () => ({ [Symbol.asyncIterator]: () => iterator }) as never },
      }),
    );

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(outcome.enumeration.result.coverage).toBe("incremental");
  });

  it("⚠ downgrades coverage for an unretrievable the plugin threw instead of listing", async () => {
    // The ninth outcome's *point* is that it
    // does not cost a read its deletion permit — but it earns that by the Extractor **listing** the
    // object without a body, in which case it is an object and never a skip. One that arrives as a
    // throw has told the runtime an object is undeliverable without saying which, and an object the
    // read cannot name is one it cannot keep: `deleteAbsentFromConnection` would take it for a
    // deletion, which is the vendor defect the outcome exists to refuse.
    const iterator = {
      calls: 0,
      async next(): Promise<IteratorResult<ReturnType<typeof anEntity>>> {
        this.calls += 1;
        if (this.calls === 1) throw new Error("403 exportSizeLimitExceeded");
        if (this.calls === 2) return { done: false, value: anEntity("b") };
        return { done: true, value: undefined as never };
      },
    };
    h.registry.register(
      aTestPlugin({
        errorClassifier: () => ({ kind: "unretrievable", reason: "too large to be exported", code: "too_large" }),
        extractor: { enumerate: () => ({ [Symbol.asyncIterator]: () => iterator }) as never },
      }),
    );

    const outcome = await read();

    // It is still a *skip*, so the read carries on and the rest of the corpus arrives …
    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(objectsOf(outcome).map((object) => object.sourceObjectId)).toEqual(["b"]);
    expect(outcome.skipped.map((item) => item.outcome.kind)).toEqual(["unretrievable"]);
    // … and it costs the permit, exactly as `forbidden` would.
    expect(outcome.enumeration.result.coverage).toBe("incremental");
  });

  it("⚠ keeps full coverage when the Extractor listed the unretrievable object instead", async () => {
    // The other half, and the one that closes tickets 06 and 11: an Extractor that answers the
    // classification by **yielding the object without a body** produces a read that covers the whole
    // Connection. Nothing was skipped, so nothing is missing, so deletion goes on working for every
    // other file — which is precisely what one permanently oversized Doc used to suspend forever.
    h.registry.register(
      aTestPlugin({
        normalizer: (entity) => [
          {
            segments: ["test-source", `${entity.title}-${stableIdToken(entity.stableId)}.md`],
            unretrievable: { code: "too_large", detail: "Drive answered 403 exportSizeLimitExceeded" },
            kind: entity.kind,
          },
        ],
      }),
    );

    const outcome = await read();

    expect(outcome.enumeration.result.coverage).toBe("full-connection");
    expect(outcome.skipped).toEqual([]);
    // The object is in the enumeration — path and kind and identity, and no content hash. It is
    // therefore something reconciliation upserts and never something it deletes around.
    const object = objectsOf(outcome)[0];
    expect(object?.path).toBe("test-source/Note a-a.md");
    expect(object?.contentHash).toBeUndefined();
    expect(object?.sizeBytes).toBeUndefined();
    expect(object?.unretrievable).toEqual({ code: "too_large", detail: "Drive answered 403 exportSizeLimitExceeded" });
    // And nothing is offered to the Delivery Buffer, because there is nothing.
    expect(h.stored[0]?.content).toBeUndefined();
  });
});

/**
 * ⚠⚠ **The defect this class's safety net exists for, and the most expensive one found in the Drive
 * sweep** [`source-runtime.ts`, `EnumerationEnding`].
 *
 * A generator that throws is **finished**. The runtime offers continuation after a skipping
 * outcome; a generator cannot take it, so its next `next()` answers `{done: true}` — which reads
 * exactly like the end of the corpus. A full read then reported `completed` with `full-connection`
 * coverage over a *prefix*, `ReconciliationService` treated the prefix as the complete corpus, and
 * `deleteAbsentFromConnection` removed the rest: a 5 000-file Drive whose hundredth file 404s
 * between the page that listed it and the export that fetched it lost ~4 900 Manifest rows off
 * every Device, with `last_full_read_at` stamped and the row looking healthy.
 *
 * The first test below fails without the fix. The second is what stops the fix being the cheap
 * version of itself — *"any `itemGone` downgrades"* would pass the first and break the runtime's
 * continuation contract, so the two are only both green for a runtime that distinguishes an
 * iterator that carried on from one that died.
 */
describe("an enumeration that stopped before it ended on its own terms", () => {
  it("⚠ never claims full-connection coverage after a generator threw, whatever the outcome was", async () => {
    // `itemGone`, which does **not** downgrade coverage on its own — so the coverage below can only
    // be `incremental` because the read noticed the iterator never answered again.
    h.registry.register(
      aTestPlugin({
        errorClassifier: () => ({ kind: "itemGone", reason: "404 on the hundredth file" }),
        extractor: {
          enumerate: async function* () {
            yield anEntity("a");
            yield anEntity("b");
            throw new Error("404");
          },
        },
      }),
    );

    const outcome = await read();

    // Still a completed read — the objects it did see are real and their bytes belong in the
    // Buffer. What it must never carry out is the *deletion* permit.
    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(outcome.enumeration.result.coverage).toBe("incremental");
    expect(objectsOf(outcome).map((object) => object.sourceObjectId)).toEqual(["a", "b"]);
    expect(outcome.skipped.map((item) => item.outcome.kind)).toEqual(["itemGone"]);
  });

  it("still lets an iterator that proved it survived claim the whole Connection", async () => {
    // The falsification of the test above: the *same* outcome, the same skip, and a `full-connection`
    // answer — because this iterator yielded again after throwing and its `{done: true}` is
    // therefore a real end. A runtime that simply downgraded on every skip would fail here.
    const iterator = {
      calls: 0,
      async next(): Promise<IteratorResult<ReturnType<typeof anEntity>>> {
        this.calls += 1;
        if (this.calls === 1) return { done: false, value: anEntity("a") };
        if (this.calls === 2) throw new Error("404");
        if (this.calls === 3) return { done: false, value: anEntity("b") };
        return { done: true, value: undefined as never };
      },
    };
    h.registry.register(
      aTestPlugin({
        errorClassifier: () => ({ kind: "itemGone", reason: "404" }),
        extractor: { enumerate: () => ({ [Symbol.asyncIterator]: () => iterator }) as never },
      }),
    );

    const outcome = await read();

    expect(outcome.enumeration.result.coverage).toBe("full-connection");
    expect(objectsOf(outcome).map((object) => object.sourceObjectId)).toEqual(["a", "b"]);
  });

  it("⚠ never claims it for a cancelled read either, which is the same defect one line up", async () => {
    // An Extractor that checks `session.signal` and `return`s ends its generator **gracefully**, so
    // a cancelled read is otherwise indistinguishable from a complete one. Drive's `#pages` and
    // `#changes` do exactly that, inherited from the Fixture Source. Nothing passes a signal today;
    // this is the door closed before the shutdown handler that opens it.
    const cancelled = new AbortController();
    h.registry.register(
      aTestPlugin({
        extractor: {
          enumerate: async function* (session) {
            yield anEntity("a");
            // Something outside the read cancelled it — a SIGTERM, a job the queue took back.
            cancelled.abort();
            if (session.signal.aborted) return;
            yield anEntity("b");
          },
        },
      }),
    );

    const outcome = await h.runtime.read(scope, { connectionId: CONNECTION_ID, signal: cancelled.signal, store: h.store });

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(outcome.enumeration.result.coverage).toBe("incremental");
    expect(objectsOf(outcome).map((object) => object.sourceObjectId)).toEqual(["a"]);
  });
});

describe("markIncomplete — a read that says it did not see everything", () => {
  it("downgrades a full read's coverage, so reconciliation may not delete from it", async () => {
    // Drive answers `incompleteSearch: true` when it could not search every
    // corpus it was asked about. The prototype never read the field, so an under-enumeration
    // reached the completeness gate looking exactly like a complete answer — the one input that
    // gate must never be given.
    h.registry.register(
      aTestPlugin({
        extractor: {
          enumerate: async function* (session) {
            yield anEntity("a");
            session.markIncomplete("files.list answered incompleteSearch: true");
          },
        },
      }),
    );

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(outcome.enumeration.result.coverage).toBe("incremental");
    // And the objects it *did* see are still returned: this downgrades a read, it does not fail one.
    expect(objectsOf(outcome).map((object) => object.sourceObjectId)).toEqual(["a"]);
  });

  it("puts nothing in the skip list, which is the whole reason it is a method and not a fake skip", async () => {
    // A synthetic `forbidden` would produce the right coverage and put a lie in
    // the skip list — an operator reading "no access to this item" about no item at all, for a
    // condition that has nothing to do with permissions.
    h.registry.register(
      aTestPlugin({
        extractor: {
          enumerate: async function* (session) {
            session.markIncomplete("the provider could not search one of the corpora");
            yield anEntity("a");
          },
        },
      }),
    );

    expect((await read()).skipped).toEqual([]);
  });

  it("survives the retry that follows it, because a read stays as honest as its worst attempt", async () => {
    // The journal is one value for the whole read, exactly as `skipped` is. Over-refusing to delete
    // costs one read's worth of deletion latency; under-refusing costs a file off somebody's disk.
    let attempts = 0;
    h.registry.register(
      aTestPlugin({
        errorClassifier: () => ({ kind: "retry", reason: "503" }),
        extractor: {
          enumerate: async function* (session) {
            attempts += 1;
            if (attempts === 1) {
              session.markIncomplete("the first attempt saw only part of the corpus");
              throw new Error("503");
            }
            yield anEntity("a");
          },
        },
      }),
    );

    const outcome = await read();

    expect(attempts).toBe(2);
    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(outcome.enumeration.result.coverage).toBe("incremental");
  });
});

/**
 * ⚠⚠ **A `SourceReadAborted` is reacted to, not failed on**.
 *
 * This is how a **Vendored Extractor** reports a failure: a worker's ending crosses the wire as one
 * of the nine outcomes — never as a stack trace crossing a process boundary — and the channel throws
 * it in this class [`vendored/worker-channel.ts`, `worker-protocol.ts`]. Until this ticket the
 * runtime answered the class one line above the reaction switch with `#failed`, so a vendored Source
 * that *recognised* perfectly got no reaction at all: a reported `throttled` never paused the
 * provider bucket, a `credentialStale` never reached the renewal, a `needsReconnect` never moved the
 * Connection, and a `cursorInvalid` never discarded a cursor. These are what pay it.
 *
 * Every plugin here classifies **`fatal`**, deliberately: if the runtime were still routing through
 * the classifier, every one of these would fail the read and the tests would say so.
 */
describe("a failure that already carries the runtime's own outcome", () => {
  const classifiesEverythingFatal = { errorClassifier: () => ({ kind: "fatal" as const, reason: "the classifier was asked" }) };

  /** A plugin whose enumeration ends the way a worker's does: one named outcome, thrown. */
  const aborting = (outcomes: readonly SourceOutcome[], overrides: TestPluginOverrides = {}) => {
    let attempt = 0;
    const attempts = { get count() { return attempt; } };
    const plugin = aTestPlugin({
      ...classifiesEverythingFatal,
      ...overrides,
      extractor: {
        enumerate: async function* () {
          const outcome = outcomes[attempt] ?? undefined;
          attempt += 1;
          if (outcome === undefined) {
            yield anEntity("a");
            return;
          }
          throw new SourceReadAborted(outcome);
        },
      },
    });
    return { plugin, attempts };
  };

  it("pauses the provider bucket and retries when the worker reported a throttle", async () => {
    const paused: string[] = [];
    const throttled = harness({
      budget: { spend: async () => undefined, pause: (key) => { paused.push(budgetKeyOf(key)); } },
    });
    const { plugin, attempts } = aborting([{ kind: "throttled", reason: "Linear is rate limiting this account (429)", retryAfterMs: 1_000 }]);
    throttled.registry.register(plugin);

    const outcome = await throttled.runtime.read(scope, { connectionId: CONNECTION_ID, store: throttled.store });

    // The whole bucket, not this call.
    expect([...new Set(paused)]).toEqual([`test-provider:${PROVIDER_ACCOUNT}`]);
    expect(attempts.count).toBe(2);
    expect(outcome.enumeration.result.outcome).toBe("completed");
  });

  it("⚠⚠ clamps a pause a provider asked for, so one bad header cannot stop a whole quota for a month", async () => {
    // A `retryAfterMs` is a classifier reading a provider's header, and a header is whatever the
    // provider put in it — Linear sends `X-RateLimit-Requests-Reset` as an epoch, and a reset a
    // month out (a clock skew, a header in the wrong unit) arrives as 2.59 × 10⁹. The *sleep* is
    // clamped by `RetryPolicy`; a **pause is not a sleep**. It is a write to the shared
    // `(quota, providerAccountId)` bucket that outlives this read and stops every Connection on that
    // quota, vendored and native alike. Uncapped, one bad header is a month-long outage we wrote.
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1_000;
    // A **duration**, taken at the moment of the pause: `untilMs` is an absolute instant, and
    // comparing it against a clock read outside the call folds the read's own time into the number.
    const pausedForMs: number[] = [];
    const clamped = harness({
      // One attempt: the pause is taken before the ladder decides, so this measures the pause
      // without spending the clamped-but-real 30 s sleep the provider's number would otherwise buy.
      maxAttempts: 1,
      budget: {
        spend: async () => undefined,
        pause: (_key, untilMs: number) => {
          pausedForMs.push(untilMs - Date.now());
        },
      },
    });
    const { plugin } = aborting([{ kind: "throttled", reason: "the provider asked for a month", retryAfterMs: thirtyDaysMs }]);
    clamped.registry.register(plugin);

    await clamped.runtime.read(scope, { connectionId: CONNECTION_ID, store: clamped.store });

    expect(pausedForMs).toHaveLength(1);
    expect(pausedForMs[0]).toBeLessThanOrEqual(120_000);
    expect(pausedForMs[0]).toBeGreaterThan(0);
  });

  it("renews the credential when the worker reported a stale one, rather than failing the read", async () => {
    const fresh = sourceCredentialForTest({ connectionId: CONNECTION_ID, secret: JSON.stringify({ accessToken: "new" }) });
    const renewable = harness({ renew: mintingRenewal(fresh) });
    const { plugin, attempts } = aborting([{ kind: "credentialStale", reason: "the worker could not renew" }], {
      authKind: {
        kind: "oauth2-refresh",
        authorizationEndpoint: "https://auth.test/a",
        tokenEndpoint: "https://auth.test/t",
        scopes: ["read"],
        oauthClient: { from: "config", key: "example" },
        apiHosts: ["api.test"],
      },
    });
    renewable.registry.register(plugin);

    const outcome = await renewable.runtime.read(scope, { connectionId: CONNECTION_ID, store: renewable.store });

    expect(renewable.renewals).toHaveLength(1);
    expect(attempts.count).toBe(2);
    expect(renewable.needsReconnect).toEqual([]);
    expect(outcome.enumeration.result.outcome).toBe("completed");
  });

  it("⚠ moves the Connection when the credential the worker reported cannot be renewed — `linear` is access-only", async () => {
    // The shape a real `linear` read takes: the vendored Source meets a 401, calls `force_refresh()`
    // across the channel, and the Runtime refuses because the grant has no refresh token. The worker reports `credentialStale`; the reaction that
    // makes it mean anything is this one, and it is the runtime's alone to take.
    const { plugin } = aborting([{ kind: "credentialStale", reason: "Linear refused the token (401)" }]);
    h.registry.register(plugin);
    expect(h.registry.require("test-source").authKind.kind).toBe("apiKey");

    const outcome = await read();

    expect(h.renewals).toEqual([]);
    expect(h.needsReconnect).toEqual([{ reason: "Linear refused the token (401)" }]);
    expect(outcome.connectionBroken).toBe(true);
    expect(h.connectionState).toBe("needs_reconnect");
  });

  it("moves the Connection on a reported needsReconnect and stops reading", async () => {
    const { plugin, attempts } = aborting([{ kind: "needsReconnect", reason: "the grant was withdrawn" }]);
    h.registry.register(plugin);

    const outcome = await read();

    expect(attempts.count).toBe(1);
    expect(h.needsReconnect).toEqual([{ reason: "the grant was withdrawn" }]);
    expect(outcome.connectionBroken).toBe(true);
  });

  it("discards the cursor and re-invokes in full mode on a reported cursorInvalid", async () => {
    const modes: string[] = [];
    let attempt = 0;
    h.registry.register(
      aTestPlugin({
        ...classifiesEverythingFatal,
        enumeration: { kind: "incremental" },
        extractor: {
          enumerate: async function* (_session, context) {
            modes.push(`${context.mode}:${context.cursor ?? "none"}`);
            attempt += 1;
            if (attempt === 1) throw new SourceReadAborted({ kind: "cursorInvalid", reason: "the provider refused the position" });
            yield anEntity("a");
          },
        },
      }),
    );

    const outcome = await h.runtime.read(scope, { connectionId: CONNECTION_ID, cursor: "page-7", store: h.store });

    expect(modes).toEqual(["incremental:page-7", "full:none"]);
    expect(outcome.enumeration.result.outcome).toBe("completed");
  });

  it("⚠ fails the read and leaves the Connection alone when the worker died — which is a `fatal`", async () => {
    // What `VendoredWorkerRead` throws when the process ends before the read does
    // [`worker-channel.ts`'s `#deathOutcome`]: a truncated read, named. The Connection stays
    // `active` and the cursor does not move — a worker that was killed says nothing about the
    // person's grant, and the next pulse is the retry.
    const { plugin, attempts } = aborting([
      { kind: "fatal", reason: "the worker ended on SIGKILL before the read did" },
      { kind: "fatal", reason: "the worker ended on SIGKILL before the read did" },
      { kind: "fatal", reason: "the worker ended on SIGKILL before the read did" },
    ]);
    h.registry.register(plugin);

    const outcome = await read();

    // `fatal` aborts rather than retrying, so the policy's three rungs are never spent.
    expect(attempts.count).toBe(1);
    expect(outcome.enumeration.result).toMatchObject({
      outcome: "failed",
      reason: "the worker ended on SIGKILL before the read did",
      // Never `full-connection`: a read that failed enumerated nothing on its own terms, so
      // reconciliation may update rows and may not delete one.
      coverage: "incremental",
    });
    expect(outcome.connectionBroken).toBe(false);
    expect(h.connectionState).toBe("active");
    expect(h.needsReconnect).toEqual([]);
    expect(outcome.cursor).toBeUndefined();
    expect(outcome.enumeration.result).toMatchObject({ partialObjects: [] });
  });

  it("⚠⚠ ends the read on a reported forbidden rather than skipping to an object that is not there", async () => {
    // The classifier here **passes the outcome through**, which is what a vendored plugin's really
    // does [`vendored/vendored-errors.ts`] — so this is the shape a real `linear` refusal takes, not a
    // pin. `forbidden` is a skipping outcome, and skipping it would ask an iterator whose worker is
    // already dead for the next value, get `done`, and report a read over a *prefix* as `completed`.
    // `objectFailure` refuses to isolate a `SourceReadAborted` for exactly that reason.
    const refusal = { kind: "forbidden", reason: "Linear refused access to this object (403)" } as const;
    const { plugin } = aborting([refusal], {
      errorClassifier: (error: unknown) =>
        error instanceof SourceReadAborted ? error.outcome : { kind: "fatal" as const, reason: "unrecognised" },
    });
    h.registry.register(plugin);

    const outcome = await read();

    expect(outcome.enumeration.result).toMatchObject({ outcome: "failed", coverage: "incremental" });
    expect(outcome.skipped).toEqual([{ outcome: refusal, ref: undefined }]);
    expect(outcome.enumeration.result).toMatchObject({ partialObjects: [] });
  });
});

describe("what the runtime refuses outright", () => {
  it("fails the read when the Exporter rejects an Entity, without asking the classifier", async () => {
    // An Exporter refusal is *ours*, not the provider's. Classifying it would let a plugin's own
    // classifier decide that its broken Normalizer was retryable.
    let classified = 0;
    h.registry.register(
      aTestPlugin({
        errorClassifier: () => {
          classified += 1;
          return { kind: "retry", reason: "no" };
        },
        normalizer: () => [],
      }),
    );
    // `SourceRegistry.register` probes the classifier once at startup, so the count starts at 1.
    expect(classified).toBe(1);

    const outcome = await read();

    expect(classified).toBe(1);
    expect(outcome.enumeration.result.outcome).toBe("failed");
    expect(outcome.enumeration.result).toMatchObject({ reason: expect.stringContaining("produced no files") });
  });

  it("refuses to read a Connection that is not active", async () => {
    h.registry.register(aTestPlugin());
    h.connectionState = "needs_reconnect";

    await expect(read()).rejects.toThrow(ConnectionNotReadable);
  });

  it("refuses a Connection pointing at a Source this build does not have", async () => {
    await expect(read()).rejects.toThrow(/no Source is registered/);
  });

  it("fails the read rather than spinning when a classifier answers outside the vocabulary", async () => {
    h.registry.register(aTestPlugin());
    // Registered with a good classifier, then swapped — the registry's startup probe cannot cover a
    // classifier that answers differently later, so the runtime carries the same floor.
    (h.registry.require("test-source") as { errorClassifier: unknown }).errorClassifier = () => ({
      kind: "nonsense",
      reason: "x",
    });
    (h.registry.require("test-source") as { extractor: unknown }).extractor = {
      // eslint-disable-next-line require-yield
      enumerate: async function* () {
        throw new Error("boom");
      },
    };

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("failed");
    expect(outcome.enumeration.result).toMatchObject({
      reason: expect.stringContaining("an outcome the runtime does not know"),
    });
  });
});

describe("an addressed read", () => {
  const addressable = () =>
    aTestPlugin({
      prepare: "byObject",
      errorClassifier: (error) =>
        String(error).includes("403")
          ? { kind: "forbidden", reason: "403" }
          : { kind: "fatal", reason: String(error) },
      extractor: {
        enumerate: async function* () {
          yield anEntity("a");
        },
        fetchObject: async (_session, _context, ref) => {
          if (ref.sourceObjectId === "forbidden") throw new Error("403");
          return anEntity(ref.sourceObjectId);
        },
      },
    });

  it("covers only the objects it addressed, so reconciliation may never delete from it", async () => {
    // Fetching three objects says nothing about the other 1 797.
    h.registry.register(addressable());

    const outcome = await h.runtime.readObjects(scope, CONNECTION_ID, [
      { sourceObjectId: "x", kind: "note" },
      { sourceObjectId: "y", kind: "note" },
    ], h.store);

    expect(outcome.enumeration.result.coverage).toBe("addressed-object");
    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(objectsOf(outcome).map((object) => object.sourceObjectId)).toEqual(["x", "y"]);
  });

  it("isolates one item's forbidden and keeps the rest", async () => {
    h.registry.register(addressable());

    const outcome = await h.runtime.readObjects(scope, CONNECTION_ID, [
      { sourceObjectId: "x", kind: "note" },
      { sourceObjectId: "forbidden", kind: "note" },
      { sourceObjectId: "z", kind: "note" },
    ], h.store);

    expect(objectsOf(outcome).map((object) => object.sourceObjectId)).toEqual(["x", "z"]);
    expect(outcome.skipped.map((item) => item.ref?.sourceObjectId)).toEqual(["forbidden"]);
    expect(outcome.enumeration.result.outcome).toBe("completed");
  });

  /**
   * ⚠ **The prepare path renews, retries and breaks a Connection exactly as `read` does**.
   *
   * It folded every non-skipping outcome into one failure string, which was tolerable only while
   * renewal was an unimplemented stub. So a Drive Connection idle past its access-token expiry
   * answered a Device's reported Buffer miss with `401` → `credentialStale` → an instant failure,
   * three BullMQ attempts, no renewal attempted, the Connection left `active`, and the Device
   * re-reporting the same miss on every sync.
   */
  const oauthAddressable = (fetchObject: (ref: { readonly sourceObjectId: string }) => Promise<unknown>) =>
    aTestPlugin({
      prepare: "byObject",
      authKind: {
        kind: "oauth2-refresh",
        authorizationEndpoint: "https://auth.test/a",
        tokenEndpoint: "https://auth.test/t",
        scopes: ["read"],
        oauthClient: { from: "config", key: "example" },
        apiHosts: ["api.test"],
      },
      errorClassifier: (error) =>
        String(error).includes("401")
          ? { kind: "credentialStale", reason: "401" }
          : String(error).includes("503")
            ? { kind: "retry", reason: "503" }
            : { kind: "fatal", reason: String(error) },
      extractor: {
        enumerate: async function* () {
          yield anEntity("a");
        },
        fetchObject: (async (_session: unknown, _context: unknown, ref: { sourceObjectId: string }) =>
          fetchObject(ref)) as never,
      },
    });

  it("⚠ renews a stale credential instead of failing the repair outright", async () => {
    const fresh = sourceCredentialForTest({ connectionId: CONNECTION_ID, secret: JSON.stringify({ accessToken: "new" }) });
    const withRenewal = harness({ renew: mintingRenewal(fresh) });
    let attempts = 0;
    withRenewal.registry.register(
      oauthAddressable(async (ref) => {
        attempts += 1;
        if (attempts === 1) throw new Error("401 the access token expired while the Vault was idle");
        return anEntity(ref.sourceObjectId);
      }),
    );

    const outcome = await withRenewal.runtime.readObjects(scope, CONNECTION_ID, [
      { sourceObjectId: "x", kind: "note" },
    ], withRenewal.store);

    expect(withRenewal.renewals).toHaveLength(1);
    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(objectsOf(outcome).map((object) => object.sourceObjectId)).toEqual(["x"]);
    expect(withRenewal.needsReconnect).toEqual([]);
  });

  it("fails the read and leaves the Connection active when its own fresh token is refused", async () => {
    // The same rule `read` applies: a token refused before
    // it expires ends the read, and the next pulse tries again.
    const withRenewal = harness({
      renew: mintingRenewal(sourceCredentialForTest({ connectionId: CONNECTION_ID, secret: JSON.stringify({ accessToken: "still-dead" }) })),
    });
    withRenewal.registry.register(
      oauthAddressable(async () => {
        throw new Error("401 invalid credentials");
      }),
    );

    const outcome = await withRenewal.runtime.readObjects(scope, CONNECTION_ID, [
      { sourceObjectId: "x", kind: "note" },
    ], withRenewal.store);

    expect(withRenewal.renewals).toHaveLength(2);
    expect(withRenewal.needsReconnect).toEqual([]);
    expect(outcome.connectionBroken).toBe(false);
    expect(outcome.enumeration.result.outcome).toBe("failed");
    expect(outcome.enumeration.result.coverage).toBe("addressed-object");
  });

  it("continues on a token another renewal stored, on the addressed path as on the read path", async () => {
    const mine = sourceCredentialForTest({ connectionId: CONNECTION_ID, secret: JSON.stringify({ accessToken: "a1" }) });
    const theirs = sourceCredentialForTest({ connectionId: CONNECTION_ID, secret: JSON.stringify({ accessToken: "b2" }) });
    const answers: RenewedCredential[] = [{ credential: mine }, { credential: theirs }];
    const withRenewal = harness({ renew: async () => answers.shift() ?? { credential: theirs } });
    let attempts = 0;
    withRenewal.registry.register(
      oauthAddressable(async (ref) => {
        attempts += 1;
        if (attempts < 3) throw new Error("401 replaced by another process's renewal");
        return anEntity(ref.sourceObjectId);
      }),
    );

    const outcome = await withRenewal.runtime.readObjects(scope, CONNECTION_ID, [
      { sourceObjectId: "x", kind: "note" },
    ], withRenewal.store);

    expect(withRenewal.renewalRequests.map((request) => request.current)).toEqual([expect.anything(), mine]);
    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(objectsOf(outcome).map((object) => object.sourceObjectId)).toEqual(["x"]);
    expect(withRenewal.needsReconnect).toEqual([]);
  });

  it("retries a retryable failure, and re-fetches only the object that has no answer yet", async () => {
    const withRenewal = harness();
    const fetched: string[] = [];
    withRenewal.registry.register(
      oauthAddressable(async (ref) => {
        fetched.push(ref.sourceObjectId);
        if (ref.sourceObjectId === "y" && fetched.filter((one) => one === "y").length === 1) {
          throw new Error("503 the provider had a bad moment");
        }
        return anEntity(ref.sourceObjectId);
      }),
    );

    const outcome = await withRenewal.runtime.readObjects(scope, CONNECTION_ID, [
      { sourceObjectId: "x", kind: "note" },
      { sourceObjectId: "y", kind: "note" },
    ], withRenewal.store);

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(objectsOf(outcome).map((object) => object.sourceObjectId).sort()).toEqual(["x", "y"]);
    // `x` landed on the first attempt and is not paid for twice: a renewal or a backoff must not
    // cost a second export of every object that already succeeded.
    expect(fetched).toEqual(["x", "y", "y"]);
  });

  it("is not offered by a Source that declared wholeConnection", async () => {
    // And the compiler enforces the consequence. This is the runtime half.
    h.registry.register(aTestPlugin());

    await expect(h.runtime.readObjects(scope, CONNECTION_ID, [{ sourceObjectId: "x", kind: "note" }], h.store)).rejects.toThrow(
      /prepare: wholeConnection/,
    );
  });
});

/**
 * **The census read**.
 *
 * A census Source lists its whole corpus without fetching any of it and fetches only what a version
 * diff says changed, which is the reading model every Google Source is about to be written against.
 * These tests are the runtime's half of it: the plugin lists and fetches, and **the runtime decides
 * what that means** — whether a census exists at all, whether the pass may delete, and whether the
 * position it captured may become durable.
 *
 * There is no database in this harness, so `#storedVersions` answers an empty map and every entry is
 * *new*. That is the degraded direction on purpose — over-fetching is quota, under-fetching is a
 * corpus that silently stops updating — and the diff against real stored versions is held where it
 * can be held honestly, in `test/integration/census-reads.test.ts`.
 */
describe("a census read", () => {
  it("classifies a synchronous parent stream factory failure and retains discovery debt", async () => {
    const raw = new Error("body unavailable");
    const classified: unknown[] = [];
    h.registry.register(aCensusPlugin({
      errorClassifier: (error) => { classified.push(error); return { kind: "retry", reason: "retry body" }; },
      extractor: { fetchParent: () => { throw new ObjectReadFailure(raw, "parent a"); } },
    }));
    classified.length = 0;
    const outcome = await read();
    expect(classified).toEqual([raw]);
    expect(outcome.enumeration.result).toMatchObject({ outcome: "completed" });
    if (outcome.enumeration.result.outcome === "completed") expect(outcome.enumeration.result.census).toBeUndefined();
    expect(outcome.cursor).toBeUndefined();
  });
  it("keeps fetching progress monotone when late incompleteness revokes a ready settlement", async () => {
    let clockMs = 1_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => { clockMs += 3_000; return clockMs; });
    const published: ReadProgressRecord[] = [];
    h = harness({ progress: {
      publish: async (_vault, _connection, record) => { published.push(record); },
      clear: async () => {}, read: async () => new Map(), describe: () => "recording progress",
    } });
    h.registry.register(aCensusPlugin({ extractor: { fetchParent: async function* (session, _context, parent) {
      yield { kind: "entity", entity: anEntity("a"), version: null };
      await new Promise((resolve) => setTimeout(resolve, 0));
      yield { kind: "complete", parent, settlement: { version: "v1" } };
      session.markIncomplete("late unknown discovery");
    } } }));
    try {
      const outcome = await read();
      const fetching = published.filter((record) => record.phase === "fetching");
      expect(fetching.at(-1)).toMatchObject({ of: 1, done: 1 });
      expect(fetching.every((record, index) => index === 0 || record.done! >= fetching[index - 1]!.done!)).toBe(true);
      expect(outcome.enumeration.result).toMatchObject({ outcome: "completed", parentCompletions: [{ settlement: null }] });
      if (outcome.enumeration.result.outcome === "completed") expect(outcome.enumeration.result.census).toBeUndefined();
      expect(outcome.cursor).toBeUndefined();
    } finally { clock.mockRestore(); }
  });
  it("reports completed census parents as progress without counting their children", async () => {
    let clockMs = 1_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => clockMs);
    const published: ReadProgressRecord[] = [];
    h = harness({ progress: { publish: async (_vault, _connection, record) => { published.push(record); }, clear: async () => {}, read: async () => new Map(), describe: () => "recording progress" } });
    h.registry.register(aCensusPlugin({ extractor: { fetchParent: async function* (_session, _context, parent) {
      yield { kind: "entity", entity: anEntity("child"), version: "child-v1" };
      yield { kind: "membership", parent, child: { sourceObjectId: "child", kind: "note" } };
      yield { kind: "entity", entity: anEntity("a"), version: null };
      await new Promise((resolve) => setTimeout(resolve, 0));
      clockMs += 3_000;
      yield { kind: "complete", parent, settlement: { version: "v1" } };
    } } }));
    try {
      await read();
      expect(published.at(-1)).toMatchObject({ phase: "fetching", of: 1, done: 1 });
    } finally { clock.mockRestore(); }
  });
  it("cannot settle a parent while a required child still has a pending version", async () => {
    h.registry.register(aCensusPlugin({ extractor: { fetchParent: async function* (_session, _context, parent) {
      yield { kind: "entity", entity: anEntity("child"), version: null };
      yield { kind: "membership", parent, child: { sourceObjectId: "child", kind: "note" } };
      yield { kind: "entity", entity: anEntity("a"), version: null };
      yield { kind: "complete", parent, settlement: { version: "v1" } };
    } } }));
    const outcome = await read();
    const result = outcome.enumeration.result;
    expect(result).toMatchObject({ outcome: "completed", parentCompletions: [{ settlement: null }] });
    expect(outcome.cursor).toBeUndefined();
  });
  it("keeps a scoped facts database outage out of classification even when emitted as raw Failure", async () => {
    const databaseError = new Error("database is unavailable");
    const classified: unknown[] = [];
    h = harness({ database: { db: {
      select: () => ({ from: () => ({ where: async () => [] }) }),
      execute: async () => { throw databaseError; },
    } } });
    h.registry.register(aCensusPlugin({ errorClassifier: (error) => { classified.push(error); return { kind: "retry", reason: "provider retry" }; }, extractor: { fetchParent: async function* (_session, context, parent) {
      try { await context.storedFiles!([parent]); }
      catch (error) { yield { kind: "failure", ref: parent, error: new ObjectReadFailure(error, "scoped facts") }; }
      yield { kind: "entity", entity: anEntity("a"), version: null };
      yield { kind: "complete", parent, settlement: null };
    } } }));
    classified.length = 0; // The registry separately probes the classifier at registration.
    await expect(h.runtime.read(vaultScopeForTest(VAULT_ID), { connectionId: CONNECTION_ID, store: h.store })).rejects.toThrow("Manifest facts");
    expect(classified).toEqual([]);
  });
  it("rejects membership or completion for another census parent", async () => {
    h.registry.register(aCensusPlugin({ extractor: { fetchParent: async function* () {
      yield { kind: "entity", entity: anEntity("a"), version: null };
      yield { kind: "complete", parent: { sourceObjectId: "other", kind: "note" }, settlement: { version: "v1" } };
    } } }));
    expect((await read()).enumeration.result).toMatchObject({ outcome: "failed", kind: "internal" });
  });
  it("carries streamed partial ownership through the read-wide throttle boundary", async () => {
    h.registry.register(aCensusPlugin({ errorClassifier: () => ({ kind: "throttled", reason: "stop", retryAfterMs: 0 }), extractor: { fetchParent: async function* () {
      const parent = { sourceObjectId: "a", kind: "note" };
      yield { kind: "entity", entity: anEntity("a"), version: null };
      yield { kind: "entity", entity: anEntity("child"), version: "child-v1" };
      yield { kind: "membership", parent, child: { sourceObjectId: "child", kind: "note" } };
      yield { kind: "failure", ref: { sourceObjectId: "blocked", kind: "note" }, error: new Error("429") };
    } } }));
    const outcome = await read();
    expect(outcome.enumeration.result).toMatchObject({ outcome: "completed", objects: [{ sourceObjectId: "a", version: null }, { sourceObjectId: "child", version: "child-v1" }], memberships: [{ parent: { sourceObjectId: "a" }, child: { sourceObjectId: "child" } }] });
    expect((outcome.enumeration.result as { census?: unknown }).census).toBeUndefined();
    expect(outcome.bodyFetchTruncated).toBe(true);
  });
  it("closes known discovery with a pending child identity that has not landed yet", async () => {
    h.registry.register(aCensusPlugin({ extractor: { fetchParent: async function* () {
      const parent = { sourceObjectId: "a", kind: "note" };
      yield { kind: "membership", parent, child: { sourceObjectId: "awaiting-child", kind: "csv" } };
      yield { kind: "entity", entity: anEntity("a"), version: null };
      yield { kind: "complete", parent, settlement: null };
    } } }));
    const outcome = await read();
    expect(outcome.enumeration.result).toMatchObject({ outcome: "completed", census: [{ sourceObjectId: "a" }], parentCompletions: [{ children: [{ sourceType: "test-source", sourceObjectId: "awaiting-child", kind: "csv" }], settlement: null }] });
  });
  it("lands all files of a streamed Entity and keeps storage errors out of the provider classifier", async () => {
    h = harness({ bounds: { firstPortionMs: 0 } });
    const classified: unknown[] = [];
    h.registry.register(aCensusPlugin({ normalizer: (entity) => [
      { segments: ["test-source", "a-one.csv"], kind: "csv", content: new TextEncoder().encode(entity.body ?? "") },
      { segments: ["test-source", "a-two.md"], kind: "summary", content: new TextEncoder().encode(entity.body ?? "") },
    ], errorClassifier: (error) => { classified.push(error); return { kind: "fatal", reason: "provider" }; }, extractor: { fetchParent: async function* () { yield { kind: "entity", entity: anEntity("a"), version: "own-v1" }; } } }));
    const landed: string[][] = [];
    const multi = await h.runtime.read(scope, { connectionId: CONNECTION_ID, store: h.store, landPortion: async (objects) => { landed.push(objects.map((object) => object.kind)); return true; } });
    expect(multi.enumeration.result).toMatchObject({ outcome: "completed" });
    expect(landed).toEqual([["csv", "summary"]]);
    const storeError = new Error("storage is unavailable");
    await expect(h.runtime.read(scope, { connectionId: CONNECTION_ID, store: async () => { throw storeError; } })).rejects.toBeInstanceOf(BufferStoreFailed);
    expect(classified).not.toContain(storeError);
  });
  it("revokes an already offered ready completion when the body later marks itself incomplete", async () => {
    h.registry.register(aCensusPlugin({ extractor: { fetchParent: async function* (session) {
      yield { kind: "entity", entity: anEntity("a"), version: null };
      yield { kind: "complete", parent: { sourceObjectId: "a", kind: "note" }, settlement: { version: "v1" } };
      session.markIncomplete("late unknown");
    } } }));
    const outcome = await read();
    expect(outcome.enumeration.result).toMatchObject({ parentCompletions: [{ settlement: null }] });
    expect((outcome.enumeration.result as { census?: unknown }).census).toBeUndefined();
  });
  it("keeps untaken parents and a failure before the first event in discovery debt", async () => {
    h = harness({ bounds: { bodyFetchBudgetBytes: 1 } });
    h.registry.register(aCensusPlugin({ errorClassifier: () => ({ kind: "retry", reason: "later" }), extractor: {
      census: async () => (async function* () { for (let id = 0; id < 8; id += 1) yield { sourceObjectId: `p${id}`, kind: "note", version: "v1" }; })(),
      fetchParent: async function* (_session, _context, parent) {
        if (parent.sourceObjectId === "p0") throw new ObjectReadFailure(new Error("before first event"), "p0");
        yield { kind: "entity", entity: anEntity(parent.sourceObjectId), version: null };
      },
    } }));
    const outcome = await read();
    expect(objectsOf(outcome).length).toBeGreaterThan(0);
    expect(objectsOf(outcome).length).toBeLessThan(7);
    expect((outcome.enumeration.result as { census?: unknown }).census).toBeUndefined();
    expect(outcome.bodyFetchTruncated).toBe(true);
  });
  it("keeps unknown discovery pending even if the Source offers a ready completion", async () => {
    h.registry.register(aCensusPlugin({ extractor: { fetchParent: async function* () {
      yield { kind: "entity", entity: anEntity("a"), version: null };
      yield { kind: "awaiting", discoveryUnknown: true };
      yield { kind: "complete", parent: { sourceObjectId: "a", kind: "note" }, settlement: { version: "v1" } };
    } } }));
    const outcome = await read();
    expect(outcome.enumeration.result).toMatchObject({ parentCompletions: [{ settlement: null }] });
    expect((outcome.enumeration.result as { census?: unknown }).census).toBeUndefined();
  });
  it("classifies a raw child failure and continues successful siblings with known retry discovery", async () => {
    const raw = new Error("temporary child failure");
    const classified: unknown[] = [];
    h.registry.register(aCensusPlugin({ errorClassifier: (error) => { classified.push(error); return { kind: "retry", reason: "try later" }; }, extractor: { fetchParent: async function* () {
      yield { kind: "failure", ref: { sourceObjectId: "bad", kind: "note" }, error: raw };
      yield { kind: "entity", entity: anEntity("good"), version: "good-v1" };
      yield { kind: "entity", entity: anEntity("a"), version: null };
      yield { kind: "complete", parent: { sourceObjectId: "a", kind: "note" }, settlement: null };
    } } }));
    const outcome = await read();
    expect(classified).toContain(raw);
    expect(objectsOf(outcome).map((object) => object.sourceObjectId)).toEqual(["good", "a"]);
    expect(outcome.skipped).toMatchObject([{ ref: { sourceObjectId: "bad" }, outcome: { kind: "retry" } }]);
    expect((outcome.enumeration.result as { census?: unknown }).census).toHaveLength(1);
    expect(outcome.cursor).toBeUndefined();
  });
  it("stops inside a parent at the byte bound, keeping the stored prefix pending", async () => {
    h = harness({ bounds: { bodyFetchBudgetBytes: 1, firstPortionMs: 0 } });
    h.registry.register(aCensusPlugin({ extractor: { fetchParent: async function* () {
      yield { kind: "entity", entity: anEntity("child-1"), version: "c1" };
      yield { kind: "entity", entity: anEntity("child-2"), version: "c2" };
      yield { kind: "entity", entity: anEntity("a"), version: null };
      yield { kind: "complete", parent: { sourceObjectId: "a", kind: "note" }, settlement: { version: "v1" } };
    } } }));
    const outcome = await read();
    expect(objectsOf(outcome).map((object) => object.sourceObjectId)).toEqual(["child-1"]);
    expect((outcome.enumeration.result as { census?: unknown }).census).toBeUndefined();
    expect(outcome.bodyFetchTruncated).toBe(true);
  });
  it("withholds deletion and position when a streamed parent never completes discovery", async () => {
    h.registry.register(aCensusPlugin({ extractor: {
      census: async (session) => { session.recordCursor("quiet"); return (async function* () { yield { sourceObjectId: "a", kind: "note", version: "v1" }; })(); },
      fetchParent: async function* () { yield { kind: "entity", entity: anEntity("a"), version: null }; },
    } }));
    const outcome = await read();
    expect(outcome.enumeration.result).toMatchObject({ outcome: "completed", objects: [{ version: null }] });
    expect((outcome.enumeration.result as { census?: unknown }).census).toBeUndefined();
    expect(outcome.cursor).toBeUndefined();
  });
  it("derives deduplicated child ownership for simultaneous parents without explicit Membership results", async () => {
    h.registry.register(aCensusPlugin({ extractor: {
      census: async () => (async function* () {
        yield { sourceObjectId: "a", kind: "note", version: "a-v1" };
        yield { sourceObjectId: "b", kind: "note", version: "b-v1" };
      })(),
      fetchParent: async function* (_session, _context, parent) {
        yield { kind: "membership", parent, child: { sourceObjectId: "shared", kind: "note" } };
        yield { kind: "entity", entity: anEntity(parent.sourceObjectId), version: null };
        yield { kind: "entity", entity: anEntity("shared"), version: "child-v1" };
        yield { kind: "entity", entity: anEntity("shared"), version: "child-v1" };
        yield { kind: "entity", entity: anEntity(`${parent.sourceObjectId}-implicit`), version: "child-v1" };
        yield { kind: "complete", parent, settlement: { version: parent.version } };
      },
    } }));
    const outcome = await read();
    const result = outcome.enumeration.result;
    if (result.outcome !== "completed") throw new Error(result.reason);
    expect(result.memberships?.map((edge) => [edge.parent.sourceObjectId, edge.child.sourceObjectId]).sort()).toEqual([
      ["a", "a-implicit"], ["a", "shared"], ["b", "b-implicit"], ["b", "shared"],
    ]);
    expect(result.parentCompletions?.every((completion) => completion.children.length === 2 && completion.settlement !== null)).toBe(true);
  });

  it("streams independent child versions and a pending current parent render into guarded completion", async () => {
    const plugin = aCensusPlugin();
    const parent = { sourceObjectId: "a", kind: "note" };
    const child = { sourceObjectId: "child", kind: "note" };
    h.registry.register({ ...plugin, extractor: {
      ...plugin.extractor,
      fetchParent: async function* () {
        yield { kind: "entity", entity: anEntity("child"), version: "child-v7" };
        yield { kind: "membership", parent, child };
        yield { kind: "entity", entity: anEntity("a"), version: null };
        yield { kind: "complete", parent, settlement: { version: "v1" } };
      },
    } } as never);
    const outcome = await read();
    expect(objectsOf(outcome).map((object) => [object.sourceObjectId, object.version])).toEqual([["child", "child-v7"], ["a", null]]);
    const result = outcome.enumeration.result;
    if (result.outcome !== "completed") throw new Error(result.reason);
    expect(result.parentCompletions).toMatchObject([{ parent: { ...parent, sourceType: "test-source" }, children: [{ ...child, sourceType: "test-source", sourceVersion: "child-v7" }], settlement: { version: "v1", expectedParent: { ...parent, sourceType: "test-source", sourceVersion: null } } }]);
  });
  it("lists the corpus, fetches every address the diff named, and carries the census on the result", async () => {
    const fetched: string[] = [];
    h.registry.register(
      aCensusPlugin({
        extractor: {
          census: async () =>
            (async function* () {
              yield { sourceObjectId: "a", kind: "note", version: "v1" };
              yield { sourceObjectId: "b", kind: "note", version: "v2" };
            })(),
          fetchObject: async (_session, _context, ref) => {
            fetched.push(ref.sourceObjectId);
            return anEntity(ref.sourceObjectId);
          },
        },
      }),
    );

    const outcome = await read();
    const result = outcome.enumeration.result;
    if (result.outcome !== "completed") throw new Error(result.reason);

    expect(fetched.sort()).toEqual(["a", "b"]);
    // The census is *every* object the provider holds — the kept set reconciliation deletes against
    // — and `objects` is only what this read actually rendered. Two lists, two questions.
    expect(result.census).toEqual([
      { sourceType: "test-source", sourceObjectId: "a", kind: "note", version: "v1" },
      { sourceType: "test-source", sourceObjectId: "b", kind: "note", version: "v2" },
    ]);
    // ⚠ The version travels onto the object, which is the only reason the *next* census can find a
    // change: the Exporter has none to offer and writes `undefined`.
    expect(objectsOf(outcome).map((object) => object.version).sort()).toEqual(["v1", "v2"]);
  });

  it("never claims full-connection coverage, so the permit is the census's presence and nothing else", async () => {
    // A census read's `objects` are the handful whose version
    // moved, so `full-connection` would hand `deleteAbsentFromConnection` a kept set of *what changed
    // today*. The permit is computed once, in `ReconciliationService.#refusal`, from the census.
    h.registry.register(aCensusPlugin());

    expect((await read()).enumeration.result.coverage).toBe("incremental");
  });

  describe("the stored versions a census may ask for", () => {
    const withStoredVersions = () => {
      h = harness({ database: { db: {} } });
      return vi
        .spyOn(ManifestFilesRepository.prototype, "versionsByIdentity")
        .mockResolvedValue([{ sourceType: "test-source", sourceObjectId: "a", kind: "note", version: "v1" }]);
    };

    it("are not read at all by a census that declines without asking", async () => {
      const versions = withStoredVersions();
      h.registry.register(aCensusPlugin({ extractor: { census: async () => undefined, fetchObject: async () => anEntity("x") } }));

      await read();

      expect(versions).not.toHaveBeenCalled();
      versions.mockRestore();
    });

    it("does not access Manifest facts when a parent-stream census declines", async () => {
      // An unavailable database is harmless when the provider's equality probe declines the census.
      h = harness({ database: { db: {} } });
      let probes = 0;
      h.registry.register(aCensusPlugin({ extractor: {
        census: async () => { probes += 1; return undefined; },
        fetchParent: async function* () { throw new Error("a quiet census must not read parents"); },
      } }));
      const outcome = await read();
      expect(probes).toBe(1);
      expect(objectsOf(outcome)).toEqual([]);
      expect(outcome.enumeration.result.coverage).toBe("incremental");
    });

    it("are read once per attempt, by this Source's type, and the diff reuses them", async () => {
      const versions = withStoredVersions();
      const fetched: string[] = [];
      let seen: unknown;
      h.registry.register(
        aCensusPlugin({
          extractor: {
            census: async (_session, context) => {
              await context.storedVersions?.();
              seen = await context.storedVersions?.();
              return (async function* () {
                yield { sourceObjectId: "a", kind: "note", version: "v1" };
                yield { sourceObjectId: "b", kind: "note", version: "v1" };
              })();
            },
            fetchObject: async (_session, context, ref) => {
              // Given to `census` only.
              expect(context.storedVersions).toBeUndefined();
              fetched.push(ref.sourceObjectId);
              return anEntity(ref.sourceObjectId);
            },
          },
        }),
      );

      await read();

      expect(versions).toHaveBeenCalledTimes(1);
      expect(versions.mock.calls[0]?.[2]).toBe("test-source");
      expect(seen).toEqual([{ sourceType: "test-source", sourceObjectId: "a", kind: "note", version: "v1" }]);
      expect(fetched).toEqual(["b"]);
      versions.mockRestore();
    });
  });

  describe("the decline", () => {
    it("is `undefined`, and it produces no objects, no census and no stored position", async () => {
      // *The provider says nothing has changed and I did not enumerate*. One call,
      // zero writes — which is the whole of what a quiescence token is sold on.
      let fetches = 0;
      h.registry.register(
        aCensusPlugin({
          extractor: {
            census: async (session) => {
              // A plugin that declined may still have captured a position; the gate is what refuses
              // it, in one place, rather than each plugin remembering not to record one.
              session.recordCursor("token-1");
              return undefined;
            },
            fetchObject: async (_session, _context, ref) => {
              fetches += 1;
              return anEntity(ref.sourceObjectId);
            },
          },
        }),
      );

      const outcome = await read();
      const result = outcome.enumeration.result;
      if (result.outcome !== "completed") throw new Error(result.reason);

      expect(fetches).toBe(0);
      expect(result.objects).toEqual([]);
      expect(result.census).toBeUndefined();
      expect(outcome.cursor).toBeUndefined();
    });

    it("is a different sentence from an empty walk, and the runtime keeps them apart", async () => {
      // ⚠⚠ The one shape whose failure direction is *deletes wrongly*: an iterator that yields
      // nothing **is** a complete census over an empty corpus, so it earns the permit and empties the
      // Connection. That is correct — and it is why the decline may never be spelled this way.
      h.registry.register(
        aCensusPlugin({
          extractor: {
            census: async () =>
              (async function* () {
                // deliberately nothing
              })(),
          },
        }),
      );

      const result = (await read()).enumeration.result;
      if (result.outcome !== "completed") throw new Error(result.reason);
      expect(result.census).toEqual([]);
    });
  });

  it("constructs no census at all when the walk throws, so nothing can be deleted from it", async () => {
    // *Presence is completeness.* A census that broke
    // part-way must be **absent**, because a present-but-truncated one grants the permit over a
    // prefix of the corpus — the prototype's 780 destroyed artifacts, arriving through the mechanism
    // built to stop them.
    h.registry.register(
      aCensusPlugin({
        errorClassifier: () => ({ kind: "fatal", reason: "the listing died on page 140" }),
        extractor: {
          census: async () =>
            (async function* (): AsyncGenerator<{ sourceObjectId: string; kind: string; version: string }, void> {
              yield { sourceObjectId: "a", kind: "note", version: "v1" };
              throw new Error("500 on page 140");
            })(),
        },
      }),
    );

    const outcome = await read();
    const result = outcome.enumeration.result;

    expect(result.outcome).toBe("failed");
    // A failed read has no `census` field to carry at all, which is the structural half of the same
    // claim: reconciliation refuses it at gate 1 and never reaches the question.
    expect("census" in result).toBe(false);
    expect(outcome.cursor).toBeUndefined();
  });

  it("keeps a skip to the object it was about, and to no part of the permit", async () => {
    // A body that will not arrive costs that object's bytes. It cannot cost the
    // deletion permit, because the census already answered *what exists* — so the row stays, and the
    // next read is the one that repairs it.
    h.registry.register(
      aCensusPlugin({
        errorClassifier: (error) => ({ kind: "itemGone", reason: String(error) }),
        extractor: {
          census: async () =>
            (async function* () {
              yield { sourceObjectId: "a", kind: "note", version: "v1" };
              yield { sourceObjectId: "gone", kind: "note", version: "v2" };
            })(),
          fetchObject: async (_session, _context, ref) => {
            if (ref.sourceObjectId === "gone") throw new Error("404");
            return anEntity(ref.sourceObjectId);
          },
        },
      }),
    );

    const outcome = await read();
    const result = outcome.enumeration.result;
    if (result.outcome !== "completed") throw new Error(result.reason);

    expect(outcome.skipped).toHaveLength(1);
    expect(outcome.skipped[0]?.ref).toEqual({ sourceObjectId: "gone", kind: "note" });
    expect(result.census).toHaveLength(2);
    expect(objectsOf(outcome)).toHaveLength(1);
  });

  it("⚠⚠ isolates a per-object `retry` in the body pass instead of failing the whole read", async () => {
    // So a
    // `500` on one thread's body threw out of `#censusOnce`, `read`'s ladder re-listed the entire
    // corpus twice more, and the third failure ended the read. One document with a permanent `500`
    // therefore failed **every** read of that Connection, for ever: no files for the other objects,
    // no census, nothing landed. Exactly what §4.2 was written to end — *"even if some file does not
    // arrive, everything else must sync"*  — arriving by the one path §4.2
    // predates. The isolation now goes through `objectFailure`, shared with `#enumerateOnce` and
    // `#fetchObjects`, so a fourth copy is the thing that would have to be written on purpose.
    let censuses = 0;
    const fetched: string[] = [];
    h.registry.register(
      aCensusPlugin({
        errorClassifier: (error) =>
          String(error).includes("503")
            ? { kind: "retry", reason: String(error) }
            : { kind: "fatal", reason: String(error) },
        extractor: {
          census: async (session) => {
            censuses += 1;
            session.recordCursor("history-42");
            return (async function* () {
              yield { sourceObjectId: "a", kind: "note", version: "v1" };
              yield { sourceObjectId: "flaky", kind: "note", version: "v1" };
              yield { sourceObjectId: "b", kind: "note", version: "v1" };
            })();
          },
          fetchObject: async (_session, _context, ref) => {
            fetched.push(ref.sourceObjectId);
            if (ref.sourceObjectId === "flaky") {
              // The seam, and the only thing that makes this a per-object failure: the Extractor says
              // *this was about the object I was fetching* and nothing more [`ObjectReadFailure`].
              throw new ObjectReadFailure(new Error("503 the provider had a bad moment"), "the note flaky");
            }
            return anEntity(ref.sourceObjectId);
          },
        },
      }),
    );

    const outcome = await read();
    const result = outcome.enumeration.result;
    if (result.outcome !== "completed") throw new Error(result.reason);

    // **One census, one attempt at each body.** No ladder was spent, and the corpus was not re-listed
    // — §4.2's *"there is no second retry ladder"*, and the cheapest possible reading of it.
    expect(censuses).toBe(1);
    expect(fetched.sort()).toEqual(["a", "b", "flaky"]);
    // The other two objects sync, which is the whole ruling.
    expect(objectsOf(outcome).map((object) => object.sourceObjectId).sort()).toEqual(["a", "b"]);
    // ⚠ **The census keeps its presence**, so reconciliation's kept set still names all three and the
    // one body that did not arrive deletes nothing: the census answered *what exists*, and an object
    // we could not fetch is one not in the Manifest **yet**, not one that is gone.
    expect(result.census?.map((entry) => entry.sourceObjectId)).toEqual(["a", "flaky", "b"]);
    // The skip is journalled, with the object's identity *and* the name a person can act on.
    expect(outcome.skipped).toEqual([
      {
        outcome: { kind: "retry", reason: expect.stringContaining("503") },
        ref: { sourceObjectId: "flaky", kind: "note" },
        subject: "the note flaky",
      },
    ]);
    // ⚠⚠ **And the position does not advance**, or "the next pulse is the retry" would be a promise
    // with nothing behind it: a census Source's cursor is a quiescence token, so storing it here
    // would make every later pulse *decline to census* and `flaky` would never be asked for again
    // [`#advanceableCursor` clause 2].
    expect(outcome.cursor).toBeUndefined();
  });

  it("still ends the read for a read-wide outcome the Extractor tried to isolate", async () => {
    // The other half of §4.2, and the half that must not be sacrificed to the half above: the four
    // read-wide outcomes and `fatal` are *not* the Extractor's to scope, however it wrapped them.
    // Skipping a `throttled` would answer a provider's *stop* by making four thousand more requests.
    let fetches = 0;
    h.registry.register(
      aCensusPlugin({
        errorClassifier: () => ({ kind: "throttled", reason: "429", retryAfterMs: 0 }),
        extractor: {
          census: async () =>
            (async function* () {
              yield { sourceObjectId: "a", kind: "note", version: "v1" };
            })(),
          fetchObject: async () => {
            fetches += 1;
            throw new ObjectReadFailure(new Error("429 slow down"), "the note a");
          },
        },
      }),
    );

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("failed");
    // The ladder ran, which is the proof the outcome reached `read` rather than being swallowed as a
    // skip — and it is the reaction a throttle is owed.
    expect(fetches).toBeGreaterThan(1);
    expect(outcome.skipped).toEqual([]);
  });

  it("never has two calls in flight on a lane that declares maxInFlight: 1, though the body pass runs four", async () => {
    // The body pass fetches at `PROVIDER_CONCURRENCY`; a lane declaring
    // one call in flight must see one, through the real runtime, the real budgeted transport and a
    // real socket. The heavy lane holds four calls' worth so the *bucket* cannot be what serialises
    // them — only the semaphore sized by `maxInFlight` can.
    const inFlight = { now: 0, peak: 0, served: 0 };
    const provider = createServer((request, response) => {
      const heavy = request.url?.startsWith("/external/v1/recordings/") ?? false;
      if (heavy) {
        inFlight.now += 1;
        inFlight.peak = Math.max(inFlight.peak, inFlight.now);
      }
      setTimeout(() => {
        if (heavy) {
          inFlight.now -= 1;
          inFlight.served += 1;
        }
        response.writeHead(200, { "content-type": "application/json" }).end("{}");
      }, 20);
    });
    const { url } = await listenOnEphemeralPort(provider, "the one-lane provider");
    const host = new URL(url).host;

    try {
      h.registry.register(
        aCensusPlugin({
          authKind: { kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: [host] },
          budget: {
            [host]: { quota: "test-light", capacity: 10, refillPerMinute: 48, costPerCall: 1 },
            [`${host}/external/v1/recordings`]: {
              quota: "test-heavy",
              capacity: 4,
              refillPerMinute: 16,
              costPerCall: 1,
              maxInFlight: 1,
            },
          },
          extractor: {
            census: async () =>
              (async function* () {
                for (const id of ["a", "b", "c", "d"]) yield { sourceObjectId: id, kind: "note", version: "v1" };
              })(),
            fetchObject: async (session, _context, ref) => {
              await session.http().send({ method: "GET", url: `${url}/external/v1/recordings/${ref.sourceObjectId}/summary` });
              return anEntity(ref.sourceObjectId);
            },
          },
        }),
      );

      const outcome = await read();

      expect(outcome.enumeration.result.outcome).toBe("completed");
      expect(objectsOf(outcome)).toHaveLength(4);
      expect(inFlight.served).toBe(4);
      expect(inFlight.peak).toBe(1);
    } finally {
      provider.closeAllConnections();
      await new Promise<void>((resolve, reject) => provider.close((error) => (error ? reject(error) : resolve())));
    }
  });

  describe("the position it captured", () => {
    it("becomes durable when the census completed and every changed object was fetched", async () => {
      h.registry.register(
        aCensusPlugin({
          extractor: {
            census: async (session) => {
              // Before the walk, never after it: an object arriving *during* the walk
              // would otherwise be certified by a position that skips it.
              session.recordCursor("history-42");
              return (async function* () {
                yield { sourceObjectId: "a", kind: "note", version: "v1" };
              })();
            },
          },
        }),
      );

      expect((await read()).cursor).toBe("history-42");
    });

    it("is dropped when the body fetch ran out of budget — the stall, closed", async () => {
      // A first read of a large corpus exports what
      // fits, stores the token, and **every later pulse declines to census**. the Vault holds a
      // fraction of the corpus, `last_read_failed_at` is null, and the dashboard says the Connection
      // is healthy. Without the clause under test, this read would store `history-42`.
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const fetched: string[] = [];
        h.registry.register(
          aCensusPlugin({
            extractor: {
              census: async (session) => {
                session.recordCursor("history-42");
                return (async function* () {
                  for (const id of ["a", "b", "c", "d", "e", "f", "g", "h"]) {
                    yield { sourceObjectId: id, kind: "note", version: "v1" };
                  }
                })();
              },
              fetchObject: async (_session, _context, ref) => {
                fetched.push(ref.sourceObjectId);
                // The provider is slow, and ten minutes go by while the first four are in flight —
                // after an await, so all four have been taken before the clock moves.
                await Promise.resolve();
                vi.setSystemTime(Date.now() + 11 * 60_000);
                return anEntity(ref.sourceObjectId);
              },
            },
          }),
        );

        const outcome = await read();
        const result = outcome.enumeration.result;
        if (result.outcome !== "completed") throw new Error(result.reason);

        // The first four, and then the clock said stop before a fifth was taken.
        expect(fetched).toHaveLength(4);
        // ⚠ And **the read still earns its permit**: the census answered what exists, so every row
        // that should stay stays, and the four objects not reached are simply not in the Manifest
        // yet. Truncation costs the *position*, not the deletion.
        expect(result.census).toHaveLength(8);
        expect(outcome.cursor).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it("is dropped when the walk admitted it did not see everything", async () => {
      // `markIncomplete` means *the listing did not see everything it asked for*, and a complete
      // iterator over an admitted prefix of the corpus is the one shape that would delete wrongly.
      // So it costs the census, and the census's absence costs the position.
      h.registry.register(
        aCensusPlugin({
          extractor: {
            census: async (session) => {
              session.recordCursor("history-42");
              session.markIncomplete("one of the label listings was refused");
              return (async function* () {
                yield { sourceObjectId: "a", kind: "note", version: "v1" };
              })();
            },
          },
        }),
      );

      const outcome = await read();
      const result = outcome.enumeration.result;
      if (result.outcome !== "completed") throw new Error(result.reason);

      expect(result.census).toBeUndefined();
      expect(outcome.cursor).toBeUndefined();
      // The bytes it *did* fetch are still real and still land: what is refused is the permit.
      expect(objectsOf(outcome)).toHaveLength(1);
    });
  });
});

/**
 * **A read-wide failure after progress in the body pass is a portion boundary, not a restart**.
 *
 * The production shape: seventeen throttles in eight minutes, every one in the body pass after
 * 60–76 bodies had been fetched, and zero files landed — because the bodies lived in the pass, the
 * throw dropped them, and the next attempt censused again and fetched the same bodies to the same
 * refusal. The ten-minute bound already ends a body pass well; these tests pin that a throttle, a
 * stale credential and a read-wide `retry` end it the same way once something has landed, and that
 * nothing else changes.
 */
describe("a portion boundary in the body pass", () => {
  function capture(level: "warn" | "log"): { readonly lines: string[]; restore: () => void } {
    const lines: string[] = [];
    const spy = vi.spyOn(Logger.prototype, level).mockImplementation((message: unknown) => {
      lines.push(String(message));
    });
    return { lines, restore: () => spy.mockRestore() };
  }

  function recording(): { readonly budget: RequestBudget; readonly paused: string[] } {
    const paused: string[] = [];
    return {
      paused,
      budget: {
        spend: async () => undefined,
        pause: (key) => {
          paused.push(budgetKeyOf(key));
        },
      },
    };
  }

  /** Nine objects: two full batches of four land, and the third batch is where the refusal arrives. */
  const NINE = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];

  it("a throttle after two landed batches completes the read with those bodies, pauses the bucket, and does not census again", async () => {
    const { budget, paused } = recording();
    h = harness({ budget });
    let censuses = 0;
    const fetched: string[] = [];
    h.registry.register(
      aCensusPlugin({
        errorClassifier: () => ({ kind: "throttled", reason: "rateLimitExceeded", retryAfterMs: 1_000 }),
        extractor: {
          census: async (session) => {
            censuses += 1;
            session.recordCursor("history-42");
            return (async function* () {
              for (const id of NINE) yield { sourceObjectId: id, kind: "note", version: "v1" };
            })();
          },
          fetchObject: async (_session, _context, ref) => {
            fetched.push(ref.sourceObjectId);
            if (ref.sourceObjectId === "i") throw new Error("403");
            return anEntity(ref.sourceObjectId);
          },
        },
      }),
    );
    const warned = capture("warn");

    const outcome = await read().finally(() => warned.restore());
    const result = outcome.enumeration.result;
    if (result.outcome !== "completed") throw new Error(result.reason);

    // One census, one body pass, and the pass stopped at the batch the refusal arrived in.
    expect(censuses).toBe(1);
    expect(fetched).toEqual(NINE);
    // The portion lands: eight bodies, the census whole, and the token withheld so the next pulse
    // censuses again and the diff resumes at `i` [`#advanceableCursor` clause 2].
    expect(objectsOf(outcome).map((object) => object.sourceObjectId)).toEqual(NINE.slice(0, 8));
    expect(result.census).toHaveLength(9);
    expect(outcome.cursor).toBeUndefined();
    // The reaction is still the throttle's: the account's bucket is paused.
    expect(paused).toEqual([`test-provider:${PROVIDER_ACCOUNT}`]);
    // One line at the boundary, and no ladder line: this attempt did not end, it landed.
    const boundary = warned.lines.filter((line) => line.includes("portion"));
    expect(boundary).toHaveLength(1);
    expect(boundary[0]).toMatch(
      /ended throttled after \d+ ms in phase=body selected=9 reached=9 exported=8 — rateLimitExceeded — bucket paused 1000 ms, the portion lands and the next pulse continues/,
    );
    expect(boundary[0]).toContain(`connection ${CONNECTION_ID} (test-source)`);
    expect(boundary[0]).not.toContain(PROVIDER_ACCOUNT);
    expect(warned.lines.filter((line) => line.includes("attempt "))).toHaveLength(0);
  });

  it("a throttle on the first batch takes the ladder as before, and a fifth one fails the read", async () => {
    // Zero progress is not a boundary: a Connection whose quota is gone must fail and be seen to,
    // not complete with nothing every 45 seconds while paying a census each time.
    h = harness({ maxAttempts: 5 });
    let censuses = 0;
    h.registry.register(
      aCensusPlugin({
        errorClassifier: () => ({ kind: "throttled", reason: "rateLimitExceeded", retryAfterMs: 0 }),
        extractor: {
          census: async () => {
            censuses += 1;
            return (async function* () {
              for (const id of NINE) yield { sourceObjectId: id, kind: "note", version: "v1" };
            })();
          },
          fetchObject: async () => {
            throw new Error("403");
          },
        },
      }),
    );

    const outcome = await read();

    expect(censuses).toBe(5);
    expect(outcome.enumeration.result.outcome).toBe("failed");
    expect(outcome.enumeration.result).toMatchObject({ partialObjects: [] });
  });

  it("a stale credential after progress renews once, now, and completes with the portion", async () => {
    const fresh = sourceCredentialForTest({ connectionId: CONNECTION_ID, secret: JSON.stringify({ accessToken: "new" }) });
    h = harness({ renew: mintingRenewal(fresh) });
    let censuses = 0;
    h.registry.register(
      aCensusPlugin({
        authKind: {
          kind: "oauth2-refresh",
          authorizationEndpoint: "https://auth.test/a",
          tokenEndpoint: "https://auth.test/t",
          scopes: ["read"],
          oauthClient: { from: "config", key: "example" },
          apiHosts: ["api.test"],
        },
        errorClassifier: () => ({ kind: "credentialStale", reason: "401" }),
        extractor: {
          census: async () => {
            censuses += 1;
            return (async function* () {
              for (const id of NINE) yield { sourceObjectId: id, kind: "note", version: "v1" };
            })();
          },
          fetchObject: async (_session, _context, ref) => {
            if (ref.sourceObjectId === "f") throw new Error("401");
            return anEntity(ref.sourceObjectId);
          },
        },
      }),
    );

    const outcome = await read();

    // Renewed in this read — the next pulse would otherwise spend a census to find the dead token —
    // and no second census. The portion is the first batch and the rest of the second: a batch is
    // settled whole, so the bodies beside the refused one land with it.
    expect(h.renewals).toHaveLength(1);
    expect(censuses).toBe(1);
    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(objectsOf(outcome).map((object) => object.sourceObjectId)).toEqual(["a", "b", "c", "d", "e", "g", "h"]);
    expect(outcome.connectionBroken).toBe(false);
  });

  it("a fresh token refused at a boundary ends the read as the ladder would, and leaves the Connection active", async () => {
    // The boundary tells the renewal what the ladder tells it: attempt
    // 1's census is stale and the ladder renews; attempt 2 goes stale again after progress on the
    // token this read just minted, the renewal says it has not expired, and the read fails — the
    // portion is lost with it, and the Connection stays active.
    const fresh = sourceCredentialForTest({ connectionId: CONNECTION_ID, secret: JSON.stringify({ accessToken: "new" }) });
    h = harness({ renew: mintingRenewal(fresh) });
    let censuses = 0;
    h.registry.register(
      aCensusPlugin({
        authKind: {
          kind: "oauth2-refresh",
          authorizationEndpoint: "https://auth.test/a",
          tokenEndpoint: "https://auth.test/t",
          scopes: ["read"],
          oauthClient: { from: "config", key: "example" },
          apiHosts: ["api.test"],
        },
        errorClassifier: () => ({ kind: "credentialStale", reason: "401" }),
        extractor: {
          census: async () => {
            censuses += 1;
            if (censuses === 1) throw new Error("401");
            return (async function* () {
              for (const id of NINE) yield { sourceObjectId: id, kind: "note", version: "v1" };
            })();
          },
          fetchObject: async (_session, _context, ref) => {
            if (ref.sourceObjectId === "f") throw new Error("401");
            return anEntity(ref.sourceObjectId);
          },
        },
      }),
    );

    const outcome = await read();

    expect(h.renewalRequests[1]?.current).toBe(fresh);
    expect(censuses).toBe(2);
    expect(outcome.connectionBroken).toBe(false);
    expect(outcome.enumeration.result.outcome).toBe("failed");
    expect(outcome.enumeration.result).toMatchObject({ partialObjects: [] });
  });

  it("a read-wide retry after progress completes with the portion, and pauses nothing", async () => {
    const { budget, paused } = recording();
    h = harness({ budget });
    let censuses = 0;
    h.registry.register(
      aCensusPlugin({
        errorClassifier: () => ({ kind: "retry", reason: "503" }),
        extractor: {
          census: async () => {
            censuses += 1;
            return (async function* () {
              for (const id of NINE) yield { sourceObjectId: id, kind: "note", version: "v1" };
            })();
          },
          fetchObject: async (_session, _context, ref) => {
            // Not wrapped in `ObjectReadFailure`: the Extractor did not say it was about one object.
            if (ref.sourceObjectId === "f") throw new Error("503");
            return anEntity(ref.sourceObjectId);
          },
        },
      }),
    );
    const warned = capture("warn");

    const outcome = await read().finally(() => warned.restore());

    expect(censuses).toBe(1);
    expect(paused).toEqual([]);
    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(objectsOf(outcome).map((object) => object.sourceObjectId)).toEqual(["a", "b", "c", "d", "e", "g", "h"]);
    expect(outcome.cursor).toBeUndefined();
    const boundary = warned.lines.filter((line) => line.includes("the body pass ended retry"));
    expect(boundary).toHaveLength(1);
    expect(boundary[0]).toContain("bucket not paused, the portion lands and the next pulse continues");
  });

  it("a fatal after progress still fails the read, and the portion is lost", async () => {
    // The failing outcomes are not boundaries: a read that
    // is going to fail is seen to fail, and a failed read carries no objects to land by contract —
    // the bytes it stored stay in the Buffer unreferenced, for the sweep.
    h.registry.register(
      aCensusPlugin({
        errorClassifier: () => ({ kind: "fatal", reason: "400 failedPrecondition" }),
        extractor: {
          census: async () =>
            (async function* () {
              for (const id of NINE) yield { sourceObjectId: id, kind: "note", version: "v1" };
            })(),
          fetchObject: async (_session, _context, ref) => {
            if (ref.sourceObjectId === "f") throw new Error("400");
            return anEntity(ref.sourceObjectId);
          },
        },
      }),
    );

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("failed");
    expect(outcome.enumeration.result).toMatchObject({ reason: "400 failedPrecondition" });
    expect(outcome.enumeration.result).toMatchObject({ partialObjects: [] });
  });
});

/**
 * **The census body pass is a sliding window of four, not batches**.
 *
 * Each of `PROVIDER_CONCURRENCY` workers checks the bounds, fetches, exports, stores and takes the
 * next; bytes never outlive their own worker's turn. What stops the pass — the clock, the byte
 * ceiling, the signal, a read-wide failure, a store that failed — stops new items only, and what is
 * in flight finishes.
 */
describe("the census body pass as a sliding window", () => {
  const ids = (count: number): string[] => Array.from({ length: count }, (_, index) => `n${index}`);
  const censusOf = (names: readonly string[]) => async () =>
    (async function* () {
      for (const id of names) yield { sourceObjectId: id, kind: "note", version: "v1" };
    })();
  const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("does not let one slow body hold the other three slots", async () => {
    let releaseSlow: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let slowLanded = false;
    const storedBeforeSlow: string[] = [];
    h.registry.register(
      aCensusPlugin({
        extractor: {
          census: censusOf(ids(8)),
          fetchObject: async (_session, _context, ref) => {
            if (ref.sourceObjectId === "n0") {
              await slow;
              slowLanded = true;
            }
            return anEntity(ref.sourceObjectId);
          },
        },
      }),
    );
    // A batch would wait for `n0` before storing anything; the fallback keeps that failure a failure
    // rather than a hang.
    const fallback = setTimeout(releaseSlow, 200);
    const store = async (file: ExportedFile): Promise<void> => {
      if (!slowLanded) storedBeforeSlow.push(file.object.sourceObjectId);
      if (storedBeforeSlow.length === 7) releaseSlow();
    };

    const outcome = await h.runtime.read(scope, { connectionId: CONNECTION_ID, store }).finally(() => clearTimeout(fallback));

    // Every other body — the rest of the first four *and* the four after them — landed while `n0` was out.
    expect(storedBeforeSlow.sort()).toEqual(["n1", "n2", "n3", "n4", "n5", "n6", "n7"]);
    expect(objectsOf(outcome).map((object) => object.sourceObjectId)).toEqual(ids(8));
  });

  it("stops taking bodies at the byte ceiling, and the overshoot is only what was in flight", async () => {
    // Every file is 1 KiB and the ceiling 2.5 KiB: the third landed file reaches it, the three bodies
    // in flight at that moment still land, and no seventh is asked for.
    h = harness({ bounds: { bodyFetchBudgetBytes: 2.5 * 1024 } });
    const fetched: string[] = [];
    h.registry.register(
      aCensusPlugin({
        extractor: {
          census: async (session) => {
            session.recordCursor("history-42");
            return censusOf(ids(12))();
          },
          fetchObject: async (_session, _context, ref) => {
            fetched.push(ref.sourceObjectId);
            await tick(1);
            return anEntity(ref.sourceObjectId);
          },
        },
        normalizer: (entity) =>
          normalizeToOneFile(entity).map((file) => ({ segments: file.segments, kind: file.kind, content: new Uint8Array(1024) })),
      }),
    );

    const outcome = await read();
    const result = outcome.enumeration.result;
    if (result.outcome !== "completed") throw new Error(result.reason);

    expect(fetched).toEqual(ids(6));
    expect(h.stored).toHaveLength(6);
    expect(objectsOf(outcome).map((object) => object.sourceObjectId)).toEqual(ids(6));
    // A pass the ceiling cut short is a portion: the census stands, the position is withheld.
    expect(result.census).toHaveLength(12);
    expect(outcome.cursor).toBeUndefined();
  });

  it("stops issuing at a read-wide failure, lets what is in flight finish, and ranks what finished", async () => {
    // `n1` refuses with a `retry` at once; `n2` refuses a moment later with a `throttled`, which
    // outranks it. `n0` and `n3` are slow and land. Nothing past the first four is asked for, and the
    // reaction is the throttle's, whichever arrived first.
    const { budget, paused } = (() => {
      const recorded: string[] = [];
      const recording: RequestBudget = {
        spend: async () => undefined,
        pause: (key) => {
          recorded.push(budgetKeyOf(key));
        },
      };
      return { budget: recording, paused: recorded };
    })();
    h = harness({ budget });
    const fetched: string[] = [];
    h.registry.register(
      aCensusPlugin({
        errorClassifier: (error) =>
          String(error).includes("429")
            ? { kind: "throttled", reason: "rateLimitExceeded", retryAfterMs: 1_000 }
            : { kind: "retry", reason: String(error) },
        extractor: {
          census: censusOf(ids(8)),
          fetchObject: async (_session, _context, ref) => {
            fetched.push(ref.sourceObjectId);
            if (ref.sourceObjectId === "n1") throw new Error("503");
            if (ref.sourceObjectId === "n2") {
              await tick(1);
              throw new Error("429");
            }
            await tick(10);
            return anEntity(ref.sourceObjectId);
          },
        },
      }),
    );

    const outcome = await read();

    expect(fetched).toEqual(ids(4));
    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(objectsOf(outcome).map((object) => object.sourceObjectId)).toEqual(["n0", "n3"]);
    expect(paused).toEqual([`test-provider:${PROVIDER_ACCOUNT}`]);
    expect(outcome.cursor).toBeUndefined();
  });

  it("stops issuing when a store fails, lets the stores in flight finish, and fails as the Buffer's", async () => {
    const errorClassifier = vi.fn((): SourceOutcome => ({ kind: "retry", reason: "503" }));
    const fetched: string[] = [];
    const stored: string[] = [];
    h.registry.register(
      aCensusPlugin({
        errorClassifier,
        extractor: {
          census: censusOf(ids(8)),
          fetchObject: async (_session, _context, ref) => {
            fetched.push(ref.sourceObjectId);
            return anEntity(ref.sourceObjectId);
          },
        },
      }),
    );
    errorClassifier.mockClear();
    const store = async (file: ExportedFile): Promise<void> => {
      if (file.object.sourceObjectId === "n1") throw new Error("minio is down");
      await tick(5);
      stored.push(file.object.sourceObjectId);
    };

    await expect(h.runtime.read(scope, { connectionId: CONNECTION_ID, store })).rejects.toBeInstanceOf(BufferStoreFailed);

    expect(fetched).toEqual(ids(4));
    expect(stored.sort()).toEqual(["n0", "n2", "n3"]);
    expect(errorClassifier).not.toHaveBeenCalled();
  });
});

/**
 * **Progress on the Connection card, written only by the runtime**.
 *
 * Every test here hangs off the **runtime**, not off any Source: the whole claim of the contract is
 * that *no plugin participates*, so a test that needed a plugin to opt in would be testing something
 * else. The plugins below are the same doubles the rest of this file uses, unchanged.
 */
describe("what a read publishes about itself", () => {
  /** Records every publish rather than only the last, because the *sequence* is most of the contract. */
  function recordingProgress(options: { readonly failing?: boolean; readonly wedged?: boolean } = {}): {
    readonly store: ReadProgressStore;
    readonly published: ReadProgressRecord[];
    readonly cleared: string[];
  } {
    const published: ReadProgressRecord[] = [];
    const cleared: string[] = [];
    const refuse = async (): Promise<never> => {
      throw new Error("Redis is gone");
    };
    // A store that never settles is the honest shape of an unreachable Redis behind ioredis's
    // offline queue: a command issued to a downed server is neither sent nor rejected.
    const never = (): Promise<never> => new Promise(() => undefined);
    return {
      published,
      cleared,
      store: {
        publish: async (_vaultId, _connectionId, record) => {
          if (options.wedged) return never();
          if (options.failing) return refuse();
          published.push(record);
        },
        clear: async (_vaultId, connectionId) => {
          if (options.wedged) return never();
          if (options.failing) return refuse();
          cleared.push(connectionId);
        },
        read: async () => new Map(),
        describe: () => "recording",
      },
    };
  }

  it("publishes nothing at all for a census that declines — one call, one unit, zero writes", async () => {
    // A quiescence token that has not moved means there was no work, and a
    // progress line over that would be a claim of work where there was none. The laziness makes it
    // automatic rather than a special case: the phase is *remembered* when it is set and *published*
    // on the first tick, so a decline, an empty walk and a Connection waiting its turn all publish
    // the same thing.
    const progress = recordingProgress();
    const h2 = harness({ progress: progress.store });
    h2.registry.register(aCensusPlugin({ extractor: { census: async () => undefined } }));

    await h2.runtime.read(scope, { connectionId: CONNECTION_ID, store: h2.store });

    expect(progress.published).toEqual([]);
  });

  it("publishes nothing for a walk that yields nothing", async () => {
    const progress = recordingProgress();
    const h2 = harness({ progress: progress.store });
    h2.registry.register(
      aTestPlugin({
        extractor: {
          enumerate: async function* () {
            // Nothing at all — a Source with an empty corpus, which is not a Source doing work.
          },
        },
      }),
    );

    await h2.runtime.read(scope, { connectionId: CONNECTION_ID, store: h2.store });

    expect(progress.published).toEqual([]);
  });

  it("counts one Source object at a time in both phases, and never a file", async () => {
    // The unit is the Entity, not the file the Normalizer makes of it — a Normalizer emitting three
    // files is not three units of progress, and the file count is its own line on the card.
    const progress = recordingProgress();
    const h2 = harness({ progress: progress.store });
    h2.registry.register(
      aCensusPlugin({
        extractor: {
          census: async () =>
            (async function* () {
              for (const id of ["a", "b", "c"]) yield { sourceObjectId: id, kind: "note", version: "v1" };
            })(),
        },
      }),
    );

    await h2.runtime.read(scope, { connectionId: CONNECTION_ID, store: h2.store });

    // Listing first, then fetching, and every number on the way is a count of Source objects.
    expect(progress.published.map((record) => record.phase)).toEqual(["listing", "fetching"]);
    // ⚠ The denominator is what the census **walked** — a number this runtime counted one line
    // above, never an estimate — and `done` starts at what the version diff says is already held,
    // which with no stored versions is zero. Three objects become three files here, and the
    // denominator is three either way: a Normalizer emitting several files per object is not
    // several units of progress.
    expect(progress.published.at(-1)).toMatchObject({ phase: "fetching", of: 3, done: 0 });
    // Listing has no denominator and must not invent one.
    expect(progress.published[0]).toMatchObject({ phase: "listing", of: null });
  });

  it("reports a pushOnly read as a walk: listing, no denominator, ticks from the first Entity", async () => {
    // What a push Source
    // walks is its own store, and the runtime reports it exactly as any walk — nothing in the plugin
    // touches the reporter. (Later ticks fall inside the write throttle; the first is published.)
    const progress = recordingProgress();
    const h2 = harness({ progress: progress.store });
    h2.registry.register(
      aTestPlugin({
        ...A_PUSH_SOURCE,
        extractor: {
          enumerate: async function* () {
            for (const id of ["day-1", "day-2", "readme"]) yield anEntity(id);
          },
        },
      }),
    );

    await h2.runtime.read(scope, { connectionId: CONNECTION_ID, cursor: "4242", store: h2.store });

    expect(progress.published.length).toBeGreaterThan(0);
    // `requests` counts provider responses only: reading the store is not one.
    for (const record of progress.published) expect(record).toMatchObject({ phase: "listing", of: null, requests: 0 });
    expect(progress.published[0]?.done).toBe(1);
    expect(progress.cleared).toEqual([CONNECTION_ID]);
  });

  it("publishes a denominator the moment the body pass begins, bypassing the write throttle", async () => {
    // ⚠  Two writes bypass the throttle: a change of phase, and a change of the
    // denominator. Both change what the card *says*, and swallowing them for two seconds would show
    // a determinate number under a listing sentence.
    const progress = recordingProgress();
    const h2 = harness({ progress: progress.store });
    h2.registry.register(
      aCensusPlugin({
        extractor: {
          census: async () =>
            (async function* () {
              yield { sourceObjectId: "a", kind: "note", version: "v1" };
            })(),
        },
      }),
    );

    await h2.runtime.read(scope, { connectionId: CONNECTION_ID, store: h2.store });

    const fetching = progress.published.filter((record) => record.phase === "fetching");
    expect(fetching.length).toBeGreaterThan(0);
    expect(fetching[0]?.of).toBe(1);
  });

  it("carries the skipped count in the stored record, and the card never sees it", async () => {
    // A writer with no reader for one release, with the runtime's own log line as the
    // interim reader. It is stored so it exists to be read; it is off the wire because the card's
    // vocabulary is a short closed list and growing it needs its own ruling.
    const progress = recordingProgress();
    const h2 = harness({ progress: progress.store });
    h2.registry.register(
      aCensusPlugin({
        extractor: {
          census: async () =>
            (async function* () {
              for (const id of ["a", "b"]) yield { sourceObjectId: id, kind: "note", version: "v1" };
            })(),
          fetchObject: async (_session, _context, ref) => {
            if (ref.sourceObjectId === "b") throw new ObjectReadFailure({ kind: "forbidden", reason: "403" }, "b");
            return anEntity(ref.sourceObjectId);
          },
        },
      }),
    );

    await h2.runtime.read(scope, { connectionId: CONNECTION_ID, store: h2.store });

    const last = progress.published.at(-1);
    expect(last).toBeDefined();
    expect(typeof last?.skipped).toBe("number");
    // The shaping for a card drops it, and that is the one place the two shapes meet.
    expect(progressForCard(last, new Date(last?.movedAt ?? 0), 30)).not.toHaveProperty("skipped");
  });

  it("deletes the record on the way out, whichever way the read leaves", async () => {
    // A `finally` around the whole attempt loop and not two calls in `#completed` and `#failed`:
    // one exit for every way out, including the ways that throw past both.
    const progress = recordingProgress();
    const h2 = harness({ progress: progress.store });
    h2.registry.register(
      aCensusPlugin({
        extractor: {
          census: async () =>
            (async function* () {
              yield { sourceObjectId: "a", kind: "note", version: "v1" };
            })(),
        },
      }),
    );

    await h2.runtime.read(scope, { connectionId: CONNECTION_ID, store: h2.store });

    expect(progress.cleared).toEqual([CONNECTION_ID]);
  });

  it("completes a read with the store failing every call", async () => {
    // Rule 1: the write is never awaited on the read's critical path and every failure is swallowed.
    // `RedisRequestBudget`'s header prices the alternative exactly — a Vault whose pulse says
    // *reading*, forever.
    const progress = recordingProgress({ failing: true });
    const h2 = harness({ progress: progress.store });
    h2.registry.register(
      aCensusPlugin({
        extractor: {
          census: async () =>
            (async function* () {
              yield { sourceObjectId: "a", kind: "note", version: "v1" };
            })(),
        },
      }),
    );

    const outcome = await h2.runtime.read(scope, { connectionId: CONNECTION_ID, store: h2.store });

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(objectsOf(outcome).length).toBe(1);
  });

  it("⚠ completes a read with Redis entirely gone — the store removed mid-read, answering nothing ever", async () => {
    // The failure mode that matters is not a store that *rejects* but one that never answers:
    // ioredis's offline queue holds a command issued to a downed server for as long as it takes to
    // reconnect, which is unbounded. A write that is awaited there is a wedged read, and a wedged
    // read holds one of four worker slots through SIGTERM, the grace period and the SIGKILL.
    const progress = recordingProgress();
    const h2 = harness({ progress: progress.store });
    let removed = false;
    h2.registry.register(
      aCensusPlugin({
        extractor: {
          census: async () =>
            (async function* () {
              for (const id of ["a", "b", "c", "d"]) yield { sourceObjectId: id, kind: "note", version: "v1" };
            })(),
          fetchObject: async (_session, _context, ref) => {
            if (!removed) {
              // Redis vanishes here: from now on every publish and the final clear hang forever.
              removed = true;
              wedge(progress.store);
            }
            return anEntity(ref.sourceObjectId);
          },
        },
      }),
    );

    const outcome = await h2.runtime.read(scope, { connectionId: CONNECTION_ID, store: h2.store });

    expect(removed).toBe(true);
    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(objectsOf(outcome).length).toBe(4);
  });

  /** Replaces a store's two writers with calls that never settle — Redis, gone, mid-read. */
  function wedge(store: ReadProgressStore): void {
    const never = (): Promise<never> => new Promise(() => undefined);
    Object.assign(store, { publish: never, clear: never });
  }
});

describe("a push Source's received-content store", () => {
  const runtimeOver = (registry: SourceRegistry, received?: ReceivedContentStore): SourceRuntime =>
    new SourceRuntime(
      registry,
      {} as never,
      {} as never,
      new Exporter(),
      new InMemoryRequestBudget({ now: () => 0, sleep: async () => undefined }),
      new ExponentialBackoffRetryPolicy({ maxAttempts: 1, baseDelayMs: 0, random: () => 0 }),
      {} as never,
      new InMemoryReadProgress(),
      undefined,
      received,
    );

  it("is refused at boot when a pushOnly Source is registered and the store is not wired", () => {
    // Every read of such a Source would fail with TransportNotAvailable;
    // a process that looks healthy until a pulse is the thing this refuses.
    const registry = new SourceRegistry();
    registry.register(aTestPlugin({ ...A_PUSH_SOURCE }));

    expect(() => runtimeOver(registry).onApplicationBootstrap()).toThrow(/pushOnly Source that reads nothing else/);
    expect(() => runtimeOver(registry, {} as ReceivedContentStore).onApplicationBootstrap()).not.toThrow();
  });

  it("is not asked for when no pushOnly Source is registered", () => {
    const registry = new SourceRegistry();
    registry.register(aTestPlugin());

    expect(() => runtimeOver(registry).onApplicationBootstrap()).not.toThrow();
  });
});

describe("the probe — does the provider take this token, as the bound account", () => {
  // The renewal asks it about every token it mints,
  // and the operator's way back asks it about the stored one.
  const connection = {
    id: CONNECTION_ID,
    vaultId: VAULT_ID,
    sourceType: "test-source",
    pathName: CONNECTION_NAME,
    accountLabel: CONNECTION_NAME,
    config: { folder: "fixture" },
    state: "needs_reconnect",
    providerAccountId: PROVIDER_ACCOUNT,
    credentialOwnerId: null,
    connectedAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
  } as never;
  const probe = (overrides: TestPluginOverrides): Promise<void> => {
    const h = harness();
    h.registry.register(aTestPlugin({ authKind: RENEWABLE, ...overrides }));
    return h.runtime.probeAccessToken(scope, connection, "a-token");
  };
  const answering = (account: string): TestPluginOverrides => ({
    providerAccount: async () => ({ account, credentialOwner: null, accountName: null }),
  });

  it("resolves when the provider answers for the bound account", async () => {
    await expect(probe(answering(PROVIDER_ACCOUNT))).resolves.toBeUndefined();
  });

  it("refuses a changed or absent principal even when the corpus account is unchanged", async () => {
    for (const credentialOwner of ["different-principal", null]) {
      const runtime = harness();
      runtime.registry.register(aTestPlugin({ authKind: RENEWABLE, providerAccount: async () => ({ account: PROVIDER_ACCOUNT, credentialOwner, accountName: null }) }));
      await expect(runtime.runtime.probeAccessToken(scope, { ...connection as object, credentialOwnerId: "original-principal" } as never, "a-token")).rejects.toBeInstanceOf(CredentialProbeRefused);
    }
  });

  it("refuses an answer for another account", async () => {
    await expect(probe(answering("somebody-else@example.test"))).rejects.toBeInstanceOf(CredentialProbeRefused);
  });

  it("refuses a token the plugin's classifier calls stale", async () => {
    const refused = probe({
      errorClassifier: () => ({ kind: "credentialStale", reason: "401" }),
      providerAccount: async () => {
        throw new Error("401");
      },
    });
    await expect(refused).rejects.toBeInstanceOf(CredentialProbeRefused);
  });

  it("throws what it met, not a refusal, when it could not tell", async () => {
    const outage = new Error("503");
    const unsure = probe({
      errorClassifier: () => ({ kind: "retry", reason: "503" }),
      providerAccount: async () => {
        throw outage;
      },
    });
    await expect(unsure).rejects.toBe(outage);
  });
});

describe("portions while a read runs", () => {
  const MINUTE = 60_000;
  const bounds: ReadBounds = { firstPortionMs: MINUTE, portionEveryMs: 5 * MINUTE };

  /** A walk that moves the clock to each offset (in minutes) before it yields that object. */
  const aWalkAt = (steps: readonly (readonly [string, number])[], thenThrow = false) =>
    aTestPlugin({
      extractor: {
        enumerate: async function* () {
          const start = Date.now();
          for (const [id, minutes] of steps) {
            vi.setSystemTime(start + minutes * MINUTE);
            yield anEntity(id);
          }
          if (thenThrow) throw new Error("the provider fell over");
        },
      },
    });

  const readLanding = (landed: string[][], live = true) =>
    h.runtime.read(scope, {
      connectionId: CONNECTION_ID,
      store: h.store,
      landPortion: async (objects) => {
        landed.push(objects.map((object) => object.sourceObjectId));
        return live;
      },
    });

  it("lands the first portion after a minute, then one every five, checked after each store", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      h = harness({ bounds });
      h.registry.register(aWalkAt([["a", 0], ["b", 0.5], ["c", 1.1], ["d", 3], ["e", 6.2], ["f", 6.5]]));
      const landed: string[][] = [];

      const outcome = await readLanding(landed);

      // `c` is the first store past a minute, `e` the first past five more; `f` is left to the final
      // land, which gets the whole pass as before.
      expect(landed).toEqual([["a", "b", "c"], ["d", "e"]]);
      expect(objectsOf(outcome).map((object) => object.sourceObjectId)).toEqual(["a", "b", "c", "d", "e", "f"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lands the tail of a read that fails", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      h = harness({ bounds, maxAttempts: 1 });
      h.registry.register(aWalkAt([["a", 0], ["b", 2], ["c", 2.5]], true));
      const landed: string[][] = [];

      const outcome = await readLanding(landed);

      expect(outcome.enumeration.result.outcome).toBe("failed");
      expect(landed).toEqual([["a", "b"], ["c"]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lands the tail of a read that broke the Connection, which came under the same credential", async () => {
    h = harness({ bounds });
    h.registry.register(
      aTestPlugin({
        errorClassifier: () => ({ kind: "needsReconnect", reason: "the grant was revoked" }),
        extractor: {
          enumerate: async function* () {
            yield anEntity("a");
            throw new Error("401");
          },
        },
      }),
    );
    const landed: string[][] = [];

    const outcome = await readLanding(landed);

    expect(outcome.connectionBroken).toBe(true);
    expect(landed).toEqual([["a"]]);
  });

  it("still reports the provider's failure when the tail itself does not land", async () => {
    h = harness({ bounds, maxAttempts: 1 });
    h.registry.register(aWalkAt([["a", 0]], true));

    const outcome = await h.runtime.read(scope, {
      connectionId: CONNECTION_ID,
      store: h.store,
      landPortion: async () => {
        throw new Error("the database went away");
      },
    });

    expect(outcome.enumeration.result.outcome).toBe("failed");
  });

  it("lands no tail when the store failed", async () => {
    h = harness({ bounds: { firstPortionMs: 0, portionEveryMs: 0 } });
    h.registry.register(aWalkAt([["a", 0], ["b", 0]]));
    const landed: string[][] = [];
    let stores = 0;

    await expect(
      h.runtime.read(scope, {
        connectionId: CONNECTION_ID,
        store: async () => {
          stores += 1;
          if (stores === 2) throw new Error("minio is down");
        },
        landPortion: async (objects) => {
          landed.push(objects.map((object) => object.sourceObjectId));
          return true;
        },
      }),
    ).rejects.toBeInstanceOf(BufferStoreFailed);
    expect(landed).toEqual([["a"]]);
  });

  it("never lands part of one Entity's files", async () => {
    // A census stamps every file of an Entity with the entry's version, so a portion holding the
    // first file only would make the next diff call the entry unchanged and never fetch the second.
    h = harness({ bounds: { firstPortionMs: 0, portionEveryMs: 0 } });
    h.registry.register(
      aTestPlugin({
        normalizer: (entity) => [
          ...normalizeToOneFile(entity),
          ...normalizeToOneFile(entity).map((file) => ({ ...file, kind: "attachment", segments: [...file.segments.slice(0, -1), `x-${file.segments.at(-1)}`] })),
        ],
        extractor: {
          enumerate: async function* () {
            yield anEntity("a");
          },
        },
      }),
    );
    const landed: string[][] = [];
    let stores = 0;

    await expect(
      h.runtime.read(scope, {
        connectionId: CONNECTION_ID,
        store: async () => {
          stores += 1;
          if (stores === 2) throw new Error("minio is down");
        },
        landPortion: async (objects) => {
          landed.push(objects.map((object) => object.kind));
          return true;
        },
      }),
    ).rejects.toBeInstanceOf(BufferStoreFailed);
    expect(landed).toEqual([]);
  });

  it("stops the read when a portion finds the Connection gone", async () => {
    h = harness({ bounds: { firstPortionMs: 0, portionEveryMs: 0 } });
    const asked: string[] = [];
    h.registry.register(
      aTestPlugin({
        extractor: {
          enumerate: async function* () {
            for (const id of ["a", "b", "c"]) {
              asked.push(id);
              yield anEntity(id);
            }
          },
        },
      }),
    );

    await expect(readLanding([], false)).rejects.toBeInstanceOf(ConnectionNoLongerLive);
    expect(asked).toEqual(["a"]);
  });

  it("starts a census's clock at its body pass, not at its listing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      h = harness({ bounds });
      h.registry.register(
        aCensusPlugin({
          extractor: {
            census: async () =>
              (async function* () {
                // A listing that takes ten minutes lands nothing and starts no clock.
                vi.setSystemTime(Date.now() + 10 * MINUTE);
                for (const id of ["a", "b"]) yield { sourceObjectId: id, kind: "note", version: "v1" };
              })(),
            fetchObject: async (_session, _context, ref) => {
              if (ref.sourceObjectId === "b") {
                // Two minutes pass once `a` is stored, so `b` is the store that finds a portion due.
                while (!h.stored.some((file) => file.object.sourceObjectId === "a")) {
                  await new Promise((resolve) => setImmediate(resolve));
                }
                vi.setSystemTime(Date.now() + 2 * MINUTE);
              }
              return anEntity(ref.sourceObjectId);
            },
          },
        }),
      );
      const landed: string[][] = [];

      await readLanding(landed);

      // `a` stored at the body pass's start, `b` two minutes in: one portion, and it carries the
      // census's version, so the next diff finds both unchanged.
      expect(landed).toEqual([["a", "b"]]);
    } finally {
      vi.useRealTimers();
    }
  });
});


it("Account deletion stops the next Entity, lands safe partial files, and never calls the provider classifier", async () => {
  let active = true;
  const h = harness({access: {assertVault: async () => {if (!active) throw new AccountDeleting();}}});
  const classifier = vi.fn(() => ({kind: "needsReconnect" as const, reason: "wrong"}));
  let taken = 0;
  h.registry.register(aTestPlugin({extractor: {async *enumerate() {
    taken += 1; yield anEntity("first");
    taken += 1; yield anEntity("second");
  }}, errorClassifier: classifier}));
  classifier.mockClear();
  const landed: string[] = [];
  await expect(h.runtime.read(scope, {connectionId: CONNECTION_ID,
    store: async (file) => {await h.store(file); active = false;},
    landPortion: async (objects) => {landed.push(...objects.map((object) => object.sourceObjectId)); return true;},
  })).rejects.toBeInstanceOf(AccountDeleting);
  expect(taken).toBe(1);
  expect(h.stored).toHaveLength(1);
  expect(landed).toEqual(["first"]);
  expect(classifier).not.toHaveBeenCalled();
  expect(h.needsReconnect).toEqual([]);
});


it("Account deletion in an addressed batch retains every completely stored Entity and never classifies access as a Source failure", async () => {
  let active = true;
  const refused = new AccountDeleting();
  const h = harness({access: {assertVault: async () => {if (!active) throw refused;}}});
  const classifier = vi.fn(() => ({kind: "needsReconnect" as const, reason: "wrong"}));
  let fetched = 0;
  const plugin = aTestPlugin({errorClassifier: classifier});
  h.registry.register({...plugin, prepare: "byObject", extractor: {
    ...plugin.extractor,
    async fetchObject(_session: unknown, _context: unknown, ref: {sourceObjectId: string}) {
      fetched += 1;
      if (ref.sourceObjectId !== "first") {
        while (active) await new Promise(resolve => setTimeout(resolve, 1));
        throw refused;
      }
      return anEntity("first");
    },
  }} as SourcePlugin);
  classifier.mockClear();
  const landed: string[] = [];
  await expect(h.runtime.readObjects(scope, CONNECTION_ID,
    [{sourceObjectId: "first", kind: "note"}, {sourceObjectId: "second", kind: "note"}],
    async file => {await h.store(file); active = false;},
    async objects => {landed.push(...objects.map(object => object.sourceObjectId));},
  )).rejects.toBe(refused);
  expect(fetched).toBe(2);
  expect(h.stored).toHaveLength(1);
  expect(landed).toEqual(["first"]);
  expect(classifier).not.toHaveBeenCalled();
  expect(h.needsReconnect).toEqual([]);
});


describe("push parent results and durable receive proof", () => {
  const day = { fileKey: 1, topicId: null, day: "2026-10-16", firstChange: "1" };
  const received = { day, snapshotRevision: "snapshot-v1" };
  const parent = { sourceObjectId: "parent", kind: "note" };
  const child = { sourceObjectId: "child", kind: "note" };
  const pushHarness = (options: Parameters<typeof harness>[0] = {}, days = [day]) => harness({ ...options,
    received: { open: () => ({ changes: async () => ({ days, horizon: "2" }) }) } as unknown as ReceivedContentStore });

  it("durably publishes text before child failure, deduplicates ownership and carries pending receive progress", async () => {
    h = pushHarness();
    const landed: string[] = [];
    h.registry.register(aTestPlugin({ ...A_PUSH_SOURCE, prepare: "byObject", errorClassifier: () => ({ kind: "retry", reason: "file unavailable" }), extractor: {
      enumerate: async function* () { throw new Error("legacy walk must not run"); }, fetchObject: async () => anEntity("parent"),
      enumerateParents: async function* (session) {
        await session.received().changes(undefined);
        yield { parent, received, results: (async function* () {
          yield { kind: "entity" as const, entity: anEntity("parent", "message text"), version: null };
          expect(landed).toEqual(["parent"]);
          yield { kind: "entity" as const, entity: anEntity("child"), version: "child-v1" };
          yield { kind: "membership" as const, parent, child };
          yield { kind: "membership" as const, parent, child };
          yield { kind: "failure" as const, ref: child, error: new Error("raw file failure") };
          yield { kind: "complete" as const, parent, settlement: null };
        })() };
        session.recordCursor("received:2,debt:parent");
      },
    } }));
    const outcome = await h.runtime.read(scope, { connectionId: CONNECTION_ID, store: h.store,
      landPortion: async (objects) => { landed.push(...objects.map((object) => object.sourceObjectId)); return true; } });
    expect(outcome.enumeration.result).toMatchObject({ outcome: "completed", coverage: "incremental", durableReceivedProgress: true,
      memberships: [{ parent: { ...parent, sourceType: "test-source" }, child: { ...child, sourceType: "test-source" } }],
      parentCompletions: [{ settlement: null, expectedPendingParent: { sourceVersion: null }, received }] });
    expect(outcome.cursor).toBe("received:2,debt:parent");
    expect(h.stored.map((file) => file.object.sourceObjectId)).toEqual(["parent", "child"]);
  });

  it.each(["missing-render", "unvisited-change"])("withholds receive progress for %s", async (failure) => {
    h = pushHarness({}, failure === "unvisited-change" ? [day, { ...day, day: "2026-10-17" }] : [day]);
    h.registry.register(aTestPlugin({ ...A_PUSH_SOURCE, prepare: "byObject", extractor: { enumerate: async function* () {}, fetchObject: async () => anEntity("parent"),
      enumerateParents: async function* (session) {
        await session.received().changes(undefined);
        yield { parent, received, results: (async function* () {
          if (failure !== "missing-render") yield { kind: "entity" as const, entity: anEntity("parent"), version: null };
          yield { kind: "complete" as const, parent, settlement: null };
        })() };
        session.recordCursor("must-not-advance");
      },
    } }));
    expect((await read()).cursor).toBeUndefined();
  });

  it("checks byte limits inside a parent and leaves its rendered prefix durable", async () => {
    h = pushHarness({ bounds: { bodyFetchBudgetBytes: 5 } });
    const landed: string[] = [];
    h.registry.register(aTestPlugin({ ...A_PUSH_SOURCE, prepare: "byObject", extractor: { enumerate: async function* () {}, fetchObject: async () => anEntity("parent"),
      enumerateParents: async function* (session) {
        await session.received().changes(undefined);
        yield { parent, received, results: (async function* () {
          yield { kind: "entity" as const, entity: anEntity("parent", "message text"), version: null };
          throw new Error("must stop before child work");
        })() };
        session.recordCursor("must-not-advance");
      },
    } }));
    const outcome = await h.runtime.read(scope, { connectionId: CONNECTION_ID, store: h.store,
      landPortion: async (objects) => { landed.push(...objects.map((object) => object.sourceObjectId)); return true; } });
    expect(outcome.cursor).toBeUndefined();
    expect(landed).toEqual(["parent"]);
  });

  it("keeps an exact completed received prefix checkpoint when the next parent exhausts the byte bound", async () => {
    const nextDay = { ...day, day: "2026-10-17", firstChange: "2" };
    h = pushHarness({ bounds: { bodyFetchBudgetBytes: 5 } }, [day, nextDay]);
    h.registry.register(aTestPlugin({ ...A_PUSH_SOURCE, prepare: "byObject", extractor: { enumerate: async function* () {}, fetchObject: async () => anEntity("parent"),
      enumerateParents: async function* (session) {
        await session.received().changes(undefined);
        yield { parent, received, checkpoint: { cursor: "pinned-since:0,ceiling:3,after:1", through: day }, results: (async function* () {
          yield { kind: "entity" as const, entity: anEntity("parent", "a"), version: null };
          yield { kind: "complete" as const, parent, settlement: null };
        })() };
        yield { parent: child, received: { day: nextDay, snapshotRevision: "next" }, results: (async function* () {
          yield { kind: "entity" as const, entity: anEntity("child", "exceeds the byte bound"), version: null };
          yield { kind: "complete" as const, parent: child, settlement: null };
        })() };
        session.recordCursor("unsafe-whole-page");
      },
    } }));
    const outcome = await read();
    expect(outcome.cursor).toBe("pinned-since:0,ceiling:3,after:1");
    expect(outcome.bodyFetchTruncated).toBe(true);
    expect(outcome.enumeration.result).toMatchObject({ durableReceivedProgress: true, parentCompletions: [{ parent: { ...parent, sourceType: "test-source" } }] });
  });

  it.each(["missing-render", "wrong-marker", "unreturned-day", "wrong-receipt", "skipped-prefix"])("refuses a received checkpoint with %s", async (failure) => {
    const nextDay = { ...day, day: "2026-10-17", firstChange: "2" };
    h = pushHarness({ bounds: { bodyFetchBudgetBytes: 5 } }, [day, nextDay]);
    const actualDay = failure === "skipped-prefix" ? nextDay : day;
    const through = failure === "wrong-marker" ? { ...day, firstChange: "999" } : failure === "unreturned-day" ? { ...day, day: "2026-10-18" } : actualDay;
    h.registry.register(aTestPlugin({ ...A_PUSH_SOURCE, prepare: "byObject", extractor: { enumerate: async function* () {}, fetchObject: async () => anEntity("parent"),
      enumerateParents: async function* (session) {
        await session.received().changes(undefined);
        yield { parent, received: { ...received, day: failure === "wrong-receipt" ? nextDay : actualDay }, checkpoint: { cursor: "unsafe-prefix", through }, results: (async function* () {
          if (failure !== "missing-render") yield { kind: "entity" as const, entity: anEntity("parent", "a"), version: null };
          yield { kind: "complete" as const, parent, settlement: null };
        })() };
        yield { parent: child, received: { day: nextDay, snapshotRevision: "next" }, results: (async function* () {
          yield { kind: "entity" as const, entity: anEntity("child", "exceeds the byte bound"), version: null };
        })() };
      },
    } }));
    expect((await read()).cursor).toBeUndefined();
  });

  it.each(["valid", "already-acquired", "missing-render", "no-parent-render"])("guards an empty-prefix debt checkpoint: %s", async (mode) => {
    h = pushHarness({ bounds: { bodyFetchBudgetBytes: 5 } });
    h.registry.register(aTestPlugin({ ...A_PUSH_SOURCE, prepare: "byObject", extractor: { enumerate: async function* () {}, fetchObject: async () => anEntity("parent"),
      enumerateParents: async function* (session) {
        if (mode === "already-acquired") await session.received().changes(undefined);
        yield { parent, received, checkpoint: { cursor: "same-received-position,next-debt", through: null }, results: (async function* () {
          if (mode !== "missing-render") yield { kind: "entity" as const, entity: anEntity(mode === "no-parent-render" ? "child" : "parent", mode === "no-parent-render" ? "exceeds the byte bound" : "a"), version: null };
          yield { kind: "complete" as const, parent, settlement: null };
        })() };
        // Work acquired later remains wholly behind the empty-prefix continuation.
        if (mode !== "already-acquired") await session.received().changes(undefined);
        yield { parent: child, received, results: (async function* () {
          yield { kind: "entity" as const, entity: anEntity("child", "exceeds the byte bound"), version: null };
        })() };
      },
    } }));
    expect((await read()).cursor).toBe(mode === "valid" ? "same-received-position,next-debt" : undefined);
  });

  it.each(["changed", "debt", "elapsed", "cancelled"])("checkpoints durable first-parent text with interrupted %s child work", async (mode) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      h = pushHarness({ bounds: { bodyFetchBudgetBytes: 5 } }, [day, { ...day, day: "2026-10-17", firstChange: "2" }]);
      const controller = new AbortController();
      h.registry.register(aTestPlugin({ ...A_PUSH_SOURCE, prepare: "byObject", extractor: { enumerate: async function* () {}, fetchObject: async () => anEntity("parent"),
        enumerateParents: async function* (session) {
          if (mode !== "debt") await session.received().changes(undefined);
          yield { parent, received, checkpoint: { cursor: "only-durable-parent", through: mode === "debt" ? null : day }, results: (async function* () {
            yield { kind: "entity" as const, entity: anEntity("parent", "a"), version: null };
            if (mode === "elapsed") vi.setSystemTime(Date.now() + 31 * 60_000);
            if (mode === "cancelled") controller.abort();
            yield { kind: "entity" as const, entity: anEntity("child", "exceeds the byte bound"), version: "child-v1" };
            throw new Error("the child tail must remain undiscovered");
          })() };
        },
      } }));
      const outcome = await h.runtime.read(scope, { connectionId: CONNECTION_ID, store: h.store, signal: controller.signal });
      expect(outcome.cursor).toBe(mode === "cancelled" ? undefined : "only-durable-parent");
      expect(outcome.enumeration.result).toMatchObject({ durableReceivedProgress: mode !== "cancelled",
        parentCompletions: [{ settlement: null, received, expectedPendingParent: { sourceVersion: null } }] });
      expect(h.stored.some((file) => file.object.sourceObjectId === parent.sourceObjectId)).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it.each(["credentialStale", "throttled"] as const)("keeps raw %s read-wide after a parent render", async (kind) => {
    h = pushHarness({ maxAttempts: 1 });
    const wire = new Error("raw provider refusal");
    const classified: unknown[] = [];
    h.registry.register(aTestPlugin({ ...A_PUSH_SOURCE, prepare: "byObject", errorClassifier: (error) => { classified.push(error); return { kind, reason: "provider", retryAfterMs: 1 }; }, extractor: {
      enumerate: async function* () {}, fetchObject: async () => anEntity("parent"),
      enumerateParents: async function* () {
        yield { parent, received, results: (async function* () {
          yield { kind: "entity" as const, entity: anEntity("parent"), version: null };
          yield { kind: "failure" as const, ref: child, error: wire };
        })() };
      },
    } }));
    const outcome = await read();
    expect(classified).toContain(wire);
    expect(outcome.enumeration.result.outcome).toBe("failed");
    expect(outcome.cursor).toBeUndefined();
  });

  it("does not classify a bounded Manifest page failure as a provider refusal", async () => {
    h = pushHarness({ database: { db: {} } });
    const spy = vi.spyOn(ManifestFilesRepository.prototype, "filePage").mockRejectedValue(new Error("database is down"));
    const classified: unknown[] = [];
    try {
      h.registry.register(aTestPlugin({ ...A_PUSH_SOURCE, prepare: "byObject", errorClassifier: (error) => { classified.push(error); return { kind: "retry", reason: "provider" }; }, extractor: {
        enumerate: async function* () {}, fetchObject: async () => anEntity("parent"),
        enumerateParents: async function* (_session, context) {
          await context.pendingParents!({ kinds: ["note"], limit: 1 });
        },
      } }));
      classified.length = 0;
      await expect(read()).rejects.toThrow("reading scoped Manifest facts failed");
      expect(classified).toEqual([]);
    } finally { spy.mockRestore(); }
  });
});


describe("original-file exclusion evidence", () => {
  const observation = { file: { sourceObjectId: "observed", name: "page.HTM", mime: "application/pdf" }, artifacts: [{ sourceObjectId: "observed", kind: "note" }] };
  it("does not classify an exclusion facts outage as a provider failure", async () => {
    h = harness({ database: { db: {} } });
    const identities = vi.spyOn(ManifestFilesRepository.prototype, "identitiesByConnection").mockResolvedValue([]);
    const rows = vi.spyOn(ManifestFilesRepository.prototype, "comparableByIdentity").mockResolvedValue(new Map());
    const facts = vi.spyOn(ManifestFilesRepository.prototype, "factsByIdentity").mockRejectedValue(new Error("database is down"));
    const classifier = vi.fn(() => ({ kind: "fatal" as const, reason: "provider failure" }));
    try {
      h.registry.register(aTestPlugin({ errorClassifier: classifier, extractor: {
        verifyFileExclusion: () => true,
        enumerate: async function* (_session, context) { await context.observeFileExclusion!(observation); },
      } }));
      classifier.mockClear();
      await expect(read()).rejects.toThrow("reading scoped Manifest facts failed");
      expect(classifier).not.toHaveBeenCalled();
      expect(h.stored).toEqual([]);
    } finally { identities.mockRestore(); rows.mockRestore(); facts.mockRestore(); }
  });
  it("a quiet parent census does not acquire publication state just because it supports file exclusion", async () => {
    h.registry.register(aCensusPlugin({ extractor: {
      verifyFileExclusion: () => true,
      census: async () => undefined,
      fetchParent: async function* () { throw new Error("a declined census cannot read a parent"); },
    } }));
    const outcome = await read();
    expect(outcome.enumeration.result).toMatchObject({ outcome: "completed", objects: [] });
    expect(outcome.landingGuard).toBeUndefined();
  });
  it("rejects exclusion evidence offered before the lazy parent snapshot exists", async () => {
    h.registry.register(aCensusPlugin({ extractor: {
      verifyFileExclusion: () => true,
      census: async (_session, context) => {
        await context.observeFileExclusion!(observation);
        return undefined;
      },
      fetchParent: async function* () { throw new Error("this parent must not be read"); },
    } }));
    const outcome = await read();
    expect(outcome.enumeration.result.outcome).toBe("failed");
    expect("fileExclusions" in outcome.enumeration.result).toBe(false);
  });
  it.each(["complete", "incomplete", "failed", "cancelled"] as const)("publishes evidence only for complete ordinary reads: %s", async ending => {
    const controller = new AbortController();
    h.registry.register(aTestPlugin({ experimental: true, extractor: {
      verifyFileExclusion: () => true,
      enumerate: async function* (session, context) {
        await context.observeFileExclusion!(observation);
        if (ending === "incomplete") session.markIncomplete("partial listing");
        if (ending === "failed") throw new Error("provider failed");
        if (ending === "cancelled") controller.abort();
      },
    } }));
    const outcome = await h.runtime.read(scope, { connectionId: CONNECTION_ID, store: h.store, signal: controller.signal });
    const result = outcome.enumeration.result;
    if (ending === "complete") {
      expect(result).toMatchObject({ outcome: "completed", coverage: "incremental", fileExclusions: [{ artifacts: [{ sourceType: "test-source", sourceObjectId: "observed", kind: "note" }] }] });
      expect(outcome.landingGuard?.ownership).toBeDefined();
      expect(outcome.landingGuard?.owners).toBeDefined();
    } else expect("fileExclusions" in result ? result.fileExclusions : undefined).toBeUndefined();
  });
  it("retains observed exclusions in census presence when a body-budget cutoff withholds deletion", async () => {
    h = harness({ bounds: { bodyFetchBudgetBytes: 1 } });
    h.registry.register(aCensusPlugin({ extractor: {
      verifyFileExclusion: () => true,
      census: async (_session, context) => (async function* () {
        await context.observeFileExclusion!(observation);
        yield { sourceObjectId: "a", kind: "note", version: "v1" };
        for (let i = 0; i < 10; i++) yield { sourceObjectId: `tail-${i}`, kind: "note", version: "v1" };
      })(),
    } }));
    const outcome = await read();
    expect(outcome.bodyFetchTruncated).toBe(true);
    expect(outcome.enumeration.result).toMatchObject({ outcome: "completed", census: expect.arrayContaining([{ sourceType: "test-source", sourceObjectId: "observed", kind: "note", version: expect.any(String) }]) });
    expect("fileExclusions" in outcome.enumeration.result ? outcome.enumeration.result.fileExclusions : undefined).toBeUndefined();
  });
  it("retains observed presence across a read-wide body portion boundary without exclusion authority", async () => {
    h.registry.register(aCensusPlugin({ errorClassifier: () => ({ kind: "retry", reason: "503" }), extractor: {
      verifyFileExclusion: () => true,
      census: async (_session, context) => (async function* () {
        await context.observeFileExclusion!(observation);
        for (const id of ["a", "b", "c", "d", "e", "f", "g", "h", "i"]) yield { sourceObjectId: id, kind: "note", version: "v1" };
      })(),
      fetchObject: async (_session, _context, ref) => { if (ref.sourceObjectId === "f") throw new Error("503"); return anEntity(ref.sourceObjectId); },
    } }));
    const outcome = await read();
    expect(outcome.bodyFetchTruncated).toBe(true);
    expect(outcome.enumeration.result).toMatchObject({ outcome: "completed", census: expect.arrayContaining([{ sourceType: "test-source", sourceObjectId: "observed", kind: "note", version: expect.any(String) }]) });
    expect("fileExclusions" in outcome.enumeration.result ? outcome.enumeration.result.fileExclusions : undefined).toBeUndefined();
  });
  it("withholds exclusion after a resumable per-object failure even when the iterator finishes", async () => {
    h.registry.register(aTestPlugin({ errorClassifier: () => ({ kind: "forbidden", reason: "one object was not read" }), extractor: {
      verifyFileExclusion: () => true,
      enumerate: (_session, context) => resumable((async function* () {
        await context.observeFileExclusion!(observation);
        yield { kind: "skip", error: new ObjectReadFailure(new Error("not readable"), "another file") };
        yield { kind: "entity", entity: anEntity("neighbor") };
      })()),
    } }));
    const outcome = await read();
    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(outcome.skipped).toHaveLength(1);
    expect("fileExclusions" in outcome.enumeration.result ? outcome.enumeration.result.fileExclusions : undefined).toBeUndefined();
  });
  it("never stores or re-emits a terminal .html artifact through ordinary or saved-mode repair", async () => {
    h.registry.register(aCensusPlugin({ normalizer: entity => [{ segments: ["test-source", "saved.HTML"], kind: entity.kind, content: new TextEncoder().encode("old mode") }] }));
    const ordinary = await read();
    expect(objectsOf(ordinary)).toEqual([]);
    const repair = await h.runtime.readObjects(scope, CONNECTION_ID, [{ sourceObjectId: "a", kind: "note" }], h.store);
    expect(objectsOf(repair)).toEqual([]);
    expect(h.stored).toEqual([]);
  });
  it("refuses a received alias that would recreate a terminal .html path", async () => {
    h = harness({ received: { open: () => ({}) } as unknown as ReceivedContentStore });
    const parent = { sourceObjectId: "parent", kind: "note" };
    const donor = { sourceType: "test-source", sourceObjectId: "donor", kind: "note", path: "test-source/donor.md", contentHash: "a".repeat(64), sourceVersion: "v1", unretrievableCode: null };
    h.registry.register(aTestPlugin({ ...A_PUSH_SOURCE, prepare: "byObject", extractor: {
      enumerate: async function* () {}, fetchObject: async () => anEntity("parent"),
      enumerateParents: async function* () {
        yield { parent, received: { day: { fileKey: 1, topicId: null, day: "2026-11-01" }, snapshotRevision: "current" }, results: (async function* () {
          yield { kind: "entity", entity: anEntity("parent"), version: null } as const;
          yield { kind: "alias", alias: { target: { sourceObjectId: "target", kind: "note", segments: ["test-source", "resurrect-target.html"], version: "v1" }, donor, snapshot: { prefix: "donor", expected: [donor], proof: null }, occurrence: { chatId: 1, messageId: 2, familyKey: null } } } as const;
          yield { kind: "complete", parent, settlement: null } as const;
        })() };
      },
    } }));
    expect((await read()).enumeration.result).toMatchObject({ outcome: "failed", reason: expect.stringContaining("HTML alias") });
  });
  it.each(["exclude-first", "emit-first"] as const)("rejects exclude/Entity contradictions: %s", async order => {
    h.registry.register(aTestPlugin({ extractor: {
      verifyFileExclusion: () => true,
      enumerate: async function* (_session, context) {
        if (order === "exclude-first") await context.observeFileExclusion!(observation);
        yield anEntity("observed");
        if (order === "emit-first") await context.observeFileExclusion!(observation);
      },
    } }));
    expect((await read()).enumeration.result.outcome).toBe("failed");
  });
  it.each(["not-html", "bad-codec", "response-only"] as const)("refuses unverified evidence: %s", async invalid => {
    h.registry.register(aTestPlugin({ extractor: {
      verifyFileExclusion: () => invalid !== "bad-codec",
      enumerate: async function* (_session, context) {
        await context.observeFileExclusion!({ ...observation, file: invalid === "bad-codec" ? observation.file : { sourceObjectId: "observed", name: "report.pdf", mime: "application/pdf" } });
      },
    } }));
    const outcome = await read();
    expect(outcome.enumeration.result.outcome).toBe("failed");
    expect("fileExclusions" in outcome.enumeration.result).toBe(false);
  });
});
