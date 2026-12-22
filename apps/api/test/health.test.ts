import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bootstrap } from "../src/main.api.js";

/**
 * `GET /health` is the only route the api entrypoint serves in L0a  — this
 * boots the real Nest HTTP application (no mocking) on an OS-assigned port and hits it with a
 * plain `fetch`, then tears it down. No database is configured, so a 200 here is also proof
 * the route touches none.
 */

const ENV_KEYS = [
  "NODE_ENV",
  "API_PORT",
  "API_HOST",
  "METRICS_PORT",
  "METRICS_HOST",
  "DATABASE_URL",
  "SESSION_SECRET",
  "CREDENTIAL_ENCRYPTION_KEY",
  "GOOGLE_OIDC_CLIENT_ID",
  "GOOGLE_OIDC_CLIENT_SECRET",
  "PUBLIC_ORIGIN",
  // The outbound address guard's two variables, validated at boot.
  "OUTBOUND_GUARD_ALLOW",
  "OUTBOUND_DNS_SERVERS",
] as const;

let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>>;

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.NODE_ENV = "development";
  process.env.API_PORT = "0"; // OS-assigned, so parallel test files never collide on a port
  // **And loopback, because port 0 alone is not isolation** [`test/support/ephemeral-server.ts`].
  // A socket is *(address, port)*, so an unspecified bind and a `127.0.0.1` bind on the same number
  // both succeed and the more specific one wins the traffic — which is how one file's requests
  // reached another file's fake issuer. `harness-ports.test.ts` holds the matrix.
  process.env.API_HOST = "127.0.0.1";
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

function boundPort(app: Awaited<ReturnType<typeof bootstrap>>): number {
  const address = (app.getHttpServer() as Server).address();
  if (address === null || typeof address === "string") {
    throw new Error("expected the api entrypoint to bind a TCP address");
  }
  return address.port;
}

describe("GET /health", () => {
  it("answers 200 with no database configured", async () => {
    const app = await bootstrap();
    try {
      const response = await fetch(`http://127.0.0.1:${boundPort(app)}/health`);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "ok" });
    } finally {
      await app.close();
    }
  });
});
