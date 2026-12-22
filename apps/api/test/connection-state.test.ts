import { describe, expect, it } from "vitest";
import {
  CONNECTION_STATES,
  type ConnectionState,
  InvalidConnectionTransition,
  canTransition,
  connectionStateSchema,
  parseConnectionState,
  requireTransition,
} from "../src/modules/connections/connection-state.js";

/**
 * **The four states and their transitions**  — the machine as a table, tested
 * as a table. The behavioural half (reconnect moves no Manifest row, a different provider account
 * is refused, `disconnected` purges and bumps) is `integration/connection-lifecycle.test.ts`.
 */

describe("the Connection state vocabulary", () => {
  it("is exactly four, and text validated by a Zod union rather than a pg enum", () => {
    expect([...CONNECTION_STATES]).toEqual(["connecting", "active", "needs_reconnect", "disconnected"]);
    expect(connectionStateSchema.safeParse("connecting").success).toBe(true);
    expect(connectionStateSchema.safeParse("revoked").success).toBe(false);
  });

  it("fails closed on a row holding something that is not a state", () => {
    expect(parseConnectionState("active")).toBe("active");
    expect(() => parseConnectionState("suspended")).toThrow(TypeError);
    expect(() => parseConnectionState(null)).toThrow(TypeError);
  });
});

describe("the transitions", () => {
  const legal: [ConnectionState, ConnectionState][] = [
    ["connecting", "active"],
    ["connecting", "disconnected"],
    ["active", "needs_reconnect"],
    ["active", "connecting"],
    ["active", "disconnected"],
    ["needs_reconnect", "active"],
    ["needs_reconnect", "connecting"],
    ["needs_reconnect", "disconnected"],
    ["disconnected", "connecting"],
  ];

  it("allows exactly the moves the table declares, and nothing else", () => {
    const all: [ConnectionState, ConnectionState][] = CONNECTION_STATES.flatMap((from) =>
      CONNECTION_STATES.map((to): [ConnectionState, ConnectionState] => [from, to]),
    );
    const allowed = all.filter(([from, to]) => canTransition(from, to));

    expect(allowed.map(([from, to]) => `${from}→${to}`).sort()).toEqual(
      legal.map(([from, to]) => `${from}→${to}`).sort(),
    );
  });

  it("does not let a Connection move to itself", () => {
    for (const state of CONNECTION_STATES) {
      expect(canTransition(state, state)).toBe(false);
    }
  });

  it("closes the two moves that would mean a state nothing could produce", () => {
    // `disconnected → active`: the disconnect deleted the Credential, so there is nothing still
    // attached. `connecting → needs_reconnect`: a flow that never completed had no credential that
    // could die.
    expect(canTransition("disconnected", "active")).toBe(false);
    expect(canTransition("connecting", "needs_reconnect")).toBe(false);
  });

  it("throws a named error, so a caller can answer 409 rather than 500", () => {
    expect(() => requireTransition("disconnected", "active")).toThrow(InvalidConnectionTransition);
    expect(() => requireTransition("disconnected", "active")).toThrow(/the legal moves from disconnected are/);
    expect(() => requireTransition("needs_reconnect", "active")).not.toThrow();
  });
});
