import { describe, expect, it } from "vitest";
import type { AppConfig } from "../src/platform/config/config.schema.js";
import type { ConfigService } from "../src/platform/config/config.service.js";
import { DatabaseService } from "../src/platform/db/database.module.js";

/**
 * `DatabaseService`'s two behaviours that matter outside a running database
 * [`src/platform/db/database.module.ts`]:
 *
 * - It **opens nothing on construction**, so L0a's criterion survives: every entrypoint shares
 *   one module graph, and `GET /health` must answer without a database [`health.test.ts` boots
 *   the api with no `DATABASE_URL` and still gets a 200 — that is this laziness, from the outside].
 * - With no `DATABASE_URL` it **fails when asked**, naming the missing variable. There is no
 *   fallback connection string, in any environment.
 */

function configWith(databaseUrl: string | undefined): ConfigService {
  return { config: { databaseUrl } as AppConfig } as ConfigService;
}

describe("DatabaseService", () => {
  it("constructs without touching the database", () => {
    expect(() => new DatabaseService(configWith(undefined))).not.toThrow();
  });

  it("refuses to invent a connection string when DATABASE_URL is absent", () => {
    const service = new DatabaseService(configWith(undefined));

    expect(() => service.db).toThrow(/DATABASE_URL is not set/);
  });

  it("hands out one handle and closes it on shutdown", async () => {
    // A pool is created here, but pg connects lazily — nothing dials 127.0.0.1:1.
    const service = new DatabaseService(configWith("postgres://nobody:nothing@127.0.0.1:1/nowhere"));

    expect(service.db).toBe(service.db);

    await expect(service.onApplicationShutdown()).resolves.toBeUndefined();
  });

  it("is safe to shut down when it never opened anything", async () => {
    const service = new DatabaseService(configWith(undefined));

    await expect(service.onApplicationShutdown()).resolves.toBeUndefined();
  });
});
