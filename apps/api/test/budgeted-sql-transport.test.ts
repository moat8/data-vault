import { describe, expect, it } from "vitest";
import { BudgetedSqlTransport } from "../src/modules/ingestion/budgeted-transport.js";
import type { RequestBudget } from "../src/modules/ingestion/request-budget.js";
import { sql } from "../src/modules/ingestion/sql-text.js";
import type { CopyStream, SqlTarget, SqlTransport } from "../src/modules/ingestion/transport.js";

/**
 * **One token per statement**: a `query` or a `copyOut` spends one;
 * the adapter's own `BEGIN`/`SET LOCAL`/`COMMIT` and a reopen are below this decorator and spend none.
 */

const TARGET: SqlTarget = { host: "db.customer.test", port: 5432, database: "warehouse", user: "moat8_reader", ssh: null };

function countingBudget(): { budget: RequestBudget; spent: string[] } {
  const spent: string[] = [];
  const budget = {
    spend: async (key: { quota: string; providerAccountId: string }) => {
      spent.push(`${key.quota}/${key.providerAccountId}`);
    },
  } as unknown as RequestBudget;
  return { budget, spent };
}

function innerTransport(log: string[]): SqlTransport {
  return {
    query: async () => {
      log.push("query");
      return [{ one: "1" }];
    },
    copyOut: (): CopyStream => ({
      truncated: false,
      rowCount: () => 1,
      async *[Symbol.asyncIterator]() {
        log.push("copy");
        yield Buffer.from("one\n1\n");
      },
    }),
    target: () => TARGET,
  };
}

function budgeted() {
  const log: string[] = [];
  const { budget, spent } = countingBudget();
  const transport = new BudgetedSqlTransport({
    inner: innerTransport(log),
    budget,
    key: { quota: "postgres", providerAccountId: "db.customer.test:5432/warehouse" },
    declaration: { quota: "postgres", capacity: 20, refillPerMinute: 600, costPerCall: 1 },
    signal: new AbortController().signal,
  });
  return { transport, log, spent };
}

describe("BudgetedSqlTransport", () => {
  it("spends one token per query, against the route", async () => {
    const { transport, spent } = budgeted();
    await transport.query(sql`SELECT 1`);
    await transport.query(sql`SELECT 2`);
    expect(spent).toEqual(["postgres/db.customer.test:5432/warehouse", "postgres/db.customer.test:5432/warehouse"]);
  });

  it("spends one token per COPY, when it is first read and not before", async () => {
    const { transport, log, spent } = budgeted();
    const copy = transport.copyOut(sql`SELECT 1`);
    expect(spent).toEqual([]);
    for await (const chunk of copy) expect(Buffer.from(chunk).toString()).toBe("one\n1\n");
    expect(spent).toHaveLength(1);
    expect(log).toEqual(["copy"]);
    expect(copy.rowCount()).toBe(1);
    expect(copy.truncated).toBe(false);
  });

  it("serves the target without spending anything", () => {
    const { transport, spent } = budgeted();
    expect(transport.target()).toEqual(TARGET);
    expect(spent).toEqual([]);
  });
});

it("rechecks access after a budget wait before executing SQL", async () => {
  let active = true;
  const log: string[] = [];
  const transport = new BudgetedSqlTransport({inner: innerTransport(log), budget: {spend: async () => {active = false;}} as unknown as RequestBudget,
    key: {quota: "postgres", providerAccountId: "a"}, declaration: {quota: "postgres", capacity: 1, refillPerMinute: 1, costPerCall: 1}, signal: new AbortController().signal,
    admit: async () => {if (!active) throw new Error("suspended");},
  });
  await expect(transport.query(sql`SELECT 1`)).rejects.toThrow("suspended");
  expect(log).toEqual([]);
});
