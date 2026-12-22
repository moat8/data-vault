import "reflect-metadata";
import { ConfigService } from "./platform/config/config.service.js";
import { parseConfig } from "./platform/config/config.schema.js";
import { SourceRegistry } from "./modules/ingestion/source-registry.js";
import { SourceCatalog } from "./modules/ingestion/source-catalog.js";
import { sourceOperationContracts } from "./modules/ingestion/source-operation.js";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { OPENAPI_SURFACES, buildOpenApiDocument } from "./platform/openapi/openapi.document.js";
import type { SurfaceId } from "./platform/openapi/openapi.operations.js";

/**
 * **The OpenAPI emitter**.
 *
 * A one-shot command, like `main.migrate.ts` and for the same reason: it is not a *role* — nothing
 * schedules it, nothing keeps it alive, and it exits.
 *
 *     pnpm --filter @moat8/api openapi
 *
 * It writes `apps/api/openapi/device-api.json` and `apps/api/openapi/dashboard-api.json`, which are
 * **committed**. Why a file rather than a served route is argued in
 * [`openapi.document.ts`](./platform/openapi/openapi.document.js); what happens when somebody
 * forgets to re-run it is `test/openapi.test.ts`, which rebuilds both documents and fails on any
 * difference.
 *
 * `reflect-metadata` is imported first because the operation table pulls in the controllers the
 * `createZodDto` request schemas live beside, and a Nest decorator evaluated without it throws.
 */

/** `apps/api/openapi`, resolved from this file so the command works from any working directory. */
export function openApiDirectory(): string {
  return join(dirname(dirname(fileURLToPath(import.meta.url))), "openapi");
}

export function productionSourceOperationContracts() {
  const registry = new SourceRegistry();
  new SourceCatalog({config: parseConfig({NODE_ENV: "development"})} as ConfigService, registry).onModuleInit();
  return sourceOperationContracts(registry.list());
}
export async function main(): Promise<void> {
  const directory = openApiDirectory();
  await mkdir(directory, { recursive: true });

  for (const surface of Object.keys(OPENAPI_SURFACES) as SurfaceId[]) {
    const path = join(directory, OPENAPI_SURFACES[surface].fileName);
    // Trailing newline and two-space indent: the artifact is reviewed as a diff, and a one-line
    // JSON blob is a diff nobody can read.
    await writeFile(path, `${JSON.stringify(buildOpenApiDocument(surface, productionSourceOperationContracts()), null, 2)}\n`, "utf8");
    console.log(`openapi: wrote ${path}`);
  }
}

// Guarded so the test can import `openApiDirectory` without writing anything; the same shape as
// the other entrypoints.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error("openapi: failed", error);
    process.exitCode = 1;
  });
}
