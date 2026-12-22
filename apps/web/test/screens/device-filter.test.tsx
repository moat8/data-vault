// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  FILE_FILTER_MAX_ENTRIES,
  FILE_FILTER_MAX_LENGTH,
  mintSetupCodeRequestSchema,
  type DashboardConnectionWire,
} from "@moat8/contract";
import { copy } from "../../src/copy.js";
import { scopeLines } from "../../src/screens/devices.js";
import { mintRequestOf, needlesOf, overFilterLimit } from "../../src/screens/setup-code.js";

const GMAIL_A = "0190f5a0-0000-7000-8000-00000000000a";
const GMAIL_B = "0190f5a0-0000-7000-8000-00000000000b";
const GONE = "0190f5a0-0000-7000-8000-00000000000c";

describe("the mint body built from the filter fields", () => {
  it("trims, drops blank lines and repeats that differ only in case", () => {
    expect(needlesOf("  Invoice \n\ninvoice\ncontract\n  ")).toEqual(["Invoice", "contract"]);
  });

  it("carries a filter only for chosen sources with a non-empty field, and only the non-empty list", () => {
    const request = mintRequestOf(false, [GMAIL_A, GMAIL_B], {
      [GMAIL_A]: { include: "invoice\n", exclude: "  " },
      [GMAIL_B]: { include: "", exclude: "" },
      [GONE]: { include: "not chosen", exclude: "" },
    });

    expect(request).toEqual({ sources: [GMAIL_A, GMAIL_B], file_filters: { [GMAIL_A]: { include: ["invoice"] } } });
    expect(mintSetupCodeRequestSchema.safeParse({ device_name: "laptop", ...request }).success).toBe(true);
  });

  it("sends no file_filters when every field is empty, and none at all for all sources", () => {
    const texts = { [GMAIL_A]: { include: "invoice", exclude: "news" } };
    expect(mintRequestOf(false, [GMAIL_B], texts)).toEqual({ sources: [GMAIL_B] });
    expect(mintRequestOf(true, [GMAIL_A], texts)).toEqual({ sources: "all" });
  });

  it("flags a field past the contract's limits", () => {
    expect(overFilterLimit(Array.from({ length: FILE_FILTER_MAX_ENTRIES }, (_, i) => `n${i}`).join("\n"))).toBe(false);
    expect(overFilterLimit(Array.from({ length: FILE_FILTER_MAX_ENTRIES + 1 }, (_, i) => `n${i}`).join("\n"))).toBe(
      true,
    );
    expect(overFilterLimit("x".repeat(FILE_FILTER_MAX_LENGTH + 1))).toBe(true);
  });
});

describe("what a key reads, on /devices", () => {
  const connection = (id: string, account: string | null) =>
    ({ id, source_name: "Gmail", account_label: account }) as DashboardConnectionWire;

  it("names each source with its account and filter, and a source no longer in the list", () => {
    const lines = scopeLines(
      [GMAIL_A, GMAIL_B, GONE],
      { [GMAIL_A]: { include: ["invoice", "contract"], exclude: ["newsletter"] } },
      [connection(GMAIL_A, "ms@example.test"), connection(GMAIL_B, null)],
    );

    expect(lines).toEqual([
      "Gmail · ms@example.test — only: invoice, contract · except: newsletter",
      "Gmail",
      copy.devices.sourceGone,
    ]);
  });

  it("matches a source and its filter ignoring the case of the id", () => {
    const upper = GMAIL_A.toUpperCase();
    const lines = scopeLines([upper], { [upper]: { include: ["invoice"] } }, [connection(GMAIL_A, "ms@example.test")]);

    expect(lines).toEqual(["Gmail · ms@example.test — only: invoice"]);
  });
});
