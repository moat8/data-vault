import { Catch, HttpException, type ArgumentsHost, type ExceptionFilter } from "@nestjs/common";
import type { ApiErrorCode } from "@moat8/contract";
import { ApiError } from "../../platform/http/api-error.js";
import { reportHttpError } from "../../platform/http/http-request-log.js";

interface NavigationResponse {
  setHeader(name: string, value: string): void;
  status(code: number): NavigationResponse;
  end(body?: string): void;
}

/** Browser navigation needs a useful page, while the POST API keeps its existing error envelope. */
@Catch()
export class BillingNavigationFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<NavigationResponse>();
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    const body = error instanceof ApiError ? error.getResponse() as { error: ApiErrorCode } : undefined;
    const destination = body?.error === "step_up_required" ? "/app/billing/portal"
      : body?.error === "unauthorized" ? "/app/sign-in" : undefined;
    if (destination) {
      response.setHeader("Location", destination);
      response.status(302).end();
      return;
    }
    const status = error instanceof HttpException ? error.getStatus() : 500;
    if (status >= 500) reportHttpError(host.switchToHttp().getRequest<unknown>(), error, status, body?.error);
    const message = status === 404 ? "This billing document is not available."
      : status === 400 ? "This billing link is invalid."
      : "We could not open Paddle. Please try again.";
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    response.status(status).end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Billing</title><body><main><h1>${message}</h1><p><a href="">Retry</a> · <a href="/app/billing">Back to billing</a></p></main></body></html>`);
  }
}
