import type { DashboardVaultLineWire } from "@moat8/contract";
import { describe, expect, it } from "vitest";
import { copy } from "../src/copy.js";
import {
  connectionLabel,
  coverageLine,
  fileCountLine,
  readLineFor,
  readLineSentence,
  readingBar,
  stateTone,
} from "../src/dashboard/connection-line.js";
import { vaultLineIsProblem, vaultLineSentence } from "../src/dashboard/vault-line.js";

/**
 * "the §1.1 vocabulary as a pure function", server-side and unit coverage rather than a browser.
 *
 * The tests below assert two different things and the difference matters. `readLineFor` is tested on
 * **which branch** a pair of timestamps takes, because that is the rule; the sentences are tested
 * against `copy.ts` rather than against literals, because the wording is `copy.ts`'s to change and a
 * test that pins English here would make every copy edit a test edit.
 */

const NOW = Date.parse("2026-08-05T12:00:00.000Z");
const AN_HOUR_AGO = "2026-08-05T11:00:00.000Z";
const A_MINUTE_AGO = "2026-08-05T11:59:00.000Z";

describe("the derived second line is a pure function of two timestamps [spec §1.1]", () => {
  it("says we could not read it when the failure is the more recent of the two", () => {
    expect(readLineFor({ last_read_at: AN_HOUR_AGO, last_read_failed_at: A_MINUTE_AGO, read_progress: null })).toEqual({ kind: "failed" });
  });

  it("says when it was last read when the read is the more recent of the two", () => {
    expect(readLineFor({ last_read_at: A_MINUTE_AGO, last_read_failed_at: AN_HOUR_AGO, read_progress: null })).toEqual({
      kind: "read",
      at: A_MINUTE_AGO,
    });
  });

  it("says we could not read it on the very first failure, with no successful read behind it", () => {
    // One failed read is enough. There is no consecutive-failure counter: the Source Runtime has
    // already spent its own backoff before returning `failed`.
    expect(readLineFor({ last_read_at: null, last_read_failed_at: AN_HOUR_AGO, read_progress: null })).toEqual({ kind: "failed" });
  });

  it("says not read yet when neither has happened", () => {
    expect(readLineFor({ last_read_at: null, last_read_failed_at: null, read_progress: null })).toEqual({ kind: "never" });
  });

  it("compares instants rather than strings, so an offset cannot flip the branch", () => {
    // The same moment, written two ways. String comparison would call the second one newer.
    const line = readLineFor({
      last_read_at: "2026-08-05T12:00:00.000Z",
      last_read_failed_at: "2026-08-05T14:00:00.000+02:00", read_progress: null });
    expect(line).toEqual({ kind: "read", at: "2026-08-05T12:00:00.000Z" });
  });

  it("names the Source in the failure sentence and nothing else about the failure", () => {
    const sentence = readLineSentence({ kind: "failed" }, "Ledger exports", NOW);

    expect(sentence).toBe(copy.sources.readFailed("Ledger exports"));
    // No provider text, no status, no outcome vocabulary, no id.
    expect(sentence).toMatch(/keep trying/i);
    expect(sentence).not.toMatch(/\b(error|status|failed|retry)\b/i);
  });

  it("renders the read time as a relative span rather than a timestamp", () => {
    expect(readLineSentence({ kind: "read", at: AN_HOUR_AGO }, "Ledger exports", NOW)).toBe(
      copy.sources.lastRead("1 hour ago"),
    );
  });

  it("says not read yet without inventing a zero", () => {
    expect(readLineSentence({ kind: "never" }, "Ledger exports", NOW)).toBe(copy.sources.neverRead);
  });
});

/**
 * **The pair, as one string**  — what the read-failure sentence and
 * every list row take instead of the card's two lines. Only two branches exist because the order
 * that decides `account_label` is the server's (`connectionName`, proven server-side): this is
 * purely rendering of whatever the wire already sent.
 */
describe("the pair, joined for a sentence [connector-identity spec §1]", () => {
  it("is the source name alone when there is no account to add", () => {
    expect(connectionLabel("Notion", null)).toBe("Notion");
  });

  it("joins the account onto the source name when there is one", () => {
    expect(connectionLabel("Notion", "Anna's workspace")).toBe(copy.devices.sourceName("Notion", "Anna's workspace"));
    expect(connectionLabel("Notion", "Anna's workspace")).toContain("Anna's workspace");
  });
});

/**
 * **The fourth branch: a read that is happening right now**.
 *
 * The record is already gated on the server — it is `null` unless a refresh job exists for the Vault
 * *and* its own moved-at is recent — so what is tested here is the ranking, the three sentences and
 * the bar, and never a second copy of the gate.
 */
