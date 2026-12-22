import { SetMetadata } from "@nestjs/common";

/**
 * `@Public("why")` — the **only** way a route escapes the global guard.
 *
 * Default deny means a route that forgets everything is closed, not open. The marker therefore
 * exists to make opening one an *act*, and the act is recorded twice: here, next to the handler,
 * and by name in `test/route-invariants.test.ts`, which fails if the set of public routes changes
 * at all. Adding a third public route is two deliberate edits in two files, which is the point.
 *
 * The reason is a required argument rather than a doc comment because a doc comment is not
 * available to the test that prints the list, and because "why is this open?" is the first
 * question an auditor asks about every row of the §3.1.4 inventory.
 */
export const PUBLIC_ROUTE_METADATA = "moat8:public-route";

export function Public(reason: string): MethodDecorator & ClassDecorator {
  if (reason.trim() === "") {
    // At decoration time — i.e. at module load, i.e. at boot — because an empty justification is
    // an unjustified public route and no later check would be looking for one.
    throw new Error("@Public() requires a reason: say why this route may be called with no credential");
  }
  return SetMetadata(PUBLIC_ROUTE_METADATA, reason);
}
