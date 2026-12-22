import type { SourceOperationContract } from "@moat8/contract";
import { connectionLimitReachedDetailsSchema, connectionTariffPausedDetailsSchema, connectionSelectionStaleDetailsSchema, errorEnvelopeSchema } from "@moat8/contract";
import { z } from "zod";
import { gatingFor } from "../../modules/identity/step-up.operations.js";
import { rateLimitFor } from "../http/rate-limit.operations.js";
import { CSRF_HEADER } from "../http/csrf.js";
import { camelToSnakeKey } from "../http/wire-case.js";
import { OPENAPI_OPERATIONS, type OpenApiOperation, type SurfaceId } from "./openapi.operations.js";

/**
 * **The generator**.
 *
 * Two documents, one per principal, built from [`openapi.operations.ts`](./openapi.operations.js)
 * and emitted by [`main.openapi.ts`](../../main.openapi.js) into `apps/api/openapi/*.json`.
 *
 * ## Emitted into a committed artifact, not served at runtime
 *
 * **Rejected: serving the document from an entrypoint.** Serving it from `apps/api` would publish
 * this server's whole endpoint inventory to the internet, and serving it from `main.admin.ts` would
 * put it behind a port that is deliberately absent from the public ingress  — where
 * neither a reviewer nor CI could reach it. *a rule outside the repository is a rule nobody tests*. It also makes the document diffable, which
 * is what turns "the wire changed" into a line in a review.
 *
 * ## What drifts, and what catches it
 *
 * `test/openapi.test.ts` holds three links, and all three have to hold:
 *
 * 1. the operation table ↔ **the real router**, read back through `test/support/route-table.ts`,
 *    in both directions and including whether the route is `@Public()`;
 * 2. the operation table ↔ **the emitted documents** — every operation in exactly one document, and
 *    the one with no surface in neither;
 * 3. the emitted documents ↔ **the committed files**, so a schema edited anywhere in
 *    `packages/contract` or in a controller's DTO turns the suite red until the artifact is
 *    regenerated.
 *
 * ## `unrepresentable: "throw"`, deliberately
 *
 * Zod's escape hatch renders anything it cannot express — every `.transform()`, and therefore every
 * tolerant Device API field in `packages/contract` — as `{}`. An empty schema in an OpenAPI document is
 * indistinguishable from "any JSON at all", which is a claim this codebase would not make on
 * purpose, so it is refused at generation time instead. The operations that fall foul of it carry a
 * `responseNote` naming the gap; see `openapi.operations.ts`.
 */

/** OpenAPI 3.1 is JSON Schema draft 2020-12, which is what `z.toJSONSchema` targets natively. */
const OPENAPI_VERSION = "3.1.0";

/**
 * The Device API's path carries no version at all, so this
 * number says nothing about the wire: it is the *artifact's* version, and it moves when the
 * artifact's shape does. What a fleet actually negotiates against is `minimum_client_version` in a
 * pulse answer, which is the mechanism that can reach a client that updates on its own schedule.
 */
const DOCUMENT_VERSION = "1.0.0";

const DEVICE_TOKEN_SCHEME = "deviceToken";
const SESSION_COOKIE_SCHEME = "sessionCookie";

interface SurfaceDefinition {
  readonly title: string;
  readonly description: string;
  readonly fileName: string;
}

/**
 * The two surfaces, split by **principal** and not by path prefix. Each document
 * carries only its own principal's operations: a Device author is never handed the Dashboard API,
 * and the SPA is never handed the Device API.
 */
