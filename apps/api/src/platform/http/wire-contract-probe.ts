import { Body, Controller, Module, Post } from "@nestjs/common";
import { createZodDto } from "nestjs-zod";
import { z } from "zod";

/**
 * `WireProbeModule` is **never** imported by `app.module.ts` or any entrypoint; it
 * exists solely so `test/contract-wiring.test.ts` can boot a real Nest HTTP server and prove
 * the pipe/interceptor/filter chain end to end, since L0a has no real route to prove it with.
 *
 * This lives under `src/`, not `test/`, for a mechanical reason worth flagging: `@Body()` is a
 * *parameter* decorator, which needs `experimentalDecorators` (set in `apps/api/tsconfig.json`,
 * scoped to `include: ["src/**\/*.ts"]`). Vitest's transform resolves each file's decorator
 * support against that same `include`-scoped tsconfig, not by directory nesting — a class or
 * method decorator (`@Controller`, `@Post`) parses under either config, but a file under
 * `apps/api/test/` that itself declares a parameter decorator fails with a Rolldown parse
 * error ("Decorators are not valid here"). Every future route handler test hits this the same
 * way; the route/DTO belongs in `src`, and the test only boots and calls it.
 */

export const wireProbeRequestSchema = z.object({
  firstName: z.string().min(1),
  isActive: z.boolean(),
});

export class WireProbeRequestDto extends createZodDto(wireProbeRequestSchema) {}

@Controller("_wire-probe")
export class WireProbeController {
  @Post()
  echo(@Body() body: WireProbeRequestDto): { firstName: string; isActive: boolean; handledInternally: boolean } {
    // The handler only ever sees camelCase — proof the inbound edge already ran, and proof
    // this return value is what the outbound edge will translate back to snake_case.
    return { firstName: body.firstName, isActive: body.isActive, handledInternally: true };
  }
}

@Module({ controllers: [WireProbeController] })
export class WireProbeModule {}
