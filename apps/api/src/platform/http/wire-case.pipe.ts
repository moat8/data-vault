import { Injectable } from "@nestjs/common";
import type { ArgumentMetadata, PipeTransform } from "@nestjs/common";
import { toCamelCase } from "./wire-case.js";

/**
 * The inbound half of the camelCase↔snake_case edge. Registered once, globally,
 * ahead of the Zod validation pipe (see `configureWireContract`) — so every DTO schema in this
 * app describes the *internal* camelCase shape, and the wire's `snake_case` never reaches a
 * handler or a schema. Only `@Body()` is wire-shaped JSON.
 */
@Injectable()
export class SnakeCaseToCamelCasePipe implements PipeTransform {
  transform(value: unknown, metadata: ArgumentMetadata): unknown {
    if ((metadata.metatype as {wireNative?: boolean} | undefined)?.wireNative) return value;
    if (metadata.type !== "body") return value;
    return toCamelCase(value);
  }
}
