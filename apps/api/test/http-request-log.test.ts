import "reflect-metadata";
import { request as httpRequest, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { Body, Controller, Get, Logger, Module, Post, Req, Res, UseGuards } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/platform/http/api-error.js";
import { reportHttpError } from "../src/platform/http/http-request-log.js";
import { RedactingConsoleLogger } from "../src/platform/http/log-redaction.js";
import { attachAuthenticatedRequest } from "../src/platform/http/principal.js";
import { mintVaultScopeForResolvedPrincipal } from "../src/platform/db/scope/vault-scope.js";
import { configureWireContract } from "../src/platform/http/wire-http.js";
import { WireProbeModule } from "../src/platform/http/wire-contract-probe.js";
import { logsDuring } from "./support/captured-logs.js";

const SECRET = "private-customer@example.test-connector-content";
const VAULT_ID = "018d1234-5678-7000-8000-123456789abc";
const DEVICE_ID = "018d1234-5678-7000-8000-abcdef123456";
const ACCOUNT_ID = "018d1234-5678-7000-8000-abcdef654321";
let healthStatus = 200;
let onPending: (() => void) | undefined;
let onPendingClosed: (() => void) | undefined;
let onStreamClosed: (() => void) | undefined;

@Controller()
class ProbeController {
  @Get("ok/:id")
  ok() { return { ok: true }; }

  @Post("echo")
  echo(@Body() _body: unknown) { return { ok: true }; }

  @Get("handled")
  handled(): never {
    const driver = Object.assign(new Error(`SQL SELECT ${SECRET}`), { code: "42703" });
    throw new ApiError(503, "internal_error", "Account plan is temporarily unavailable", { retry_after_seconds: 60 }, {
      cause: new Error(`Failed query params ${SECRET}`, { cause: driver }),
    });
  }

  @Get("unexpected")
  unexpected(): never { throw new Error(SECRET); }

  @Get("non-error")
  nonError(): never { throw { message: SECRET, token: SECRET }; }

  @Get("guard")
  @UseGuards({ canActivate: () => { throw new ApiError(401, "unauthorized", "Authentication required"); } })
  denied() { return {}; }

  @Get("redirect")
  redirect(@Res() response: ServerResponse) {
    response.statusCode = 302;
    response.setHeader("Location", `/ok/private?token=${SECRET}`);
    response.end();
  }

  @Get("direct")
  direct(@Res() response: ServerResponse) { response.statusCode = 503; response.end(); }

  @Get("health")
  health(@Res() response: ServerResponse) { response.statusCode = healthStatus; response.end(); }

  @Get("principal")
  principal(@Req() request: object) {
    const principal = { kind: "device-token", vaultId: VAULT_ID } as const;
    attachAuthenticatedRequest(request, {
      principal, scope: mintVaultScopeForResolvedPrincipal(principal), session: undefined,
      device: { vaultId: VAULT_ID, deviceId: DEVICE_ID, connections: "all" },
    });
    return {};
  }

  @Get("session")
  session(@Req() request: object) {
    const principal = { kind: "session", vaultId: VAULT_ID } as const;
    attachAuthenticatedRequest(request, {
      principal, scope: mintVaultScopeForResolvedPrincipal(principal), device: undefined,
      session: { accountId: ACCOUNT_ID, vaultId: VAULT_ID, sessionId: SECRET,
        authenticatedAt: new Date(), expiresAt: new Date(), signInMethod: "email", googleLinked: false },
    });
    return {};
  }

  @Get("duplicate")
  duplicate(@Req() request: object): never {
    const failure = new Error(SECRET);
    reportHttpError(request, failure, 500);
    throw failure;
  }

  @Get("pending")
  pending(@Res() response: ServerResponse) {
    response.once("close", () => onPendingClosed?.());
    onPending?.();
  }

  @Get("stream")
  stream(@Req() request: IncomingMessage, @Res() response: ServerResponse) {
    response.write("first chunk");
    response.once("close", () => {
      reportHttpError(request, new Error(SECRET), response.statusCode);
      onStreamClosed?.();
    });
  }
}

@Module({ imports: [WireProbeModule], controllers: [ProbeController] })
class ProbeModule {}

interface Event extends Record<string, unknown> { event: string; request_id: string; }
function events(logs: string): Event[] {
  return logs.split("\n").filter(Boolean).map((line) => JSON.parse(line) as { message: Event })
    .map((line) => line.message).filter((event) => event?.event === "http_request" || event?.event === "http_error");
}
function completions(logs: string) { return events(logs).filter((event) => event.event === "http_request"); }
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
let app: NestExpressApplication;
let baseUrl: string;

beforeAll(async () => {
  await logsDuring(async () => {
    app = await NestFactory.create<NestExpressApplication>(ProbeModule, { logger: new RedactingConsoleLogger({ json: true, colors: false }) });
    configureWireContract(app, "api");
    await app.listen(0, "127.0.0.1");
    const address = (app.getHttpServer() as Server).address();
    if (!address || typeof address === "string") throw new Error("probe did not bind");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });
});
afterAll(async () => { await app?.close(); });

describe("HTTP journal through production shared wiring", () => {
  it("records final outcomes once for handlers, guards, validation, parsers and unmatched routes without input data", async () => {
    const captured = await logsDuring(async () => {
      const probes: [string, RequestInit | undefined, number][] = [
        [`/ok/${SECRET}?secret=${SECRET}`, { headers: { authorization: `Bearer ${SECRET}`, cookie: `session=${SECRET}`, "x-request-id": SECRET } }, 200],
        ["/redirect", { redirect: "manual" }, 302],
        ["/guard", undefined, 401],
        ["/_wire-probe", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ first_name: 42 }) }, 400],
        [`/unknown/${SECRET}`, undefined, 404],
        ["/echo", { method: "POST", headers: { "content-type": "application/json" }, body: `{${SECRET}` }, 400],
        ["/echo", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: SECRET.repeat(5000) }) }, 413],
        ["/direct", undefined, 503],
      ];
      const ids: string[] = [];
      for (const [path, init, status] of probes) {
        const response = await fetch(`${baseUrl}${path}`, init);
        expect(response.status).toBe(status);
        ids.push(response.headers.get("x-request-id")!);
        await response.arrayBuffer();
      }
      await tick();
      return ids;
    });
    const records = completions(captured.logs);
    expect(records).toHaveLength(8);
    expect(events(captured.logs)).toHaveLength(8);
    expect(records.map((record) => record.status)).toEqual([200, 302, 401, 400, 404, 400, 413, 503]);
    expect(records.map((record) => record.request_id)).toEqual(captured.result);
    expect(new Set(captured.result).size).toBe(8);
    expect(records[0]).toMatchObject({ method: "GET", route: "/ok/:id", role: "api", outcome: "completed" });
    expect(records[4]?.route).toBe("unmatched");
    for (const record of records) {
      expect(record.request_id).toMatch(/^[0-9a-f-]{36}$/);
      expect(record.duration_ms).toBeGreaterThanOrEqual(0);
      expect(Number.isFinite(record.duration_ms)).toBe(true);
    }
    expect(captured.logs).not.toContain(SECRET);
  });

  it("diagnoses handled 503 before envelope return, preserving retry and hiding nested SQL/provider text", async () => {
    const captured = await logsDuring(async () => {
      const response = await fetch(`${baseUrl}/handled`);
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("60");
      expect(await response.json()).toEqual({ error: "internal_error", message: "Account plan is temporarily unavailable", details: { retry_after_seconds: 60 } });
      await tick();
      return response.headers.get("x-request-id");
    });
    const records = events(captured.logs);
    expect(records).toHaveLength(2);
    expect(records.every((record) => record.request_id === captured.result)).toBe(true);
    expect(records.find((record) => record.event === "http_error")).toMatchObject({ status: 503, error_code: "internal_error", sqlstate: "42703" });
    expect(completions(captured.logs)).toHaveLength(1);
    expect(captured.logs).not.toContain(SECRET);
    expect(captured.logs).not.toContain("Failed query");
  });

  it("reports unexpected/non-Error throws and deduplicates a previously reported exception", async () => {
    for (const path of ["unexpected", "non-error", "duplicate"]) {
      const captured = await logsDuring(async () => {
        const response = await fetch(`${baseUrl}/${path}`);
        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({ error: "internal_error", message: "Internal server error" });
        await tick();
      });
      expect(events(captured.logs)).toHaveLength(2);
      expect(events(captured.logs).filter((event) => event.event === "http_error")).toHaveLength(1);
      expect(captured.logs).not.toContain(SECRET);
    }
  });

  it("includes trusted internal IDs, never session credentials or arbitrary route IDs", async () => {
    const captured = await logsDuring(async () => {
      await (await fetch(`${baseUrl}/principal`)).arrayBuffer();
      await (await fetch(`${baseUrl}/session`)).arrayBuffer();
      await tick();
    });
    expect(completions(captured.logs)[0]).toMatchObject({ vault_id: VAULT_ID, device_id: DEVICE_ID });
    expect(completions(captured.logs)[1]).toMatchObject({ vault_id: VAULT_ID, account_id: ACCOUNT_ID });
    expect(captured.logs).not.toContain(SECRET);
  });

  it("preserves the business response when the logging sink throws", async () => {
    const sink = vi.spyOn(Logger.prototype, "error").mockImplementation(() => { throw new Error("sink unavailable"); });
    try {
      const response = await fetch(`${baseUrl}/handled`);
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("60");
      expect(await response.json()).toMatchObject({ error: "internal_error" });
      await tick();
      expect(sink).toHaveBeenCalled();
    } finally { sink.mockRestore(); }
  });

  it("suppresses only matched successful health and keeps failure and concurrency distinct", async () => {
    const captured = await logsDuring(async () => {
      await (await fetch(`${baseUrl}/health`)).arrayBuffer();
      await (await fetch(`${baseUrl}/health`, { method: "HEAD" })).arrayBuffer();
      healthStatus = 503;
      await (await fetch(`${baseUrl}/health`)).arrayBuffer();
      healthStatus = 200;
      const responses = await Promise.all([fetch(`${baseUrl}/ok/one`), fetch(`${baseUrl}/unexpected`)]);
      await Promise.all(responses.map((response) => response.arrayBuffer()));
      await tick();
    });
    const records = completions(captured.logs);
    expect(records).toHaveLength(3);
    expect(records[0]).toMatchObject({ route: "/health", status: 503 });
    expect(new Set(records.map((record) => record.request_id)).size).toBe(3);
    const error = events(captured.logs).find((event) => event.event === "http_error");
    expect(records.find((record) => record.request_id === error?.request_id)?.route).toBe("/unexpected");
  });

  it("records abort before headers as null and late stream failure once with its original ID", async () => {
    const captured = await logsDuring(async () => {
      let accepted!: () => void;
      const ready = new Promise<void>((resolve) => { accepted = resolve; });
      const pendingObserved = new Promise<void>((resolve) => { onPendingClosed = resolve; });
      onPending = accepted;
      const pending = httpRequest(`${baseUrl}/pending`);
      const pendingClosed = new Promise<void>((resolve) => { pending.on("error", () => {}); pending.once("close", resolve); });
      pending.end();
      await ready;
      pending.destroy();
      await pendingClosed;
      await pendingObserved;
      const streamObserved = new Promise<void>((resolve) => { onStreamClosed = resolve; });
      const streamClosed = new Promise<void>((resolve, reject) => {
        const streaming = httpRequest(`${baseUrl}/stream`, (response) => {
          response.once("data", () => response.destroy());
          response.once("close", resolve);
          response.on("error", () => {});
        });
        streaming.once("error", reject);
        streaming.end();
      });
      await streamClosed;
      await streamObserved;
      onPending = undefined;
      onPendingClosed = undefined;
      onStreamClosed = undefined;
    });
    const records = completions(captured.logs);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ route: "/pending", status: null, outcome: "aborted" });
    expect(records[1]).toMatchObject({ route: "/stream", status: 200, outcome: "aborted" });
    expect(events(captured.logs).find((event) => event.event === "http_error")?.request_id).toBe(records[1]?.request_id);
    expect(events(captured.logs)).toHaveLength(3);
    expect(captured.logs).not.toContain(SECRET);
  });
});