describe("a read in flight is a line of its own", () => {
  const progress = (over: Partial<NonNullable<Parameters<typeof readLineFor>[0]["read_progress"]>> = {}) => ({
    phase: "fetching" as const,
    done: 101_080,
    of: 104_220,
    requests: 4_012,
    moved_at: A_MINUTE_AGO,
    ...over,
  });

  it("outranks the last read that landed, because a read in flight is newer information", () => {
    expect(
      readLineFor({ last_read_at: AN_HOUR_AGO, last_read_failed_at: null, read_progress: progress() }),
    ).toMatchObject({ kind: "reading", done: 101_080, of: 104_220 });
  });

  it("⚠ does not outrank a failure, because that would hide a Source exactly when it fails most", () => {
    // A progress line that appeared for thirty minutes and vanished for forty-five seconds would
    // make a persistently failing Source hardest to see. When disclosure and reassurance conflict.
    expect(
      readLineFor({ last_read_at: AN_HOUR_AGO, last_read_failed_at: A_MINUTE_AGO, read_progress: progress() }),
    ).toEqual({ kind: "failed" });
  });

  it("outranks never-read, so a first read says what it is doing rather than nothing", () => {
    expect(
      readLineFor({ last_read_at: null, last_read_failed_at: null, read_progress: progress({ done: null, of: null }) }),
    ).toMatchObject({ kind: "reading", done: null, of: null });
  });

  it("says how many requests when nothing has been counted yet, rather than inventing a zero", () => {
    // The listing pass of a Source whose census sorts before it yields: the only number anybody has
    // is the requests we have made.
    const line = readLineFor({
      last_read_at: null,
      last_read_failed_at: null,
      read_progress: progress({ phase: "listing", done: null, of: null, requests: 1_204 }),
    });

    expect(readLineSentence(line, "Ledger exports", NOW)).toBe(copy.sources.readingRequests("1,204"));
  });

  it("stops where the knowledge does when there is a count and no total", () => {
    const line = readLineFor({
      last_read_at: null,
      last_read_failed_at: null,
      read_progress: progress({ phase: "listing", done: 812, of: null }),
    });

    expect(readLineSentence(line, "Ledger exports", NOW)).toBe(copy.sources.readingCount("812"));
  });

  it("says both numbers once a denominator exists, and never the fraction between them", () => {
    // ⚠ `done / of` is trivially computable and the moment it is on screen it is a promise about an
    // end time this system cannot make.
    const sentence = readLineSentence(
      readLineFor({ last_read_at: null, last_read_failed_at: null, read_progress: progress() }),
      "Ledger exports",
      NOW,
    );

    expect(sentence).toBe(copy.sources.readingCoverage("101,080", "104,220"));
    expect(sentence).not.toMatch(/%/);
    expect(sentence).not.toMatch(/9[0-9]/);
  });

  it("renders no internal word — not the phase, and nothing from the runtime's own vocabulary", () => {
    for (const phase of ["listing", "fetching"] as const) {
      const sentence = readLineSentence(
        readLineFor({ last_read_at: null, last_read_failed_at: null, read_progress: progress({ phase }) }),
        "Ledger exports",
        NOW,
      );
      expect(sentence).not.toMatch(/(listing|fetching|census|enumerate|diff|body)/i);
    }
  });

  it("renders the moved-at instant as recency and never as a verdict", () => {
    expect(copy.sources.readingMoved("1 minute ago")).not.toMatch(/(stuck|stalled|late|delayed|slow|healthy)/i);
  });
});

describe("one bar that never changes shape [slack spec §11]", () => {
  const reading = (done: number | null, of: number | null) => ({
    kind: "reading" as const,
    done,
    of,
    requests: 12,
    movedAt: A_MINUTE_AGO,
  });

  it("is indeterminate until a denominator exists", () => {
    // Indeterminate is `null`, not zero — and it is the same bar either way, because a spinner
    // cannot become a bar.
    expect(readingBar(reading(null, null)).fraction).toBeNull();
    expect(readingBar(reading(812, null)).fraction).toBeNull();
  });

  it("becomes determinate the moment one does", () => {
    expect(readingBar(reading(50, 100)).fraction).toBeCloseTo(0.5);
  });

  it("never reads zero, because a read that has started has started", () => {
    expect(readingBar(reading(0, 104_220)).fraction).toBeGreaterThan(0);
  });

  it("is allowed to fall, because the coverage number behind it is", () => {
    // Clamping to a high-water mark would hide a real regression and would need durable state.
    expect(readingBar(reading(900, 1_000)).fraction).toBeGreaterThan(readingBar(reading(400, 1_000)).fraction ?? 1);
  });

  it("never exceeds one, so an over-report by a hair does not overflow the track", () => {
    expect(readingBar(reading(104_220, 104_218)).fraction).toBe(1);
  });
});

