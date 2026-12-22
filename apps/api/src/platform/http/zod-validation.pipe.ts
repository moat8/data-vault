import type { PipeTransform } from "@nestjs/common";
import { createZodValidationPipe } from "nestjs-zod";
import { z } from "zod";
import { ApiError } from "./api-error.js";

/**
 * `nestjs-zod`'s validation pipe, reconfigured to throw `ApiError` instead of its
 * own `ZodValidationException`.
 *
 * Used globally with no constructor argument (see `configureWireContract`): it reads each
 * parameter's reflected type and validates against that type's schema only when the type was
 * declared via `createZodDto` (`nestjs-zod`'s `isZodDto` check) — a plain `string`/`number`
 * parameter, or one with no DTO, passes through untouched.
 *
 * Explicitly typed as a bare pipe constructor, always called with no argument (see
 * `configureWireContract`) — `tsc -b`'s declaration emit otherwise cannot name
 * `createZodValidationPipe`'s inferred return type without reaching into `nestjs-zod`'s own
 * internal module path (TS2742).
 */
export const ZodValidationPipe: new () => PipeTransform = createZodValidationPipe({
  createValidationException: (error: unknown) => {
    if (error instanceof z.ZodError) {
      return new ApiError(400, "validation_failed", "Request failed validation", {
        issues: error.issues.map((issue) => ({ path: issue.path, message: issue.message })),
      });
    }
    return new ApiError(400, "validation_failed", "Request failed validation");
  },
});
