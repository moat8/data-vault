import "reflect-metadata";
import { describe, expect, it } from "vitest";
import { sourceOperationSchema } from "../src/modules/ingestion/source-operation.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { sourceOperationContracts } from "../src/modules/ingestion/source-operation.js";
import { defineNotionSource } from "../src/modules/ingestion/sources/notion/notion.js";
import { notionOperations } from "../src/modules/ingestion/sources/notion/operations.js";
import { buildOpenApiDocument } from "../src/platform/openapi/openapi.document.js";
const ID = "AB000000-0000-4000-8000-000000000001";
const operation = (key: keyof typeof notionOperations) => notionOperations[key];
const valid = (key: keyof typeof notionOperations, value: unknown) => operation(key).inputSchema.safeParse(value).success;

it("registers nine reads and all seven native Notion writes and generates self-contained native discovery/OpenAPI", () => {
  const source = defineNotionSource({backendDir: "/unused"});
  const registry = new SourceRegistry();
  registry.register(source);
  expect(Object.keys(source.operations!).sort()).toEqual(["blocks.children.append", "blocks.children.list", "blocks.get", "blocks.set_trash", "blocks.update", "data_sources.get", "data_sources.query", "databases.get", "pages.create", "pages.get", "pages.markdown.get", "pages.markdown.update", "pages.properties.get", "pages.set_trash", "pages.update", "search"]);
  const contracts = sourceOperationContracts(registry.list());
  expect(contracts).toHaveLength(16);
  const openapi = buildOpenApiDocument("platform", contracts);
  expect(openapi["x-source-operations"]).toHaveLength(16);
  for (const [key, declaration] of Object.entries(source.operations!)) {
    const insert = ["pages.create", "blocks.children.append"].includes(key);
    expect(declaration.effect).toBe(["pages.update", "blocks.update", "pages.set_trash", "blocks.set_trash", "pages.markdown.update"].includes(key) || insert ? "write" : "read");
    expect(declaration.requirements).toEqual({any_of: [{all: [{kind: "provider_capability", value: declaration.effect === "read" ? "Read content" : insert ? "Insert content" : "Update content"}]}]});
  }
  function checkRefs(document: unknown) {
    const walk = (value: unknown): void => {
      if (!value || typeof value !== "object") return;
      for (const [key, child] of Object.entries(value)) {
        if (key === "$ref") {
          expect(child).toMatch(/^#/);
          const resolved = String(child).slice(2).split("/").reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part.replaceAll("~1", "/").replaceAll("~0", "~")], document);
          expect(child === "#" ? document : resolved, String(child)).toBeDefined();
        } else walk(child);
      }
    };
    walk(document);
  }
  for (const contract of contracts) {checkRefs(contract.input_schema); checkRefs(contract.result_schema);}
  checkRefs(openapi);
});