export const OPENAPI_SURFACES: Readonly<Record<SurfaceId, SurfaceDefinition>> = {
  platform: {title: "Moat8 Platform API", fileName: "platform-api.json", description: "Confidential application opaque access tokens. Whole-Vault Connections metadata and explicitly consented live Source reads. connections:read, devices:create and sources:execute are independent. Direct requests and results preserve native JSON; no retries."},
  device: {
    title: "Moat8 Device API",
    fileName: "device-api.json",
    description:
      "The surface a Device speaks. Authenticated by a Bearer Device token, " +
      "obtained once by redeeming a Setup code. `{vaultId}` is in no path: every handler reads the " +
      "Vault from the token. Every request carries `x-moat8-client-version`; a server " +
      "with a floor configured answers `426` below it. First-party clients also send " +
      "`x-moat8-client-kind` (`cli` or `desktop`) at enrollment and on later requests. " +
      "Kind and version are optional self-reported metadata, saved at enrollment and at most once " +
      "a minute thereafter. Missing headers preserve last-known facts; invalid kind or empty/overlong " +
      "version clears that compatibility fact. This report never authorizes or gates ordinary Sync. " +
      "manifest_version is zero for never-reconciled content, otherwise the exact decimal sum of " +
      "Vault content version and this Device scope revision; rights and counters resolve together.",
  },
  dashboard: {
    title: "Moat8 Dashboard API",
    fileName: "dashboard-api.json",
    description:
      "The surface a person's browser speaks. Authenticated by " +
      "the session cookie, same origin with the SPA, and it never lists or serves files " +
      ". Every state-changing call must carry an `Origin` equal to this server's own " +
      `and echo the double-submit cookie in \`${CSRF_HEADER}\`.`,
  },
};

type JsonObject = Record<string, unknown>;

/**
 * The JSON Schema of one Zod schema, with `$schema` dropped — OpenAPI 3.1 carries the dialect on
 * the document, not on every subschema.
 *
 * `io` is not cosmetic: `"input"` describes what a caller may send and `"output"` what it will
 * receive after parsing, and for a schema with a default or a coercion those are different
 * documents.
 */
function jsonSchemaOf(schema: z.ZodType, io: "input" | "output"): JsonObject {
  const converted = z.toJSONSchema(schema, {
    target: "draft-2020-12",
    io,
    unrepresentable: "throw",
  }) as JsonObject;
  delete converted.$schema;
  return converted;
}

/** The JSON Schema keywords whose values are themselves schemas, as Zod 4 emits them. */
const SCHEMA_VALUED = ["items", "additionalProperties", "propertyNames", "not", "if", "then", "else"] as const;
const SCHEMA_LIST_VALUED = ["anyOf", "oneOf", "allOf", "prefixItems"] as const;

/**
 * Renames a JSON Schema's **properties** from the internal `camelCase` to the wire's `snake_case`,
 * by the same rule `CamelCaseToSnakeCaseInterceptor` renames a payload.
 *
 * Only request *bodies* go through this: `SnakeCaseToCamelCasePipe` transforms `@Body()` and
 * nothing else, so a query schema already describes the wire and renaming it would invent a
 * parameter no caller may send.
 *
 * A blunt deep key-map is not usable here and the reason is worth one line: it would rename the
 * schema's own keywords too — `additionalProperties` would become `additional_properties` — so this
 * walks the structure and touches only the two places a property name appears.
 */