describe("the one facts line [spec §1.1]", () => {
  it("groups a large count", () => {
    expect(fileCountLine(1834)).toBe(copy.sources.fileCount("1,834", 1834));
  });

  it("keeps the singular singular", () => {
    expect(fileCountLine(1)).toContain("1 file");
    expect(fileCountLine(1)).not.toContain("files");
  });

  it("gives zero its own sentence, because it is a different fact from one", () => {
    // "Legitimately synced nothing" and "not read yet" look identical as the number 0.
    expect(fileCountLine(0)).toBe(copy.sources.noFiles);
  });
});

describe("Connection badge presentation", () => {
  it.each(["active", "needs_reconnect"] as const)("shows tariff-paused %s Connections as Paused", (state) => {
    expect(stateTone(state, true)).toBe("warning");
    expect(copy.sources.stateWord(state, true)).toBe("Paused");
  });

  it("never asks for a danger tone, because a Connection is never shown as an error", () => {
    expect(stateTone("active")).toBe("success");
    expect(stateTone("needs_reconnect")).toBe("warning");
  });
});

/**
 * **Every variant of the ranked line renders its own sentence**.
 *
 * The ranking itself is not tested here and cannot be: it is computed on the server, in the one
 * place it exists, and this switch renders `kind` without re-deciding anything. The wire shape is what stops an unused count reaching the screen
 * as a trinket.
 */
describe("the Vault line [spec §1.3]", () => {
  const variants: ReadonlyArray<readonly [string, DashboardVaultLineWire, string]> = [
    [
      "one Source needing reconnection, named",
      { kind: "needs_reconnect", connection_count: 5, needs_reconnect_count: 1, source_name: "Ledger exports" },
      copy.sources.vaultNeedsReconnect(1, 5, "Ledger exports"),
    ],
    [
      "several needing reconnection, named as none",
      { kind: "needs_reconnect", connection_count: 5, needs_reconnect_count: 2, source_name: null },
      copy.sources.vaultNeedsReconnect(2, 5, null),
    ],
    ["a cold Vault", { kind: "cold" }, copy.sources.vaultCold],
    [
      "a failed read",
      { kind: "read_failed", connection_count: 5, read_failed_count: 1 },
      copy.sources.vaultReadFailed(1, 5),
    ],
    // No freshness clause any more: each card carries its own `last_read_at`.
    ["everything connected", { kind: "all_connected", connection_count: 5 }, "All 5 sources are connected."],
  ];

  for (const [what, line, expected] of variants) {
    it(`says its own sentence for ${what}`, () => {
      expect(vaultLineSentence(line)).toBe(expected);
    });
  }

  it("colours only the first variant as a problem", () => {
    for (const [what, line] of variants) {
      expect(vaultLineIsProblem(line), what).toBe(line.kind === "needs_reconnect");
    }
  });

  it("never claims health, in any variant", () => {
    // `All N connections healthy` is unearnable: *healthy* asserts a check we only perform while a
    // Device is running.
    for (const [, line] of variants) {
      expect(vaultLineSentence(line)).not.toMatch(/health/i);
    }
  });

  it("never says a count the variant does not carry", () => {
    // Cold carries no numbers because its sentence has none: with nothing running, a count of
    // anything is not evidence.
    expect(vaultLineSentence({ kind: "cold" })).not.toMatch(/\d/);
  });
});

describe("what the archive reaches back to [slack spec §6.4]", () => {
  it("says nothing at all when the server sent no pair", () => {
    // The ordinary case, and it is **silence rather than a blank**: a source that cannot measure how
    // far back it reaches, one no read has measured yet, and one whose archive starts exactly where
    // its setting asks all answer the same way, because none of them has a sentence to say.
    expect(coverageLine({ coverage: null })).toBeNull();
  });

  it("says two dates, and no cause", () => {
    // ⚠⚠ Never the provider's plan, never a limit, never a retention policy. We cannot read any of
    // them, and a young source, a channel somebody was invited to last month and a provider
    // withholding old history all produce this same true sentence.
    const line = coverageLine({ coverage: { from: "2026-06-11", requested: "2025-09-09" } });

    expect(line).toBe("This source's archive reaches back to June 11, 2026. You asked for September 9, 2025.");
    expect(line).not.toMatch(/plan|limit|free|retention|deleted|missing|only|short/i);
  });

  it("⚠ reads both dates in UTC, so a reader west of Greenwich is not shown the day before", () => {
    // A whole UTC day is what the server sends; `Date.parse` reads a bare date as UTC midnight and a
    // local formatter would then render the day before for most of the Americas — a floor off by one,
    // on the one sentence whose entire job is to be exact about a date.
    expect(coverageLine({ coverage: { from: "2026-01-01", requested: "2025-01-01" } })).toContain("January 1, 2026");
  });

  it("re-decides nothing the server already decided", () => {
    // The pair is present only where the two floors differ by more than a day, and the tolerance is
    // the server's. A client threshold would be a second copy of the rule, disagreeing with the first
    // the moment either moved — so a pair one day apart still renders.
    expect(coverageLine({ coverage: { from: "2026-06-12", requested: "2026-06-11" } })).not.toBeNull();
  });
});
