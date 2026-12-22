import { describe, expect, it } from "vitest";
import {
  SETUP_CODE_LENGTH,
  formatSetupCode,
  normaliseSetupCode,
} from "../src/modules/identity/setup-codes.service.js";

/**
 * **The two ends of a Setup code's trip through a human**. `formatSetupCode` is what the
 * dashboard shows; `normaliseSetupCode` is what `redeem` hashes. Everything worth asserting here is
 * a property of that pair: whatever the first produces, and whatever a person plausibly makes of it,
 * the second must give back the twelve characters that were hashed at mint time — and nothing else.
 *
 * `mint` and `redeem` themselves are proved end to end in `test/integration/devices.test.ts`, over
 * real Postgres. What lives here is the part that needs no infrastructure and deserves to fail loudly
 * on its own, in particular the length guard on the prefix — a bug there would be invisible in any
 * test that mints a single code.
 */

/** A canonical code that happens to start with the display prefix. Roughly one in 900 really does. */
const STARTS_WITH_PREFIX = "M8K4TP9QX742";
const ORDINARY = "4F2K9QX7K4TP";

describe("formatSetupCode", () => {
  it("shows the twelve as M8 and three groups of four", () => {
    expect(formatSetupCode(ORDINARY)).toBe("M8-4F2K-9QX7-K4TP");
  });

  it("adds only decoration — the characters, in order, are untouched", () => {
    const displayed = formatSetupCode(ORDINARY);

    expect(displayed.replaceAll("-", "").slice(2)).toBe(ORDINARY);
    expect(displayed).toHaveLength(SETUP_CODE_LENGTH + "M8".length + 3);
  });
});

describe("normaliseSetupCode", () => {
  it("undoes what formatSetupCode did", () => {
    expect(normaliseSetupCode(formatSetupCode(ORDINARY))).toBe(ORDINARY);
  });

  it("accepts the bare canonical code unchanged", () => {
    expect(normaliseSetupCode(ORDINARY)).toBe(ORDINARY);
  });

  it("accepts every spelling a person plausibly types", () => {
    const spellings = [
      "M8-4F2K-9QX7-K4TP",
      "m8-4f2k-9qx7-k4tp",
      "m8 4f2k 9qx7 k4tp",
      "  M8-4F2K-9QX7-K4TP  ",
      "M84F2K9QX7K4TP",
      "4F2K-9QX7-K4TP",
      "4f2k 9qx7 k4tp",
      "\t4F2K9QX7K4TP\n",
      // The separators a paste brings with it, which the old `[\s-]` strip would have kept.
      "M8—4F2K·9QX7_K4TP",
    ];

    for (const spelling of spellings) {
      expect(normaliseSetupCode(spelling), `normalising ${JSON.stringify(spelling)}`).toBe(ORDINARY);
    }
  });

  /**
   * The subtle one. `M` and `8` are both members of the alphabet, so `startsWith("M8")` is not
   * evidence of a prefix — only the length is. Getting this wrong makes one code in 900 permanently
   * unredeemable, and makes it in a way that no round-trip test over a single minted code can see.
   */
  it("does not eat a leading M8 that is part of the code itself", () => {
    expect(normaliseSetupCode(STARTS_WITH_PREFIX)).toBe(STARTS_WITH_PREFIX);
    expect(normaliseSetupCode(STARTS_WITH_PREFIX.toLowerCase())).toBe(STARTS_WITH_PREFIX);
    // And the same code *with* its display prefix loses exactly one of the two `M8`s.
    expect(normaliseSetupCode(formatSetupCode(STARTS_WITH_PREFIX))).toBe(STARTS_WITH_PREFIX);
    expect(formatSetupCode(STARTS_WITH_PREFIX)).toBe("M8-M8K4-TP9Q-X742");
  });

  it("repairs no lookalikes, because this alphabet has none to repair", () => {
    // Lookalike repair in full Crockford base32 maps `I`/`L` to `1` and `O` to `0`. This alphabet excludes `0`, `1`, `I`, `L`, `O` and `U`, so such a mapping could only
    // produce characters no minted code contains. Junk stays junk and fails at the hash, which is
    // the one refusal `redeem` has.
    expect(normaliseSetupCode("ILO-4F2K-9QX7")).toBe("ILO4F2K9QX7");
    expect(normaliseSetupCode("m8-il0o-9qx7-k4tp")).toBe("IL0O9QX7K4TP");
  });

  it("returns what it was given even when that cannot be a code — refusal is redeem's job", () => {
    // Normalising is a transcription step, not a validator: there is exactly one refusal for a code
    // that cannot be redeemed, it is a `401`, and it is the same one an unknown code gets.
    expect(normaliseSetupCode("")).toBe("");
    expect(normaliseSetupCode("nope")).toBe("NOPE");
  });
});
