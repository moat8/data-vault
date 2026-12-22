import { sourceOperationBody } from "./source-operation-body.js";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { DASHBOARD_API_BASE_PATH, DEVICE_API_BASE_PATH, TELEGRAM_WEBHOOK_PATH, OAUTH_BASE_PATH } from "@moat8/contract";
import { jsonBodyUpTo, rawBodyUpTo } from "./raw-body.js";
import { CamelCaseToSnakeCaseInterceptor } from "./wire-case.interceptor.js";
import { SnakeCaseToCamelCasePipe } from "./wire-case.pipe.js";
import { ZodValidationPipe } from "./zod-validation.pipe.js";
import { WireExceptionFilter } from "./exception.filter.js";
import { installHttpRequestLogging, type HttpLogRole } from "./http-request-log.js";

/**
 * A Telegram update is bounded. 4 096 characters of text, 1 024 of caption, one embedded reply.
 */
const WEBHOOK_BODY_LIMIT_BYTES = 1024 * 1024;

/**
 * The two database routes' JSON ceiling: a pasted CA is up to
 * 256 KiB, and AWS's whole bundle (165 KB) must paste as is. Every other JSON route keeps the global
 * 100 kB, except `prepare` (below); Telegram's webhook reads its own raw body, up to 1 MiB.
 */
export const DATABASE_BODY_LIMIT_BYTES = 512 * 1024;

/** `POST …/connections/database` (create) and `POST …/connections/:id/database` (edit). */
export const DATABASE_ROUTE_PATHS = [
  `${DASHBOARD_API_BASE_PATH}/connections/database`,
  `${DASHBOARD_API_BASE_PATH}/connections/:id/database`,
] as const;

/**
 * `POST /api/device/prepare`'s JSON ceiling: up to 1 000 paths of up to 1 024 characters each, so a
 * full batch of Cyrillic names is ~150 KB and the global 100 kB refused it `413` on every retry. The
 * client also splits a batch by bytes, so this is headroom rather than the only guard.
 */
export const PREPARE_BODY_LIMIT_BYTES = 1024 * 1024;

export const PREPARE_ROUTE_PATH = `${DEVICE_API_BASE_PATH}/prepare`;

/**
 * The one place per HTTP surface where the wire's `snake_case` dialect meets internal types. `main.api.ts` and `main.admin.ts` each call this once, at bootstrap —
 * never inside a handler.
 *
 * Order matters: `SnakeCaseToCamelCasePipe` runs first, so `ZodValidationPipe` always
 * validates the internal (camelCase) shape a DTO declares, never the wire's `snake_case`.
 */
export function configureWireContract(app: NestExpressApplication, role: HttpLogRole): void {
  installHttpRequestLogging(app, role);
  // ⚠ Telegram's webhook reads its body as bytes, on its path alone and ahead of the global parsers:
  // it answers a body it cannot read itself, and checks its secret before parsing anything. Its dialect is Telegram's, so the case pipe and
  // interceptor below never touch it — the handler takes the raw request and response.
  app.use(sourceOperationBody());
  for (const path of ["token", "revoke"]) app.use(`${OAUTH_BASE_PATH}/${path}`, rawBodyUpTo(16 * 1024, true));
  app.use(TELEGRAM_WEBHOOK_PATH, rawBodyUpTo(WEBHOOK_BODY_LIMIT_BYTES));
  app.use("/api/billing/paddle/webhook", rawBodyUpTo(WEBHOOK_BODY_LIMIT_BYTES));
  // ⚠ The database routes' JSON, on their two paths alone and ahead of the global parsers, for the
  // same reason — and, like it, never a function named `jsonParser` [`raw-body.ts`].
  for (const path of DATABASE_ROUTE_PATHS) app.use(path, jsonBodyUpTo(DATABASE_BODY_LIMIT_BYTES));
  app.use(PREPARE_ROUTE_PATH, jsonBodyUpTo(PREPARE_BODY_LIMIT_BYTES));
  app.useGlobalPipes(new SnakeCaseToCamelCasePipe(), new ZodValidationPipe());
  app.useGlobalInterceptors(new CamelCaseToSnakeCaseInterceptor());
  app.useGlobalFilters(new WireExceptionFilter());
}