function toWireProperties(schema: JsonObject): JsonObject {
  const mapped: JsonObject = { ...schema };

  const properties = schema.properties;
  if (properties !== null && typeof properties === "object" && !Array.isArray(properties)) {
    const renamed: JsonObject = {};
    for (const [name, nested] of Object.entries(properties as JsonObject)) {
      renamed[camelToSnakeKey(name)] = isJsonObject(nested) ? toWireProperties(nested) : nested;
    }
    mapped.properties = renamed;
  }

  if (Array.isArray(schema.required)) {
    mapped.required = (schema.required as string[]).map(camelToSnakeKey);
  }

  for (const keyword of SCHEMA_VALUED) {
    const value = schema[keyword];
    if (isJsonObject(value)) mapped[keyword] = toWireProperties(value);
  }
  for (const keyword of SCHEMA_LIST_VALUED) {
    const value = schema[keyword];
    if (Array.isArray(value)) {
      mapped[keyword] = value.map((entry) => (isJsonObject(entry) ? toWireProperties(entry) : entry));
    }
  }
  const defs = schema.$defs;
  if (isJsonObject(defs)) {
    const renamed: JsonObject = {};
    for (const [name, nested] of Object.entries(defs)) {
      renamed[name] = isJsonObject(nested) ? toWireProperties(nested) : nested;
    }
    mapped.$defs = renamed;
  }

  return mapped;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `/api/dashboard/connections/:id` → `…/connections/{id}`, the only path dialect OpenAPI has. */
function toOpenApiPath(nestPath: string): string {
  return nestPath
    .split("/")
    .map((segment) => (segment.startsWith(":") ? `{${segment.slice(1)}}` : segment))
    .join("/");
}

function pathParameterNames(nestPath: string): string[] {
  return nestPath
    .split("/")
    .filter((segment) => segment.startsWith(":"))
    .map((segment) => segment.slice(1));
}

interface Parameter {
  readonly name: string;
  readonly in: "path" | "query" | "header";
  readonly required: boolean;
  readonly description?: string;
  readonly schema: JsonObject;
}

/**
 * Path ids are opaque segments — and they are **not tenant selectors**: every one of
 * them is looked up inside the caller's own `VaultScope`, so another Vault's id is a `404` by the
 * same code path an unknown id is. Said in the document because it is the question a reader of a
 * path parameter asks.
 */
function pathParameters(operation: OpenApiOperation): Parameter[] {
  return pathParameterNames(operation.path).map((name) => ({
    name,
    in: "path" as const,
    required: true,
    description: "Resolved inside the caller's own Vault; an id belonging to another Vault is a 404.",
    schema: { type: "string" },
  }));
}

/**
 * Query parameters, exploded out of the schema the server validates the query string with.
 *
 * `io: "output"` on purpose: a query string carries only strings, and `z.coerce` is where this
 * server turns one into the number a bound can be checked against. The document describes the
 * *value* — `integer`, with its minimum and maximum — which is what every OpenAPI consumer expects
 * and what the caller is actually constrained by.
 */
function queryParameters(operation: OpenApiOperation): Parameter[] {
  if (!operation.query) return [];
  const schema = jsonSchemaOf(operation.query, "output");
  const properties = isJsonObject(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  return Object.entries(properties).map(([name, nested]) => ({
    name,
    in: "query" as const,
    required: required.includes(name),
    schema: isJsonObject(nested) ? nested : {},
  }));
}

/**
 * The double-submit token, on every state-changing call authenticated by the session cookie. Derived rather than listed: a write added to this surface without the
 * header documented would be a write the SPA cannot make.
 */
function csrfParameter(operation: OpenApiOperation): Parameter[] {
  if (operation.security !== "session" || operation.method === "GET") return [];
  return [
    {
      name: CSRF_HEADER,
      in: "header" as const,
      required: true,
      description: "The value of the double-submit cookie, echoed back.",
      schema: { type: "string" },
    },
  ];
}

function securityRequirement(operation: OpenApiOperation): { readonly [scheme: string]: string[] }[] {
  switch (operation.security) {
    case "platform-token": return [{platformToken: []}];
    case "device-token":
      return [{ [DEVICE_TOKEN_SCHEME]: [] }];
    case "session":
      return [{ [SESSION_COOKIE_SCHEME]: [] }];
    // An empty requirement list is OpenAPI's spelling of "this one takes no credential", and it is
    // spelled rather than omitted so a reader can tell it from an oversight.
    case "none":
      return [];
  }
}

const ERROR_ENVELOPE_REF = { $ref: "#/components/schemas/error_envelope" };

function errorResponse(description: string): JsonObject {
  return { description, content: { "application/json": { schema: ERROR_ENVELOPE_REF } } };
}

/** Embedded schemas keep their own recursive root and definitions inside the OpenAPI document. */
function relocateSchema(value: unknown, root: string): unknown {
  if (Array.isArray(value)) return value.map(child => relocateSchema(child, root));
  if (!isJsonObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key,
    key === "$ref" && typeof child === "string" && (child === "#" || child.startsWith("#/"))
      ? `${root}${child.slice(1)}` : relocateSchema(child, root),
  ]));
}

