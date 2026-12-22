import { describe, expect, it } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import { normalizeIbkrEntity } from "../src/modules/ingestion/sources/ibkr/normalizer.js";
import { ibkrVaultPath } from "../src/modules/ingestion/sources/ibkr/paths.js";
import { type IbkrAccountRaw, type IbkrMonthRaw, type IbkrPositionsRaw, type IbkrRaw, ibkrEntity } from "../src/modules/ingestion/sources/ibkr/raw.js";

/** **Where an IBKR file lands**: the Exporter's answer, not only what `ibkrVaultPath` proposes. */

const placement = { account: "U1234567", accountAlias: null, accountCurrency: "USD", accountType: "Individual", connectionName: "Interactive Brokers" };
const positions: IbkrPositionsRaw = { ...placement, kind: "positions", asOf: "20260331", positions: [] };
const account: IbkrAccountRaw = { ...placement, kind: "account", asOf: "20260331", balances: [], nav: [] };
const month: IbkrMonthRaw = { ...placement, kind: "month", month: "2026-03", trades: [], cash: [], transfers: [], corporateActions: [] };

const landed = (raw: IbkrRaw): string[] => new Exporter().export(ibkrEntity(raw), normalizeIbkrEntity).map((file) => file.object.path);

describe("the path of an IBKR file [plan §7]", () => {
  it("puts positions.md in the account folder", () => {
    expect(ibkrVaultPath(positions).segments).toEqual(["ibkr", "Interactive Brokers__U1234567", "positions.md"]);
    expect(landed(positions)).toEqual(["ibkr/Interactive Brokers__U1234567/positions.md"]);
  });

  it("puts account.md beside positions.md [D18]", () => {
    expect(landed(account)).toEqual(["ibkr/Interactive Brokers__U1234567/account.md"]);
  });

  it("puts a month under its year", () => {
    expect(ibkrVaultPath(month).segments).toEqual(["ibkr", "Interactive Brokers__U1234567", "2026", "2026-03.md"]);
    expect(landed(month)).toEqual(["ibkr/Interactive Brokers__U1234567/2026/2026-03.md"]);
  });

  it("keeps two accounts of one name apart, and never prints the alias", () => {
    const other = { ...month, account: "U7654321", accountAlias: "Holiday money" };
    expect(landed(other)).toEqual(["ibkr/Interactive Brokers__U7654321/2026/2026-03.md"]);
  });

  it("lets the Exporter sanitise a name with a separator in it", () => {
    expect(landed({ ...month, connectionName: "a/b" })[0]).toMatch(/^ibkr\/a[^/]b__U1234567\/2026\/2026-03\.md$/);
  });
});
