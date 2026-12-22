import type { Server } from "node:http";
import { Logger } from "@nestjs/common";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ALLOWED_ROUTES, bootstrap } from "../src/main.assistant.js";
import { issueAssistantGrant } from "../src/modules/identity/assistant-grant.js";
import { boundHttpRoutes, registeredRoutes, routeLabel } from "./support/route-table.js";

/**
 * **The assistant's internal role answers one read, to one credential**. Booted the way `route-invariants.test.ts` boots the api — development, no database —
 * because everything asserted here is decided before a query would run.
 */

const KEY = "an-assistant-grant-key-of-32-chars!!";
const VAULT = "01920000-0000-7000-8000-00000000beef";
const ENV_KEYS = [
  "NODE_ENV",
  "ASSISTANT_API_PORT",
  "API_HOST",
  "ASSISTANT_GRANT_KEY",
  "DATABASE_URL",
  "REDIS_URL",
  "OUTBOUND_GUARD_ALLOW",
  "OUTBOUND_DNS_SERVERS",
] as const;
let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>>;
let app: NestExpressApplication | undefined;

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.NODE_ENV = "development";
  process.env.ASSISTANT_API_PORT = "0";
  process.env.API_HOST = "127.0.0.1";
  process.env.ASSISTANT_GRANT_KEY = KEY;
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function boot(): Promise<{ app: NestExpressApplication; url: (path: string) => string }> {
  app = await bootstrap();
  const address = (app.getHttpServer() as Server).address();
  if (address === null || typeof address === "string") throw new Error("the role did not bind a TCP port");
  return { app, url: (path) => `http://127.0.0.1:${address.port}${path}` };
}

describe("the assistant's internal role", () => {
  it("registers exactly its two reads, read two ways", async () => {
    const { app } = await boot();
    expect(ALLOWED_ROUTES).toEqual(["GET /internal/assistant/status", "GET /internal/assistant/identity"]);
    expect(registeredRoutes(app).map(routeLabel).sort()).toEqual([...ALLOWED_ROUTES].sort());
    expect(boundHttpRoutes(app).sort()).toEqual([...ALLOWED_ROUTES].sort());
  });

  it("does not start without a key to check grants against", async () => {
    delete process.env.ASSISTANT_GRANT_KEY;
    await expect(bootstrap()).rejects.toThrow(/ASSISTANT_GRANT_KEY/);
  });

  it("answers 401 to no grant, a forged one, an expired one and a session cookie", async () => {
    const { url } = await boot();
    const forged = issueAssistantGrant(VAULT, "a-different-key-of-thirty-two-chars!", new Date());
    const expired = issueAssistantGrant(VAULT, KEY, new Date(Date.now() - 11 * 60 * 1000));
    const attempts: RequestInit[] = [
      {},
      { headers: { "x-moat8-assistant-grant": forged } },
      { headers: { "x-moat8-assistant-grant": expired } },
      { headers: { cookie: "__Host-session=anything" } },
    ];
    for (const path of ["/internal/assistant/status", "/internal/assistant/identity"]) {
      for (const init of attempts) {
        const response = await fetch(url(path), init);
        expect(response.status, `${path} ${JSON.stringify(init)}`).toBe(401);
      }
    }
  });

  it("logs which refusal it was, and never the grant", async () => {
    const { url } = await boot();
    const forged = issueAssistantGrant(VAULT, "a-different-key-of-thirty-two-chars!", new Date());
    const expired = issueAssistantGrant(VAULT, KEY, new Date(Date.now() - 11 * 60 * 1000));
    const warn = vi.spyOn(Logger.prototype, "warn");
    try {
      for (const grant of [forged, expired]) {
        await fetch(url("/internal/assistant/status"), { headers: { "x-moat8-assistant-grant": grant } });
      }
      const logged = warn.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
      expect(logged).toContain("grant_invalid");
      expect(logged).toContain("grant_expired");
      expect(logged).not.toContain(forged);
      expect(logged).not.toContain(expired);
    } finally {
      warn.mockRestore();
    }
  });

  it("answers nothing but its reads, even to a valid grant", async () => {
    const { url } = await boot();
    const headers = { "x-moat8-assistant-grant": issueAssistantGrant(VAULT, KEY, new Date()) };
    for (const [method, path] of [
      ["POST", "/internal/assistant/status"],
      ["POST", "/internal/assistant/identity"],
      ["GET", "/api/dashboard/connections"],
      ["GET", "/api/device/manifest"],
      ["GET", "/api/device/files/download"],
      ["GET", "/health"],
    ] as const) {
      const response = await fetch(url(path), { method, headers });
      expect(response.status, `${method} ${path}`).toBe(404);
    }
  });
});
