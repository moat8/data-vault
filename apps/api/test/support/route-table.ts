import { RequestMethod } from "@nestjs/common";
import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants.js";
import { ModulesContainer } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { ANY_VAULT_METADATA } from "../../src/platform/http/principal.js";
import { PUBLIC_ROUTE_METADATA } from "../../src/platform/http/public.decorator.js";

/**
 * **The route table, read two independent ways** — because a route inventory is only worth
 * anything if it cannot miss a route.
 *
 * 1. `registeredRoutes` walks Nest's `ModulesContainer`: every controller the *instantiated module
 *    graph* holds, every method on it that carries `@Get`/`@Post`/…, and the `@Public()` reason
 *    where there is one. This is the only view that can see the marker.
 * 2. `boundHttpRoutes` walks Express's own router stack: what the HTTP server will actually answer.
 *    It knows nothing about decorators, which is the point — it is the second opinion.
 *
 * `route-invariants.test.ts` asserts the two agree. A route bound by any means the first walk
 * cannot see (a hand-registered handler, a middleware-mounted router) shows up as a disagreement
 * rather than as an unpoliced endpoint.
 */

export interface RegisteredRoute {
  /** Upper-case HTTP method, or `ALL` for `@All()`. */
  readonly method: string;
  /** Absolute path as Express holds it. */
  readonly path: string;
  readonly controller: string;
  readonly handler: string;
  /** The `@Public("why")` reason, or `null` when the route is guarded. */
  readonly publicReason: string | null;
  /** Whether the route skips the tab's Vault check — `ANY_VAULT_METADATA`, read as the guard reads it. */
  readonly anyVault: boolean;
}

/** `AuthController.session` — the name the inventory and the no-write analysis both key on. */
export function routeKey(route: RegisteredRoute): string {
  return `${route.controller}.${route.handler}`;
}

export function routeLabel(route: RegisteredRoute): string {
  return `${route.method} ${route.path}`;
}

function joinPath(...parts: string[]): string {
  const joined = `/${parts.join("/")}`.replace(/\/+/g, "/");
  return joined.length > 1 ? joined.replace(/\/$/, "") : joined;
}

function methodName(value: unknown): string {
  return typeof value === "number" ? (RequestMethod[value] ?? `UNKNOWN(${value})`) : "UNKNOWN";
}

export function registeredRoutes(app: INestApplication): RegisteredRoute[] {
  const routes: RegisteredRoute[] = [];
  const modules = app.get(ModulesContainer);

  for (const module of modules.values()) {
    for (const wrapper of module.controllers.values()) {
      const metatype = wrapper.metatype as (Function & { prototype: object }) | undefined;
      if (typeof metatype !== "function") continue;

      const controllerPath = String(Reflect.getMetadata(PATH_METADATA, metatype) ?? "");
      const controllerPublic = Reflect.getMetadata(PUBLIC_ROUTE_METADATA, metatype) as string | undefined;
      const controllerAnyVault = Reflect.getMetadata(ANY_VAULT_METADATA, metatype) as boolean | undefined;
      const prototype = metatype.prototype;

      for (const name of Object.getOwnPropertyNames(prototype)) {
        if (name === "constructor") continue;
        // `.value`, not `prototype[name]`: reading through a getter would run it.
        const handler = Object.getOwnPropertyDescriptor(prototype, name)?.value as unknown;
        if (typeof handler !== "function") continue;

        const method = Reflect.getMetadata(METHOD_METADATA, handler);
        if (method === undefined) continue;

        const handlerPublic = Reflect.getMetadata(PUBLIC_ROUTE_METADATA, handler) as string | undefined;
        const handlerAnyVault = Reflect.getMetadata(ANY_VAULT_METADATA, handler) as boolean | undefined;
        routes.push({
          method: methodName(method),
          path: joinPath(controllerPath, String(Reflect.getMetadata(PATH_METADATA, handler) ?? "")),
          controller: metatype.name,
          handler: name,
          // Handler wins over class, exactly as `Reflector.getAllAndOverride` resolves it in the
          // guard — the two must agree or the inventory would describe a different app.
          publicReason: handlerPublic ?? controllerPublic ?? null,
          anyVault: (handlerAnyVault ?? controllerAnyVault) === true,
        });
      }
    }
  }

  return routes.sort((a, b) => routeLabel(a).localeCompare(routeLabel(b)));
}

interface ExpressLayer {
  readonly route?: { readonly path: string; readonly methods: Record<string, boolean> };
}

/** What Express will answer, read from its router stack and from no decorator at all. */
export function boundHttpRoutes(app: INestApplication): string[] {
  const instance = app.getHttpAdapter().getInstance() as {
    router?: { stack: ExpressLayer[] };
    _router?: { stack: ExpressLayer[] };
  };
  const router = instance.router ?? instance._router;
  if (!router) throw new Error("could not reach the Express router stack — the route table is unreadable");

  const labels: string[] = [];
  for (const layer of router.stack) {
    if (!layer.route) continue;
    for (const [method, enabled] of Object.entries(layer.route.methods)) {
      if (!enabled) continue;
      if (method.toLowerCase() === "head") continue; // Express derives HEAD from GET; Nest never declares one.
      labels.push(`${method.toUpperCase()} ${layer.route.path}`);
    }
  }
  return labels.sort((a, b) => a.localeCompare(b));
}
