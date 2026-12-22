import { Injectable } from "@nestjs/common";
import type { CallHandler, ExecutionContext, NestInterceptor } from "@nestjs/common";
import type { Observable } from "rxjs";
import { map } from "rxjs";
import { toSnakeCase } from "./wire-case.js";

/**
 * The outbound half of the camelCase↔snake_case edge. A handler returns its
 * internal camelCase object; this is the one place, per surface, that turns it into the
 * `snake_case` the wire promises. Registered once, globally (see `configureWireContract`) —
 * never sprinkled through handlers.
 */
@Injectable()
export class CamelCaseToSnakeCaseInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (Reflect.getMetadata("moat8:wire-native", context.getHandler()) || Reflect.getMetadata("moat8:wire-native", context.getClass())) return next.handle();
    return next.handle().pipe(map((data: unknown) => toSnakeCase(data)));
  }
}
