import "reflect-metadata";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { permissionFamilies, sourceOperationContracts } from "../src/modules/ingestion/source-operation.js";
import { jiraSource } from "../src/modules/ingestion/sources/jira/jira.js";
import { buildOpenApiDocument } from "../src/platform/openapi/openapi.document.js";

it("registers exactly seventeen Jira operations and generates bounded native schemas with resolvable local refs", () => {
  const registry = new SourceRegistry();
  registry.register(jiraSource);
  const contracts = sourceOperationContracts(registry.list());
  expect(contracts.map(item => [item.source_type, item.operation_id, item.effect])).toEqual([
    ["jira", "changelog.list", "read"], ["jira", "comments.create", "write"], ["jira", "comments.list", "read"],
    ["jira", "create_metadata.fields.list", "read"], ["jira", "create_metadata.issue_types.list", "read"], ["jira", "edit_metadata.get", "read"], ["jira", "issues.assign", "write"], ["jira", "issues.create", "write"], ["jira", "issues.edit", "write"], ["jira", "issues.get", "read"], ["jira", "issues.search", "read"], ["jira", "issues.transition", "write"],
    ["jira", "projects.get", "read"], ["jira", "projects.list", "read"], ["jira", "sites.list", "read"], ["jira", "transitions.list", "read"], ["jira", "worklogs.list", "read"],
  ]);
  for (const item of contracts) {
    for (const schema of [item.input_schema, item.result_schema]) {
      const visit = (value: unknown): void => {
        if (!value || typeof value !== "object") return;
        for (const [key, child] of Object.entries(value)) {
          if (key === "$ref") {
            expect(typeof child).toBe("string");
            expect(String(child)).toMatch(/^#\//);
            const resolved = String(child).slice(2).split("/").reduce<unknown>((value, part) => (value as Record<string, unknown> | undefined)?.[part.replace(/~1/g, "/").replace(/~0/g, "~")], schema);
            expect(resolved, String(child)).toBeDefined();
          } else visit(child);
        }
      };
      visit(schema);
    }
  }
  const document = buildOpenApiDocument("platform", contracts);
  expect(document["x-source-operations"]).toHaveLength(17);
  expect(JSON.stringify(document).length).toBeLessThan(1_000_000);
  expect(JSON.stringify(buildOpenApiDocument("platform", [...contracts].reverse()))).toBe(JSON.stringify(document));
  expect(JSON.parse(readFileSync(new URL("../../web/test/fixtures/jira-operation-permissions.json", import.meta.url), "utf8"))).toEqual({enabled: true, families: permissionFamilies(jiraSource.operations!)});
});
