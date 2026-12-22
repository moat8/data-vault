import { randomUUID } from "node:crypto";
import { METHODS, type IncomingMessage, type ServerResponse } from "node:http";
import { Logger } from "@nestjs/common";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { apiErrorCodeSchema, type ApiErrorCode } from "@moat8/contract";
import { isUuid } from "../db/uuid.js";
import { readAuthenticatedRequest } from "./principal.js";
import { safeErrorForLog } from "./safe-error.js";

export type HttpLogRole = "api" | "admin" | "assistant";
type LogRequest = IncomingMessage & { route?: { path?: unknown } };
interface RequestState {
  readonly role: HttpLogRole;
  readonly id: string;
  readonly response: ServerResponse;
  diagnosticWritten: boolean;
}

const requests = new WeakMap<object, RequestState>();
const methods = new Set(METHODS);
const logger = new Logger("Http");

function metadata(request: LogRequest, state: RequestState) {
  const path = request.route?.path;
  const route = typeof path === "string" && path.length <= 512 && !/[\r\n?#]/.test(path) ? path : "unmatched";
  const authenticated = readAuthenticatedRequest(request);
  const accountId = authenticated?.session?.accountId ?? authenticated?.platform?.accountId;
  const vaultId = authenticated?.principal.vaultId;
  const deviceId = authenticated?.device?.deviceId;
  return {
    role: state.role,
    request_id: state.id,
    method: request.method && methods.has(request.method) ? request.method : "OTHER",
    route,
    ...(isUuid(accountId) ? { account_id: accountId } : {}),
    ...(isUuid(vaultId) ? { vault_id: vaultId } : {}),
    ...(isUuid(deviceId) ? { device_id: deviceId } : {}),
  };
}

/** State survives close until the request is collected, so a late pipeline rejection keeps its ID. */
export function reportHttpError(request: unknown, error: unknown, status: number, errorCode?: ApiErrorCode): void {
  if (typeof request !== "object" || request === null) return;
  const state = requests.get(request);
  if (!state || state.diagnosticWritten) return;
  state.diagnosticWritten = true;
  try {
    const parsedCode = apiErrorCodeSchema.safeParse(errorCode);
    logger.error({
      event: "http_error",
      ...metadata(request as LogRequest, state),
      status: state.response.headersSent ? state.response.statusCode : status,
      ...(parsedCode.success ? { error_code: parsedCode.data } : {}),
      ...safeErrorForLog(error),
    });
  } catch {
    // Logging is best effort; a sink failure must not change the HTTP response.
  }
}

export function installHttpRequestLogging(app: NestExpressApplication, role: HttpLogRole): void {
  app.use((request: LogRequest, response: ServerResponse, next: () => void) => {
    const started = performance.now();
    const state: RequestState = { role, id: randomUUID(), response, diagnosticWritten: false };
    requests.set(request, state);
    response.setHeader("X-Request-ID", state.id);
    let completed = false;
    const finish = () => finalize(false);
    const close = () => finalize(!response.writableFinished);
    function finalize(aborted: boolean): void {
      if (completed) return;
      completed = true;
      response.off("finish", finish);
      response.off("close", close);
      try {
        const fields = metadata(request, state);
        const status = response.headersSent ? response.statusCode : null;
        if (!aborted && status === 200 && fields.route === "/health" && ["GET", "HEAD"].includes(fields.method)) return;
        const event = {
          event: "http_request",
          ...fields,
          status,
          duration_ms: Math.max(0, performance.now() - started),
          outcome: aborted ? "aborted" : "completed",
        };
        if (aborted) logger.warn(event);
        else if (status !== null && status >= 500) logger.error(event);
        else logger.log(event);
      } catch {
        // The response has already finished; never retry a failed log through the same sink.
      }
    }
    response.once("finish", finish);
    response.once("close", close);
    next();
  });
}
