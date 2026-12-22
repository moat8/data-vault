import "reflect-metadata";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { defineSourceOperation, operationPermission, sourceOperationContracts, validSourceOperationValue } from "../src/modules/ingestion/source-operation.js";
import { buildOpenApiDocument } from "../src/platform/openapi/openapi.document.js";
import { aTestPlugin } from "./support/source-plugin.js";
import { readFileSync } from "node:fs";
import { productionSourceOperationContracts } from "../src/main.openapi.js";

const declaration = () => defineSourceOperation({description: "Native read", effect: "read", inputSchema: z.strictObject({myProperty: z.string(), my_property: z.string()}), resultSchema: z.strictObject({myProperty: z.string()}), requirements: {any_of: [{all: []}]}, execute: async input => ({myProperty: input.myProperty})});
it("generates native self-contained operation schemas and a deterministic index from the registered Source", () => {
  const registry = new SourceRegistry();
  registry.register(aTestPlugin({operations: {"documents.get": declaration()}}));
  const contracts = sourceOperationContracts(registry.list());
  expect(contracts).toMatchObject([{source_type: "test-source", operation_id: "documents.get", input_schema: {properties: {myProperty: {type: "string"}, my_property: {type: "string"}}}}]);
  const document = buildOpenApiDocument("platform", contracts);
  expect(document["x-source-operations"]).toEqual([{
    source_type: "test-source", operation_id: "documents.get", effect: "read",
    input_schema: {$ref: "#/components/schemas/source_operation_0_input"}, result_schema: {$ref: "#/components/schemas/source_operation_0_result"},
  }]);
  expect(document.components.schemas.source_operation_0_input).toMatchObject({properties: {myProperty: {type: "string"}, my_property: {type: "string"}}});
  expect(JSON.stringify(buildOpenApiDocument("platform", [...contracts].reverse()))).toBe(JSON.stringify(document));
  expect(buildOpenApiDocument("platform")["x-source-operations"]).toEqual([]);
});
it.each([
  {"bad/id": declaration()},
  {"documents.get": {...declaration(), effect: "invalid"}},
  {"documents.get": {...declaration(), inputSchema: z.string().transform(x => x.length)}},
  {"documents.get": {...declaration(), inputSchema: z.strictObject({id: z.coerce.number()})}},
  {"documents.get": {...declaration(), inputSchema: z.strictObject({id: z.string().trim()})}},
  {"documents.get": {...declaration(), inputSchema: z.object({id: z.string()})}},
  {"documents.get": {...declaration(), execute: undefined}},
  {"documents.get": {...declaration(), requirements: {any_of: []}}},
])("refuses an invalid operation atomically at registration: %j", operations => {
  const registry = new SourceRegistry();
  expect(() => registry.register(aTestPlugin({operations: operations as unknown as ReturnType<typeof aTestPlugin>["operations"]}))).toThrow();
  expect(registry.list()).toEqual([]);
});
it("accepts a legacy plugin without any operations", () => {
  const registry = new SourceRegistry(); registry.register(aTestPlugin());
  expect(sourceOperationContracts(registry.list())).toEqual([]);
});
describe("closed permission alternatives", () => {
  const requirements = {any_of: [{all: [{kind: "oauth_scope" as const, value: "one"}]}, {all: [{kind: "oauth_scope" as const, value: "two"}, {kind: "oauth_scope" as const, value: "three"}]}]};
  it.each([[null, "unknown"], [[], "missing"], [["one"], "ready"], [["two"], "missing"], [["two", "three"], "ready"]] as const)("evaluates %j as %s", (scopes, expected) => {
    expect(operationPermission(requirements, scopes)).toBe(expected);
  });
  it("does not infer a provider capability from an empty OAuth scope list", () => {
    expect(operationPermission({any_of: [{all: [{kind: "provider_capability", value: "Read content"}]}]}, [])).toBe("unknown");
  });
});

