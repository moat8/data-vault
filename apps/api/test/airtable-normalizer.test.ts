import { describe, expect, it } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import { airtableSource } from "../src/modules/ingestion/sources/airtable/native-source.js";
import { airtableEntity, type AirtableRaw } from "../src/modules/ingestion/sources/airtable/raw.js";
import { renderAirtableEntity } from "../src/modules/ingestion/sources/airtable/normalizer.js";
import { expectGoldenFile } from "./support/golden.js";
import { AIRTABLE_TEST_USER as user, AIRTABLE_TEST_BASE as base, AIRTABLE_TEST_TABLE as schema, AIRTABLE_TEST_RECORD, AIRTABLE_TEST_COMMENT } from "./support/fake-airtable.js";

const placement = { account: user.id, connectionName: "Airtable 1" };
const table = { ...schema, viewCount: 0 };
const record = { ...AIRTABLE_TEST_RECORD, createdTime: "2025-09-01T10:00:00.000Z" };
const comment = { ...AIRTABLE_TEST_COMMENT, createdTime: "2025-09-02T12:00:00.000Z", lastUpdatedTime: undefined };
const cases: readonly AirtableRaw[] = [
  { ...placement, kind: "user", item: user },
  { ...placement, kind: "base", item: base },
  { ...placement, kind: "table", item: table, base },
  { ...placement, kind: "record", item: record, base, table },
  { ...placement, kind: "comment", item: comment, base, table, record: record.id },
];

describe("Airtable native golden files", () => {
  it.each(cases)("renders $kind through the real Exporter", (raw) => {
    expectGoldenFile(raw.kind, airtableSource, airtableEntity(raw));
  });
  it("keeps multiline cells and longer code fences inert without dropping empty/false/zero values", () => {
    const raw: AirtableRaw = { ...placement, kind: "record", base, table, item: { ...record, fields: { Name: "Task", Payload: "```\n<script>doNotRun()</script>\n```", Empty: "", False: false, Zero: 0, Nested: { z: 1, a: 2 } } } };
    const text = renderAirtableEntity(airtableEntity(raw));
    expect(text).toContain("````text\n```\n<script>doNotRun()</script>\n```\n````");
    expect(text).toContain("```text\n\n```");
    expect(text).toContain("```json\nfalse\n```");
    expect(text).toContain("```json\n0\n```");
    expect(text).toContain('{"a":2,"z":1}');
  });
  it("uses shared path sanitisation, not a new Windows-specific name/id policy", () => {
    const raw: AirtableRaw = { ...placement, kind: "base", item: { ...base, name: "Launch / Review" } };
    const files = new Exporter().export(airtableEntity(raw), airtableSource.normalizer);
    expect(files[0]!.object.path).toBe(`airtable/Airtable 1__${user.id}/base/Launch _ Review__${base.id}.md`);
  });
});
