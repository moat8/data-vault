import { describe, expect, it } from "vitest";
import { inlinedSql } from "../src/modules/ingestion/sql-text.js";
import { type OrderFacts, effectiveOrder, orderByClause } from "../src/modules/ingestion/sources/postgres/order.js";

/**
 * **The effective order, always total**. A pure function of the catalog facts the census already holds and the
 * stored node settings, so the order is decided before any statement runs. The integration suite
 * (`integration/postgres-browse.test.ts`) runs what it decides against the customer database.
 */

const column = (name: string, overrides: { notNull?: boolean; sortable?: boolean } = {}) => ({
  name,
  notNull: overrides.notNull ?? false,
  sortable: overrides.sortable ?? true,
});

const index = (
  name: string,
  columns: readonly (string | null)[],
  overrides: { primary?: boolean; valid?: boolean; partial?: boolean; replicaIdentity?: boolean } = {},
) => ({
  name,
  columns,
  primary: overrides.primary ?? false,
  valid: overrides.valid ?? true,
  partial: overrides.partial ?? false,
  replicaIdentity: overrides.replicaIdentity ?? false,
});

const ORDERS: OrderFacts = {
  columns: [column("id", { notNull: true }), column("customer", { notNull: true }), column("created_at"), column("attrs", { sortable: false })],
  uniqueIndexes: [index("orders_pkey", ["id"], { primary: true })],
};

describe("rule 1 — the key", () => {
  it("is the primary key's columns in index order, ascending, each in its own collation", () => {
    const facts: OrderFacts = {
      columns: [column("region", { notNull: true }), column("id", { notNull: true }), column("amount")],
      uniqueIndexes: [index("p_pkey", ["id", "region"], { primary: true })],
    };

    expect(effectiveOrder(facts, {})).toEqual({
      key: { kind: "primaryKey", index: "p_pkey", columns: ["id", "region"] },
      chosen: null,
      terms: [
        { column: "id", direction: "asc", asText: false },
        { column: "region", direction: "asc", asText: false },
      ],
    });
  });

  it("is what `key` stored as the choice means too", () => {
    expect(effectiveOrder(ORDERS, { orderBy: "key" })).toEqual(effectiveOrder(ORDERS, {}));
  });

  describe("with no primary key, the first qualifying unique index", () => {
    const UNIQ = [column("code", { notNull: true }), column("email", { notNull: true }), column("other")];
    const keyOf = (uniqueIndexes: OrderFacts["uniqueIndexes"], columns = UNIQ) => effectiveOrder({ columns, uniqueIndexes }, {}).key;

    it("is a valid, whole, expression-free index over NOT NULL readable columns", () => {
      expect(keyOf([index("uniq_code_key", ["code"])])).toEqual({ kind: "uniqueIndex", index: "uniq_code_key", columns: ["code"] });
    });

    it.each([
      ["a partial one", index("partial", ["code"], { partial: true })],
      ["an expression one", index("expression", [null])],
      ["one with an expression beside a column", index("mixed", ["code", null])],
      ["one over a nullable column", index("nullable", ["code", "other"])],
      ["an invalid one", index("invalid", ["code"], { valid: false })],
      ["one over a column the role cannot read", index("unreadable", ["code", "password_hash"])],
    ])("skips %s", (_, skipped) => {
      expect(keyOf([skipped])).toEqual({ kind: "everyColumn", columns: ["code", "email", "other"] });
    });

    it("prefers the replica identity, then fewest columns, then the name", () => {
      const byName = [index("uniq_b", ["email"]), index("uniq_a", ["code"])];
      const byWidth = [index("uniq_a_wide", ["code", "email"]), index("uniq_z", ["email"])];
      const byIdentity = [index("uniq_a", ["code"]), index("uniq_identity", ["code", "email"], { replicaIdentity: true })];

      expect(keyOf(byName)).toMatchObject({ index: "uniq_a" });
      // By name in byte order, as the server orders names: U+FF5A sorts before U+1F600 in UTF-8.
      expect(keyOf([index("uniq_\u{1F600}", ["code"]), index("uniq_ｚ", ["email"])])).toMatchObject({ index: "uniq_ｚ" });
      expect(keyOf(byWidth)).toMatchObject({ index: "uniq_z" });
      expect(keyOf(byIdentity)).toMatchObject({ index: "uniq_identity" });
    });

    it("is taken when the primary key holds a column the role cannot read", () => {
      const facts = [index("users_pkey", ["id", "tenant"], { primary: true }), index("users_email_key", ["email"])];
      expect(keyOf(facts)).toEqual({ kind: "uniqueIndex", index: "users_email_key", columns: ["email"] });
    });
  });

  it("with neither, is every readable column in ordinal position, each ::text COLLATE \"C\" — json included", () => {
    const nokey: OrderFacts = { columns: [column("a"), column("b"), column("doc", { sortable: false })], uniqueIndexes: [] };

    expect(effectiveOrder(nokey, {})).toEqual({
      key: { kind: "everyColumn", columns: ["a", "b", "doc"] },
      chosen: null,
      terms: [
        { column: "a", direction: "asc", asText: true },
        { column: "b", direction: "asc", asText: true },
        { column: "doc", direction: "asc", asText: true },
      ],
    });
  });

  it("is empty for a relation with no readable column, so the statement carries no ORDER BY", () => {
    expect(effectiveOrder({ columns: [], uniqueIndexes: [] }, {}).terms).toEqual([]);
  });

  it("takes the stored direction when the key is chosen", () => {
    expect(effectiveOrder(ORDERS, { orderBy: "key", direction: "desc" }).terms).toEqual([{ column: "id", direction: "desc", asText: false }]);
    expect(effectiveOrder({ columns: [column("a"), column("b")], uniqueIndexes: [] }, { direction: "desc" }).terms).toEqual([
      { column: "a", direction: "desc", asText: true },
      { column: "b", direction: "desc", asText: true },
    ]);
  });

  it("reads a direction that is neither asc nor desc as asc", () => {
    expect(effectiveOrder(ORDERS, { direction: "sideways" }).terms).toEqual([{ column: "id", direction: "asc", asText: false }]);
  });
});

