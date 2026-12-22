import type { ExportedFile } from "../../src/modules/export/exporter.js";
import type { ObjectRef } from "../../src/modules/ingestion/source-plugin.js";
import type { SourceReadOutcome, SourceReadRequest, SourceRuntime } from "../../src/modules/ingestion/source-runtime.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";

/**
 * **A read, and the files it lands with their bytes**. The runtime hands
 * each exported file to `store` and keeps only `file.object`; a Source's tests still want the bytes,
 * so this captures what `store` was given and pairs it back with the objects the read lands.
 *
 * `files` is the landed objects' files, in the order the read lists them — `[]` for a failed read,
 * whatever it stored before failing. A landed object `store` was never given throws: that is the
 * runtime breaking its own contract.
 */
export type StoredRead = SourceReadOutcome & { readonly files: readonly ExportedFile[] };

export async function readStoring(
  runtime: SourceRuntime,
  scope: VaultScope,
  request: Omit<SourceReadRequest, "store">,
): Promise<StoredRead> {
  const stored: ExportedFile[] = [];
  const outcome = await runtime.read(scope, { ...request, store: async (file) => void stored.push(file) });
  return { ...outcome, files: landed(outcome, stored) };
}

export async function readObjectsStoring(
  runtime: SourceRuntime,
  scope: VaultScope,
  connectionId: string,
  refs: readonly ObjectRef[],
): Promise<StoredRead> {
  const stored: ExportedFile[] = [];
  const outcome = await runtime.readObjects(scope, connectionId, refs, async (file) => void stored.push(file));
  return { ...outcome, files: landed(outcome, stored) };
}

function landed(outcome: SourceReadOutcome, stored: readonly ExportedFile[]): ExportedFile[] {
  const result = outcome.enumeration.result;
  if (result.outcome !== "completed") return [];
  const byObject = new Map(stored.map((file) => [file.object, file]));
  return result.objects.map((object) => {
    const file = byObject.get(object);
    if (!file) throw new Error(`the read landed ${object.path} without handing it to store`);
    return file;
  });
}
