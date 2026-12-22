import { Catch, HttpException, HttpStatus } from "@nestjs/common";
import type { ArgumentsHost, ExceptionFilter } from "@nestjs/common";
import type { ApiErrorCode } from "@moat8/contract";
import { errorEnvelopeSchema } from "@moat8/contract";
import { reportHttpError } from "./http-request-log.js";

/**
 * Duck-typed rather than imported from `express`: `apps/api` depends on
 * `@nestjs/platform-express`, not `express` directly, so its types are not a declared
 * dependency here. `status().json()` is all this filter needs.
 */
interface JsonResponse {
  readonly headersSent?: boolean;
  readonly statusCode?: number;
  readonly writableEnded?: boolean;
  destroy?(): unknown;
  setHeader?(name: string, value: string): void;
  status(code: number): this;
  json(body: unknown): this;
}

const STATUS_INFO: Record<number, { code: ApiErrorCode; message: string }> = {
  400: { code: "validation_failed", message: "Request failed validation" },
  401: { code: "unauthorized", message: "Authentication required" },
  403: { code: "forbidden", message: "Forbidden" },
  404: { code: "not_found", message: "Not found" },
  405: { code: "method_not_allowed", message: "Method not allowed" },
  413: { code: "payload_too_large", message: "Request body too large" },
};

function resolveStatus(exception: unknown): number {
  try {
    const candidate = exception as { status?: unknown; statusCode?: unknown } | null;
    const status = exception instanceof HttpException ? exception.getStatus() : candidate?.status ?? candidate?.statusCode;
    if (typeof status === "number" && Number.isInteger(status) && status >= 400 && status < 600) return status;
  } catch { /* Unknown thrown objects may have throwing getters. */ }
  return HttpStatus.INTERNAL_SERVER_ERROR;
}

function envelopeOf(exception: unknown) {
  try {
    if (exception instanceof HttpException) {
      const parsed = errorEnvelopeSchema.safeParse(exception.getResponse());
      if (parsed.success) return parsed.data;
    }
  } catch { /* A hostile thrown value is still a generic server error. */ }
  return undefined;
}

/**
 * Error}` shape and never a raw exception message.
 *
 * `ApiError` (the pipe, a guard, a handler) already carries the envelope as its response body
 * — this filter recognizes that shape and passes it through unchanged. Everything else (Nest's
 * built-in 404, a body-parser `SyntaxError` on unparsable JSON, an unhandled throw) is
 * sanitized into the same envelope from its status code alone: `message` never carries
 * internals — no exception text, no stack, no SQL. The real error is logged
 * server-side instead of returned.
 */
@Catch()
export class WireExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const request = host.switchToHttp().getRequest<unknown>();
    const response = host.switchToHttp().getResponse<JsonResponse>();
    const status = resolveStatus(exception);
    const envelope = envelopeOf(exception);
    if (status >= 500) reportHttpError(request, exception, response.headersSent ? response.statusCode ?? status : status, envelope?.error);
    if (response.headersSent) {
      if (!response.writableEnded) response.destroy?.();
      return;
    }

    if (envelope) {
      if (envelope.error === "platform_access_required") response.setHeader?.("Retry-After", "60");
      else if (status === 503 || status === 429) {
        const retry = envelope.details?.retry_after_seconds;
        if (typeof retry === "number" && Number.isFinite(retry) && retry > 0) response.setHeader?.("Retry-After", String(Math.ceil(retry)));
      }
      response.status(status).json(envelope);
      return;
    }

    const info = STATUS_INFO[status] ?? { code: "internal_error" as ApiErrorCode, message: "Internal server error" };
    response.status(status).json({ error: info.code, message: status >= 500 ? "Internal server error" : info.message });
  }
}