it("distinguishes a known missing capability from unknown OAuth scopes", () => {
  const requirements = {any_of: [{all: [{kind: "provider_capability" as const, value: "Read content"}]}]};
  expect(operationPermission(requirements, null, {"Read content": false})).toBe("missing");
  expect(operationPermission(requirements, [], {"Read content": true})).toBe("ready");
});

it("resolves every embedded local OpenAPI ref, including recursive schema roots", () => {
  const recursive = z.json();
  const registry = new SourceRegistry();
  registry.register(aTestPlugin({operations: {read: defineSourceOperation({description: "Recursive JSON", effect: "read", inputSchema: recursive, resultSchema: recursive, requirements: {any_of: [{all: []}]}, execute: async input => input})}}));
  const document = buildOpenApiDocument("platform", sourceOperationContracts(registry.list()));
  const refs: string[] = [];
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      if (key === "$ref" && typeof child === "string" && child.startsWith("#")) refs.push(child);
      else visit(child);
    }
  };
  visit(document);
  for (const ref of refs) {
    expect(ref).not.toBe("#");
    const resolved = ref.slice(2).split("/").reduce<unknown>((value, part) => (value as Record<string, unknown> | undefined)?.[part.replace(/~1/g, "/").replace(/~0/g, "~")], document);
    expect(resolved, ref).toBeDefined();
  }
});

it("keeps an unrecorded capability unknown even when its native name is inherited", () => {
  expect(operationPermission({any_of: [{all: [{kind: "provider_capability", value: "constructor"}]}]}, [])).toBe("unknown");
});

it("checks original nested map values through unions, intersections, lazy, optional, arrays and tuples", () => {
  const record = z.record(z.string(), z.strictObject({name: z.string()}));
  const schema = z.strictObject({child: z.union([
    z.strictObject({other: z.literal(true)}),
    z.intersection(z.lazy(() => z.strictObject({items: z.array(z.tuple([record])).optional()})), z.object({}).catchall(z.json())),
  ]).optional()});
  const map = JSON.parse('{"__proto__":{"name":"native"},"constructor":{"name":"constructor"},"prototype":{"name":"prototype"},"myProperty":{"name":"mixed"},"my_property":{"name":"snake"}}');
  const input = {child: {items: [[map]]}};
  const original = JSON.stringify(input);
  expect(validSourceOperationValue(schema, input)).toBe(true);
  expect(JSON.stringify(input)).toBe(original);
  for (const value of [7, {name: 7}, {name: "native", extra: true}]) {
    expect(validSourceOperationValue(schema, {child: {items: [[{["__proto__"]: value}]]}})).toBe(false);
  }
  const restricted = z.record(z.string().regex(/^allowed$/), z.string());
  expect(validSourceOperationValue(restricted, {allowed: "native"})).toBe(true);
  expect(validSourceOperationValue(restricted, {["__proto__"]: "native"})).toBe(false);
});

it("publishes exactly the 65 expected operation pairs once with closed OpenAPI references", () => {
  const expected = JSON.parse(readFileSync(new URL("./fixtures/source-operations.json", import.meta.url), "utf8")) as string[];
  expect(expected).toHaveLength(65);
  expect(new Set(expected).size).toBe(65);
  const contracts = productionSourceOperationContracts();
  expect(contracts.map(({source_type, operation_id}) => `${source_type}/${operation_id}`).sort()).toEqual(expected);
  expect(contracts.filter(contract => contract.source_type === "slack").every(contract => contract.effect === "read")).toBe(true);
  const document = JSON.parse(readFileSync(new URL("../openapi/platform-api.json", import.meta.url), "utf8"));
  expect(document["x-source-operations"]).toEqual(buildOpenApiDocument("platform", contracts)["x-source-operations"]);
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      if (key !== "$ref") {visit(child); continue;}
      expect(child).toEqual(expect.stringMatching(/^#\//));
      const resolved = (child as string).slice(2).split("/").reduce<unknown>((node, part) => node && typeof node === "object" ? (node as Record<string, unknown>)[part.replace(/~1/g, "/").replace(/~0/g, "~")] : undefined, document);
      expect(resolved, String(child)).toBeDefined();
    }
  };
  visit(document);
});
