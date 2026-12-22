import { setImmediate } from "node:timers/promises";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Client } from "pg";
import { expect, it } from "vitest";
import { AccountPlanService } from "../src/modules/billing/access.service.js";
import { parseConfig } from "../src/platform/config/config.schema.js";
import type { DatabaseService } from "../src/platform/db/database.module.js";

it("does not overlap plan queries on a transaction's single client", async () => {
  let active = 0;
  let maximumActive = 0;
  const queries: string[] = [];
  const client = {
    async query(statement: string | {text: string}) {
      const text = typeof statement === "string" ? statement : statement.text;
      queries.push(text);
      maximumActive = Math.max(maximumActive, ++active);
      await setImmediate();
      active--;
      return {rows: text.includes("count(*)") ? [[2]] : []};
    },
  } as unknown as Client;
  const db = drizzle({client});
  const plans = new AccountPlanService({db} as unknown as DatabaseService, {
    config: parseConfig({BILLING_ENABLED: "true"}),
  });

  await expect(db.transaction(tx => plans.summary("01902bf0-6f89-7000-8000-000000000001", tx)))
    .resolves.toMatchObject({plan: "free", connection_usage: 2});
  expect(queries.filter(query => query.startsWith("select"))).toHaveLength(3);
  expect(maximumActive).toBe(1);
});
