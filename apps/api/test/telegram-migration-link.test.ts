import { describe, expect, it } from "vitest";
import { planLink } from "../src/modules/connections/telegram-migration-link.js";

/**
 * **The migration link plan, every row**.
 *
 * `o` is the group the old chat id names, `n` the group the new one names, each read under the bot row's
 * lock — the link serialiser — and `nHasUnheld` whether `n` has a row a day file renders. What the plan
 * answers is what the repository does next.
 */

const O = "01a0000a-0000-7000-8000-00000000000a";
const N = "01a0000b-0000-7000-8000-00000000000b";

describe("planLink — what a link between an old and a new chat id does", () => {
  it.each([
    ["neither id is known: the group is created keyed by the old id, and the new id attached", null, null, false, "create"],
    ["only the old id is known: the new id is attached to its group", O, null, false, "attachNew"],
    ["only the new id is known: the old id is attached to its group, which keeps its key", null, N, false, "attachOld"],
    ["only the new id is known, and its group already rendered: attached all the same", null, N, true, "attachOld"],
    ["both name one group: nothing — a retry, or the pair's second message", O, O, false, "none"],
    ["two groups, the new one never rendered: it is folded into the old", O, N, false, "fold"],
    ["two groups, the new one already rendered: nothing moves, a split", O, N, true, "split"],
  ] as const)("%s", (_claim, o, n, nHasUnheld, planned) => {
    expect(planLink({ o, n, nHasUnheld, oHasAnotherSupergroup: false })).toBe(planned);
  });

  it("ignores a second supergroup id for a group that already has one — Telegram converts a group once", () => {
    expect(planLink({ o: O, n: null, nHasUnheld: false, oHasAnotherSupergroup: true })).toBe("ignore");
    expect(planLink({ o: O, n: N, nHasUnheld: false, oHasAnotherSupergroup: true })).toBe("ignore");
    // The same supergroup again is no second one: it names the old group already, so nothing happens.
    expect(planLink({ o: O, n: O, nHasUnheld: false, oHasAnotherSupergroup: false })).toBe("none");
  });
});
