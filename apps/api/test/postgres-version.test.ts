import { describe, expect, it } from "vitest";
import { SqlFailure } from "../src/modules/ingestion/sql-failure.js";
import { effectiveOrder, type OrderFacts } from "../src/modules/ingestion/sources/postgres/order.js";
import {
  type RelationColumn,
  type SummaryVersionInput,
  rowsVersion,
  summaryVersion,
  unreadVersion,
} from "../src/modules/ingestion/sources/postgres/version.js";

/**
 * **The census's versions**.
 * A version is compared for inequality only, so what is pinned here is *which inputs move it*: every
 * one the file renders, and nothing else.
 */

const COLUMNS: readonly RelationColumn[] = [
  { name: "id", type: "bigint", collation: null, notNull: true, sortable: true },
  { name: "customer", type: "text", collation: "default", notNull: true, sortable: true },
];
const FACTS: OrderFacts = {
  columns: COLUMNS,
  uniqueIndexes: [{ name: "orders_pkey", primary: true, valid: true, partial: false, replicaIdentity: false, columns: ["id"] }],
};

describe("the rows version", () => {
  const base = { count: "50", sum: "123456789", columns: COLUMNS, order: effectiveOrder(FACTS, {}), rowLimit: 5000 };

  it("is v1: and a hash, the same for the same rows and shape", () => {
    expect(rowsVersion(base)).toMatch(/^v1:[0-9a-f]{64}$/);
    expect(rowsVersion({ ...base, columns: [...COLUMNS] })).toBe(rowsVersion(base));
  });

  it("moves with the rows, the columns, their types, the order, a collation of an order column, and N", () => {
    const moved = [
      { ...base, count: "49" },
      { ...base, sum: "123456780" },
      { ...base, sum: null, count: "0" },
      { ...base, columns: COLUMNS.slice(0, 1) },
      { ...base, columns: [COLUMNS[0]!, { ...COLUMNS[1]!, type: "character varying(80)" }] },
      { ...base, order: effectiveOrder(FACTS, { direction: "desc" }) },
      { ...base, order: effectiveOrder(FACTS, { orderBy: "customer" }) },
      {
        ...base,
        columns: [COLUMNS[0]!, { ...COLUMNS[1]!, collation: "C" }],
        order: effectiveOrder({ ...FACTS, columns: [COLUMNS[0]!, { ...COLUMNS[1]!, collation: "C" }] as RelationColumn[] }, { orderBy: "customer" }),
      },
      { ...base, rowLimit: 100 },
    ];
    const versions = new Set([rowsVersion(base), ...moved.map(rowsVersion)]);
    expect(versions.size).toBe(moved.length + 1);
  });

  it("does not move with the collation of a column the order does not use", () => {
    // Ordered by the key, `customer`'s collation cannot re-sort the file.
    const recollated = [COLUMNS[0]!, { ...COLUMNS[1]!, collation: "C" }];
    expect(rowsVersion({ ...base, columns: recollated })).toBe(rowsVersion(base));
  });
});

describe("the summary version", () => {
  const base: SummaryVersionInput = {
    id: "public.orders",
    quoted: "public.orders",
    printedSha: "a".repeat(64),
    count: "50",
    order: effectiveOrder(FACTS, {}),
    rowLimit: 5000,
  };

  it("moves with every fact the summary prints: the catalog facts, the first-N count, the order, N", () => {
    const moved: SummaryVersionInput[] = [
      { ...base, printedSha: "b".repeat(64) },
      { ...base, count: "49" },
      { ...base, order: effectiveOrder(FACTS, { direction: "desc" }) },
      { ...base, rowLimit: 100 },
    ];
    expect(summaryVersion(base)).toMatch(/^v1:[0-9a-f]{64}$/);
    expect(new Set([summaryVersion(base), ...moved.map(summaryVersion)]).size).toBe(moved.length + 1);
  });

  it("does not move with the key's index name, which the summary never prints", () => {
    const renamed: OrderFacts = { ...FACTS, uniqueIndexes: [{ ...FACTS.uniqueIndexes[0]!, name: "orders_pk_renamed" }] };
    expect(summaryVersion({ ...base, order: effectiveOrder(renamed, {}) })).toBe(summaryVersion(base));
  });
});

describe("a version statement that failed", () => {
  it("is unread:<sqlstate>, stable across passes", () => {
    expect(unreadVersion(new SqlFailure({ stage: "statement", sqlstate: "57014" }))).toBe("unread:57014");
  });

  it("is unread:<code> when the failure carries no SQLSTATE", () => {
    expect(unreadVersion(new SqlFailure({ stage: "statement", code: "statement_timeout" }))).toBe("unread:statement_timeout");
    expect(unreadVersion(new SqlFailure({ stage: "statement" }))).toBe("unread:failed");
  });
});
