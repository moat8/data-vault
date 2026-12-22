import { describe, expect, it } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import { NOTION_TABLE } from "../src/modules/ingestion/sources/notion/config.js";
import { vendoredEntity, vendoredNormalizer } from "../src/modules/ingestion/vendored/vendored-normalizer.js";

describe("Notion page sidecar body deduplication", () => {
  it.each(["", " \t\n", "Одна строка 🛗\n日本語\n", ' "quote" \\ \u0000 ', "body\n".repeat(200_000)])(
    "preserves exported bytes, path, kind and content hash (case %#)", (content) => {
      const fields = [
        { field: "title", label: "Title", value: "Runbook" },
        { field: "content", label: "Content", value: content },
        { field: "properties_text", label: "Properties Text", value: "Status: Active" },
      ];
      const dump = {
        entity_id: "aaaa0000-0000-4000-8000-000000000001", name: "Runbook", content,
        url: "https://www.notion.so/aaaa0000000040008000000000000001",
        updated_at: "2026-10-25T00:00:00Z",
        moat8: { entityType: "NotionPageEntity", fields },
      };
      const identity = { connectionName: "Notion 1", providerAccountId: "workspace-1" };
      const before = vendoredEntity(dump, NOTION_TABLE, identity);
      const after = vendoredEntity({
        ...dump, moat8: { ...dump.moat8, fields: fields.filter((field) => field.field !== "content") },
      }, NOTION_TABLE, identity);
      if (before === undefined || after === undefined) throw new Error("Notion page was not mapped");

      const normalize = vendoredNormalizer(NOTION_TABLE);
      expect(normalize(after)).toEqual(normalize(before));
      const exporter = new Exporter();
      const original = exporter.export(before, normalize);
      expect(exporter.export(after, normalize)).toEqual(original);
      expect(new TextDecoder().decode(original[0]?.content)).toContain("Status: Active");
    },
  );
});
