import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootstrap } from "../src/main.api.js";
import { productionSourceOperationContracts, openApiDirectory } from "../src/main.openapi.js";
import { OPENAPI_SURFACES, buildOpenApiDocument } from "../src/platform/openapi/openapi.document.js";
import { OPENAPI_OPERATIONS, type SurfaceId } from "../src/platform/openapi/openapi.operations.js";
import { type RegisteredRoute, registeredRoutes, routeLabel } from "./support/route-table.js";

/**
 * **The generated OpenAPI documents, held against the router that answers the requests**.
 *
 * *"generated documents
 * cannot drift, so the argument only ever applied to hand-written ones"*. That is true of the
 * **schemas**, which are read out of Zod and never retyped. It is not automatically true of the
 * **wiring**: which routes exist, which surface each belongs to, and what credential each takes are
 * facts about the router, and a table naming them can fall behind. This file is where it cannot.
 *
 * Three links, and the chain is only as good as the weakest:
 *
 * 1. **The table is the router.** `OPENAPI_OPERATIONS` and `registeredRoutes()` must name the same
 *    method-and-path set, in both directions — the same construction `route-invariants.test.ts`
 *    uses on the authentication inventory, and the same reason: a route added anywhere by anyone
 *    turns this red rather than shipping undocumented.
 * 2. **The table's `security` is the guard's `@Public()`.** Metadata, not prose: a document
 *    promising a credential the guard does not ask for (or the reverse) is worse than silence.
 * 3. **The committed artifacts are what the generator produces right now.** A schema edited in
 *    `packages/contract` or in a controller's DTO fails this until `pnpm --filter @moat8/api
 *    openapi` is re-run, which is what makes the wire's change visible in a diff.
 *
 * The app is booted with **no `DATABASE_URL`**, exactly as `route-invariants.test.ts` does: nothing
 * here sends a request, so nothing here needs infrastructure to read the route table back.
 */

const REGENERATE = "run `pnpm --filter @moat8/api openapi` and commit the result";

const ENV_KEYS = [
  "NODE_ENV",
  "API_PORT",
  "DATABASE_URL",
  "SESSION_SECRET",
  "CREDENTIAL_ENCRYPTION_KEY",
  "GOOGLE_OIDC_CLIENT_ID",
  "GOOGLE_OIDC_CLIENT_SECRET",
  "GOOGLE_OIDC_ISSUER_URL",
  "PUBLIC_ORIGIN",
] as const;

const saved: Record<string, string | undefined> = {};
let app: Awaited<ReturnType<typeof bootstrap>>;
let routes: RegisteredRoute[];

beforeAll(async () => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.NODE_ENV = "development";
  process.env.API_PORT = "0";
  process.env.SESSION_SECRET = "openapi-secret-that-is-long-enough-for-the-schema";
  process.env.PUBLIC_ORIGIN = "https://vault.test";

  app = await bootstrap();
  routes = registeredRoutes(app);
});

