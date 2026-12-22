import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bootstrap } from "../src/main.worker.js";
import { ConfigService } from "../src/platform/config/config.service.js";

/**
 * `main.worker.ts` is a standalone application context, not an HTTP server. This
 * boots it exactly as the entrypoint does — same `bootstrap()`, same shared `AppModule`,
 * same shutdown wiring — and proves the DI container comes up and closes cleanly, without a
 * database or queue.
 */

const ENV_KEYS = [
  "NODE_ENV",
  "DATABASE_URL",
  "SESSION_SECRET",
  "CREDENTIAL_ENCRYPTION_KEY",
  "GOOGLE_OIDC_CLIENT_ID",
  "GOOGLE_OIDC_CLIENT_SECRET",
  "PUBLIC_ORIGIN",
] as const;

let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>>;

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.NODE_ENV = "development";
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

describe("main.worker bootstrap", () => {
  it("boots the shared AppModule as an application context and resolves ConfigService", async () => {
    const app = await bootstrap();

    try {
      const configService = app.get(ConfigService);
      expect(configService.config.isDevelopment).toBe(true);
    } finally {
      await app.close();
    }
  });
});
