import type { DashboardConnectionsResponseWire, DashboardConnectionWire } from "@moat8/contract";
import { afterEach, describe, expect, it } from "vitest";
import {
  AFTER_WRITE_MS,
  FAST_POLL_MS,
  QUIET_AFTER_INTERVALS,
  noteDashboardWrite,
  pollIntervalMs,
  resetPollRegime,
  shouldSayNotUpdating,
} from "../src/dashboard/poll.js";

/**
 * The claim that matters most here is the first one: **the interval comes from the wire**. It is
 * served so that a fleet and a dashboard slow down together, and a hardcoded default in the browser
 * would be the one number that does not follow the server's config.
 */

const NOW = 1_800_000_000_000;

function connection(state: DashboardConnectionWire["state"]): DashboardConnectionWire {
  return {
    id: "b2f1e1a4-0000-4000-8000-000000000001",
    source_type: "fixture",
    source_name: "Ledger exports",
    account_label: null,
    via_bastion: false,
    tariff_paused: false,
    state,
    last_read_at: null,
    last_read_failed_at: null,
    file_count: 0,
    reading: false,
    read_progress: null,
    coverage: null,
  };
}

function response(seconds: number, states: ReadonlyArray<DashboardConnectionWire["state"]>) {
  return {
    plan: {plan: "free" as const, connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, vault: { line: { kind: "cold" }, poll_interval_seconds: seconds },
    connections: states.map(connection),
  } satisfies DashboardConnectionsResponseWire;
}

afterEach(resetPollRegime);

describe("the interval comes from the wire [spec §6]", () => {
  it("keeps the pace the server named", () => {
    expect(pollIntervalMs(response(45, ["active"]), NOW)).toBe(45_000);
  });

  it("follows the server when the server changes its mind", () => {
    expect(pollIntervalMs(response(120, ["active"]), NOW)).toBe(120_000);
  });

  it("has no pace at all before the wire has answered", () => {
    // There is no default to fall back on: a hardcoded one is the number that stops following the
    // server's config the day somebody changes it.
    expect(pollIntervalMs(undefined, NOW)).toBe(false);
  });
});

describe("one bounded fast regime, and then back to the interval [spec §6]", () => {
  it("goes fast for a bounded while after a write, then stops", () => {
    noteDashboardWrite(NOW);
    expect(pollIntervalMs(response(45, ["active"]), NOW + 1_000)).toBe(FAST_POLL_MS);
    expect(pollIntervalMs(response(45, ["active"]), NOW + AFTER_WRITE_MS + 1)).toBe(45_000);
  });

  it("never polls faster than the server asked for, even in the fast regime", () => {
    // A deploy with a two-second interval already polls faster than `FAST_POLL_MS`; the regime is
    // allowed to shorten the wait, never to lengthen it.
    noteDashboardWrite(NOW);
    expect(pollIntervalMs(response(2, ["active"]), NOW + 1_000)).toBe(2_000);
  });
});

/**
 * The background poll fails and nothing happens.**.
 *
 * Not "nothing much" — nothing. The predicate below is the only thing a failing poll can ever
 * produce, and it requires data already on screen, because with nothing showing the case is the
 * screen's own error state instead.
 */
describe("the quiet line, and only after several consecutive failures [spec §11.1]", () => {
  const INTERVAL = 45_000;
  const QUIET_AFTER = QUIET_AFTER_INTERVALS * INTERVAL;

  /** Good data at `NOW`, a failure since, and `now` however far past the good read. */
  function state(sinceGoodData: number) {
    return {
      hasData: true,
      dataUpdatedAt: NOW,
      errorUpdatedAt: NOW + 1,
      intervalMs: INTERVAL,
      now: NOW + sinceGoodData,
    };
  }

  it("says nothing after one failed poll", () => {
    expect(shouldSayNotUpdating(state(INTERVAL))).toBe(false);
  });

  it("says nothing after two", () => {
    expect(shouldSayNotUpdating(state(QUIET_AFTER - 1))).toBe(false);
  });

  it("says one line once the gap is several intervals wide", () => {
    expect(shouldSayNotUpdating(state(QUIET_AFTER))).toBe(true);
  });

  it("measures the gap in the interval the server named, not in a hardcoded span", () => {
    // A deploy that polls every two seconds admits it sooner; one that polls every five minutes
    // waits longer. The threshold is the same *number of missed polls* on both.
    const slow = { ...state(QUIET_AFTER), intervalMs: 300_000 };
    expect(shouldSayNotUpdating(slow)).toBe(false);
    expect(shouldSayNotUpdating({ ...slow, now: NOW + QUIET_AFTER_INTERVALS * 300_000 })).toBe(true);
  });

  it("says nothing when the most recent poll landed, however many failed before it", () => {
    expect(shouldSayNotUpdating({ ...state(QUIET_AFTER), errorUpdatedAt: NOW - 1 })).toBe(false);
  });

  it("says nothing when there is no last good data to explain", () => {
    expect(shouldSayNotUpdating({ ...state(QUIET_AFTER), hasData: false })).toBe(false);
  });

  it("says nothing before a pace has been served", () => {
    expect(shouldSayNotUpdating({ ...state(QUIET_AFTER), intervalMs: false })).toBe(false);
  });
});
