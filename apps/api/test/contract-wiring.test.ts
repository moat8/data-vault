import "reflect-metadata";
import type { Server } from "node:http";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { afterEach, describe, expect, it } from "vitest";
import { configureWireContract } from "../src/platform/http/wire-http.js";
import { WireProbeModule } from "../src/platform/http/wire-contract-probe.js";

/**
 * The global Zod validation pipe, the error envelope, and the camelCase↔snake_case edge.
 * No domain route exists yet, so this boots
 * `WireProbeModule` — a throwaway probe with exactly one route, defined in `src/platform/http`
 * for the reason documented on that file — wired through the same `configureWireContract` call
 * `main.api.ts` and `main.admin.ts` use, and proves the mechanism over a real HTTP round trip.
 * `WireProbeModule` is never registered in `AppModule`.
 */

async function bootProbe(): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(WireProbeModule, { logger: false });
  configureWireContract(app, "api");
  await app.listen(0);
  return app;
}

function boundPort(app: NestExpressApplication): number {
  const address = (app.getHttpServer() as Server).address();
  if (address === null || typeof address === "string") {
    throw new Error("expected the probe app to bind a TCP address");
  }
  return address.port;
}

let app: NestExpressApplication | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe("the camelCase↔snake_case edge", () => {
  it("round-trips: a snake_case request body arrives internally as camelCase and leaves as snake_case", async () => {
    app = await bootProbe();

    const response = await fetch(`http://127.0.0.1:${boundPort(app)}/_wire-probe`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ first_name: "Ada", is_active: true }),
    });

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      first_name: "Ada",
      is_active: true,
      handled_internally: true,
    });
  });
});

describe("the API error envelope", () => {
  it("answers a malformed body with {error, message, details}, never nestjs-zod's default shape", async () => {
    app = await bootProbe();

    // `first_name` is the wrong type and `is_active` is missing entirely.
    const response = await fetch(`http://127.0.0.1:${boundPort(app)}/_wire-probe`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ first_name: 42 }),
    });

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: unknown; message: unknown; details: unknown };

    expect(body.error).toBe("validation_failed");
    expect(typeof body.message).toBe("string");
    // Never carries internals — no Zod internals leak past the envelope's `details` key.
    expect(body).not.toHaveProperty("statusCode");
    expect(body).not.toHaveProperty("errors");
    expect(body.details).toMatchObject({ issues: expect.any(Array) });
  });

  it("sanitizes Nest's own default 404 into the same envelope shape", async () => {
    app = await bootProbe();

    const response = await fetch(`http://127.0.0.1:${boundPort(app)}/nowhere`);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found", message: "Not found" });
  });
});

/**
 * The probe has no `prepare` route, so a body that clears the ceiling lands on Nest's `404` — which
 * is the proof it was not refused by size.
 */
describe("body ceilings", () => {
  const post = (path: string, padding: number): Promise<Response> =>
    fetch(`http://127.0.0.1:${boundPort(app!)}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ paths: ["я".repeat(padding)] }),
    });

  it("lets a 150 KB body through to prepare, where the global 100 kB refused it", async () => {
    app = await bootProbe();

    const response = await post("/api/device/prepare", 75_000);

    expect(response.status).toBe(404);
  });

  it("answers over any ceiling 413 payload_too_large, never internal_error", async () => {
    app = await bootProbe();

    const prepare = await post("/api/device/prepare", 600_000);
    expect(prepare.status).toBe(413);
    expect(await prepare.json()).toEqual({ error: "payload_too_large", message: "Request body too large" });

    const global = await post("/_wire-probe", 75_000);
    expect(global.status).toBe(413);
    expect(await global.json()).toEqual({ error: "payload_too_large", message: "Request body too large" });
  });
});