describe("Notion native input validators", () => {
  it.each(["plain", "title", "a%3Ab%2Fc%3F", "%ff", "A_~-.b"])("keeps valid encoded property ID %s", property => {
    const input = {page_id: ID, property_id: property};
    expect(operation("pages.properties.get").inputSchema.parse(input)).toEqual(input);
  });
  it.each(["", ".", "..", "%2e", "%2E%2e", ".%2e", "%2e.", "a/b", "a?b", "a#b", "a b", "%", "%2", "%xx", "a:b"])("rejects unsafe property segment %s", property_id => {
    expect(valid("pages.properties.get", {page_id: ID, property_id})).toBe(false);
  });
  it.each(["pages.get", "blocks.get", "databases.get", "data_sources.get"] as const)("requires the native kind argument for %s", key => {
    expect(valid(key, {page_id: ID, block_id: ID, database_id: ID, data_source_id: ID})).toBe(false);
  });
  it.each(["not-a-uuid", ` ${ID}`, `${ID} `, `${ID}/x`])("does not rewrite invalid UUID %s", page_id => {
    expect(valid("pages.get", {page_id})).toBe(false);
  });
  it("allows compact and mixed-case UUIDs without rewriting", () => {
    expect(operation("pages.get").inputSchema.parse({page_id: ID.replaceAll("-", "")})).toEqual({page_id: "AB000000000040008000000000000001"});
    const schema = sourceOperationSchema(operation("pages.get").inputSchema, "input");
    const pattern = (schema.properties!.page_id as {pattern: string}).pattern;
    expect(new RegExp(pattern).test(ID)).toBe(true);
  });
  it.each([0, 101, 1.5, "100"])("rejects out-of-contract page_size %s", page_size => {
    expect(valid("search", {body: {page_size}})).toBe(false);
    expect(valid("data_sources.query", {data_source_id: ID, body: {page_size}})).toBe(false);
    expect(valid("blocks.children.list", {block_id: ID, page_size})).toBe(false);
    expect(valid("pages.properties.get", {page_id: ID, property_id: "title", page_size})).toBe(false);
  });
  it("caps serialized native body including the platform default at500000 UTF-8 bytes", () => {
    // {"query":"...","page_size":100} has28 bytes outside the query.
    expect(valid("search", {body: {query: "a".repeat(499972)}})).toBe(true);
    expect(valid("search", {body: {query: "a".repeat(499973)}})).toBe(false);
    expect(valid("search", {body: {query: "я".repeat(249987)}})).toBe(false);
  });
  it("validates native filters, array/text/compound limits and rejects hidden traversal or mutation fields", () => {
    const query = (body: unknown) => valid("data_sources.query", {data_source_id: ID, body});
    const leaf = {property: "myProperty", rich_text: {contains: "x".repeat(2000)}};
    expect(query({filter: {and: [{or: [leaf]}, {timestamp: "last_edited_time", last_edited_time: {past_week: {}}}]}, is_archived: true})).toBe(true);
    expect(query({filter: {property: "my_property", relation: {contains: ID}}})).toBe(true);
    expect(query({filter: {property: "x", rollup: {any: {rich_text: {contains: "a"}}}}})).toBe(true);
    expect(query({filter: {property: "x", formula: {number: {greater_than: 1}}}})).toBe(true);
    for (const body of [
      {filter: {property: "x", rich_text: {contains: "x".repeat(2001)}}},
      {filter: {and: Array(101).fill(leaf)}}, {sorts: Array(101).fill({property: "x", direction: "ascending"})},
      {filter: {and: [{or: [{and: [leaf]}]}]}}, {filter: {and: []}},
      {filter: {property: "x", number: {greater_than: "1"}}}, {filter: {property: "x", checkbox: {equals: true}, number: {equals: 1}}},
      {filter: {property: "x", rich_text: {contains: "x", arbitrary: true}}}, {filter: {property: "x", arbitrary: {equals: 1}}},
      {in_trash: true}, {url: "https://example.test"}, {children: []}, {next_url: "https://example.test"},
    ]) expect(query(body), JSON.stringify(body).slice(0, 150)).toBe(false);
  });
  it.each([
    {property: "Author", type: "created_by", created_by: {contains: ID}},
    {property: "Editor", type: "last_edited_by", last_edited_by: {does_not_contain: "me"}},
    {property: "Created", type: "created_time", created_time: {past_week: {}}},
    {property: "Updated", type: "last_edited_time", last_edited_time: {after: "2026-01-01"}},
    {property: "Verification", type: "verification", verification: {does_not_equal: "expired"}},
    {property: "Title", type: "title", title: {equals: "My title"}},
    {property: "Row", type: "unique_id", unique_id: {is_empty: true}},
  ])("preserves the official native filter %j", filter => {
    const input = {data_source_id: ID, body: {filter}};
    expect(operation("data_sources.query").inputSchema.parse(input)).toEqual(input);
  });
  it("publishes the same required single-operator alternatives that invocation accepts", () => {
    const document = sourceOperationSchema(operation("data_sources.query").inputSchema, "input");
    let found = 0;
    const visit = (value: unknown): void => {
      if (!value || typeof value !== "object") return;
      const node = value as {properties?: Record<string, unknown>; required?: string[]; additionalProperties?: boolean};
      if (node.properties && Object.hasOwn(node.properties, "greater_than")) {
        found++;
        expect(node.required).toEqual(["greater_than"]);
        expect(Object.keys(node.properties)).toEqual(["greater_than"]);
        expect(node.additionalProperties).toBe(false);
      }
      for (const child of Object.values(value)) visit(child);
    };
    visit(document);
    expect(found).toBeGreaterThan(0);
    for (const number of [{}, {equals: 1, greater_than: 0}]) expect(valid("data_sources.query", {data_source_id: ID, body: {filter: {property: "Count", number}}})).toBe(false);
  });

});

it("keeps the owner component fixture generated from the same Notion declarations", async () => {
  const {permissionFamilies} = await import("../src/modules/ingestion/source-operation.js");
  const {default: fixture} = await import("../../web/test/fixtures/notion-update-operation-permissions.json");
  expect(fixture).toEqual({enabled: true, families: permissionFamilies(notionOperations).filter(family => family.family === "notion-update")});
});