function operationPointer(operation: OpenApiOperation): string {
  const path = toOpenApiPath(operation.path).replace(/~/g, "~0").replace(/\//g, "~1");
  return `#/paths/${path}/${operation.method.toLowerCase()}`;
}

function successResponse(operation: OpenApiOperation): JsonObject {
  if (operation.response) {
    return {
      description: operation.summary,
      content: { "application/json": { schema: relocateSchema(jsonSchemaOf(operation.response, "output"), `${operationPointer(operation)}/responses/${operation.status}/content/application~1json/schema`) } },
    };
  }
  return { description: `${operation.summary}. ${operation.responseNote ?? ""}`.trim() };
}

/**
 * The responses, every one of them derived. The step-up `403` in particular is read from
 * `step-up.operations.ts` — the one list the guard itself reads  — so the document
 * cannot claim a gating the server does not enforce. The `429` from a route-wide policy is read the
 * same way, from `rate-limit.operations.ts`: an assessor reading the published document and an
 * attacker reading the server must find the same set of limited routes, and two lists is how they
 * stop agreeing. A `429` a *handler* can answer on its own — a counter with no route policy behind
 * it — is `operation.handlerRateLimited`, read straight off the table below rather than off a
 * second list, because there is nothing else to cross-check it against.
 */
function responsesFor(operation: OpenApiOperation): JsonObject {
  const responses: JsonObject = { [String(operation.status)]: successResponse(operation) };
  if (operation.inProgress) responses["202"] = {description: "Attempt is still in progress; replay/status never dispatch again.", headers: {"Retry-After": {schema: {type: "string", const: "1"}}}, content: {"application/json": {schema: jsonSchemaOf(operation.inProgress, "output")}}};

  if (operation.security !== "none") {
    responses["401"] = errorResponse("No credential, or one that no longer resolves.");
  }
  if (gatingFor(operation.method, operation.path) === "step-up") {
    responses["403"] = errorResponse(
      "`step_up_required`: this operation needs a recent authentication. " +
        "`details.step_up_path` is where to send the browser.",
    );
  }
  if (operation.requestBody !== undefined || operation.query !== undefined) {
    responses["400"] = errorResponse("`validation_failed`, with the offending issues in `details`.");
  }
  const rateLimit = rateLimitFor(operation.method, operation.path);
  if (rateLimit !== undefined && rateLimit !== "none") {
    responses["429"] = errorResponse(
      "`rate_limited`: too many attempts. `Retry-After` carries the wait in seconds and " +
        "`details.retry_after_seconds` repeats it.",
    );
  }
  // A second, narrower source for the same status: a `429` the *handler* can answer even where
  // `rateLimitFor()` is `"none"`, because nothing about it is a route-wide policy the interceptor
  // enforces.
  if (operation.handlerRateLimited !== undefined) {
    responses["429"] = errorResponse(operation.handlerRateLimited);
  }
  const quotaErrors: z.ZodType[] = [];
  if (operation.connectionLimitReached) quotaErrors.push(z.object({error: z.literal("connection_limit_reached"), message: z.string(), details: connectionLimitReachedDetailsSchema}));
  if (operation.connectionTariffPaused) quotaErrors.push(z.object({error: z.literal("connection_tariff_paused"), message: z.string(), details: connectionTariffPausedDetailsSchema}));
  if (operation.connectionSelectionStale) quotaErrors.push(z.object({error: z.literal("connection_selection_stale"), message: z.string(), details: connectionSelectionStaleDetailsSchema}));
  if (quotaErrors.length) responses["409"] = {
    description: "Typed quota refusal with current plan, limit, usage and safe application paths. No partial choice or setting change; stale selections require refreshing before explicit confirmation. Other Connection refusals use the ordinary error envelope.",
    content: {"application/json": {schema: {anyOf: [ERROR_ENVELOPE_REF, ...quotaErrors.map((schema) => jsonSchemaOf(schema, "output"))]}}},
  };
  // An unrecognised `error` code
  // degrades by status class alone, which is what lets a new code ship without a client release.
  responses.default = errorResponse("The error envelope.");

  return responses;
}

function operationObject(operation: OpenApiOperation): JsonObject {
  const parameters = [...pathParameters(operation), ...queryParameters(operation), ...csrfParameter(operation)];
  if (operation.idempotencyKey) parameters.push({name: "Idempotency-Key", in: "header", required: false, description: "Required for write operations: ASCII 1..128 bytes. Reuse only with identical input within dedupe_expires_at; unknown requires reconciliation.", schema: {type: "string", minLength: 1, maxLength: 128, pattern: "^[ -~]+$"}});

  const object: JsonObject = {
    operationId: operation.operationId,
    summary: operation.summary,
    security: securityRequirement(operation),
    responses: responsesFor(operation),
  };
  if (parameters.length > 0) object.parameters = parameters;
  if (operation.requestBody) {
    object.requestBody = {
      required: operation.requestBodyOptional !== true,
      content: {
        "application/json": { schema: relocateSchema(operation.wireNative ? jsonSchemaOf(operation.requestBody, "input") : toWireProperties(jsonSchemaOf(operation.requestBody, "input")), `${operationPointer(operation)}/requestBody/content/application~1json/schema`) },
      },
    };
  }
  return object;
}

export interface OpenApiDocument extends JsonObject {
  readonly components: { readonly securitySchemes: JsonObject; readonly schemas: JsonObject };
  readonly openapi: string;
  readonly paths: JsonObject;
}

/** Every operation of one surface, in the table's order, as an OpenAPI 3.1 document. */
export function buildOpenApiDocument(surface: SurfaceId, sourceOperations: readonly SourceOperationContract[] = []): OpenApiDocument {
  const definition = OPENAPI_SURFACES[surface];
  const paths: JsonObject = {};

  for (const operation of OPENAPI_OPERATIONS) {
    if (operation.surface !== surface) continue;
    const path = toOpenApiPath(operation.path);
    const entry = isJsonObject(paths[path]) ? (paths[path] as JsonObject) : {};
    entry[operation.method.toLowerCase()] = operationObject(operation);
    paths[path] = entry;
  }

  const schemas: JsonObject = {error_envelope: jsonSchemaOf(errorEnvelopeSchema, "output")};
  const index = surface === "platform" ? [...sourceOperations].sort((a, b) => a.source_type < b.source_type ? -1 : a.source_type > b.source_type ? 1 : a.operation_id < b.operation_id ? -1 : a.operation_id > b.operation_id ? 1 : 0).map((operation, i) => {
    const refs: Record<string, {$ref: string}> = {};
    for (const [kind, schema] of [["input", operation.input_schema], ["result", operation.result_schema]] as const) {
      const name = `source_operation_${i}_${kind}`;
      const ref = `#/components/schemas/${name}`;
      schemas[name] = relocateSchema(schema, ref);
      refs[`${kind}_schema`] = {$ref: ref};
    }
    return {source_type: operation.source_type, operation_id: operation.operation_id, effect: operation.effect, ...refs};
  }) : [];
  return {
    ...(surface === "platform" ? {"x-source-operations": index} : {}),
    openapi: OPENAPI_VERSION,
    info: { title: definition.title, version: DOCUMENT_VERSION, description: definition.description },
    components: {
      securitySchemes: securitySchemesFor(surface),
      schemas,
    },
    paths,
  };
}

/** Only the scheme this surface's principal uses; the other one is not this reader's business. */
function securitySchemesFor(surface: SurfaceId): JsonObject {
  if (surface === "platform") return {platformToken: {type: "http", scheme: "bearer", description: "Opaque 15-minute application access token; requires the operation scope and this server platform audience."}};
  if (surface === "device") {
    return {
      [DEVICE_TOKEN_SCHEME]: {
        type: "http",
        scheme: "bearer",
        description: "The show-once Device token from `POST /api/device/redeem`.",
      },
    };
  }
  return {
    [SESSION_COOKIE_SCHEME]: {
      type: "apiKey",
      in: "cookie",
      // The name is a startup invariant outside development, not a deployment choice.
      name: "__Host-session",
      description: "The session cookie: `__Host-`, `Secure`, `HttpOnly`, `SameSite=Lax`.",
    },
  };
}
