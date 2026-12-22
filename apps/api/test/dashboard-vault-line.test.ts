import { dashboardVaultLineSchema } from "@moat8/contract";
import { describe, expect, it } from "vitest";
import {
  type RankedConnection,
  type VaultLineFacts,
  hasFailedRead,
  rankVaultLine,
} from "../src/modules/dashboard/vault-line.js";
import { toSnakeCase } from "../src/platform/http/wire-case.js";

/**
 * With every precedence pair exercised.**.
 *
 * The ranking is the one piece of the Sources screen that encodes a *judgement* rather than a fact:
 * `needs_reconnect` first because it is true regardless of who is collecting, then cold — because
 * with nothing running a stale read is evidence of nothing — then a failed read, then the quiet
 * line. And this is that
 * test.
 *
 * Each pair is asserted **against the losing variant's own trigger**, not merely against the winner:
 * a test that only checked "cold when cold" would stay green if cold quietly started outranking
 * `needs_reconnect`, which is the one reordering that turns an actionable card into a shrug.
 */

const HOUR_MS = 60 * 60 * 1000;
const NOW = new Date("2026-08-05T12:00:00.000Z");
const PULSE_INTERVAL_SECONDS = 45;

/** Inside 3× the interval [`warmth.ts`], so the Vault is warm and cold cannot win by accident. */
const PULSED_RECENTLY = new Date(NOW.getTime() - 10_000);
/** Well outside it. */
const PULSED_LONG_AGO = new Date(NOW.getTime() - HOUR_MS);

const READ_AT = new Date(NOW.getTime() - 5 * 60_000);
const FAILED_LATER = new Date(NOW.getTime() - 60_000);

function connection(overrides: Partial<RankedConnection> = {}): RankedConnection {
  return {
    state: "active",
    sourceType: "a-source",
    sourceName: "A Source",
    lastReadAt: READ_AT,
    lastReadFailedAt: null,
    ...overrides,
  };
}

function rank(overrides: Partial<VaultLineFacts> = {}) {
  return rankVaultLine({
    connections: [],
    lastPulseAt: PULSED_RECENTLY,
    pulseIntervalSeconds: PULSE_INTERVAL_SECONDS,
    now: NOW,
    ...overrides,
  });
}

describe("hasFailedRead — spec §1.1's second card line", () => {
  it("is true only when the failure is the more recent of the two", () => {
    expect(hasFailedRead(connection({ lastReadAt: READ_AT, lastReadFailedAt: FAILED_LATER }))).toBe(true);
    expect(hasFailedRead(connection({ lastReadAt: null, lastReadFailedAt: FAILED_LATER }))).toBe(true);
    // A success **past** the failure turns the line off without erasing that the failure happened —
    // which is why neither timestamp is ever cleared by the other.
    expect(hasFailedRead(connection({ lastReadAt: FAILED_LATER, lastReadFailedAt: READ_AT }))).toBe(false);
    expect(hasFailedRead(connection({ lastReadAt: READ_AT, lastReadFailedAt: null }))).toBe(false);
    // Neither set is *not read yet*, which is not a failure.
    expect(hasFailedRead(connection({ lastReadAt: null, lastReadFailedAt: null }))).toBe(false);
  });

  it("treats an identical pair of timestamps as a success", () => {
    // Strictly greater, deliberately: `#land` and the failure stamp cannot both be written for one
    // read, so equality only happens at the resolution of a clock — and the safe reading of a tie is
    // the quiet one. The loud sentence has to be earned.
    const at = new Date(NOW.getTime() - 1_000);
    expect(hasFailedRead(connection({ lastReadAt: at, lastReadFailedAt: at }))).toBe(false);
  });
});

describe("the ranking, pair by pair", () => {
  it("puts needs_reconnect above cold — it is true regardless of who is collecting", () => {
    const line = rank({
      // Cold's own trigger, present and losing.
      lastPulseAt: PULSED_LONG_AGO,
      connections: [connection({ state: "needs_reconnect", sourceType: "jira", sourceName: "Jira" }), connection()],
    });

    expect(line).toEqual({
      kind: "needs_reconnect",
      connectionCount: 2,
      needsReconnectCount: 1,
      sourceName: "Jira",
    });
  });

  it("puts needs_reconnect above a failed read", () => {
    const line = rank({
      connections: [
        connection({ state: "needs_reconnect", sourceType: "jira", sourceName: "Jira" }),
        // The read_failed trigger, present and losing.
        connection({ lastReadFailedAt: FAILED_LATER }),
      ],
    });

    expect(line.kind).toBe("needs_reconnect");
  });

  it("puts cold above a failed read — with nothing running, a stale read is evidence of nothing", () => {
    const line = rank({
      lastPulseAt: PULSED_LONG_AGO,
      connections: [connection({ lastReadFailedAt: FAILED_LATER })],
    });

    // And it carries no numbers: its sentence has none, because a count of anything is not evidence
    // when nobody is collecting.
    expect(line).toEqual({ kind: "cold" });
  });

  it("puts a failed read above the quiet line", () => {
    const line = rank({
      connections: [connection({ lastReadFailedAt: FAILED_LATER }), connection(), connection()],
    });

    expect(line).toEqual({ kind: "read_failed", connectionCount: 3, readFailedCount: 1 });
  });

  it("falls through to the quiet line, which carries no freshness clause", () => {
    const line = rank({ connections: [connection(), connection()] });

    // `toEqual`, so a `newestDataAt` coming back — even `null` — fails: the field is gone, not empty.
    expect(line).toEqual({ kind: "all_connected", connectionCount: 2 });
  });
});

