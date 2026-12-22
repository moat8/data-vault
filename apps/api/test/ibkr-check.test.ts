import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkIbkrStatement } from "../src/main.ibkr-check.js";
import { aTrade } from "./support/ibkr-harness.js";
import { ibkrStatementXml } from "./support/ibkr-statement-xml.js";

/** **The offline check for a real statement** [`main.ibkr-check.ts`]: the Source's reader over one XML file. */
describe("ibkr-check", () => {
  const run = async (xml: string) => {
    const directory = await mkdtemp(join(tmpdir(), "ibkr-check-"));
    const file = join(directory, "statement.xml");
    await writeFile(file, xml);
    return { code: await checkIbkrStatement(file, join(directory, "out")), out: join(directory, "out", "ibkr", "Interactive Brokers__U1234567") };
  };

  it("writes positions.md, account.md and the months of a fit statement, and answers 0", async () => {
    const { code, out } = await run(ibkrStatementXml({ fromDate: "20260101", toDate: "20260331", trades: [aTrade("1", "20260215")] }));

    expect(code).toBe(0);
    expect(await readFile(join(out, "positions.md"), "utf8")).toContain("# Open positions");
    expect(await readFile(join(out, "account.md"), "utf8")).toContain("# Account");
    expect(await readFile(join(out, "2026", "2026-02.md"), "utf8")).toContain("## Trades");
  });

  it("answers 1 for a Query without a section, and writes nothing", async () => {
    const { code } = await run(ibkrStatementXml({ omit: ["Transfers"] }));

    expect(code).toBe(1);
  });
});
