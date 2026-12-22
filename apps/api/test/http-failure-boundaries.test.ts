import "reflect-metadata";
import { createHmac, generateKeyPairSync } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { Logger, type ArgumentsHost, type ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { firstValueFrom, throwError } from "rxjs";
import Provider from "oidc-provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountPlanService, AccountPlanUnavailable } from "../src/modules/billing/access.service.js";
import { BillingNavigationFilter } from "../src/modules/billing/billing-navigation.filter.js";
import { BillingController } from "../src/modules/billing/billing.controller.js";
import { BillingService } from "../src/modules/billing/billing.service.js";
import { PaddleWebhookController } from "../src/modules/billing/billing.webhook.js";
import { PaddleUnavailable } from "../src/modules/billing/paddle.js";
import { SourceWorkPolicy } from "../src/modules/billing/source-work-policy.js";
import { OauthService } from "../src/modules/platform/oauth.service.js";
import { FilesController } from "../src/modules/vault/files.controller.js";
import { ApiError } from "../src/platform/http/api-error.js";
import { WireExceptionFilter } from "../src/platform/http/exception.filter.js";
import { reportHttpError } from "../src/platform/http/http-request-log.js";
import { PrincipalGuard } from "../src/platform/http/principal.guard.js";
import { RateLimitInterceptor } from "../src/platform/http/rate-limit.interceptor.js";
import type { RateLimiter } from "../src/platform/http/rate-limit.js";
import { deviceRequest } from "./support/device-request.js";

vi.mock("../src/platform/http/http-request-log.js", () => ({ reportHttpError: vi.fn() }));

const failure = Object.assign(new Error("private SQL and customer content"), {code: "42703"});
const config = {config: {billingEnabled: true, billingEnforcementEnabled: true, billing: {}, redeemRateLimit: {failuresPerMinute: 600}}};
const database = {db: {select: () => {throw failure;}}};

function response() {
  const res = {headersSent: false, writableEnded: false, statusCode: 200, setHeader: vi.fn(), status: vi.fn(), json: vi.fn(), end: vi.fn(), destroy: vi.fn()};
  res.status.mockImplementation((status: number) => {res.statusCode = status; return res;});
  return res;
}

function host(request: unknown, res: unknown): ArgumentsHost {
  return {switchToHttp: () => ({getRequest: () => request, getResponse: () => res})} as ArgumentsHost;
}

afterEach(() => {vi.clearAllMocks(); vi.restoreAllMocks();});

describe("HTTP failures retain their server-only cause", () => {
  it.each(["summary", "assertNotDeleting", "assertVault"] as const)("AccountPlanService.%s preserves the original error", async method => {
    const plans = new AccountPlanService(database as never, config as never);
    const error = await plans[method]("00000000-0000-7000-8000-000000000001").catch((cause: unknown) => cause) as AccountPlanUnavailable;
    expect(error).toBeInstanceOf(AccountPlanUnavailable);
    expect(error.cause).toBe(failure);
    expect(error.getResponse()).toEqual({error: "internal_error", message: "Account plan is temporarily unavailable", details: {retry_after_seconds: 60}});
  });

  it("preserves SourceWorkPolicy's original database failure", async () => {
    const plans = {assertVault: async () => {}};
    const policy = new SourceWorkPolicy(database as never, plans as never, config as never);
    await expect(policy.assertAllowed({vaultId: "00000000-0000-7000-8000-000000000001"} as never)).rejects.toMatchObject({cause: failure});
  });

  it("preserves billing summary and provider causes without exposing them in the envelope", async () => {
    const plans = {summary: async () => ({})};
    const billing = new BillingService(database as never, config as never, {} as never, plans as never, {} as never, {} as never);
    await expect(billing.summary("00000000-0000-7000-8000-000000000001")).rejects.toMatchObject({cause: failure});
    const unavailable = new PaddleUnavailable(false, 429, 7);
    const controller = new BillingController(billing);
    const error = await controller.available(() => Promise.reject(unavailable)).catch((cause: unknown) => cause) as ApiError;
    expect(error.cause).toBe(unavailable);
    expect(error.getResponse()).toEqual({error: "billing_provider_unavailable", message: "Billing provider temporarily unavailable", details: {retry_after_seconds: 7}});
  });

  it("logs handled 503 before returning its unchanged envelope and Retry-After", () => {
    const request = {};
    const res = response();
    const error = new AccountPlanUnavailable(failure);
    new WireExceptionFilter().catch(error, host(request, res));
    expect(reportHttpError).toHaveBeenCalledExactlyOnceWith(request, error, 503, "internal_error");
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith(error.getResponse());
    expect(res.setHeader).toHaveBeenCalledWith("Retry-After", "60");
  });

  it("does not rewrite a response whose headers have already been sent", () => {
    const request = {};
    const res = {...response(), headersSent: true};
    new WireExceptionFilter().catch(failure, host(request, res));
    expect(reportHttpError).toHaveBeenCalledExactlyOnceWith(request, failure, 200, undefined);
    expect(res.json).not.toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
    expect(res.destroy).toHaveBeenCalledOnce();
  });

  it("sanitizes hostile non-Error throws even when status or prototype inspection throws", () => {
    const res = response();
    const hostile = {get status() {throw failure;}};
    new WireExceptionFilter().catch(hostile, host({}, res));
    expect(res.json).toHaveBeenCalledWith({error: "internal_error", message: "Internal server error"});
    new WireExceptionFilter().catch(new Proxy({}, {getPrototypeOf() {throw failure;}}), host({}, res));
    expect(res.json).toHaveBeenCalledTimes(2);
  });
});

describe("responses that bypass the global exception filter", () => {
  it("keeps navigation redirects quiet and reports navigation 5xx with the same HTML policy", () => {
    const request = {};
    const filter = new BillingNavigationFilter();
    const redirect = response();
    filter.catch(new ApiError(401, "unauthorized", "Authentication required"), host(request, redirect));
    expect(redirect.statusCode).toBe(302);
    expect(redirect.setHeader).toHaveBeenCalledWith("Location", "/app/sign-in");
    expect(reportHttpError).not.toHaveBeenCalled();
    const res = response();
    const error = new AccountPlanUnavailable(failure);
    filter.catch(error, host(request, res));
    expect(reportHttpError).toHaveBeenCalledExactlyOnceWith(request, error, 503, "internal_error");
    expect(res.statusCode).toBe(503);
    expect(res.setHeader).toHaveBeenCalledWith("Cache-Control", "no-store");
    expect(res.end.mock.calls[0]?.[0]).toContain("We could not open Paddle");
    expect(res.end.mock.calls[0]?.[0]).not.toContain(failure.message);
  });

  it("reports a Paddle receipt failure while preserving its 503 protocol response", async () => {
    const bytes = Buffer.from(JSON.stringify({event_id: `evt_${"a".repeat(26)}`, event_type: "transaction.completed", occurred_at: new Date().toISOString(), data: {id: "txn_test"}}));
    const secret = "webhook-test-secret";
    const ts = Math.floor(Date.now() / 1000);
    const digest = createHmac("sha256", secret).update(`${ts}:`).update(bytes).digest("hex");
    const billing = {config: {config: {billingEnabled: true, billing: {environment: "sandbox", webhookSecret: secret}}}, database: {db: {transaction: async () => {throw failure;}}}, metrics: {billingOutcome: vi.fn()}};
    const request = {body: bytes, headers: {"paddle-signature": `ts=${ts};h1=${digest}`, "content-type": "application/json"}};
    const res = response();
    await new PaddleWebhookController(billing as never).receive(request, res);
    expect(reportHttpError).toHaveBeenCalledExactlyOnceWith(request, failure, 503, "internal_error");
    expect(res.json).toHaveBeenCalledWith({error: "internal_error", message: "Webhook receipt unavailable"});
    expect(billing.metrics.billingOutcome).toHaveBeenCalledWith("webhook", "failure");
  });

  it("reports OAuth limiter outages without replacing the OAuth protocol body", async () => {
    const service = new OauthService({} as never, {} as never, {} as never, {take: async () => {throw failure;}} as never, {} as never, {} as never);
    const request = {headers: {}, socket: {remoteAddress: "127.0.0.1"}} as IncomingMessage;
    const res = response();
    await service.protocol(request, res as unknown as ServerResponse);
    expect(reportHttpError).toHaveBeenCalledExactlyOnceWith(request, failure, 503);
    expect(res.statusCode).toBe(503);
    expect(res.end).toHaveBeenCalledWith(JSON.stringify({error: "temporarily_unavailable"}));
  });

  it("reports OAuth persistence failure from its own provider middleware", async () => {
    const use = vi.spyOn(Provider.prototype, "use");
    const jwk = generateKeyPairSync("ed25519").privateKey.export({format: "jwk"});
    const oauthConfig = {config: {publicOrigin: "https://vault.test", sessionSecret: "a-long-test-only-session-secret", oauthJwks: JSON.stringify({keys: [{...jwk, kid: "test", use: "sig", alg: "EdDSA"}]}), isDevelopment: true}};
    const service = new OauthService({db: {transaction: async () => {throw failure;}}} as never, oauthConfig as never, {} as never, {} as never, {} as never, {} as never);
    void service.provider;
    const middleware = use.mock.calls.at(-1)![0] as (ctx: unknown, next: () => Promise<void>) => Promise<void>;
    const req = {};
    const ctx = {req, path: "/token", status: 200, body: undefined as unknown, remove: vi.fn(), set: vi.fn()};
    await middleware(ctx, async () => {});
    expect(reportHttpError).toHaveBeenCalledExactlyOnceWith(req, failure, 500);
    expect(ctx.status).toBe(500);
    expect(ctx.body).toEqual({error: "server_error", error_description: "Authorization service could not persist the request"});
    expect(ctx.remove).toHaveBeenCalledWith("Location");
    expect(ctx.remove).toHaveBeenCalledWith("Set-Cookie");
  });

  it("reports the provider's public server_error event even before it finalizes the OAuth status", () => {
    const jwk = generateKeyPairSync("ed25519").privateKey.export({format: "jwk"});
    const oauthConfig = {config: {publicOrigin: "https://vault.test", sessionSecret: "a-long-test-only-session-secret", oauthJwks: JSON.stringify({keys: [{...jwk, kid: "test", use: "sig", alg: "EdDSA"}]}), isDevelopment: true}};
    const service = new OauthService({} as never, oauthConfig as never, {} as never, {} as never, {} as never, {} as never);
    const req = {};
    service.provider.emit("server_error", {req, status: 302}, failure);
    expect(reportHttpError).toHaveBeenCalledExactlyOnceWith(req, failure, 500);
  });

  it("reports a late broken file stream without another response or thrown error", async () => {
    const body = new ReadableStream<Uint8Array>({start(source) {source.error(failure);}});
    const delivery = {open: async () => ({outcome: "streaming", path: "private-client-filename.txt", body})};
    const metrics = {fileServe: vi.fn()};
    const files = new FilesController(delivery as never, metrics as never, {continueSync: vi.fn()} as never);
    const stream = new PassThrough();
    stream.on("error", () => {});
    const res = Object.assign(stream, {headersSent: true, statusCode: 200, setHeader: vi.fn()});
    const request = deviceRequest();
    await expect(files.download(request, {path: "private-client-filename.txt"}, res as unknown as ServerResponse)).resolves.toBeUndefined();
    expect(reportHttpError).toHaveBeenCalledExactlyOnceWith(request, failure, 200);
    expect(metrics.fileServe).toHaveBeenCalledExactlyOnceWith("stream_broken");
    expect(res.destroyed).toBe(true);
  });
});

describe("guard and rate limiter outages", () => {
  it("preserves the principal resolver's cause on its generic 500", async () => {
    const sessions = {authenticate: async () => {throw failure;}};
    const guard = new PrincipalGuard(new Reflector(), {} as never, sessions, {} as never, {} as never);
    const context = {getHandler: () => function handler() {}, getClass: () => class Controller {}, switchToHttp: () => ({getRequest: () => ({method: "GET", headers: {}}), getResponse: () => response()})} as unknown as ExecutionContext;
    await expect(guard.canActivate(context)).rejects.toMatchObject({cause: failure, response: {error: "internal_error", message: "Internal server error"}});
  });

  it("preserves limiter outage causes, while refusal bookkeeping failures keep the original 401", async () => {
    const warning = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const res = response();
    const context = {getType: () => "http", switchToHttp: () => ({getRequest: () => ({method: "POST", url: "/api/device/redeem"}), getResponse: () => res})} as unknown as ExecutionContext;
    const limiter: RateLimiter = {describe: () => "test", check: async () => {throw failure;}, take: async () => {throw failure;}};
    const interceptor = new RateLimitInterceptor(config as never, limiter);
    const next = {handle: () => throwError(() => new ApiError(401, "unauthorized", "No such code"))};
    await expect(interceptor.intercept(context, next)).rejects.toMatchObject({cause: failure, response: {error: "request_failed"}});
    expect(res.setHeader).toHaveBeenCalledWith("retry-after", "5");
    limiter.check = async () => ({allowed: true, retryAfterMs: 0});
    await expect(firstValueFrom(await interceptor.intercept(context, next))).rejects.toMatchObject({response: {error: "unauthorized"}});
    expect(warning).toHaveBeenCalledOnce();
    expect(warning.mock.calls[0]?.[0]).toMatchObject({operation: "record_rate_limit_refusal", policy: "device-redeem", kind: "database", sqlstate: "42703"});
    expect(JSON.stringify(warning.mock.calls)).not.toContain(failure.message);
  });
});
