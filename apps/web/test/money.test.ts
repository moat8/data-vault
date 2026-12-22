import { expect, it } from "vitest";
import { money } from "../src/format/intl.js";

it("formats Paddle minor units without losing cents on large totals", () => {
  expect(money("1089", "USD")).toBe("$10.89");
  expect(money("0", "USD")).toBe("$0.00");
  expect(money("1234", "JPY")).toBe("¥1,234");
  expect(money("1234", "BHD")).toContain("1.234");
  expect(money("9007199254740993", "USD")).toBe("$90,071,992,547,409.93");
});
