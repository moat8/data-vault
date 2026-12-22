import type { IncomingMessage, ServerResponse } from "node:http";
import { PLATFORM_API_BASE_PATH } from "@moat8/contract";

export const SOURCE_REQUEST_BYTES = 16 * 1024 * 1024;
export const SOURCE_RESPONSE_BYTES = 32 * 1024 * 1024;
export const SOURCE_INVOCATION_MS = 60_000;
export const SOURCE_BODY_MS = 15_000;
export const SOURCE_EXCHANGE_MS = 30_000;
export const SOURCE_BUDGET_WAIT_MS = 5_000;
export const SOURCE_EXCHANGES = 16;
const PREFIX = `${PLATFORM_API_BASE_PATH}/source-connections`;
export interface OperationLifetime {readonly signal: AbortSignal; readonly deadline: number}
const lifetimes = new WeakMap<object, OperationLifetime>();
export const operationLifetime = (request: object): OperationLifetime | undefined => lifetimes.get(request);

/** Check before schema recursion; native map keys are data, including prototype-looking keys. */
export function validOperationJson(value: unknown): boolean {
  const pending = [{value, depth: 0}];
  let nodes = 0;
  while (pending.length) {
    const current = pending.pop()!;
    if (current.depth > 64) return false;
    const item = current.value;
    if (item === null || typeof item === "string" || typeof item === "boolean") continue;
    if (typeof item === "number") {if (!Number.isFinite(item)) return false; continue;}
    if (typeof item !== "object" || (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null)) return false;
    const values = Object.values(item);
    nodes += values.length;
    if (nodes > 100_000) return false;
    for (const child of values) pending.push({value: child, depth: current.depth + 1});
  }
  return true;
}

export function sourceOperationBody() {
  let active = 0;
  return function sourceBody(request: IncomingMessage & {body?: unknown}, response: ServerResponse, next: () => void): void {
    const path = (request.url ?? "").split("?")[0]!.toLowerCase();
    if (path !== PREFIX && !path.startsWith(`${PREFIX}/`)) {next(); return;}
    response.setHeader("cache-control", "no-store");
    if (request.method !== "POST" || !new RegExp(`^${PREFIX}/[^/]+/operations/[^/]+/?$`).test(path)) {next(); return;}
    const refuse = (status: number, error: string): void => {
      chunks.length = 0;
      response.statusCode = status;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({error, message: "Source operation request refused"}));
      request.resume();
    };
    const chunks: Buffer[] = [];
    if (active >= 4) {refuse(429, "rate_limited"); return;}
    active++;
    const lifetime = new AbortController();
    const deadline = Date.now() + SOURCE_INVOCATION_MS;
    lifetimes.set(request, {signal: lifetime.signal, deadline});
    const invocationTimer = setTimeout(() => {lifetime.abort(); if (!response.writableEnded) refuse(503, "source_operations_unavailable");}, SOURCE_INVOCATION_MS);
    let bodyTimer: ReturnType<typeof setTimeout> | undefined;
    let released = false;
    const release = () => {
      if (released) return;
      released = true; active--; chunks.length = 0;
      clearTimeout(invocationTimer); clearTimeout(bodyTimer); lifetime.abort();
    };
    response.once("finish", release); response.once("close", release); request.once("aborted", release);
    if (request.headers["content-encoding"] !== undefined || request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {refuse(415, "unsupported_media_type"); return;}
    if (Number(request.headers["content-length"]) > SOURCE_REQUEST_BYTES) {refuse(413, "payload_too_large"); return;}
    let bytes = 0;
    let settled = false;
    bodyTimer = setTimeout(() => {settled = true; refuse(400, "validation_failed");}, SOURCE_BODY_MS);
    request.on("data", (chunk: Buffer) => {
      if (settled || released) return;
      bytes += chunk.length;
      if (bytes > SOURCE_REQUEST_BYTES) {settled = true; clearTimeout(bodyTimer); refuse(413, "payload_too_large"); return;}
      chunks.push(chunk);
    });
    request.on("end", () => {
      clearTimeout(bodyTimer);
      if (settled || released) return;
      settled = true;
      try {
        const value: unknown = JSON.parse(new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(Buffer.concat(chunks)));
        if (!validOperationJson(value)) {refuse(400, "validation_failed"); return;}
        request.body = value;
      } catch {refuse(400, "validation_failed"); return;}
      chunks.length = 0;
      next();
    });
    request.on("error", () => {settled = true; if (!response.writableEnded) refuse(400, "validation_failed"); release();});
  };
}
