import { describe, expect, it } from "vitest";
import { metabaseSource } from "../src/modules/ingestion/sources/metabase/metabase.js";
import type { MetabaseCard } from "../src/modules/ingestion/sources/metabase/metabase-api.js";
import { renderDocument } from "../src/modules/ingestion/sources/metabase/normalizer.js";
import { metabaseEntity } from "../src/modules/ingestion/sources/metabase/raw.js";
import { expectGoldenFile } from "./support/golden.js";

/**
 * **What a Metabase object becomes on disk**. Bytes in, files out, through the real Exporter. Every instance, name and value here is
 * synthetic.
 */

const ORIGIN = "https://analytics.example.com";
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

const REVENUE: MetabaseCard = {
  id: 7,
  name: "Revenue by month",
  description: "Booked revenue, net of refunds.",
  collection_id: 3,
  display: "line",
  dataset_query: { type: "native", native: { query: "select month, sum(total) as total\nfrom orders\ngroup by month" } },
  updated_at: "2026-09-20T10:00:00Z",
};

describe("a question", () => {
  it("is Markdown with its link, collection, visualisation and query", () => {
    expectGoldenFile(
      "question",
      metabaseSource,
      metabaseEntity({ kind: "question", origin: ORIGIN, collections: ["Finance", "Monthly"], card: REVENUE }),
    );
  });

  it("built in the query builder points to Metabase instead of dumping its JSON", () => {
    const card: MetabaseCard = {
      id: 9,
      name: "Orders by status",
      collection_id: 3,
      dataset_query: {
        "lib/type": "mbql/query",
        database: 2,
        stages: [{ "lib/type": "mbql.stage/mbql", "source-table": 41, breakout: [["field", {}, 312]] }],
      },
    };
    const markdown = renderDocument({ kind: "question", origin: ORIGIN, collections: [], card });
    expect(markdown).toContain("## Query\n\nBuilt in the query builder; open the question in Metabase to see its query.\n");
    expect(markdown).not.toContain("source-table");
  });

  it("that needs parameters says so and names them, where its CSV would be", () => {
    const card: MetabaseCard = {
      id: 12,
      name: "Sales in a region",
      collection_id: 3,
      display: "table",
      parameters: [
        { id: "a1", name: "Region", slug: "region", type: "category", required: true },
        { id: "b2", name: "Since", slug: "since", type: "date/single", required: true, default: "2026-01-01" },
      ],
      dataset_query: {
        type: "native",
        native: {
          query: "select * from sales where region = {{region}} and day >= {{since}} [[and rep = {{rep}}]]",
          "template-tags": {
            region: { id: "a1", name: "region", "display-name": "Region", type: "text", required: true },
            since: { id: "b2", name: "since", "display-name": "Since", type: "date", required: true },
            rep: { id: "c3", name: "rep", "display-name": "Rep", type: "text" },
            channel: { id: "d4", name: "channel", "display-name": "Sales channel", type: "text", required: true },
          },
        },
      },
    };
    expectGoldenFile("parameters-note", metabaseSource, metabaseEntity({ kind: "question", origin: ORIGIN, collections: ["Finance"], card }));
  });

  it("that needs parameters says so on Metabase v0.63, whose tags are a list in a query stage", () => {
    // The shape a v0.63 instance answers `GET /api/card/:id` with: no card `parameters` at all.
    const card: MetabaseCard = {
      id: 43,
      name: "Orders for a region",
      collection_id: 5,
      display: "table",
      parameters: [],
      dataset_query: {
        "lib/type": "mbql/query",
        database: 2,
        stages: [
          {
            "lib/type": "mbql.stage/native",
            native: "select * from orders where region = {{region}} order by day",
            "template-tags": [
              { type: "text", id: "5f0c1e2a-0000-4000-8000-000000000001", name: "region", "display-name": "Region", required: true },
            ],
          },
        ],
      },
    };
    expectGoldenFile(
      "parameters-note-v063",
      metabaseSource,
      metabaseEntity({ kind: "question", origin: ORIGIN, collections: ["Finance"], card }),
    );
  });
});

describe("a dashboard", () => {
  it("is Markdown with its tabs, cards and parameters", () => {
    expectGoldenFile(
      "dashboard",
      metabaseSource,
      metabaseEntity({
        kind: "dashboard",
        origin: ORIGIN,
        collections: ["Finance"],
        dashboard: {
          id: 8,
          name: "Sales overview",
          description: "The weekly sales review.",
          collection_id: 3,
          tabs: [{ id: 1, name: "Summary" }, { id: 2, name: "By region" }],
          dashcards: [
            { id: 21, card_id: 7, card: { name: "Revenue by month" } },
            { id: 22, card_id: 13, card: { name: "Revenue by region" } },
            { id: 23 },
            // A text card, as v0.63 answers it: no card of its own, its text in the visualization settings.
            {
              id: 24,
              card_id: null,
              card: {},
              visualization_settings: {
                virtual_card: { name: null, display: "text", visualization_settings: {}, dataset_query: {}, archived: false },
                text: "## Weekly review\n  Numbers as of Monday.  ",
              },
            },
          ],
          parameters: [{ id: "p1", name: "Region", slug: "region", type: "string/=" }],
          updated_at: "2026-09-21T08:30:00Z",
        },
      }),
    );
  });
});

describe("a question's result", () => {
  it("is Metabase's CSV byte for byte, even with no rows", () => {
    expectGoldenFile(
      "csv-empty",
      metabaseSource,
      metabaseEntity({ kind: "question_result", origin: ORIGIN, collections: ["Finance"], card: REVENUE, csv: encode("month,total\n") }),
    );
  });

  it("is Metabase's CSV byte for byte, whatever script its cells are in", () => {
    expectGoldenFile(
      "csv-unicode",
      metabaseSource,
      metabaseEntity({
        kind: "question_result",
        origin: ORIGIN,
        collections: [],
        card: { id: 14, name: "Выручка по городам", collection_id: null },
        csv: encode('город,сумма\nМосква,"1 200,50"\n東京,980\n"Zürich ""HQ""",42\n😀,0\n'),
      }),
    );
  });
});
