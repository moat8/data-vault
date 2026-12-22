import { describe, expect, it, vi } from "vitest";
import type { SourceCatalog } from "../src/modules/ingestion/source-catalog.js";
import type { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { RefreshService } from "../src/modules/refresh/refresh.service.js";
import type { PulseService } from "../src/modules/vault/pulse.service.js";
import type { RefreshQueue } from "../src/modules/vault/refresh-queue.js";
import type { DatabaseService } from "../src/platform/db/database.module.js";
import type { VaultScope } from "../src/platform/db/scope/vault-scope.js";

/**
 * **The first read after connect**:
 * enqueued at once on the fan-out's lane, and read even while the Vault is cold. No database: the
 * warmth gate is before the first query, so a database that refuses every touch tells the two apart.
 */

const SCOPE = { vaultId: "00000000-0000-7000-8000-000000000001" } as unknown as VaultScope;
const CONNECTION = { id: "00000000-0000-7000-8000-000000000002", sourceType: "jira" };

function refresh(parts: {
  queue?: Partial<RefreshQueue>;
  plugin?: { experimental?: boolean; longReads?: boolean; enumeration?: { kind: string } };
  switchedOff?: boolean;
}): RefreshService {
  // Any query at all is past the warmth gate.
  const database = { get db(): never { throw new Error("touched the database"); } } as unknown as DatabaseService;
  const pulse = { warmth: async () => ({ warm: false, lastPulseAt: null }) } as unknown as PulseService;
  const registry = { find: () => parts.plugin } as unknown as SourceRegistry;
  const catalog = { isSwitchedOff: () => parts.switchedOff ?? false } as unknown as SourceCatalog;
  const none = {} as never;
  return new RefreshService(database, pulse, registry, none, none, none, (parts.queue ?? {}) as RefreshQueue, catalog, none, none);
}

describe("RefreshService — the first read after connect", () => {
  it("reads a cold Vault only when the job says it is the first read after connect", async () => {
    const service = refresh({});
    expect(await service.readConnection(SCOPE, CONNECTION.id, new Date())).toEqual({ kind: "skipped-cold", lastPulseAt: null });
    await expect(service.readConnection(SCOPE, CONNECTION.id, new Date(), { afterConnect: true })).rejects.toThrow(
      "touched the database",
    );
  });

  it("enqueues the read on the fan-out's lane, flagged", async () => {
    const requestRead = vi.fn(async () => ({ state: "queued" as const, reused: false }));
    await refresh({ queue: { requestRead }, plugin: { longReads: true, enumeration: { kind: "census" } } }).requestReadAfterConnect(SCOPE, CONNECTION);
    expect(requestRead).toHaveBeenCalledWith(SCOPE, CONNECTION.id, "refresh-long", { afterConnect: true });
  });

  it("enqueues nothing for a switched-off Source", async () => {
    const requestRead = vi.fn();
    await refresh({ queue: { requestRead }, switchedOff: true }).requestReadAfterConnect(SCOPE, CONNECTION);
    expect(requestRead).not.toHaveBeenCalled();
  });

  it("enqueues nothing for a pushOnly Source, whose store is still empty", async () => {
    const requestRead = vi.fn();
    await refresh({ queue: { requestRead }, plugin: { enumeration: { kind: "pushOnly" } } }).requestReadAfterConnect(SCOPE, CONNECTION);
    expect(requestRead).not.toHaveBeenCalled();
  });

  it("never fails the connect when the enqueue fails", async () => {
    const requestRead = vi.fn(async () => {
      throw new Error("redis is down");
    });
    await expect(refresh({ queue: { requestRead } }).requestReadAfterConnect(SCOPE, CONNECTION)).resolves.toBeUndefined();
  });
});