describe("rule 2 — the person's column, then the tiebreak", () => {
  it("leads with the chosen column and direction, then the key ascending", () => {
    expect(effectiveOrder(ORDERS, { orderBy: "created_at", direction: "desc" })).toEqual({
      key: { kind: "primaryKey", index: "orders_pkey", columns: ["id"] },
      chosen: { column: "created_at", direction: "desc" },
      terms: [
        { column: "created_at", direction: "desc", asText: false },
        { column: "id", direction: "asc", asText: false },
      ],
    });
  });

  it("takes the chosen column out of the key's tiebreak", () => {
    const facts: OrderFacts = {
      columns: [column("id", { notNull: true }), column("region", { notNull: true }), column("amount")],
      uniqueIndexes: [index("p_pkey", ["id", "region"], { primary: true })],
    };

    expect(effectiveOrder(facts, { orderBy: "region" }).terms).toEqual([
      { column: "region", direction: "asc", asText: false },
      { column: "id", direction: "asc", asText: false },
    ]);
    expect(effectiveOrder(ORDERS, { orderBy: "id", direction: "desc" }).terms).toEqual([{ column: "id", direction: "desc", asText: false }]);
  });

  it("with no key, breaks ties on every remaining column ::text COLLATE \"C\", then the chosen one's own text", () => {
    const nokey: OrderFacts = { columns: [column("a"), column("b"), column("c")], uniqueIndexes: [] };

    // `b` last as text: `1.0` and `1.00`, or `'A'` and `'a'` under a case-blind collation, are equal
    // in `b`'s own ordering and differ in the CSV, so without it two such rows would tie.
    expect(effectiveOrder(nokey, { orderBy: "b", direction: "desc" }).terms).toEqual([
      { column: "b", direction: "desc", asText: false },
      { column: "a", direction: "asc", asText: true },
      { column: "c", direction: "asc", asText: true },
      { column: "b", direction: "asc", asText: true },
    ]);
  });
});

describe("rule 4 — a choice that no longer applies falls back to the key, never fails", () => {
  it.each([
    ["was dropped or renamed", "shipped_at"],
    ["the role cannot read", "password_hash"],
    ["has no default btree operator class (json, xml, point)", "attrs"],
  ])("a chosen column that %s", (_, gone) => {
    const fellBack = effectiveOrder(ORDERS, { orderBy: gone, direction: "desc" });

    expect(fellBack.chosen).toBeNull();
    expect(fellBack.terms).toEqual([{ column: "id", direction: "desc", asText: false }]);
  });
});

describe("the ORDER BY it renders", () => {
  it("quotes every column, casts the every-column terms, and states each direction", () => {
    const nokey: OrderFacts = { columns: [column("Created At"), column('say "hi"')], uniqueIndexes: [] };

    expect(inlinedSql(orderByClause(effectiveOrder(ORDERS, { orderBy: "created_at", direction: "desc" })))).toBe(
      'ORDER BY "created_at" DESC, "id" ASC',
    );
    expect(inlinedSql(orderByClause(effectiveOrder(nokey, {})))).toBe(
      'ORDER BY "Created At"::text COLLATE "C" ASC, "say ""hi"""::text COLLATE "C" ASC',
    );
  });

  it("is nothing at all for a relation with no readable column", () => {
    expect(inlinedSql(orderByClause(effectiveOrder({ columns: [], uniqueIndexes: [] }, {})))).toBe("");
  });
});
