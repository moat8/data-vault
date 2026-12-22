import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import type { AnalyticsService } from "../../src/platform/analytics/analytics.js";
import type { ConfigService } from "../../src/platform/config/config.service.js";
import type { DatabaseService } from "../../src/platform/db/database.module.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { vaultScopeForTest } from "../../src/platform/db/scope/vault-scope.testing.js";
import { SourceCatalog } from "../../src/modules/ingestion/source-catalog.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import type { SourceRuntime } from "../../src/modules/ingestion/source-runtime.js";
import { EXPERIMENTAL_SOURCES, defineExperimentalSource } from "../../src/modules/ingestion/vendored/experimental-source.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import type { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import { ManifestFilesRepository } from "../../src/modules/vault/manifest-files.repository.js";
import { PREPARATION_RETRY_AFTER_SECONDS, type EnqueuedPreparation, PreparationQueue } from "../../src/modules/vault/preparation-queue.js";
import { PrepareService } from "../../src/modules/vault/prepare.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import type { ReconciliationService } from "../../src/modules/vault/reconciliation.service.js";
import type { RefreshQueue } from "../../src/modules/vault/refresh-queue.js";
import { aConnection } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";

/**
 * **A switched-off experimental Source's Connections stop reading quietly, and keep their files**.
 *
 * Neither claim needs a worker, a fake provider or a booted api — `RefreshService.plan` and
 * `PrepareService.prepare` are the two seams the spec names ("not due", "not queued"), and both are
 * plain Nest providers over a real Postgres schema. Everything else they take is a stand-in: a
 * `SourceCatalog` this file switches off directly (`switchOffExperimental`, the same call
 * `VendoredWorkerCheck` makes after a failed import — `vendored-registration.test.ts` covers *that*
 * half), and fakes for every collaborator neither method under test touches. The account and Vault
 * rows are inserted directly, in `connection-name-columns-migration.test.ts`'s shape: this is about
 * a read interval and a queue, never about signing in.
 */
describeIntegration("a switched-off experimental Source's Connections", () => {
  const schema = useIntegrationSchema();
  const slab = EXPERIMENTAL_SOURCES.find((row) => row.sourceType === "slab");
  if (slab === undefined) throw new Error("EXPERIMENTAL_SOURCES has no slab row for this test to switch off");

  let scope: VaultScope;
  let registry: SourceRegistry;
  let catalog: SourceCatalog;
  let database: DatabaseService;

  beforeEach(async () => {
    const accountId = randomUUID();
    const vaultId = randomUUID();
    await schema.query("insert into accounts (id, google_sub, email) values ($1, $2, $3)", [
      accountId,
      `sub-${accountId}`,
      `${accountId}@example.com`,
    ]);
    await schema.query("insert into vaults (id, account_id) values ($1, $2)", [vaultId, accountId]);
    scope = vaultScopeForTest(vaultId);

    registry = new SourceRegistry();
    registry.register(defineExperimentalSource(slab, { backendDir: "" }));
    catalog = new SourceCatalog({ config: {} } as ConfigService, registry);
    catalog.switchOffExperimental(slab.sourceType);
    database = { db: schema.db } as DatabaseService;
  });

  it("is not due for a refresh — floored, with no failure and no job", async () => {
    const connectionId = await aConnection(schema, scope, { sourceType: slab.sourceType });

    const refresh = new RefreshService(
      database,
      { warmth: async () => ({ warm: true, lastPulseAt: new Date(), until: new Date(Date.now() + 60_000) }) } as unknown as PulseService,
      registry,
      {} as SourceRuntime,
      {} as ReconciliationService,
      {} as DeliveryBufferService,
      {} as RefreshQueue,
      catalog,
      {} as AnalyticsService,
      {} as never,
    );

    const plan = await refresh.plan(scope, new Date());
    if (plan.kind !== "due") throw new Error(`expected a warm Vault's plan, got ${plan.kind}`);
    expect(plan.due).not.toContain(connectionId);
    expect(plan.floored).toContain(connectionId);
    expect(plan.long).not.toContain(connectionId);
  });

  it("answers a Device's miss as queued, and enqueues no preparation job", async () => {
    const connectionId = await aConnection(schema, scope, { sourceType: slab.sourceType });
    await new ManifestFilesRepository(schema.db).upsertByIdentity(scope, connectionId, {
      sourceType: slab.sourceType,
      sourceObjectId: "transcript-1",
      kind: "transcript",
      path: "slab/Standup 1.md",
      version: undefined,
      contentHash: "a".repeat(64),
      sizeBytes: 1024,
    });

    let enqueued = 0;
    const queue: PreparationQueue = {
      enqueue: async (): Promise<EnqueuedPreparation> => {
        enqueued += 1;
        throw new Error("must never enqueue a preparation for a switched-off Source");
      },
      pending: async () => [],
    };
    const prepare = new PrepareService(
      database,
      { available: async () => false, reconfirm: async () => undefined } as unknown as DeliveryBufferService,
      queue,
      registry,
      catalog,
    );

    const report = await prepare.prepare(scope, "all", {}, ["slab/Standup 1.md"]);

    expect(report.results).toEqual([{ path: "slab/Standup 1.md", outcome: "queued", retryAfterSeconds: PREPARATION_RETRY_AFTER_SECONDS }]);
    expect(report.retryAfterSeconds).toBe(PREPARATION_RETRY_AFTER_SECONDS);
    expect(enqueued).toBe(0);
  });
});