afterAll(async () => {
  await app.close();
  for (const key of ENV_KEYS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function operationLabel(operation: { readonly method: string; readonly path: string }): string {
  return `${operation.method} ${operation.path}`;
}

const byLabel = (a: string, b: string): number => a.localeCompare(b);

describe("the operation table and the router", () => {
  it("names exactly the routes the app registers, and nothing else", () => {
    // Both directions in one assertion: an undocumented route is a member of the right side and not
    // the left; a stale entry is the reverse. Either way the diff names it.
    expect(OPENAPI_OPERATIONS.map(operationLabel).sort(byLabel)).toEqual(routes.map(routeLabel).sort(byLabel));
  });

  it("agrees with the guard about which routes take a credential", () => {
    for (const route of routes) {
      const operation = OPENAPI_OPERATIONS.find((candidate) => operationLabel(candidate) === routeLabel(route));
      expect(operation, `${routeLabel(route)} has no OpenAPI entry`).toBeDefined();
      const documentedAsPublic = operation?.security === "none";
      expect(documentedAsPublic, `${routeLabel(route)} is documented as ${operation?.security}`).toBe(
        route.publicReason !== null,
      );
    }
  });

  it("says of every operation either what it answers or why that is not described", () => {
    // Exactly one of the two, always. An operation with neither would be a hole in the document
    // that reads like an oversight; one with both would be a schema and a note disagreeing.
    for (const operation of OPENAPI_OPERATIONS) {
      const described = operation.response !== undefined;
      const noted = operation.responseNote !== undefined;
      expect(described !== noted, `${operationLabel(operation)} must have a response or a note, not both`).toBe(true);
    }
  });

  it("gives every operation its own id, so a generated client cannot collide two", () => {
    const ids = OPENAPI_OPERATIONS.map((operation) => operation.operationId);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("the two surfaces are separated by principal", () => {
  it("puts each operation in exactly one document, and `GET /health` in neither", () => {
    const documented = new Map<string, SurfaceId[]>();
    for (const surface of Object.keys(OPENAPI_SURFACES) as SurfaceId[]) {
      const document = buildOpenApiDocument(surface);
      for (const [path, methods] of Object.entries(document.paths)) {
        for (const method of Object.keys(methods as Record<string, unknown>)) {
          const label = `${method.toUpperCase()} ${path}`;
          documented.set(label, [...(documented.get(label) ?? []), surface]);
        }
      }
    }

    for (const operation of OPENAPI_OPERATIONS) {
      // The document spells `:id` as `{id}`; the table keeps Nest's spelling so it can be compared
      // to the router verbatim. This is the one place the two dialects meet.
      const label = operationLabel(operation).replace(/:([^/]+)/g, "{$1}");
      expect(documented.get(label) ?? [], label).toEqual(operation.surface === null ? [] : [operation.surface]);
    }
  });

  it("hands a reader of one surface no operation of the other", () => {
    const device = Object.keys(buildOpenApiDocument("device").paths);
    const dashboard = Object.keys(buildOpenApiDocument("dashboard").paths);

    expect(device.every((path) => path.startsWith("/api/device/"))).toBe(true);
    // `/api/oauth/callback` is one exact path rather than a subtree, and deliberately so: it is a
    // redirect URI registered with a provider [`packages/contract/src/paths.ts`], so it is the one
    // address on this surface that is not ours alone to change. Everything else here is
    // `/api/dashboard/*` or `/api/auth/*` — including the connect path, which moved under the
    // prefix when the two efforts were collapsed.
    expect(
      dashboard.every(
        (path) => path.startsWith("/api/dashboard/") || path.startsWith("/api/auth/") || path === "/api/oauth/callback" || path.startsWith("/api/oauth/interactions/"),
      ),
    ).toBe(true);
    expect(device.filter((path) => dashboard.includes(path))).toEqual([]);
  });

  it("publishes only the security scheme its own principal uses", () => {
    const schemesOf = (surface: SurfaceId): string[] => {
      const components = buildOpenApiDocument(surface).components as { securitySchemes: Record<string, unknown> };
      return Object.keys(components.securitySchemes);
    };

    expect(schemesOf("device")).toEqual(["deviceToken"]);
    expect(schemesOf("dashboard")).toEqual(["sessionCookie"]);
    expect(schemesOf("platform")).toEqual(["platformToken"]);
  });
});

describe("the committed artifacts", () => {
  it.each(Object.keys(OPENAPI_SURFACES) as SurfaceId[])(
    "%s: the file in the repository is what the generator produces from today's schemas",
    async (surface) => {
      const path = join(openApiDirectory(), OPENAPI_SURFACES[surface].fileName);
      const committed: unknown = JSON.parse(await readFile(path, "utf8"));

      // The assertion that catches a schema change nobody re-generated for: every `type`, bound and
      // enum member below came out of a Zod schema, so editing one anywhere fails here by name.
      expect(committed, `${OPENAPI_SURFACES[surface].fileName} is stale — ${REGENERATE}`).toEqual(
        JSON.parse(JSON.stringify(buildOpenApiDocument(surface, productionSourceOperationContracts()))),
      );
    },
  );
});