describe("what the sentences interpolate", () => {
  it("names the Source only when exactly one needs reconnecting", () => {
    const one = rank({ connections: [connection({ state: "needs_reconnect", sourceType: "jira", sourceName: "Jira" })] });
    const several = rank({
      connections: [
        connection({ state: "needs_reconnect", sourceType: "jira", sourceName: "Jira" }),
        connection({ state: "needs_reconnect", sourceType: "gmail", sourceName: "Gmail" }),
      ],
    });

    expect(one).toMatchObject({ sourceName: "Jira", needsReconnectCount: 1 });
    // Naming one of two would be a small lie in the one sentence whose whole job is to be trusted.
    expect(several).toMatchObject({ sourceName: null, needsReconnectCount: 2 });
  });

  it("suppresses the type when a second Connection of it exists, even though only one needs reconnecting", () => {
    // A bare type does not say *which* Notion — "1 of 5 needs reconnecting — Notion" is not honest
    // with two Notion cards on screen. The second Connection is
    // `active`, not itself needing reconnecting, so this is not the "several need it" case above —
    // it is the type alone being ambiguous.
    const line = rank({
      connections: [
        connection({ state: "needs_reconnect", sourceType: "notion", sourceName: "Notion" }),
        connection({ state: "active", sourceType: "notion", sourceName: "Notion" }),
      ],
    });

    expect(line).toMatchObject({ sourceName: null, needsReconnectCount: 1 });
  });

  it("names the type when only one Connection of it exists, alongside Connections of other types", () => {
    const line = rank({
      connections: [
        connection({ state: "needs_reconnect", sourceType: "jira", sourceName: "Jira" }),
        connection({ state: "active", sourceType: "notion", sourceName: "Notion" }),
      ],
    });

    expect(line).toMatchObject({ sourceName: "Jira", needsReconnectCount: 1 });
  });

  it("counts the cards a person can see, including one never read", () => {
    const line = rank({
      connections: [connection({ lastReadAt: null }), connection(), connection()],
    });

    // "1 of 5" has to count what is on the screen or it is arithmetic about nothing. `disconnected`
    // and `connecting` never reach this function — they have no card  — and the caller is what filters them.
    expect(line).toEqual({ kind: "all_connected", connectionCount: 3 });
  });
});

describe("warmth, which this function does not maintain", () => {
  it("is three intervals wide, and the boundary is still warm", () => {
    const window = 3 * PULSE_INTERVAL_SECONDS * 1000;

    expect(rank({ lastPulseAt: new Date(NOW.getTime() - window) }).kind).toBe("all_connected");
    expect(rank({ lastPulseAt: new Date(NOW.getTime() - window - 1) }).kind).toBe("cold");
  });

  it("widens with the interval the server named", () => {
    // One number, not two [`warmth.ts`]: slowing the fleet down under load also widens the window
    // before a Vault reads as cold, which is the behaviour you want.
    const at = new Date(NOW.getTime() - 200_000);

    expect(rank({ lastPulseAt: at, pulseIntervalSeconds: 45 }).kind).toBe("cold");
    expect(rank({ lastPulseAt: at, pulseIntervalSeconds: 600 }).kind).toBe("all_connected");
  });

  it("is cold for a Vault no Device has ever pulsed — spec §2.3's empty state", () => {
    // No Connections and nothing collecting: the real Sources screen, empty, already saying so.
    expect(rank({ connections: [], lastPulseAt: null })).toEqual({ kind: "cold" });
  });
});

describe("the shape the wire promises", () => {
  it("parses as `dashboardVaultLineSchema` once the case edge has run, for every variant", () => {
    const lines = [
      rank({ connections: [connection({ state: "needs_reconnect" })] }),
      rank({ lastPulseAt: PULSED_LONG_AGO }),
      rank({ connections: [connection({ lastReadFailedAt: FAILED_LATER })] }),
      rank({ connections: [connection()] }),
    ];

    expect(lines.map((line) => line.kind)).toEqual(["needs_reconnect", "cold", "read_failed", "all_connected"]);
    for (const line of lines) {
      // The function returns camelCase; the interceptor produces the wire. Running the
      // same conversion here is what makes this a claim about the response rather than about a
      // TypeScript type — a field the edge could not round-trip would fail to parse.
      expect(dashboardVaultLineSchema.parse(toSnakeCase(line))).toBeDefined();
    }
  });
});
