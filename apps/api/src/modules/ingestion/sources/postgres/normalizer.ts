import type { VaultFile } from "../../../export/vault-file.js";
import type { Entity } from "../../entity.js";
import { POSTGRES_README_ID, postgresVaultPath } from "./paths.js";
import type { PostgresRaw } from "./raw.js";
import { renderReadme, renderSummary } from "./render.js";

/**
 * **The Normalizer**  —
 * one Entity, one file: the rows as the server's COPY bytes, untouched; the summary;
 * the README.
 *
 * The body pass stamps an entry's version on every file its fetch produced, so a fetch that landed a
 * second kind would stamp it with the wrong version. The Entity's `kind` must therefore be its raw
 * pocket's, and a disagreement is refused as the plugin bug it is.
 */
export function normalizePostgresEntity(entity: Entity<PostgresRaw>): readonly VaultFile[] {
  const { raw } = entity;
  if (entity.kind !== raw.kind) {
    throw new Error(`a PostgreSQL Entity of kind ${entity.kind} carries a ${raw.kind} file; one Entity lands one file of its own kind`);
  }
  switch (raw.kind) {
    case "postgresRows":
      return [{ segments: postgresVaultPath(raw.account, raw.id, raw.kind), content: raw.csv, kind: raw.kind }];
    case "postgresSummary":
      return [{ segments: postgresVaultPath(raw.account, raw.id, raw.kind), content: encode(renderSummary(raw)), kind: raw.kind }];
    // Legacy Buffer repair remains available only before catalog backfill succeeds.
    case "postgresReadme":
      return [{ segments: postgresVaultPath(raw.account, POSTGRES_README_ID, raw.kind), content: encode(renderReadme(raw)), kind: raw.kind }];
  }
}

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}
