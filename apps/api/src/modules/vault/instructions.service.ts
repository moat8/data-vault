import { Injectable } from "@nestjs/common";
import type { InstructionsSnapshotWire } from "@moat8/contract";
import { DatabaseService } from "../../platform/db/database.module.js";
import type { DbExecutor } from "../../platform/db/database.js";
import type { ConnectionScope } from "../../platform/db/scope/connection-scope.js";
import type { FileFilters } from "../../platform/db/scope/file-filter.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { InstructionCatalogStore } from "../connections/instruction-catalog.store.js";
import { ConnectionsRepository } from "../connections/connections.repository.js";
import { SourceRegistry } from "../ingestion/source-registry.js";
import { canonicalInstructionsInput, InstructionsUnavailable, instructionsVersion, renderInstructions, type InstructionsConnection } from "./instructions.js";
import { ManifestFilesRepository } from "./manifest-files.repository.js";
import { ManifestVersionRepository } from "./manifest-version.repository.js";

@Injectable()
export class InstructionsService {
  readonly #projections = new Map<string, { identity: string; connections: readonly InstructionsConnection[] }>();

  constructor(private readonly database: DatabaseService, private readonly registry: SourceRegistry, private readonly catalogs: InstructionCatalogStore) {}

  async version(scope: VaultScope, connections: ConnectionScope, filters: FileFilters): Promise<string> {
    return instructionsVersion(await this.#visible(scope, connections, filters), connections, filters);
  }

  async snapshot(scope: VaultScope, connections: ConnectionScope, filters: FileFilters, db?: DbExecutor): Promise<InstructionsSnapshotWire> {
    const projected = await Promise.all((await this.#visible(scope, connections, filters, db)).map(async (connection) => {
      const project = this.registry.find(connection.sourceType)?.instructions?.projectCatalog;
      if (project === undefined || connection.catalogRevision == null) return connection;
      const payload = await this.catalogs.open(scope, connection.id, db);
      if (payload === undefined) throw new InstructionsUnavailable();
      try { return { ...connection, catalog: project(payload, connection.catalogPaths ?? []) }; }
      catch { throw new InstructionsUnavailable(); }
    }));
    try {
      return renderInstructions(projected, this.registry.list().map((source) => ({
        sourceType: source.sourceType, name: source.display.name, ...(source.instructions ? { instructions: source.instructions } : {}),
      })), connections, filters);
    } catch { throw new InstructionsUnavailable(); }
  }

  async #visible(scope: VaultScope, connections: ConnectionScope, filters: FileFilters, transaction?: DbExecutor): Promise<readonly InstructionsConnection[]> {
    const db = transaction ?? this.database.db;
    // Read invalidators first: a racing later mutation may cause an extra refresh, never a missed refresh.
    const manifestVersion = await new ManifestVersionRepository(db).current(scope);
    if (manifestVersion === undefined) throw new Error("instruction Vault no longer exists");
    const rows = await new ConnectionsRepository(db).instructionInputs(scope, connections);
    if (rows.length > 1024) throw new InstructionsUnavailable();
    const key = canonicalInstructionsInput({ vault: scope.vaultId, connections: connections === "all" ? connections : [...connections].sort(), filters });
    const identity = canonicalInstructionsInput({ manifestVersion: String(manifestVersion), rows: rows.map(({ accountLabel, ...row }) => row) });
    const cached = transaction === undefined ? this.#projections.get(key) : undefined;
    if (cached?.identity === identity) return cached.connections;
    const declarations = this.registry.list().flatMap((source) => source.instructions?.catalogVisibility === undefined ? [] : [
      { sourceType: source.sourceType, ...source.instructions.catalogVisibility },
    ]);
    const excluded = rows.flatMap((row) => {
      const legacy = this.registry.find(row.sourceType)?.instructions?.legacyReadme?.(row.providerAccountId);
      return legacy === undefined ? [] : [{ connectionId: row.id, sourceType: row.sourceType, ...legacy }];
    });
    const directories = await new ManifestFilesRepository(db).instructionDirectories(scope, connections, filters, declarations, excluded);
    if (directories.length > 4096) throw new InstructionsUnavailable();
    const visible = rows.flatMap((row): InstructionsConnection[] => {
      const entries = directories.filter((entry) => entry.connectionId === row.id);
      const paths = [...new Set(entries.map((entry) => entry.directory))].sort();
      const source = this.registry.find(row.sourceType);
      if (paths.length === 0 || source === undefined) return [];
      return [{ id: row.id, sourceType: row.sourceType, sourceName: source.display.name,
        label: row.accountLabel, directories: paths, selector: row.config,
        catalogRevision: row.catalogRevision,
        ...(source.instructions?.catalogVisibility === undefined ? {} : { catalogPaths: [...new Set(entries.flatMap((entry) => {
          if (entry.catalogPath === null) return [];
          const path = source.instructions!.catalogVisibility!.memberPath(entry.catalogPath);
          return path === undefined ? [] : [path];
        }))].sort() }),
      }];
    });
    // Large valid projections still work; only small ones occupy the process-local cache.
    if (transaction === undefined && key.length + identity.length + canonicalInstructionsInput(visible).length <= 65_536) {
      if (this.#projections.size >= 128) this.#projections.delete(this.#projections.keys().next().value!);
      this.#projections.set(key, { identity, connections: visible });
    }
    return visible;
  }
}
