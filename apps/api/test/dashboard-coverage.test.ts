import { describe, expect, it } from "vitest";
import { coverageForCard } from "../src/modules/dashboard/dashboard-connections.service.js";
import type { ConnectionRow } from "../src/modules/connections/connections.table.js";

/**
 * A person configures a thirty-day horizon; their source serves ten; their agent then answers
 * *"there is nothing there about that"* about a conversation that exists. Nothing failed and no read
 * is broken. What closes it
 * is one sentence, and what decides whether the sentence appears is this function.
 *
 * ⚠ Slack's own free-plan curtain is ninety days, so while the horizon is capped at thirty
 *  the curtain never produces this sentence; a workspace whose oldest
 * message in the window is days younger than the floor still does. The comparison is the same one,
 * and it is Source-blind.
 *
 * It is tested here rather than through the screen because it is a pure function of a stored date, a
 * config value and a clock, and because both of its `null` arms are silence: a test that had to boot
 * a server to see nothing would prove very little.
 */

const NOW = new Date("2026-09-09T11:30:00Z");

function aRow(overrides: Partial<Pick<ConnectionRow, "config" | "coverageFrom">> = {}) {
  return { config: { horizonDays: 30 }, coverageFrom: null, ...overrides } as Pick<
    ConnectionRow,
    "config" | "coverageFrom"
  >;
}

describe("what the card says the archive holds [slack spec §6.4]", () => {
  it("says nothing until a read has measured a floor", () => {
    // The state of every row that exists, and of every Source that cannot measure how far back it
    // reaches — which is all of them but Slack. Absence is *no such quantity here*, never *we forgot*.
    expect(coverageForCard(aRow(), NOW)).toBeNull();
  });

  it("says nothing for a Connection whose Source declares no horizon", () => {
    // Nothing to be short *of*: there is no configured floor to compare an observed one against, and
    // inventing one would mean this layer learning what a particular Source's config means.
    expect(coverageForCard(aRow({ config: {}, coverageFrom: "2026-08-30" }), NOW)).toBeNull();
  });

  it("⚠ reads a row still holding the retired month key as having no horizon, and says nothing", () => {
    // No deployment holds such a row. This layer reads the stored bag,
    // not the parsed one, so the month key is simply not a horizon here: silence, never a sentence
    // comparing a day against a number of months.
    expect(coverageForCard(aRow({ config: { horizonMonths: 12 }, coverageFrom: "2026-08-30" }), NOW)).toBeNull();
  });

  it("says nothing when the archive starts where the setting asks it to", () => {
    // A paid workspace holding more history than the horizon: the two floors coincide and the card is
    // silent, which is the common case and the reason the field is nullable rather than always sent.
    expect(coverageForCard(aRow({ coverageFrom: "2026-08-10" }), NOW)).toBeNull();
  });

  it("⚠ absorbs a day of slack between the two floors", () => {
    // The observed floor is snapped **up** to a whole UTC day, the configured one is snapped **down**
    // to one, and the read that measured the first sampled its clock somewhere inside a pass. Without
    // the tolerance every healthy Connection would announce a one-day shortfall, for ever.
    expect(coverageForCard(aRow({ coverageFrom: "2026-08-11" }), NOW)).toBeNull();
  });

  it("says both dates once the archive is genuinely shorter than was asked for", () => {
    expect(coverageForCard(aRow({ coverageFrom: "2026-08-30" }), NOW)).toEqual({
      from: "2026-08-30",
      requested: "2026-08-10",
    });
  });

  it("⚠ recomputes the configured floor against the request's own clock", () => {
    // It **slides**. A floor stored beside the measurement would be a day stale by the next morning,
    // and the card would say a Connection is short by exactly the amount the calendar moved.
    const later = coverageForCard(aRow({ coverageFrom: "2026-08-30" }), new Date("2026-09-19T11:30:00Z"));

    expect(later?.requested).toBe("2026-08-20");
  });

  it("says nothing about a stored date it cannot read", () => {
    // A column this layer did not write is a stranger's string. Silence beats a sentence built from
    // `Invalid Date`, and the next read that lands replaces the value anyway.
    expect(coverageForCard(aRow({ coverageFrom: "not-a-date" }), NOW)).toBeNull();
  });
});
