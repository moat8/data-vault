import { HttpException } from "@nestjs/common";
import type { ApiErrorCode, ErrorEnvelope } from "@moat8/contract";

/**
 * `HttpException.getResponse()` returns
 * exactly the envelope object, so Nest's own default handling already serializes it correctly
 * with no filter involved — `WireExceptionFilter` exists to bring *other* exceptions (Nest's
 * defaults, an unhandled throw) into the same shape, not to reshape this one.
 *
 * One closed union, read by this server, by the shipped clients
 * and by the dashboard SPA that branches on it. A code this server invents locally does not exist.
 */
export class ApiError extends HttpException {
  constructor(status: number, error: ApiErrorCode, message: string, details?: Record<string, unknown>, options?: { cause?: unknown }) {
    const envelope: ErrorEnvelope = details === undefined ? { error, message } : { error, message, details };
    super(envelope, status, options);
  }
}
