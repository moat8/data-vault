import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { API_BASE_PATH } from "@moat8/contract";
import { bootstrap } from "../src/main.api.js";
import { API_SECURITY_HEADERS } from "../src/platform/http/security-headers.js";

/**
 * **The headers are on every response, including the ones no handler writes** [security-headers.ts;
 * a security scan is what reads them].
 *
 * The failure this file exists to catch is not "the middleware was deleted" — that would show up
 * anywhere. It is the narrower one: the headers present on a handler's `200` and absent from the
 * responses that never reach a handler, which is exactly the set a scanner enumerates fastest. So
 * the probes below are chosen by *who writes the response*, not by what the endpoint does:
 *
 * | probe | written by |
 * |---|---|
 * | `GET /health` | a handler, the ordinary case |
 * | `GET /api/auth/google/start` | a handler, as a `302` with no body |
 * | `GET /api/dashboard/connections` | `PrincipalGuard`, before any handler |
 * | `POST /api/device/redeem` (no body) | the validation pipe, before any handler |
 * | `GET /api/nope` | Nest's router, which reached no controller at all |
 *
 * The env block is `route-invariants.test.ts`'s, for its reason: **no `DATABASE_URL`**. Every
 * response below is written before a query would run, and a header that needed a database would be
 * a header missing from the responses a broken database produces.
 */
const ENV_KEYS = [
  "NODE_ENV",
  "API_PORT",
  "API_HOST",
  "SESSION_SECRET",
  "PUBLIC_ORIGIN",
  "GOOGLE_OIDC_CLIENT_ID",
  "GOOGLE_OIDC_CLIENT_SECRET",
  "DATABASE_URL",
] as const;

interface Probe {
  readonly what: string;
  readonly method: string;
  readonly path: string;
  /** What the probe is expected to answer. An unexpected status means the probe stopped probing what it names. */
  readonly status: number;
}

const PROBES: readonly Probe[] = [
  { what: "a handler's 200", method: "GET", path: "/health", status: 200 },
  { what: "a handler's 302", method: "GET", path: `${API_BASE_PATH}/auth/google/start`, status: 302 },
  { what: "the guard's 401", method: "GET", path: `${API_BASE_PATH}/dashboard/connections`, status: 401 },
  { what: "the validation pipe's 4xx", method: "POST", path: `${API_BASE_PATH}/device/redeem`, status: 400 },
  { what: "the router's 404", method: "GET", path: `${API_BASE_PATH}/nope`, status: 404 },
];

const saved: Record<string, string | undefined> = {};
let app: Awaited<ReturnType<typeof bootstrap>>;
let baseUrl: string;

beforeAll(async () => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.NODE_ENV = "development";
  process.env.API_PORT = "0";
  // Loopback for the reason `test/support/ephemeral-server.ts` measures: port 0 alone is not
  // isolation.
  process.env.API_HOST = "127.0.0.1";
  process.env.SESSION_SECRET = "security-headers-secret-that-is-long-enough";
  process.env.PUBLIC_ORIGIN = "https://vault.test";
  process.env.GOOGLE_OIDC_CLIENT_ID = "security-headers-client";
  process.env.GOOGLE_OIDC_CLIENT_SECRET = "security-headers-secret";

  app = await bootstrap();
  const address = (app.getHttpServer() as Server).address();
  if (address === null || typeof address === "string") throw new Error("the api entrypoint did not bind a TCP port");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await app.close();
  for (const key of ENV_KEYS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("every response carries the security headers", () => {
  for (const probe of PROBES) {
    it(`sets them on ${probe.what} — ${probe.method} ${probe.path}`, async () => {
      const response = await fetch(`${baseUrl}${probe.path}`, { method: probe.method, redirect: "manual" });
      // Asserted so the probe cannot rot into testing something else: a `404` where a `401` was
      // meant still carries the headers and would pass the loop below while proving nothing.
      expect(response.status).toBe(probe.status);

      for (const [name, value] of API_SECURITY_HEADERS) {
        expect(response.headers.get(name), `${name} on ${probe.what}`).toBe(value);
      }
    });
  }
});

describe("the policy itself", () => {
  it("forbids everything by default and refuses to be framed", () => {
    // Spelled out rather than read from the map: this is the assertion that makes a *loosened*
    // policy a deliberate edit in two places instead of a one-word change nobody reviews.
    expect(API_SECURITY_HEADERS.get("content-security-policy")).toBe(
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    expect(API_SECURITY_HEADERS.get("x-frame-options")).toBe("DENY");
    expect(API_SECURITY_HEADERS.get("x-content-type-options")).toBe("nosniff");
    expect(API_SECURITY_HEADERS.get("referrer-policy")).toBe("no-referrer");
  });
});
