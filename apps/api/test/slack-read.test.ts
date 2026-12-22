import { commonFileContract } from "./support/common-file-contract.js";
import { ExactParentGone } from "../src/modules/ingestion/exact-parent-gone.js";
import { Logger } from "@nestjs/common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tokenAuthorizer } from "../src/modules/ingestion/credential-authorizer.js";
import { slackSource } from "../src/modules/ingestion/sources/slack/slack.js";
import { ObjectReadFailure } from "../src/modules/ingestion/source-outcome.js";
import type { CensusEntry, CensusExtractor, ExtractorContext } from "../src/modules/ingestion/source-plugin.js";
import { RuntimeSourceSession } from "../src/modules/ingestion/source-session.js";
import { SLACK_SOURCE_TYPE, type SlackConfig, slackConfigSchema } from "../src/modules/ingestion/sources/slack/config.js";
import {
  SlackChannelGone,
  SlackCorpusUnknowable,
  SlackDayEmpty,
  SlackThreadEmpty,
  classifySlackError,
} from "../src/modules/ingestion/sources/slack/errors.js";
import {
  SlackWorkspaceUnknown,
  SlackObjectIdUnreadable,
  slackDayVersion,
  slackExtractor,
} from "../src/modules/ingestion/sources/slack/extractor.js";
import { slackHorizonFloorMs } from "../src/modules/ingestion/sources/slack/horizon.js";
import {
  SLACK_DAY_KIND,
  SLACK_THREAD_KIND,
  SLACK_WORKSPACE_KIND,
  type SlackDayRaw,
  type SlackRaw,
  type SlackThreadRaw,
  type SlackWorkspaceRaw,
} from "../src/modules/ingestion/sources/slack/raw.js";
import { type Converter, ConverterUnavailable } from "../src/platform/converter/index.js";
import { Exporter } from "../src/modules/export/exporter.js";
import { normalizeSlackEntity } from "../src/modules/ingestion/sources/slack/normalizer.js";
import { slackFileAddress } from "../src/modules/ingestion/sources/slack/paths.js";
import { admitSlackFile, convertSlackFile, requireSlackFile, resolveSlackFile } from "../src/modules/ingestion/sources/slack/attachments.js";
import { SlackApi, SLACK_ENDPOINTS, type SlackFile } from "../src/modules/ingestion/sources/slack/slack-api.js";
import { FetchHttpTransport, HttpResponseError } from "../src/modules/ingestion/transport.js";
import { type FakeSlack, startFakeSlack } from "./support/fake-slack.js";

/**
 * **The Slack read path — the census walk and the day fetch — driven against a fake workspace**
 * (seam 2).
 *
 * The Extractor is constructed **directly** rather than through `SourceRuntime`, which splits the work
 * with `slack-source.test.ts` on purpose: this file owns the questions that are the *Extractor's* and
 * would be answered only indirectly through a whole read — the call order, what a page boundary does
 * to a day's digest, the newest-first sort across kinds and channels, the day window's two inclusive
 * bounds, and **what a decline returns**, which for Slack is *never `undefined`*. The version diff, the
 * deletion permit and the body pass are the runtime's and are proved next door.
 *
 * Everything below the port is real: the real `FetchHttpTransport` with its host allowlist, the real
 * classifier, the real `SlackApi` with its `{"ok": false}` check.
 *
 * ⚠ Read `support/fake-slack.ts`'s header for what a fake workspace can and cannot prove. The three
 * properties this file leans on hardest are its deliberate cruelties: **the two methods terminate
 * differently** (the listing with an empty cursor, the history method by dropping its response
 * metadata), **`types` defaults to public channels alone**, and **each method meters its own bucket**.
 */

const CONNECTION_ID = "018f5b3c-0000-7000-8000-00000000f31f";
const TEAM_ID = "T024BE7LD";

/** A fixed clock, so the horizon floor and the UTC day boundary are facts a test can state. */
const NOW = Date.UTC(2026, 2, 5, 11, 30, 0);

let slack: FakeSlack;
let extractor: CensusExtractor<SlackConfig, SlackRaw>;
let horizonDays: number;

/**
 * Two channels and four days, and the shapes are chosen rather than convenient: a day with two
 * messages (so a page boundary has something to split), a day in a second channel on the same date
 * (so the sort has to interleave channels), and a day outside a one-week horizon.
 */
function seedWorkspace(): void {
  slack.addChannel({ id: "C-ALERTS", name: "eng-alerts" });
  slack.addChannel({ id: "C-SOCIAL", name: "social", isPrivate: true });

  // Two people and one group, so that a rendered author and a rendered mention are things this file
  // can move. `U-MARCUS` deliberately has only a top-level real name — the chain's last rung — and
  // `U-PRIYA` is in no directory at all, which is the id every file renders raw.
  slack.addMember({ id: "U-DANA", displayName: "Dana Whitfield", profileRealName: "Dana Whitfield", realName: "Dana Whitfield" });
  slack.addMember({ id: "U-MARCUS", realName: "Marcus Oyelaran" });
  slack.addUsergroup({ id: "S-ONCALL", handle: "eng-oncall" });

  slack.post({ channelId: "C-ALERTS", ts: tsOf("2026-03-04T09:43:32.918329Z"), user: "U-DANA", text: "the deploy is out" });
  slack.post({ channelId: "C-ALERTS", ts: tsOf("2026-03-04T17:02:11.000200Z"), user: "U-MARCUS", text: "rolled back" });
  slack.post({ channelId: "C-ALERTS", ts: tsOf("2026-03-05T08:00:00.000000Z"), user: "U-DANA", text: "morning" });
  slack.post({ channelId: "C-SOCIAL", ts: tsOf("2026-03-04T12:00:00.000000Z"), user: "U-PRIYA", text: "lunch?" });
  // Thirteen days before `NOW`: outside a seven-day horizon and inside a thirty-day one.
  slack.post({ channelId: "C-ALERTS", ts: tsOf("2026-02-20T10:00:00.000000Z"), user: "U-DANA", text: "old" });
}

/** An ISO instant as Slack's `seconds.microseconds`, which is what a fixture is actually pinning. */
function tsOf(iso: string): string {
  const millis = Date.parse(iso.slice(0, 23) + "Z");
  const micros = iso.slice(23, 26) || "000";
  return `${Math.floor(millis / 1000)}.${String(millis % 1000).padStart(3, "0")}${micros}`;
}

beforeEach(async () => {
  slack = await startFakeSlack();
  slack.teamId = TEAM_ID;
  slack.historyPageSize = 999;
  slack.listPageSize = 200;
  extractor = slackExtractor(slack.endpoints, () => NOW);
  horizonDays = 30;
  seedWorkspace();
});

afterEach(async () => {
  await slack?.close();
});

function session(options: { readonly signal?: AbortSignal } = {}): RuntimeSourceSession {
  return new RuntimeSourceSession({
    sourceType: SLACK_SOURCE_TYPE,
    connectionId: CONNECTION_ID,
    cursor: undefined,
    mode: "full",
    signal: options.signal ?? new AbortController().signal,
    http: new FetchHttpTransport({ allowedHosts: [slack.host], authorize: tokenAuthorizer(slackSource.authKind, "xoxp-a-user-token") }),
  });
}

function context(overrides: Partial<ExtractorContext<SlackConfig>> = {}): ExtractorContext<SlackConfig> {
  return {
    config: slackConfigSchema.parse({ horizonDays }),
    connectionId: CONNECTION_ID,
    cursor: undefined,
    pathName: null,
    mode: "full",
    providerAccountId: TEAM_ID,
    ...overrides,
  };
}

/** Drains one census. `undefined` is the decline, and this Source must never produce one. */
async function runCensus(
  overrides: Partial<ExtractorContext<SlackConfig>> = {},
  options: { readonly signal?: AbortSignal } = {},
): Promise<{ readonly entries: CensusEntry[] | undefined; readonly session: RuntimeSourceSession }> {
  const opened = session(options);
  const walk = await extractor.census(opened, context(overrides));
  if (walk === undefined) return { entries: undefined, session: opened };
  const entries: CensusEntry[] = [];
  for await (const entry of walk) entries.push(entry);
  return { entries, session: opened };
}

const named = (entries: readonly CensusEntry[]): string[] => entries.map((entry) => entry.sourceObjectId);

/**
 * Everything the census named **except** the roster, which is one entry per pass and is always its
 * head. Filtered out where a test's question is about days and threads, and left in where
 * the question is about the order or the count.
 */
const messageKinds = (entries: readonly CensusEntry[]): CensusEntry[] =>
  entries.filter((entry) => entry.kind !== SLACK_WORKSPACE_KIND);

const methodsOf = (): string[] => slack.requests.map((request) => request.split("?")[0] ?? "");

/** One addressed read's raw pocket, narrowed by the caller to the kind it asked for. */
async function fetchRaw<T>(sourceObjectId: string, kind: string): Promise<T> {
  return (await extractor.fetchObject(session(), context(), { sourceObjectId, kind })).raw as T;
}

it.each([SLACK_DAY_KIND, SLACK_THREAD_KIND])("bounds explained %s placeholders even when author metadata exceeds the render ceiling", async (kind) => {
  const channel = "C06HUGEAUTHOR"; const root = tsOf("2026-03-05T09:00:00.000000Z");
  slack.addChannel({ id: channel, name: "huge author" });
  slack.addMember({ id: "U06HUGE", displayName: "A".repeat(9 * 1024 * 1024) });
  slack.post({ channelId: channel, ts: root, user: "U06HUGE", text: "root" });
  if (kind === SLACK_THREAD_KIND) slack.post({ channelId: channel, ts: tsOf("2026-03-05T10:00:00.000000Z"), threadTs: root, user: "U-DANA", text: "reply" });
  const id = `${channel}:${kind === SLACK_DAY_KIND ? "2026-03-05" : root}`;
  const raw = await fetchRaw<SlackDayRaw | SlackThreadRaw>(id, kind);
  expect(raw.withheld?.code).toBe("too_large");
  expect(raw.messages).toHaveLength(1);
  expect(Buffer.byteLength(JSON.stringify(raw.messages))).toBeLessThanOrEqual(8 * 1024 * 1024);
});

/**
 * **The read's one log line**, captured — the only reader the thread-signature counter has, which is
 * why it is asserted through the line rather than through a field nothing renders.
 */
async function captureCensusLog(): Promise<string> {
  const lines: string[] = [];
  const spy = vi.spyOn(Logger.prototype, "log").mockImplementation((message: unknown) => {
    lines.push(String(message));
  });
  try {
    await runCensus();
  } finally {
    spy.mockRestore();
  }
  return lines.join("\n");
}

// ── The walk ─────────────────────────────────────────────────────────────────────────────────────

describe("the census walk [spec §5.3]", () => {
  it("calls auth.test, then sweeps the three directories, then walks each channel's history", async () => {
    // ⚠ The channel listing goes **before** the two decoration sweeps, which on a large workspace are
    // roughly 26 calls: it is the corpus, it is the one sweep that can declare the pass unknowable,
    // and a pass that is going to die should die before it spends.
    await runCensus();

    const methods = methodsOf();
    expect(methods.slice(0, 4)).toEqual(["auth.test", "conversations.list", "users.list", "usergroups.list"]);
    expect(methods.slice(4).every((method) => method === "conversations.history")).toBe(true);
  });

  it("walks history at a page size of 999, written out rather than inherited", async () => {
    // Slack's own default is 100 — ten times the pages for the same messages, at one whole request per
    // call. 999 is the size the live run used and Tier 3 permits.
    await runCensus();

    const history = slack.requests.filter((request) => request.startsWith("conversations.history"));
    expect(history.length).toBeGreaterThan(0);
    expect(history.every((request) => request.includes("limit=999"))).toBe(true);
  });

  it("⚠⚠ spells out both listing parameters on every pass", async () => {
    // Slack's default `types` is `public_channel` **alone**, so inheriting it drops every private
    // channel silently — and absence from the listing is how this Source learns a channel is gone.
    await runCensus();

    const listing = slack.requests.find((request) => request.startsWith("conversations.list")) ?? "";
    expect(listing).toContain("types=public_channel%2Cprivate_channel");
    expect(listing).toContain("exclude_archived=false");
  });

  it("sends limit explicitly on every paged call and never skips pagination", async () => {
    // The users listing answers `limit_required` or a `500` without one, and Slack meters a cursored
    // method called without pagination more strictly — so `limit` is never inherited. The fake refuses
    // a paged call that omits it, which is what makes this an assertion rather than a habit.
    slack.listPageSize = 1;
    slack.historyPageSize = 1;
    slack.usersPageSize = 1;
    await runCensus();

    // ⚠ The two methods that take no cursor at all are excluded rather than exempted: `auth.test`
    // answers one object and `usergroups.list` answers the whole set in one call, so a `limit` on
    // either would be a parameter Slack ignores.
    const paged = slack.requests.filter(
      (request) => !request.startsWith("auth.test") && !request.startsWith("usergroups.list"),
    );
    expect(paged.every((request) => request.includes("limit="))).toBe(true);
    expect(slack.requests.filter((request) => request.startsWith("conversations.list"))).toHaveLength(2);
    expect(slack.requests.filter((request) => request.startsWith("users.list"))).toHaveLength(2);
  });

  it("⚠⚠ ends a history walk on an absent response metadata, which is how Slack terminates one", async () => {
    // *(Measured)*: the listing's last page carries `next_cursor: ""` and the history method's last
    // page omits `response_metadata` altogether — so a drain reading the cursor *through* the metadata
    // object throws on a page that is behaving perfectly. Paging at one message per page is what makes
    // the walk cross that boundary rather than take it in a single call.
    slack.historyPageSize = 1;
    const { entries } = await runCensus();

    expect(named(entries ?? [])).toContain("C-ALERTS:2026-03-04");
  });

  it("groups messages into UTC days and emits one entry per channel per day that had one", async () => {
    const { entries } = await runCensus();

    expect(named(messageKinds(entries ?? [])).sort()).toEqual([
      "C-ALERTS:2026-02-20",
      "C-ALERTS:2026-03-04",
      "C-ALERTS:2026-03-05",
      "C-SOCIAL:2026-03-04",
    ]);
    expect(messageKinds(entries ?? []).every((entry) => entry.kind === SLACK_DAY_KIND)).toBe(true);
  });

  it("⚠ does not emit a day that returned no message, and writes no empty file for one", async () => {
    // A day is an object **iff** the history call returned at least one message in it — never because
    // it holds renderable text, and never merely because the day exists.
    const { entries } = await runCensus();
    expect(named(entries ?? [])).not.toContain("C-SOCIAL:2026-03-05");
  });

  it("⚠ sorts every entry newest-first across the whole Connection, days and channels interleaved", async () => {
    // Census order **is** delivery order: the runtime preserves it and the body pass consumes it
    // head-first under its time budget, so a fresh Connection fills from the most recent days outward.
    const { entries } = await runCensus();

    expect(named(entries ?? [])).toEqual([
      "C-ALERTS:2026-03-05",
      "C-ALERTS:2026-03-04",
      "C-SOCIAL:2026-03-04",
      "C-ALERTS:2026-02-20",
    ]);
  });

  it("⚠⚠ never returns undefined — Slack has no quiescence probe, so every pass is a full census", async () => {
    // Pinned deliberately. `undefined` means *the provider says nothing has changed*, and
    // there is no Slack endpoint that says it; a decline path here would be a decline nothing could
    // ever justify. The incremental mode with a cursor is the shape that would tempt one.
    const first = await runCensus();
    const second = await runCensus({ mode: "incremental", cursor: "anything-at-all" });

    expect(first.entries).toBeDefined();
    expect(second.entries).toBeDefined();
  });

  it("⚠⚠ marks a pass that read no channel incomplete rather than censusing an empty corpus", async () => {
    // An empty iterator is a *complete census over nothing*, which earns the deletion permit and
    // empties the Connection. The guard is on **channels read** and never on objects emitted.
    slack.removeChannel("C-ALERTS");
    slack.removeChannel("C-SOCIAL");
    const { entries, session: opened } = await runCensus();

    // An empty listing observes a guide catalog but grants no ordinary data deletion permit.
    expect(named(entries ?? [])).toEqual([]);
    expect(opened.incompleteReasons.join(" ")).toContain("no Slack channel at all");
  });

  it("earns the permit for a channel that legitimately holds nothing", async () => {
    slack.addChannel({ id: "C-QUIET", name: "quiet" });
    const { session: opened } = await runCensus();

    expect(opened.incompleteReasons).toEqual([]);
  });
});

// ── The directory sweep ──────────────────────────────────────────────────────────────────────────

describe("the three directories, swept once at the head of the pass [spec §7.1]", () => {
  it("renders the author and every mention from the sweep, so a day reads like a sentence", async () => {
    slack.post({
      channelId: "C-ALERTS",
      ts: tsOf("2026-03-04T10:00:00.000000Z"),
      user: "U-DANA",
      text: "<@U-MARCUS> can you look at <#C-SOCIAL>? cc <!subteam^S-ONCALL> <!here>",
    });

    const raw = await fetchRaw<SlackDayRaw>("C-ALERTS:2026-03-04", SLACK_DAY_KIND);

    const message = raw.messages.find((one) => one.ts.startsWith("1772618400"));
    expect(message?.author).toBe("Dana Whitfield (U-DANA)");
    expect(message?.text).toBe("@Marcus Oyelaran can you look at #social? cc @eng-oncall @here");
  });

  it("⚠ resolves a channel mention out of the listing the census already makes, not a fourth call", async () => {
    // A mention and the corpus therefore cannot disagree about a channel's name inside one pass.
    await runCensus();
    expect(methodsOf()).not.toContain("conversations.info");
  });

  it("asks for disabled user groups, because a disbanded group is still mentioned", async () => {
    await runCensus();

    const call = slack.requests.find((request) => request.startsWith("usergroups.list")) ?? "";
    expect(call).toContain("include_disabled=true");
  });

  it("⚠⚠ sweeps once per session and freezes the result, however many reads share it", async () => {
    // Frozen is the load-bearing word: a large workspace's walk is longer than a rename, so a census
    // digesting names read at 10:00 while an addressed read renders names read at 10:20 would store a
    // version that does not describe the bytes it stored.
    const opened = session();
    const ref = { sourceObjectId: "C-ALERTS:2026-03-04", kind: SLACK_DAY_KIND };
    await extractor.census(opened, context());
    await extractor.fetchObject(opened, context(), ref);
    await extractor.fetchObject(opened, context(), ref);

    expect(methodsOf().filter((method) => method === "users.list")).toHaveLength(1);
    expect(methodsOf().filter((method) => method === "usergroups.list")).toHaveLength(1);
  });

  it("⚠ does not carry a directory between sessions, because nothing is persisted", async () => {
    await runCensus();
    await runCensus();

    expect(methodsOf().filter((method) => method === "users.list")).toHaveLength(2);
  });

  it("⚠⚠ makes no per-id lookup, ever — the version may not depend on one read's coin flip", async () => {
    // `users.info` is single-id-only and would make the version depend on whether *this* read's lookup
    // succeeded, which is exactly the failure mode a census version may not have. `bots.info` is
    // refused too, and unnecessary: a bot's name arrives on the message itself.
    slack.post({ channelId: "C-ALERTS", ts: tsOf("2026-03-04T11:00:00.000000Z"), user: "U-NOBODY", text: "hi" });
    await runCensus();

    expect(methodsOf()).not.toContain("users.info");
    expect(methodsOf()).not.toContain("bots.info");
  });

  it("⚠⚠ throws before the first census entry when a sweep cannot finish", async () => {
    // A failed sweep does not degrade readability — it changes what **every file in the Connection
    // would render as**, and the version says so honestly by moving for all of them. One transient
    // throttle on the user directory would re-render a million-message workspace as ids and the next
    // pass would re-render it back: a corpus-sized flap, twice, on a blip. So the pass produces no
    // census, nothing is deleted, and the read fails.
    slack.failNext({ whenMethodIs: "users.list", slug: "internal_error" });

    await expect(runCensus()).rejects.toThrow();
    expect(methodsOf()).not.toContain("conversations.history");
  });

  it("⚠⚠ degrades instead when a decoration scope is permanently missing", async () => {
    // The one exception, and it is the difference between a Connection that recovers and one that
    // reads **nothing, for ever**: a missing scope fails identically until somebody reinstalls the
    // app, so it is caught by the sweep, the directory stays empty, and the raw id is what the file
    // says. Its own digest covers those bytes, so the corpus re-renders exactly once when the scope
    // is finally granted — in the direction of becoming correct.
    slack.denyScope("usergroups.list", "usergroups:read");
    slack.post({
      channelId: "C-ALERTS",
      ts: tsOf("2026-03-04T10:00:00.000000Z"),
      user: "U-DANA",
      text: "cc <!subteam^S-ONCALL>",
    });

    const { entries, session: opened } = await runCensus();
    const raw = await fetchRaw<SlackDayRaw>("C-ALERTS:2026-03-04", SLACK_DAY_KIND);

    expect(named(entries ?? [])).toContain("C-ALERTS:2026-03-04");
    expect(raw.messages.find((one) => one.ts.startsWith("1772618400"))?.text).toBe("cc @S-ONCALL");
    // ⚠ And it costs the pass nothing else: the walk finishes, the permit is earned, and a degraded
    // render is never reported as a hole in the bytes.
    expect(opened.incompleteReasons).toEqual([]);
  });

  // A Slack scope is granted on the **token**, not on a channel, so a missing history scope fails every
  // channel identically and permanently: per channel it would complete the read and leave the Vault
  // frozen for ever. The listing scope buys the corpus itself: a census over a guess is a deletion permit.
  it.each([
    ["conversations.history", "channels:history"],
    ["conversations.list", "channels:read"],
  ])("⚠⚠ makes the corpus unknowable when %s loses its scope %s", async (method, scope) => {
    slack.denyScope(method, scope);

    const failure = await runCensus().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SlackCorpusUnknowable);
    expect(classifySlackError(failure)).toMatchObject({ kind: "fatal" });
  });
});

// ── The doors out of the walk ────────────────────────────────────────────────────────────────────

describe("what an unreadable channel costs, and what a truncated listing costs [spec §5.3]", () => {
  it("⚠ marks the read incomplete for an unreadable channel and walks on", async () => {
    // Deliberately not Gmail's rule: Gmail's label membership *is* its corpus, so a listing failure
    // must kill its census. A Slack channel we could not read is a hole in the bytes, which is exactly
    // what `markIncomplete` says.
    // A refusal that is not a loss of access: a lost channel is `itemGone` and costs nothing (below).
    slack.addChannel({ id: "C-LOCKED", name: "locked" });
    slack.failNext({ whenMethodIs: "conversations.history", whenChannelIs: "C-LOCKED", slug: "method_not_supported_for_channel_type" });
    const { entries, session: opened } = await runCensus();

    expect(named(entries ?? [])).toContain("C-ALERTS:2026-03-04");
    expect(opened.incompleteReasons.join(" ")).toContain("C-LOCKED");
  });

  it("⚠⚠ throws when the listing itself fails, so no census is constructed at all", async () => {
    // The composition of the corpus is unknown, and a census over an unknowable corpus is a deletion
    // permit over a guess.
    slack.failNext({ whenMethodIs: "conversations.list", slug: "internal_error" });

    await expect(runCensus()).rejects.toThrow();
  });

  it("⚠⚠ does not swallow a read-wide outcome as one channel's problem", async () => {
    // A throttle is a statement about the **read** and arrives at a channel's call site only because
    // that is where the next request happened to be made. Filing it as one channel's skip would answer
    // a provider's *stop* by walking every other channel.
    slack.meter("conversations.history", 0);

    await expect(runCensus()).rejects.toThrow();
  });

  it("refuses a read whose Connection has no team id, before it makes a single call", async () => {
    await expect(runCensus({ providerAccountId: undefined })).rejects.toThrow(SlackWorkspaceUnknown);
    expect(slack.requests).toEqual([]);
  });
});

// ── The version ──────────────────────────────────────────────────────────────────────────────────

describe("a day's version [spec §5.2]", () => {
  it("⚠ is identical whether the day arrived whole or across a page boundary", async () => {
    const whole = await runCensus();
    slack.historyPageSize = 1;
    const split = await runCensus();

    const versionOf = (result: typeof whole, id: string): string | undefined =>
      result.entries?.find((entry) => entry.sourceObjectId === id)?.version;
    expect(versionOf(split, "C-ALERTS:2026-03-04")).toBe(versionOf(whole, "C-ALERTS:2026-03-04"));
  });

  it("moves when a message is added, edited or deleted", async () => {
    const before = (await runCensus()).entries?.find((entry) => entry.sourceObjectId === "C-ALERTS:2026-03-04")?.version;

    slack.deleteMessage("C-ALERTS", tsOf("2026-03-04T17:02:11.000200Z"));
    const after = (await runCensus()).entries?.find((entry) => entry.sourceObjectId === "C-ALERTS:2026-03-04")?.version;

    expect(after).not.toBe(before);
  });

  it("⚠ moves when the author's rendering moves, because the author is in the tuple", () => {
    // In this ticket the rendered author is the raw id, so this is the *formula* under test rather
    // than a rename. Without the author in the tuple, a rename is silently stale for ever.
    const one = [{ ts: "1772617412.918329", author: "U-DANA", text: "hello", system: false }];
    const other = [{ ts: "1772617412.918329", author: "Dana Whitfield (U-DANA)", text: "hello", system: false }];

    expect(slackDayVersion(one)).not.toBe(slackDayVersion(other));
  });

  it("⚠⚠ does not move when Slack sets `edited` on a message whose text is unchanged", async () => {
    // Slack sets `edited.ts` from its own automatic **language detection** as well as from people, and
    // nothing documents that it is always set. A version keyed on it would over-report a detection
    // pass nobody caused and — the expensive direction — **under-report** an edit that did not set it.
    // The digest is over the rendered bytes instead, which cannot miss an edit by construction.
    const before = (await runCensus()).entries?.find((entry) => entry.sourceObjectId === "C-ALERTS:2026-03-04")?.version;

    slack.deleteMessage("C-ALERTS", tsOf("2026-03-04T09:43:32.918329Z"));
    slack.post({
      channelId: "C-ALERTS",
      ts: tsOf("2026-03-04T09:43:32.918329Z"),
      user: "U-DANA",
      text: "the deploy is out",
      edited: { user: "U-DANA", ts: "1772700000.000000" },
    });

    const after = (await runCensus()).entries?.find((entry) => entry.sourceObjectId === "C-ALERTS:2026-03-04")?.version;
    expect(after).toBe(before);
  });

  it("⚠⚠ does not move when the token owner opens Slack — per-user state is refused", async () => {
    // `last_read` is numerically equal to the channel's last activity and moves when the owner reads
    // the channel in their own client *(measured)*; `is_locked` and `subscribed` are the same kind of
    // fact. A version reading any of them would rewrite a person's whole archive because that person
    // looked at it.
    const before = (await runCensus()).entries?.map((entry) => entry.version);

    slack.removeChannel("C-ALERTS");
    slack.addChannel({
      id: "C-ALERTS",
      name: "eng-alerts",
      perUserState: { last_read: "1772700000.000000", is_locked: true, subscribed: true },
    });

    expect((await runCensus()).entries?.map((entry) => entry.version)).toEqual(before);
  });

  it("⚠ does not depend on the order a page happened to return messages in", () => {
    const ordered = [
      { ts: "1772617412.918329", author: "U-DANA", text: "first", system: false },
      { ts: "1772617500.000200", author: "U-MARCUS", text: "second", system: false },
    ];
    expect(slackDayVersion([...ordered].reverse())).toBe(slackDayVersion(ordered));
  });

  it("⚠ cannot be forged by a message whose text looks like the encoding", () => {
    // Each field is length-prefixed rather than joined by a separator, because a Slack message can
    // contain any byte a person can type — including whatever separator a shorter encoding would pick.
    const one = [{ ts: "1", author: "a", text: "b", system: false }];
    const other = [{ ts: "1", author: "a b", text: "", system: false }];

    expect(slackDayVersion(one)).not.toBe(slackDayVersion(other));
  });
});

// ── The horizon ──────────────────────────────────────────────────────────────────────────────────

describe("the horizon floor", () => {
  it("bounds the walk below, so a day older than the horizon is not named", async () => {
    horizonDays = 7;
    const { entries } = await runCensus();

    expect(named(entries ?? [])).not.toContain("C-ALERTS:2026-02-20");
    expect(named(entries ?? [])).toContain("C-ALERTS:2026-03-04");
  });

  it("sends the floor as a six-decimal `oldest` on every history call", async () => {
    horizonDays = 30;
    await runCensus();

    const history = slack.requests.find((request) => request.startsWith("conversations.history")) ?? "";
    expect(history).toContain(`oldest=${Math.floor(slackHorizonFloorMs(NOW, 30) / 1000)}.000000`);
  });

  it("subtracts whole days, across a month end, a year end and a leap day alike", () => {
    // ⚠ Plain day arithmetic. The calendar-month clamping this replaced existed because a
    // *month* has no fixed length; a UTC day does — there is no daylight saving on this axis — so
    // `Date.UTC` with a negative day index rolls back through months and years with nothing to clamp.
    expect(slackHorizonFloorMs(Date.UTC(2026, 2, 5, 11, 30), 30)).toBe(Date.UTC(2026, 1, 3));
    expect(slackHorizonFloorMs(Date.UTC(2026, 0, 10, 11, 30), 30)).toBe(Date.UTC(2025, 11, 11));
    expect(slackHorizonFloorMs(Date.UTC(2028, 2, 1, 11, 30), 1)).toBe(Date.UTC(2028, 1, 29));
  });

  it("⚠ names the floor day whole, through the walk and not only in the arithmetic", async () => {
    // The 20 February post is at 10:00, thirteen days and an hour and a half before `NOW`. A floor of
    // `NOW − 13 days` taken literally would sit at 11:30 and cut it off; snapped, the whole day is in.
    horizonDays = 13;
    expect(named((await runCensus()).entries ?? [])).toContain("C-ALERTS:2026-02-20");

    horizonDays = 12;
    expect(named((await runCensus()).entries ?? [])).not.toContain("C-ALERTS:2026-02-20");
  });

  it("⚠ moves by a whole day at UTC midnight and at no other instant", () => {
    // The last millisecond of 4 March and the first of 5 March are one millisecond apart and one floor
    // day apart; that is the only step the floor ever takes. A floor that moved at a local midnight
    // would disagree with `utcDayOf` about which day it had just retired.
    const lastOfTheFourth = Date.UTC(2026, 2, 4, 23, 59, 59, 999);
    const firstOfTheFifth = Date.UTC(2026, 2, 5, 0, 0, 0, 0);

    expect(slackHorizonFloorMs(lastOfTheFourth, 1)).toBe(Date.UTC(2026, 2, 3));
    expect(slackHorizonFloorMs(firstOfTheFifth, 1)).toBe(Date.UTC(2026, 2, 4));
    // Exactly at midnight the floor is that day's own start, with nothing to snap.
    expect(slackHorizonFloorMs(firstOfTheFifth, 30)).toBe(firstOfTheFifth - 30 * 86_400_000);
  });

  it("is computed fresh from the config on every pass, and memoised nowhere", async () => {
    // ⚠ **This is the whole of how retirement works**. Nothing stores a floor, a
    // watermark or a per-channel depth marker: a narrowed horizon simply stops **naming** the days
    // that fell out of it, and reconciliation removes what a complete pass did not name. So there is
    // no retirement step to get wrong, no prefix walk, and nothing that can resurrect a retired day
    // — the producer floor *is* the census floor, by construction rather than by care.
    horizonDays = 30;
    const wide = named((await runCensus()).entries ?? []);
    horizonDays = 7;
    const narrow = named((await runCensus()).entries ?? []);

    expect(wide).toContain("C-ALERTS:2026-02-20");
    expect(narrow).not.toContain("C-ALERTS:2026-02-20");
    // And what is still inside the horizon is named identically, so the narrowing retires exactly
    // one thing rather than re-stating the corpus differently.
    expect(narrow).toEqual(wide.filter((id) => id !== "C-ALERTS:2026-02-20"));
  });

  it("⚠⚠ a channel whose access is lost names no day and costs the pass nothing", async () => {
    // Decision 4: we do not keep what the person can no longer see. The channel's days fall out of
    // the census and retire; the rest of the workspace keeps its deletion permit.
    slack.addChannel({ id: "C-LOCKED", name: "locked" });
    slack.post({ channelId: "C-LOCKED", ts: tsOf("2026-03-04T09:00:00.000000Z"), user: "U-DANA", text: "gone from us" });
    slack.failNext({ whenMethodIs: "conversations.history", whenChannelIs: "C-LOCKED", slug: "not_in_channel" });

    const { entries, session: opened } = await runCensus();

    expect(named(entries ?? []).some((id) => id.startsWith("C-LOCKED:"))).toBe(false);
    expect(named(entries ?? [])).toContain("C-ALERTS:2026-03-04");
    expect(opened.incompleteReasons).toEqual([]);
  });
});

describe("the horizon as the config declares it", () => {
  /**
   * ⚠ **Days, one to thirty, thirty by default — and thirty is a stopgap, not a design**.
   * Every pass re-reads the whole horizon. so the horizon is the pass's cost. the owner ruled that a
   * fresh Vault beats a deep one.
   */
  it("⚠⚠ refuses zero, because a zero horizon is a census that names nothing", () => {
    // A complete census over an empty corpus is a deletion permit over the whole Connection — the one
    // shape the boot tooth exists to make unreachable, refused here a second time at the write.
    expect(slackConfigSchema.safeParse({ horizonDays: 0 }).success).toBe(false);
  });

  it("refuses thirty-one, and a fraction of a day", () => {
    expect(slackConfigSchema.safeParse({ horizonDays: 31 }).success).toBe(false);
    expect(slackConfigSchema.safeParse({ horizonDays: 7.5 }).success).toBe(false);
  });

  it("⚠ drops a stored `horizonMonths` and reads the default, rather than failing the read", () => {
    // The object **strips** a key it no
    // longer declares, so a local development row written under the month key parses to thirty days
    // instead of throwing. and `read()` throws on a config that fails its own schema. No deployment
    // holds such a row at all: Slack has never shipped.
    expect(slackConfigSchema.parse({ selection: [], horizonMonths: 12 })).toEqual({ selection: [], horizonDays: 30 });
  });
});

// ── The free-plan curtain, and coverage ──────────────────────────────────────────────────────────

/**
 * ⚠ **Every curtain in this block sits inside a thirty-day horizon. so with the
 * horizon capped at thirty the walk's floor is always above the curtain and none of these endings is
 * reachable against a real workspace. The code stays, and so do these tests.
 */
describe("the free-plan curtain [spec §6.3]", () => {
  /** The instant the fake stops serving history for `C-ALERTS` — inside 4 March, above the 09:43 post. */
  const CURTAIN = "2026-03-04T12:00:00.000000Z";

  it("ends the walk on two stalled pages, and the read stays complete", async () => {
    // ⚠⚠ **Walled off is *complete*.** Reading it as `markIncomplete` would fire on every curtained
    // channel on every pass for ever and suspend **all** retirement on the Connection — including the
    // ordinary sliding kind — so a person on a free plan would keep every file they ever had.
    slack.curtain("C-ALERTS", tsOf(CURTAIN));

    const { entries, session: opened } = await runCensus();

    expect(opened.incompleteReasons).toEqual([]);
    expect(named(entries ?? [])).toContain("C-ALERTS:2026-03-05");
  });

  it("⚠ does not name the oldest day it reached, because Slack served half of it", async () => {
    // The 4 March file would be written from one message where the channel holds two, and rendered
    // whole under a version that says it is current. The next whole day above is the channel's floor,
    // and the cost is **one day per channel, once** — the curtain takes it for real a day later.
    slack.curtain("C-ALERTS", tsOf(CURTAIN));

    const ids = named((await runCensus()).entries ?? []);

    expect(ids).not.toContain("C-ALERTS:2026-03-04");
    // Per channel, and not a horizon effect: the other channel's 4 March is untouched.
    expect(ids).toContain("C-SOCIAL:2026-03-04");
  });

  it("⚠⚠ terminates just the same when the limited flag never fires", async () => {
    // The whole design's thinnest evidence: one documented sentence, in retired language, absent from
    // Slack's own response types and from all 52 live captures. If it never arrives the terminator
    // drops its first condition, the ending is still walled off, and the disclosure is unaffected —
    // because the disclosure reports an observed floor and refuses to diagnose a cause.
    slack.curtainWithoutTheFlag("C-ALERTS", tsOf(CURTAIN));

    const { entries, session: opened } = await runCensus();

    expect(opened.incompleteReasons).toEqual([]);
    expect(named(entries ?? [])).toContain("C-ALERTS:2026-03-05");
    expect(named(entries ?? [])).not.toContain("C-ALERTS:2026-03-04");
  });

  it("refuses a repeated cursor even on the second empty curtain page", async () => {
    let pages = 0;
    slack.rewriteResponse("conversations.history", (body, params) => {
      if (params.get("channel") !== "C-ALERTS") return body;
      pages++;
      return { ok: true, messages: pages === 1 ? [{ ts: tsOf("2026-03-04T09:00:00.000000Z"), text: "visible" }] : [],
        has_more: true, response_metadata: { next_cursor: pages === 1 ? "first" : "second" } };
    });
    const { session: opened } = await runCensus();
    expect(pages).toBe(3);
    expect(opened.incompleteReasons.some((reason) => reason.includes("C-ALERTS"))).toBe(true);
  });

  it("a repeated cursor on its own is markIncomplete, and not the curtain", async () => {
    // No curtain, so nothing here says the provider will not serve the rest — only that this pager is
    // not a pager. The read gives up its deletion permit rather than claiming a floor it has no
    // evidence for.
    slack.repeatTheCursor("C-ALERTS");

    const { session: opened } = await runCensus();

    expect(opened.incompleteReasons.some((reason) => reason.includes("C-ALERTS"))).toBe(true);
  });

  it("⚠ leaves the walk bounded by the **configured** floor when the curtain is below it", async () => {
    // The effective floor is the *later* of the two, and here that is the horizon: the curtain is
    // weeks below what was asked for, so the walk ends on Slack's own terminator and its oldest day
    // is whole and is named. Nothing memoises the curtain, which is why a floor that moves under a
    // walk changes nothing but that walk.
    horizonDays = 7;
    slack.curtain("C-ALERTS", tsOf("2026-02-10T00:00:00.000000Z"));

    const { entries, session: opened } = await runCensus();

    expect(opened.incompleteReasons).toEqual([]);
    expect(named(entries ?? [])).toContain("C-ALERTS:2026-03-04");
  });

  it("⚠⚠ needs no event when the curtain lifts — the census simply names days it never named", async () => {
    // A workspace upgrading its plan changes no configuration, so no widening fires and
    // no cursor is invalidated — and Slack's census records no cursor in any case. Nothing memoises
    // either floor, so there is no stored belief for the new reality to contradict: the days are
    // absent from the Manifest, every version compares unequal, and they are fetched. What a person
    // sees is a full backfill's worth of history appearing at once, with nothing behind it.
    slack.curtain("C-ALERTS", tsOf(CURTAIN));
    const curtained = named((await runCensus()).entries ?? []);

    // The plan is upgraded: the same workspace, on a plan that serves everything.
    await slack.close();
    slack = await startFakeSlack();
    slack.teamId = TEAM_ID;
    slack.historyPageSize = 999;
    slack.listPageSize = 200;
    extractor = slackExtractor(slack.endpoints, () => NOW);
    seedWorkspace();
    const lifted = named((await runCensus()).entries ?? []);

    expect(curtained).not.toContain("C-ALERTS:2026-02-20");
    expect(lifted).toContain("C-ALERTS:2026-02-20");
    expect(lifted).toContain("C-ALERTS:2026-03-04");
  });

  it("⚠ bounds the walk by the curtain when it is above the configured floor", async () => {
    // The mirror, and the sentence the person is owed: they asked for thirty days and hold one.
    horizonDays = 30;
    slack.curtain("C-ALERTS", tsOf(CURTAIN));

    const ids = named((await runCensus()).entries ?? []).filter((id) => id.startsWith("C-ALERTS:"));

    expect(ids).toEqual(["C-ALERTS:2026-03-05"]);
  });
});

describe("the coverage date [spec §6.4]", () => {
  it("is offered once, as the minimum across the channels this pass named", async () => {
    // ⚠ Per channel is how the number is **derived**, not a second column: the card has room for one
    // sentence and a minimum is the honest summary of a set of dates. Here `C-ALERTS` is curtained to
    // 5 March and `C-SOCIAL` is not, so the minimum is the shallower channel's own oldest day.
    slack.curtain("C-ALERTS", tsOf("2026-03-04T12:00:00.000000Z"));

    const { session: opened } = await runCensus();

    expect(opened.observedWatermark).toBe("2026-03-04");
  });

  it.each([
    [30, "2026-02-20"],
    [7, "2026-03-04"],
  ])("with nothing withheld and a %i-day horizon, is the floor's own oldest day, since nothing memoises it", async (days, oldest) => {
    horizonDays = days;

    const { session: opened } = await runCensus();

    expect(opened.observedWatermark).toBe(oldest);
  });

  it("⚠ is not offered at all by a pass that named no day", async () => {
    // Absence means *no such quantity exists here*, never *we forgot* — which is the whole reason the
    // hint is a call the Extractor may decline to make rather than a value it has to return.
    slack.deleteMessage("C-ALERTS", tsOf("2026-03-04T09:43:32.918329Z"));
    slack.deleteMessage("C-ALERTS", tsOf("2026-03-04T17:02:11.000200Z"));
    slack.deleteMessage("C-ALERTS", tsOf("2026-03-05T08:00:00.000000Z"));
    slack.deleteMessage("C-ALERTS", tsOf("2026-02-20T10:00:00.000000Z"));
    slack.deleteMessage("C-SOCIAL", tsOf("2026-03-04T12:00:00.000000Z"));

    const { entries, session: opened } = await runCensus();

    // The roster costs no day and dates nothing, so a pass that named no day still names it and still
    // offers no watermark.
    expect(messageKinds(entries ?? [])).toEqual([]);
    expect(opened.observedWatermark).toBeUndefined();
  });
});

// ── The roster ───────────────────────────────────────────────────────────────────────────────────

describe("the guide catalog acquired by an ordinary census", () => {
  const catalogOf = async (): Promise<unknown> => (await runCensus()).session.observedInstructionCatalog;

  it("does not enumerate a legacy README in an ordinary census", async () => {
    const { entries } = await runCensus();

    expect(entries?.filter((entry) => entry.kind === SLACK_WORKSPACE_KIND)).toHaveLength(0);
  });

  it("⚠⚠ costs no extra call — its whole payload is the listing the census already drained", async () => {
    // The economy of this kind, and the reason it can be emitted on every pass: `conversations.list`
    // runs anyway because it is the corpus, and the roster's version is a digest over its rows.
    await runCensus();

    expect(slack.requests.filter((request) => request.startsWith("conversations.list"))).toHaveLength(1);
    expect(methodsOf().filter((method) => method === "auth.test")).toHaveLength(1);
  });

  it("moves when a channel is renamed, because the current name is a term of its version", async () => {
    const before = await catalogOf();

    slack.renameChannel("C-ALERTS", "prod-alerts");
    const after = await catalogOf();

    expect(after).not.toEqual(before);
  });

  it("⚠ moves when the rename *trail* moves, even back to a name the channel already had", async () => {
    // `previous_names` grows on every rename, so renaming back is not a return to the old version:
    // the channel now has two directories where it had one, and the roster has to say so.
    slack.renameChannel("C-ALERTS", "prod-alerts");
    const renamed = await catalogOf();

    slack.renameChannel("C-ALERTS", "eng-alerts");
    const back = await catalogOf();

    expect(back).not.toEqual(renamed);
  });

  it("moves when a channel appears or leaves the listing", async () => {
    const before = await catalogOf();

    slack.addChannel({ id: "C-NEW", name: "new" });
    const added = await catalogOf();
    slack.removeChannel("C-NEW");
    const removed = await catalogOf();

    expect(added).not.toEqual(before);
    expect(removed).toEqual(before);
  });

  it("⚠⚠ does not move when a message is posted, which is why it is not rewritten hourly", async () => {
    const before = await catalogOf();

    slack.post({ channelId: "C-ALERTS", ts: tsOf("2026-03-05T09:00:00.000000Z"), user: "U-DANA", text: "news" });
    const after = await catalogOf();

    expect(after).toEqual(before);
  });

  it("⚠ does not move when the workspace is renamed, because its name is in neither the version nor the bytes", async () => {
    const before = await catalogOf();

    slack.teamName = "Northwind Labs GmbH";
    const after = await catalogOf();

    expect(after).toEqual(before);
  });

  it("⚠ is the listing and not the selection, so an unpicked channel is still named", async () => {
    // The version formula is over the listing, so a payload narrowed by `config.selection` would
    // move these bytes while the version compared equal the next time somebody unpicked a channel.
    const { entries } = await runCensus({ config: slackConfigSchema.parse({ selection: ["C-ALERTS"] }) });
    const raw = await fetchRaw<SlackWorkspaceRaw>(TEAM_ID, SLACK_WORKSPACE_KIND);

    expect(named(entries ?? []).some((id) => id.startsWith("C-SOCIAL"))).toBe(false);
    expect(raw.channels.map((channel) => channel.id)).toEqual(["C-ALERTS", "C-SOCIAL"]);
  });
});

describe("a single-object read of the roster [spec §8.4]", () => {
  it("repairs a retained legacy README with existing catalog metadata until replacement validation succeeds", async () => {
    const raw = await extractor.fetchObject(session(), context({ instructionsCatalogMissing: false,
      storedFiles: async () => [{ kind: SLACK_WORKSPACE_KIND, sourceObjectId: TEAM_ID,
        path: `slack/Workspace__${TEAM_ID}/README__${TEAM_ID}.md`, contentHash: "a".repeat(64), sourceVersion: null,
        unretrievableCode: null, children: [], parents: [], }],
    }), { sourceObjectId: TEAM_ID, kind: SLACK_WORKSPACE_KIND });
    expect(raw.kind).toBe(SLACK_WORKSPACE_KIND);
    expect((raw.raw as SlackWorkspaceRaw).teamId).toBe(TEAM_ID);
  });

  it("refuses the retired README once its catalog is durable, before provider reads", async () => {
    await expect(extractor.fetchObject(session(), context({ instructionsCatalogMissing: false }), {
      sourceObjectId: TEAM_ID, kind: SLACK_WORKSPACE_KIND,
    })).rejects.toBeInstanceOf(SlackObjectIdUnreadable);
    expect(slack.requests).toEqual([]);
  });

  it("refuses another workspace's README while catalog backfill is pending", async () => {
    await expect(extractor.fetchObject(session(), context(), {
      sourceObjectId: "T-FOREIGN", kind: SLACK_WORKSPACE_KIND,
    })).rejects.toBeInstanceOf(SlackObjectIdUnreadable);
    expect(slack.requests).toEqual([]);
  });
  it("⚠⚠ is the channel listing walk alone — it pays neither decoration sweep", async () => {
    // The roster renders channel names and ids and no message text, so there is no mention in it for
    // the people or user-group directories to resolve. On a five-thousand-person workspace that is
    // roughly 25 calls this object does not make.
    await fetchRaw<SlackWorkspaceRaw>(TEAM_ID, SLACK_WORKSPACE_KIND);

    expect(methodsOf()).toEqual(["auth.test", "conversations.list"]);
  });

  it("names every channel the listing returned, with its rename trail", async () => {
    slack.renameChannel("C-ALERTS", "prod-alerts");
    const raw = await fetchRaw<SlackWorkspaceRaw>(TEAM_ID, SLACK_WORKSPACE_KIND);

    expect(raw.channels).toEqual([
      { id: "C-ALERTS", name: "prod-alerts", previousNames: ["eng-alerts"] },
      { id: "C-SOCIAL", name: "social", previousNames: [] },
    ]);
  });

  it("builds an Entity whose id, kind and link are the workspace's own, and which dates itself with nothing", async () => {
    const entity = await extractor.fetchObject(session(), context(), {
      sourceObjectId: TEAM_ID,
      kind: SLACK_WORKSPACE_KIND,
    });

    // `parseSlackObjectId` throws on a bare `<T…>`, so this also proves the kind is dispatched before the id is parsed.
    expect(entity.stableId).toBe(TEAM_ID);
    expect(entity.kind).toBe(SLACK_WORKSPACE_KIND);
    expect(entity.sourceUrl).toBe(`https://app.slack.com/client/${TEAM_ID}`);
    // ⚠ `contentAt` is `undefined`, not the pass's clock: the roster's path buckets on no month, and
    // the clock would be *when we read it*, which is the one thing `contentAt` is documented not to be.
    expect(entity.contentAt).toBeUndefined();
    expect(entity.breadcrumbs).toEqual(["Northwind Labs"]);
  });

  it("⚠ shares the session's one sweep with a day read, however the two are reached", async () => {
    const opened = session();
    await extractor.fetchObject(opened, context(), { sourceObjectId: TEAM_ID, kind: SLACK_WORKSPACE_KIND });
    await extractor.fetchObject(opened, context(), { sourceObjectId: "C-ALERTS:2026-03-04", kind: SLACK_DAY_KIND });

    // The roster's half is memoised, so the day read adds the two decoration sweeps and repeats
    // neither the identity call nor the listing.
    expect(methodsOf().filter((method) => method === "auth.test")).toHaveLength(1);
    expect(methodsOf().filter((method) => method === "conversations.list")).toHaveLength(1);
    expect(methodsOf()).toContain("users.list");
  });

  it("⚠ answers a workspace whose listing is empty with a roster of no rows, and not with a failure", async () => {
    // A workspace the token can see nothing in is a true statement, where a *day* with no messages is
    // not an object at all. The two are different questions.
    slack.removeChannel("C-ALERTS");
    slack.removeChannel("C-SOCIAL");

    expect((await fetchRaw<SlackWorkspaceRaw>(TEAM_ID, SLACK_WORKSPACE_KIND)).channels).toEqual([]);
  });
});

// ── The addressed read ───────────────────────────────────────────────────────────────────────────

describe("a single-object read of one day [spec §5.4]", () => {
  const fetchDay = async (sourceObjectId: string, opened = session()) => {
    const entity = await extractor.fetchObject(opened, context(), { sourceObjectId, kind: SLACK_DAY_KIND });
    return { ...entity, raw: entity.raw as SlackDayRaw };
  };

  it("bounds one history call to that UTC day, both bounds inclusive at six decimals", async () => {
    await fetchDay("C-ALERTS:2026-03-04");

    const call = slack.requests.find((request) => request.startsWith("conversations.history")) ?? "";
    expect(call).toContain(`oldest=${Math.floor(Date.UTC(2026, 2, 4) / 1000)}.000000`);
    expect(call).toContain(`latest=${Math.floor(Date.UTC(2026, 2, 4) / 1000) + 86399}.999999`);
    expect(call).toContain("inclusive=true");
  });

  it("⚠ returns exactly the messages the census counted into that day", async () => {
    // The two bounds partition a UTC day exactly — six fractional digits, both ends inclusive — and
    // the census's own day assignment uses the same rule, so the two agree by construction.
    const entity = await fetchDay("C-ALERTS:2026-03-04");

    expect(entity.raw.messages.map((message) => message.text)).toEqual(["the deploy is out", "rolled back"]);
    expect(entity.raw.date).toBe("2026-03-04");
    expect(entity.raw.channelId).toBe("C-ALERTS");
  });

  it("builds an Entity whose id, kind and breadcrumbs are the day's own", async () => {
    const entity = await fetchDay("C-ALERTS:2026-03-04");

    expect(entity.stableId).toBe("C-ALERTS:2026-03-04");
    expect(entity.kind).toBe(SLACK_DAY_KIND);
    expect(entity.breadcrumbs).toEqual(["Northwind Labs", "eng-alerts"]);
    expect(entity.sourceUrl).toBe(`https://app.slack.com/client/${TEAM_ID}/C-ALERTS`);
    // A day is a composition of N messages rather than one piece of prose — rendering into `body`
    // would put the Normalizer's job in the Extractor.
    expect(entity.body).toBeUndefined();
  });

  it("⚠⚠ answers SlackChannelGone only from the listing's own absence", async () => {
    // An addressed read never calls history for a channel the listing does not hold.
    slack.removeChannel("C-ALERTS");

    const failure = await fetchDay("C-ALERTS:2026-03-04").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ObjectReadFailure);
    expect((failure as ObjectReadFailure).failure).toBeInstanceOf(SlackChannelGone);
  });

  it("⚠ reads an empty window as *not an object* rather than as an error", async () => {
    // *(Measured: an empty window answers `ok: true` with zero messages, `has_more: false`, no error.)*
    // A day the census named and that comes back empty is the race where every message in it was
    // deleted in between — and the census simply stops naming it on the next pass.
    const failure = await fetchDay("C-ALERTS:2026-01-01").catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ObjectReadFailure);
    expect((failure as ObjectReadFailure).failure).toBeInstanceOf(ExactParentGone);
    expect(((failure as ObjectReadFailure).failure as ExactParentGone).requested).toEqual({ sourceObjectId: "C-ALERTS:2026-01-01", kind: "slackDay" });
  });

  it("⚠⚠ classifies a day the curtain has taken as itemGone, so the day is deleted", async () => {
    // **The one place `itemGone` is correct for an object on this Source**. *If it is gone
    // at the Source, it is gone here*: the alternative is `unretrievable`, which keeps the Manifest
    // row for ever and tells a Device *the file exists and its content will not be handed over* about
    // a day that no longer exists. `forbidden` is wrong too — nothing was refused.
    //
    // ⚠ It does not weaken the refusal of `itemGone` for a missing **channel**, one test above: that
    // slug cannot tell a deletion from a membership change a re-invite would cure, and this window
    // is one we bounded ourselves and Slack answered `ok: true` to.
    slack.curtain("C-ALERTS", tsOf("2026-03-05T00:00:00.000000Z"));

    const failure = await fetchDay("C-ALERTS:2026-03-04").catch((error: unknown) => error);

    expect(classifySlackError(failure)).toEqual({
      kind: "itemGone",
      reason: "complete addressed discovery found no slackDay C-ALERTS:2026-03-04",
    });
  });

  it("⚠ serves a live day out of the session cache the census filled, at zero extra calls", async () => {
    // The runtime drains the whole census before it diffs, so at the moment the text is in hand nobody
    // knows whether the day is wanted — which is why the cache is offered rather than handed over. It
    // holds **live days only** and a miss is one call, never an error.
    const opened = session();
    const walk = await extractor.census(opened, context());
    for await (const _entry of walk ?? []) void _entry;
    const after = slack.requests.length;

    await fetchDay(`C-ALERTS:${new Date(NOW).toISOString().slice(0, 10)}`, opened).catch(() => undefined);
    expect(slack.requests.length).toBe(after);
  });

  it("⚠⚠ refuses to write a short file when the pager will not end", async () => {
    // An addressed read has none of the census walk's
    // three endings — it asked for one day by name — so a pager that repeats itself must **throw**:
    // that costs one skipped object and the next pass retries, where returning short would write a
    // partial day under a version saying it is current.
    slack.repeatTheCursor("C-ALERTS");

    const failure = await fetchDay("C-ALERTS:2026-03-04").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ObjectReadFailure);
    expect(String((failure as ObjectReadFailure).failure)).toMatch(/handed back the cursor it was sent|timestamps were malformed or repeated/);
  });

  it("does not cache a sealed day, so an old one costs its one call", async () => {
    const opened = session();
    const walk = await extractor.census(opened, context());
    for await (const _entry of walk ?? []) void _entry;
    const after = slack.requests.length;

    await fetchDay("C-ALERTS:2026-02-20", opened);
    expect(slack.requests.length).toBeGreaterThan(after);
  });
});


// ── The ladder, through the fake  ────────────────────────────────────────────────

describe("blocks, attachments and the files line, as the Extractor renders them [spec §7.4]", () => {
  /** One day's messages, as the Normalizer will read them. */
  const dayOf = async (sourceObjectId: string): Promise<SlackDayRaw> =>
    (await extractor.fetchObject(session(), context(), { sourceObjectId, kind: SLACK_DAY_KIND })).raw as SlackDayRaw;

  const textAt = (day: SlackDayRaw, ts: string): string | undefined =>
    day.messages.find((message) => message.ts === ts)?.text;

  it("⚠⚠ renders a blocks-only bot post **once**, because Slack synthesised the text field", async () => {
    // The fake synthesises `text` exactly as Slack does — space-joined, no newlines, the divider
    // skipped — so this is the commonest bot shape in the world arriving through the wire. Without the
    // equality suppression the file would carry Slack's run-on line *and* the same content again.
    const ts = tsOf("2026-03-04T14:00:00.000000Z");
    slack.post({
      channelId: "C-ALERTS",
      ts,
      botId: "B-PAGER",
      appId: "A-PAGER",
      username: "PagerDuty",
      blocks: [
        { type: "header", text: { type: "plain_text", text: "Incident 4821" } },
        { type: "section", text: { type: "mrkdwn", text: "checkout p99 above 4s — cc <@U-DANA>" } },
        { type: "divider" },
        { type: "context", elements: [{ type: "plain_text", text: "PagerDuty" }] },
      ],
    });

    expect(textAt(await dayOf("C-ALERTS:2026-03-04"), ts)).toBe(
      "Incident 4821\n\ncheckout p99 above 4s — cc @Dana Whitfield\n\nPagerDuty",
    );
  });

  it("⚠⚠ digests the same day identically on two reads, though every block id changed between them", async () => {
    // The fake regenerates each `block_id` per response, exactly as Slack does (20 of 20 app-posted
    // messages, three reads seconds apart, no edits). A renderer that touched the envelope would make
    // every pass a full re-fetch of the corpus, and this is the assertion that would catch it.
    slack.post({
      channelId: "C-ALERTS",
      ts: tsOf("2026-03-04T14:30:00.000000Z"),
      botId: "B-PAGER",
      blocks: [{ type: "section", text: { type: "mrkdwn", text: "the report" } }],
    });

    const first = (await runCensus()).entries?.find((entry) => entry.sourceObjectId === "C-ALERTS:2026-03-04")?.version;
    const second = (await runCensus()).entries?.find((entry) => entry.sourceObjectId === "C-ALERTS:2026-03-04")?.version;
    expect(second).toBe(first);
  });

  it("renders a bot's attachment and names the files it shared, and refuses an unfurl", async () => {
    const ts = tsOf("2026-03-04T15:00:00.000000Z");
    slack.post({
      channelId: "C-ALERTS",
      ts,
      botId: "B-PAGER",
      appId: "A-PAGER",
      text: "incident update",
      attachments: [
        { title: "Incident 4821", title_link: "https://pd.test/i/4821", fields: [{ title: "Severity", value: "P1" }] },
        { service_name: "GitHub", title: "somebody else's page title" },
      ],
      files: [{ id: "F-P99", name: "p99.png", mimetype: "image/png", size: 84213 }],
    });

    expect(textAt(await dayOf("C-ALERTS:2026-03-04"), ts)).toBe(
      [
        "incident update",
        "",
        "[Incident 4821](https://pd.test/i/4821)",
        "Severity",
        "P1",

      ].join("\n"),
    );
  });

  it("⚠ marks a join, a leave and a rename for the compact line, and nothing else", async () => {
    // A join carries a populated `text` and no blocks at all, so the ladder falls back to `text` —
    // and the flag is what lets the Normalizer render it as one line instead of four.
    const join = tsOf("2026-03-04T07:00:00.000000Z");
    const upload = tsOf("2026-03-04T07:30:00.000000Z");
    slack.post({ channelId: "C-ALERTS", ts: join, user: "U-DANA", subtype: "channel_join", text: "<@U-DANA> has joined the channel" });
    slack.post({ channelId: "C-ALERTS", ts: upload, user: "U-DANA", subtype: "file_share", text: "here it is" });

    const day = await dayOf("C-ALERTS:2026-03-04");
    expect(textAt(day, join)).toBe("@Dana Whitfield has joined the channel");
    expect(day.messages.find((message) => message.ts === join)?.system).toBe(true);
    expect(day.messages.find((message) => message.ts === upload)?.system).toBe(false);
  });

  it("⚠ keeps a message whose every block is furniture as the one fixed sentence, not as an absence", async () => {
    // A day is an object because history returned a message in it, never because it holds renderable
    // text — if renderability decided enumeration, a bug in the allowlist would become a deletion.
    const ts = tsOf("2026-03-04T16:00:00.000000Z");
    slack.post({
      channelId: "C-ALERTS",
      ts,
      botId: "B-PAGER",
      text: "   ",
      blocks: [{ type: "divider" }, { type: "actions", elements: [] }],
    });

    expect(textAt(await dayOf("C-ALERTS:2026-03-04"), ts)).toBe("_(no renderable text in this message)_");
  });
});

// ── Threads, the census's second kind ────────────────────────────────────────────────────────────

/**
 * ⚠ **The shared fixture deliberately holds no thread.** Every thread below is posted by the test
 * that needs it, so that the day-only assertions above keep saying what they say and the two kinds
 * cannot quietly start depending on each other's fixtures.
 */
describe("threads come out of the one history walk [spec §5.1, §5.3]", () => {
  /** A parent and one reply four seconds later, both inside the seeded 4 March. */
  const PARENT = tsOf("2026-03-04T09:50:12.918329Z");
  const REPLY = tsOf("2026-03-04T09:50:16.638069Z");

  const seedThread = (): void => {
    slack.post({ channelId: "C-ALERTS", ts: PARENT, user: "U-DANA", text: "checkout p99 is spiking" });
    slack.post({ channelId: "C-ALERTS", ts: REPLY, user: "U-MARCUS", text: "looking", threadTs: PARENT });
  };

  const threadsOf = (entries: readonly CensusEntry[] | undefined): CensusEntry[] =>
    (entries ?? []).filter((entry) => entry.kind === SLACK_THREAD_KIND);

  const versionOf = (entries: readonly CensusEntry[] | undefined, id: string): string | undefined =>
    (entries ?? []).find((entry) => entry.sourceObjectId === id)?.version;

  it("⚠ names no thread for a parent nobody has answered", async () => {
    // A parent with no replies carries no thread marker and none of the signature fields *(measured)*
    // — it is indistinguishable from an ordinary message **because it is one**.
    slack.post({ channelId: "C-ALERTS", ts: PARENT, user: "U-DANA", text: "checkout p99 is spiking" });

    expect(threadsOf((await runCensus()).entries)).toEqual([]);
  });

  it("names one thread per parent once somebody answers, keyed on the parent's own ts", async () => {
    seedThread();
    const threads = threadsOf((await runCensus()).entries);

    expect(threads.map((entry) => entry.sourceObjectId)).toEqual([`C-ALERTS:${PARENT}`]);
  });

  it("⚠ does not carry the reply itself in the day, because history does not return one", async () => {
    seedThread();
    const day = await fetchRaw<SlackDayRaw>("C-ALERTS:2026-03-04", SLACK_DAY_KIND);

    expect(day.messages.map((message) => message.ts)).toContain(PARENT);
    expect(day.messages.map((message) => message.ts)).not.toContain(REPLY);
  });

  it("gives the parent a pointer in the day file, and gives an ordinary message none", async () => {
    seedThread();
    const day = await fetchRaw<SlackDayRaw>("C-ALERTS:2026-03-04", SLACK_DAY_KIND);

    expect(day.messages.find((message) => message.ts === PARENT)?.thread).toBe(`C-ALERTS:${PARENT}`);
    expect(day.messages.find((message) => message.text === "rolled back")?.thread).toBeUndefined();
  });

  it("⚠ gives a broadcast a pointer to its parent's thread, which may be in an earlier month", async () => {
    // A broadcast is a reply the author asked to also show in the channel: it is the one kind of
    // reply a history page carries, and its pointer names an **older** parent.
    const oldParent = tsOf("2026-02-05T09:00:00.000000Z");
    slack.post({ channelId: "C-ALERTS", ts: oldParent, user: "U-DANA", text: "the february incident" });
    slack.post({ channelId: "C-ALERTS", ts: tsOf("2026-02-05T09:05:00.000000Z"), user: "U-MARCUS", text: "on it", threadTs: oldParent });
    const broadcast = tsOf("2026-03-04T18:00:00.000000Z");
    slack.post({
      channelId: "C-ALERTS",
      ts: broadcast,
      user: "U-MARCUS",
      text: "posting this to the channel so nobody re-investigates",
      threadTs: oldParent,
      broadcast: true,
    });

    const day = await fetchRaw<SlackDayRaw>("C-ALERTS:2026-03-04", SLACK_DAY_KIND);
    const threads = threadsOf((await runCensus()).entries).map((entry) => entry.sourceObjectId);

    expect(day.messages.find((message) => message.ts === broadcast)?.thread).toBe(`C-ALERTS:${oldParent}`);
    // ⚠ And the broadcast does **not** become a thread of its own: only a parent does.
    expect(threads).toEqual([`C-ALERTS:${oldParent}`]);
  });

  it("⚠⚠ keeps a message whose thread names a parent nobody can see, rather than dropping it", async () => {
    // *Duplicating a message is recoverable, losing one is not.* A broadcast whose parent is outside
    // the horizon — or a message in some thread shape nobody has seen — is an unrecognised shape at
    // channel level, and it lands in the day like any other message, pointer and all. Filtering on
    // *"can I resolve this thread?"* would silently delete real messages from a person's archive.
    horizonDays = 7;
    const oldParent = tsOf("2026-02-20T10:00:00.000000Z");
    const orphan = tsOf("2026-03-04T20:00:00.000000Z");
    slack.post({ channelId: "C-ALERTS", ts: orphan, user: "U-MARCUS", text: "still on this", threadTs: oldParent, broadcast: true });

    const day = await fetchRaw<SlackDayRaw>("C-ALERTS:2026-03-04", SLACK_DAY_KIND);
    const kept = day.messages.find((message) => message.ts === orphan);

    expect(kept?.text).toBe("still on this");
    expect(kept?.thread).toBe(`C-ALERTS:${oldParent}`);
  });

  it("⚠ does not follow a thread whose parent has fallen outside the horizon", async () => {
    // The horizon working, not data loss: the parent is below the floor, so the walk never sees it,
    // so nothing names the thread — even though replies are still landing in it.
    horizonDays = 7;
    const oldParent = tsOf("2026-02-20T10:00:00.000000Z");
    slack.post({ channelId: "C-ALERTS", ts: oldParent, user: "U-DANA", text: "the february incident" });
    slack.post({ channelId: "C-ALERTS", ts: tsOf("2026-03-04T19:00:00.000000Z"), user: "U-MARCUS", text: "still open", threadTs: oldParent });

    expect(threadsOf((await runCensus()).entries)).toEqual([]);
  });

  it("⚠⚠ sorts days and threads interleaved on one axis, newest first across the whole Connection", async () => {
    // A day's date and a thread's last-reply time are not comparable as strings, so the census sorts
    // on the instant each names. Two collections sorted separately would be two orders, and a fresh
    // Connection would fill every day before it fetched a single conversation.
    seedThread();
    const later = tsOf("2026-03-05T09:00:00.000000Z");
    slack.post({ channelId: "C-SOCIAL", ts: later, user: "U-DANA", text: "the friday thread" });
    slack.post({ channelId: "C-SOCIAL", ts: tsOf("2026-03-05T09:30:00.000000Z"), user: "U-MARCUS", text: "ha", threadTs: later });

    expect(named(messageKinds((await runCensus()).entries ?? []))).toEqual([
      `C-SOCIAL:${later}`,
      "C-ALERTS:2026-03-05",
      "C-SOCIAL:2026-03-05",
      `C-ALERTS:${PARENT}`,
      "C-ALERTS:2026-03-04",
      "C-SOCIAL:2026-03-04",
      "C-ALERTS:2026-02-20",
    ]);
  });

  it("⚠⚠ moves the **day's** version when a parent gains its first reply", async () => {
    // The pointer is a byte of the day file, so it is a term of the day's digest. Without it, the
    // first reply would add a `thread:` line to a day whose version compared equal — silently stale
    // for ever, which is the one direction a census version may not fail in.
    slack.post({ channelId: "C-ALERTS", ts: PARENT, user: "U-DANA", text: "checkout p99 is spiking" });
    const before = versionOf((await runCensus()).entries, "C-ALERTS:2026-03-04");

    slack.post({ channelId: "C-ALERTS", ts: REPLY, user: "U-MARCUS", text: "looking", threadTs: PARENT });
    const after = versionOf((await runCensus()).entries, "C-ALERTS:2026-03-04");

    expect(after).not.toEqual(before);
  });

  it("⚠⚠ moves the thread's version when a reply is **deleted** — the counters are not a high-water mark", async () => {
    // `reply_count` decrements and `latest_reply` rolls **backwards** *(measured)*. The comparison is
    // for inequality; an ordering comparison would miss this entirely and the deleted reply would
    // stay in the vault file for ever.
    seedThread();
    const second = tsOf("2026-03-04T10:00:00.000000Z");
    slack.post({ channelId: "C-ALERTS", ts: second, user: "U-DANA", text: "and again", threadTs: PARENT });
    const before = versionOf((await runCensus()).entries, `C-ALERTS:${PARENT}`);

    slack.deleteMessage("C-ALERTS", second);
    const after = versionOf((await runCensus()).entries, `C-ALERTS:${PARENT}`);

    expect(after).not.toEqual(before);
  });

  it("moves the thread's version when the parent's own text moves, and the day's with it", async () => {
    // The parent is rendered in **two** files. Without the parent's digest in the thread's version,
    // an edit would move the day file and leave the thread file showing the old text for ever.
    seedThread();
    const before = (await runCensus()).entries;

    slack.deleteMessage("C-ALERTS", PARENT);
    slack.post({ channelId: "C-ALERTS", ts: PARENT, user: "U-DANA", text: "checkout p99 is spiking — 4.2s" });
    const after = (await runCensus()).entries;

    expect(versionOf(after, `C-ALERTS:${PARENT}`)).not.toBe(versionOf(before, `C-ALERTS:${PARENT}`));
    expect(versionOf(after, "C-ALERTS:2026-03-04")).not.toBe(versionOf(before, "C-ALERTS:2026-03-04"));
  });
});

// ── The seal ─────────────────────────────────────────────────────────────────────────────────────

describe("quiet thread versions and the read clock", () => {
  it("⚠⚠ keeps quiet content versions stable across clock changes while rediscovering replies", async () => {
    // A clock change is not content; both passes still discover the same complete replies.
    const oldParent = tsOf("2026-02-10T09:00:00.000000Z");
    slack.post({ channelId: "C-ALERTS", ts: oldParent, user: "U-DANA", text: "february" });
    slack.post({ channelId: "C-ALERTS", ts: tsOf("2026-02-10T09:05:00.000000Z"), user: "U-MARCUS", text: "seen", threadTs: oldParent });

    const first = (await runCensus()).entries?.find((entry) => entry.sourceObjectId === `C-ALERTS:${oldParent}`);
    // A later pass, a different quarter-hour, the same workspace.
    extractor = slackExtractor(slack.endpoints, () => NOW + 3_600_000);
    const second = (await runCensus()).entries?.find((entry) => entry.sourceObjectId === `C-ALERTS:${oldParent}`);

    expect(first?.version).toBeDefined();
    expect(second?.version).toBe(first?.version);
  });

  it("⚠⚠ samples the Horizon clock exactly once per pass", async () => {
    // A large workspace's walk is longer than a bucket. A clock read per entry would split one pass
    // across two buckets and give the same thread two versions depending on when the walk reached it.
    let reads = 0;
    extractor = slackExtractor(slack.endpoints, () => {
      reads += 1;
      return NOW;
    });
    slack.post({ channelId: "C-ALERTS", ts: tsOf("2026-03-05T09:00:00.000000Z"), user: "U-DANA", text: "one" });
    slack.post({ channelId: "C-ALERTS", ts: tsOf("2026-03-05T09:01:00.000000Z"), user: "U-MARCUS", text: "two", threadTs: tsOf("2026-03-05T09:00:00.000000Z") });

    await runCensus();
    expect(reads).toBe(1);
  });
});

// ── The signature Slack does not document ────────────────────────────────────────────────────────

describe("a missing thread signature counts as drift [spec §5.2, §10.2]", () => {
  const PARENT = tsOf("2026-02-10T09:00:00.000000Z");

  const seedSealedThread = (): void => {
    slack.post({ channelId: "C-ALERTS", ts: PARENT, user: "U-DANA", text: "february" });
    slack.post({ channelId: "C-ALERTS", ts: tsOf("2026-02-10T09:05:00.000000Z"), user: "U-MARCUS", text: "seen", threadTs: PARENT });
  };

  it("⚠⚠ re-checks a thread whose counters Slack stopped sending, rather than reading absence as calm", async () => {
    // The two fields are **undocumented on the history response** — the design gets a thread's
    // version free from an incidental behaviour. If Slack stopped sending them, reading the absence
    // as *nothing changed* would stop delivering replies silently; read as drift it costs one
    // `conversations.replies` call per thread per pass, which is a **cost spike** an operator sees.
    seedSealedThread();
    slack.withholdThreadSignature("C-ALERTS");

    const first = (await runCensus()).entries?.find((entry) => entry.sourceObjectId === `C-ALERTS:${PARENT}`);
    extractor = slackExtractor(slack.endpoints, () => NOW + 900_000);
    const second = (await runCensus()).entries?.find((entry) => entry.sourceObjectId === `C-ALERTS:${PARENT}`);

    // The thread is still named — the absence is drift, not a disappearance.
    expect(first?.version).toBeDefined();
    // And it is no longer sealed: the version moves every quarter-hour, so every pass re-reads it.
    expect(second?.version).toBe(first?.version);
  });

  it("counts the absence on the read's one log line, and counts nothing on a healthy pass", async () => {
    seedSealedThread();
    const healthy = await captureCensusLog();
    expect(healthy).toContain("0 message(s) carried no thread signature");

    slack.withholdThreadSignature("C-ALERTS");
    expect(await captureCensusLog()).toContain("1 message(s) carried no thread signature");
  });
});

// ── The addressed read of a thread ───────────────────────────────────────────────────────────────

describe("a single-object read of one thread [spec §5.4]", () => {
  const PARENT = tsOf("2026-03-04T09:50:12.918329Z");
  const REPLY = tsOf("2026-03-04T09:50:16.638069Z");

  const seedThread = (): void => {
    slack.post({ channelId: "C-ALERTS", ts: PARENT, user: "U-DANA", text: "checkout p99 is spiking" });
    slack.post({ channelId: "C-ALERTS", ts: REPLY, user: "U-MARCUS", text: "looking at <#C-SOCIAL>", threadTs: PARENT });
  };

  const fetchThread = (sourceObjectId: string, opened = session()) =>
    extractor.fetchObject(opened, context(), { sourceObjectId, kind: SLACK_THREAD_KIND });

  it("is one conversations.replies call, and it carries the parent's ts", async () => {
    seedThread();
    await fetchThread(`C-ALERTS:${PARENT}`);

    const calls = slack.requests.filter((request) => request.startsWith("conversations.replies"));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(`ts=${encodeURIComponent(PARENT)}`);
    expect(calls[0]).toContain("limit=999");
  });

  it("renders the parent and every reply through the same renderer the day uses", async () => {
    seedThread();
    const raw = (await fetchThread(`C-ALERTS:${PARENT}`)).raw as SlackThreadRaw;

    expect(raw.threadTs).toBe(PARENT);
    expect(raw.messages.map((message) => message.ts)).toEqual([PARENT, REPLY]);
    expect(raw.messages[0]?.author).toBe("Dana Whitfield (U-DANA)");
    // The mention chain is the day's, so a channel mention inside a reply reads as a word.
    expect(raw.messages[1]?.text).toBe("looking at #social");
  });

  it("⚠⚠ carries no thread pointer inside the thread's own file", async () => {
    seedThread();
    const raw = (await fetchThread(`C-ALERTS:${PARENT}`)).raw as SlackThreadRaw;

    expect(raw.messages.every((message) => message.thread === undefined)).toBe(true);
  });

  it("builds an Entity whose id, kind, link and content date are the thread's own", async () => {
    seedThread();
    const entity = await fetchThread(`C-ALERTS:${PARENT}`);

    expect(entity.stableId).toBe(`C-ALERTS:${PARENT}`);
    expect(entity.kind).toBe(SLACK_THREAD_KIND);
    expect(entity.title).toBe("checkout p99 is spiking");
    // ⚠ The **parent's** instant, which is the same one `threads/<yyyy>/<mm>` buckets on.
    expect(entity.contentAt?.toISOString()).toBe("2026-03-04T09:50:12.000Z");
    expect(entity.sourceUrl).toBe(
      `https://app.slack.com/client/${TEAM_ID}/C-ALERTS/p${PARENT.replace(".", "")}?thread_ts=${PARENT}&cid=C-ALERTS`,
    );
    expect(entity.body).toBeUndefined();
  });

  it("⚠⚠ reads a one-message answer as a success and never as a failure", async () => {
    // Calling the replies method on a `ts` that is not a thread parent answers `ok: true` with that
    // single message *(measured)*. A caller that read the short answer as *gone* would retire a live
    // conversation's file.
    const raw = (await fetchThread(`C-ALERTS:${tsOf("2026-03-05T08:00:00.000000Z")}`)).raw as SlackThreadRaw;

    expect(raw.messages.map((message) => message.text)).toEqual(["morning"]);
  });

  it("⚠⚠ keeps the thread an object while its parent is a tombstone, and loses it with the last reply", async () => {
    // A parent deleted while its replies survive is returned with the tombstone subtype, keeping its
    // count and its last-reply time; delete the last surviving reply and it vanishes, after which
    // the thread answers `thread_not_found`. **An object can appear and disappear again.**
    seedThread();
    slack.deleteMessage("C-ALERTS", PARENT);

    const tombstoned = (await fetchThread(`C-ALERTS:${PARENT}`)).raw as SlackThreadRaw;
    expect(tombstoned.messages[0]?.text).toBe("This message was deleted.");
    expect(tombstoned.messages).toHaveLength(2);
    // And the census still names it, because history still returns the parent's row.
    expect(named((await runCensus()).entries ?? [])).toContain(`C-ALERTS:${PARENT}`);

    slack.deleteMessage("C-ALERTS", REPLY);
    const gone = await fetchThread(`C-ALERTS:${PARENT}`).catch((error: unknown) => error);
    expect(classifySlackError(gone)).toMatchObject({ kind: "itemGone" });
    expect(named((await runCensus()).entries ?? [])).not.toContain(`C-ALERTS:${PARENT}`);
  });

  it("⚠ would call a thread that came back with nothing gone, rather than write a short file", () => {
    // Asserted at the classifier rather than through the fake, and the reason is the point: **no
    // measurement produced this shape** — Slack answers `thread_not_found` for a thread that has
    // gone. The arm is the belt to that brace, so that an `ok: true` carrying no messages could
    // never become an empty file under a version that says it is current.
    expect(classifySlackError(new SlackThreadEmpty("C-ALERTS:1772617412.918329"))).toEqual({
      kind: "itemGone",
      reason: "the Slack thread C-ALERTS:1772617412.918329 holds no message, so it is not an object",
    });
  });

  it("⚠⚠ refuses to write a short file when the replies pager will not end", async () => {
    seedThread();
    slack.repeatTheCursor("C-ALERTS");

    const failure = await fetchThread(`C-ALERTS:${PARENT}`).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ObjectReadFailure);
    expect(String((failure as ObjectReadFailure).failure)).toMatch(/handed back the cursor it was sent|timestamps were malformed or repeated/);
  });

});


describe("cold Slack uploaded files", () => {
  it("restores a hosted PDF through the signed bounded transport on a fresh session", async () => {
    slack.addFile({ id: "F-PDF", name: "report.pdf", mimetype: "application/pdf", mode: "hosted", is_external: false }, Buffer.from("%PDF-fake"));
    const entity = await coldFile("F-PDF", undefined, {
      async convert(input) {
        expect(Buffer.from(input.bytes).toString()).toBe("%PDF-fake");
        return { kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "converted report" }] };
      },
    });
    expect(entity.stableId).toBe("file:Ri1QREY");
    expect(slack.downloads).toEqual([{ path: "/F-PDF", authorization: "Bearer xoxp-a-user-token" }]);
  });
});


async function coldFile(fileId: string, key?: string, converter: Converter = { async convert() {
  return { kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "converted report" }] };
} }, overrides: Partial<ExtractorContext<SlackConfig>> = {}) {
  const opened = new RuntimeSourceSession({ sourceType: SLACK_SOURCE_TYPE, connectionId: CONNECTION_ID,
    cursor: undefined, mode: "full", signal: new AbortController().signal,
    http: new FetchHttpTransport({ allowedHosts: [slack.host, slack.downloadHost],
      authorize: tokenAuthorizer(slackSource.authKind, "xoxp-a-user-token") }) });
  return slackExtractor(slack.endpoints, () => NOW, converter).fetchObject(opened, context(overrides), {
    sourceObjectId: slackFileAddress(fileId, key), kind: key === undefined ? "uploaded_file" : "spreadsheet_tab",
  });
}

const hostedPdf = { id: "F-PDF", name: "report.pdf", mimetype: "application/pdf", mode: "hosted", is_external: false } as const;

describe("Slack original-byte download guard", () => {
  it.each(["#", "#secret", "@", ":@"])("rejects even empty userinfo or fragments %s before GET", async (part) => {
    const origin = slack.endpoints.slackFileDownloadOrigin!;
    const url = part.includes("@") ? origin.replace("://", `://${part}`) + "/F-PDF" : origin + "/F-PDF" + part;
    slack.addFile({ ...hostedPdf, url_private_download: url }, Buffer.from("private"));
    const entity = await coldFile(hostedPdf.id);
    expect((entity.raw as { content: unknown }).content).toMatchObject({ code: "refused_by_source" });
    expect(slack.downloads).toEqual([]);
  });
});


describe("Slack bounded file conversion", () => {
  it.each([{}, { size: 0 }, { size: 32 * 1024 * 1024 }])("downloads actual bytes with admitted or unknown metadata size %j", async (metadata) => {
    const bytes = Buffer.alloc(32 * 1024 * 1024, 65);
    slack.addFile({ ...hostedPdf, ...metadata }, bytes);
    let converted = 0;
    const entity = await coldFile(hostedPdf.id, undefined, { async convert(input) {
      converted++;
      expect(input.bytes.byteLength).toBe(bytes.length);
      expect(input.mime).toBe("application/pdf");
      return { kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "inclusive cap" }] };
    } });
    expect((entity.raw as { content: unknown }).content).toBe("inclusive cap");
    expect(converted).toBe(1);
    expect(slack.downloads).toHaveLength(1);
  });
  it("rejects an oversized streamed body even when metadata says zero", async () => {
    slack.addFile({ ...hostedPdf, size: 0 }, Buffer.alloc(32 * 1024 * 1024 + 1));
    const entity = await coldFile(hostedPdf.id, undefined, { async convert() { throw new Error("oversized bytes reached Converter"); } });
    expect((entity.raw as { content: unknown }).content).toMatchObject({ code: "too_large" });
    expect(slack.downloads).toHaveLength(1);
  });
  it.each([{ size: 32 * 1024 * 1024 + 1 }, { size: -1 }, { size: 1.5 }, { size: "8" },
    { is_external: true }, { mode: "snippet" }, { editable: true }, { filetype: "canvas" },
    { mimetype: "image/png" }, { mimetype: 7 }, { mimetype: {} }, { mode: "file_access" }, { file_access: "check_file_info" },
    { is_hidden_by_limit: 1 }, { is_deleted: true }, { restriction_type: 1 },
    { url_private_download: 0 }, { filetype: 42 }])("never downloads a refused or unresolved cold file %j", async (metadata) => {
    slack.addFile({ ...hostedPdf, ...metadata } as SlackFile & { id: string }, Buffer.from("private"));
    const entity = await coldFile(hostedPdf.id);
    expect((entity.raw as { content: unknown }).content).toHaveProperty("code");
    expect(slack.downloads).toEqual([]);
  });
  it.each([301, 302, 307, 401, 403, 404])("keeps HTTP %i positional and never follows its Location", async (status) => {
    slack.addFile(hostedPdf, Buffer.from("private"), status, { location: "http://foreign.invalid/private?token=secret" });
    const entity = await coldFile(hostedPdf.id);
    const output = new Exporter().export(entity, normalizeSlackEntity)[0]!;
    expect(output.object).toMatchObject({ unretrievable: { code: "refused_by_source" } });
    expect(JSON.stringify(output)).not.toMatch(/foreign|private|token=secret|Bearer/);
    expect(slack.downloads).toHaveLength(1);
  });
  it.each([429, 500, 503])("passes original HTTP %i to the runtime classifier without making an explained row", async (status) => {
    slack.addFile(hostedPdf, Buffer.from("private"), status, { "retry-after": "2" });
    const failure = await coldFile(hostedPdf.id).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ObjectReadFailure);
    expect(classifySlackError(failure, slack.endpoints.slackFileDownloadOrigin)).toMatchObject({ kind: status === 429 ? "throttled" : "retry" });
    expect(JSON.stringify(classifySlackError(failure, slack.endpoints.slackFileDownloadOrigin))).not.toContain(slack.endpoints.slackFileDownloadOrigin);
  });
  it.each(["input_too_large", "output_too_large"] as const)("keeps the existing closed verdict for Converter %s", async (reason) => {
    slack.addFile(hostedPdf, Buffer.from("pdf"));
    const entity = await coldFile(hostedPdf.id, undefined, { async convert() { return { kind: "refused", reason }; } });
    const output = new Exporter().export(entity, normalizeSlackEntity)[0]!;
    expect(output.object.unretrievable).toEqual({ code: "refused_by_source", detail: `converter: ${reason}` });
  });

  it("keeps Converter unavailability retryable", async () => {
    slack.addFile(hostedPdf, Buffer.from("private"));
    const failure = await coldFile(hostedPdf.id, undefined, { async convert() { throw new ConverterUnavailable("deadline"); } }).catch((error: unknown) => error);
    expect(classifySlackError(failure, slack.endpoints.slackFileDownloadOrigin)).toMatchObject({ kind: "retry" });
  });
  it("treats files:read loss as a read-wide failure", async () => {
    slack.denyScope("files.info", "files:read");
    const failure = await coldFile(hostedPdf.id).catch((error: unknown) => error);
    expect(classifySlackError(failure, slack.endpoints.slackFileDownloadOrigin)).toMatchObject({ kind: "fatal", reason: "Slack file access requires files:read" });
    expect(slack.downloads).toEqual([]);
  });
});

const workbook = { ...hostedPdf, id: "F-BOOK", name: "finance.xlsx", mimetype: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" };

describe("Slack cold exact sheet restoration", () => {
  it.each(["", "\ufeff\u0000\n\"日本語", "a".repeat(1024)])("restores only the exact requested key %j with real Converter title", async (key) => {
    slack.addFile(workbook, Buffer.from("book"));
    const entity = await coldFile(workbook.id, key, { async convert() {
      return { kind: "converted", artifacts: [
        { key: "other", title: "other", ext: "csv", text: "not requested" },
        { key, title: "Revenue", ext: "csv", text: "a,b\n1,2" },
      ] };
    } });
    const output = new Exporter().export(entity, normalizeSlackEntity);
    expect(output).toHaveLength(1);
    expect(output[0]!.object).toMatchObject({ sourceObjectId: slackFileAddress(workbook.id, key), kind: "spreadsheet_tab" });
    expect(output[0]!.object.path).toContain("/attachments/finance.xlsx__file_Ri1CT09L/Revenue__");
    expect(Buffer.from(output[0]!.content!).toString()).toBe("a,b\n1,2");
    expect(slack.requests.filter((request) => request.startsWith("files.info"))).toHaveLength(1);
    expect(slack.requests.some((request) => request.startsWith("conversations."))).toBe(false);
  });
  it.each([undefined, "kept"])("repairs saved child %s at its old path after provider renames", async (key) => {
    const original = key === undefined ? hostedPdf : workbook;
    const converter: Converter = { async convert() { return { kind: "converted", artifacts: [{ key: key ?? "", title: key === undefined ? "" : "Old title", ext: key === undefined ? "md" : "csv", text: "old bytes" }] }; } };
    slack.addFile(original, Buffer.from("content"));
    const old = new Exporter().export(await coldFile(original.id, key, converter), normalizeSlackEntity)[0]!;
    slack.addFile({ ...original, name: "Renamed" + (key === undefined ? ".pdf" : ".xlsx") }, Buffer.from("content"));
    const stored = { sourceObjectId: old.object.sourceObjectId, kind: old.object.kind, path: old.object.path, contentHash: old.object.contentHash!, sourceVersion: "old-version", unretrievableCode: null, parents: [], children: [] };
    const repaired = new Exporter().export(await coldFile(original.id, key, { async convert() { return { kind: "converted", artifacts: [{ key: key ?? "", title: key === undefined ? "" : "New title", ext: key === undefined ? "md" : "csv", text: "new bytes" }] }; } }, { storedFiles: async () => [stored] }), normalizeSlackEntity)[0]!;
    expect(repaired.object.path).toBe(old.object.path);
    expect(repaired.object.sourceObjectId).toBe(old.object.sourceObjectId);
    expect(Buffer.from(repaired.content!).toString()).toBe("new bytes");
  });

  it.each(["missing", "refused", "denied"])("preserves the stored CSV placement on %s rather than fabricating a sheet", async (failure) => {
    slack.addFile({ ...workbook, name: "renamed.xlsx" }, Buffer.from("book"), failure === "denied" ? 403 : 200);
    const key = "kept";
    const storedPath = `slack/Old Name__${TEAM_ID}/attachments/finance.xlsx__file_Ri1CT09L/Old Title__file_Ri1CT09L.a2VwdA.csv`;
    const entity = await coldFile(workbook.id, key, { async convert() {
      return failure === "refused" ? { kind: "refused", reason: "encrypted" } :
        { kind: "converted", artifacts: [{ key: "new", title: "New", ext: "csv", text: "new bytes" }] };
    } }, { storedFiles: async () => [{ sourceObjectId: slackFileAddress(workbook.id, key), kind: "spreadsheet_tab", path: storedPath,
      contentHash: "previous-hash", sourceVersion: "previous-version", unretrievableCode: null, parents: [], children: [] }] });
    const output = new Exporter().export(entity, normalizeSlackEntity);
    expect(output).toHaveLength(1);
    expect(output[0]!.object).toMatchObject({ path: storedPath, kind: "spreadsheet_tab", sourceObjectId: slackFileAddress(workbook.id, key) });
    expect(output[0]!.content).toBeUndefined();
  });
});


describe("Slack unrecognized download status", () => {
  it("keeps unknown status fatal while withholding the private request URL", async () => {
    slack.addFile(hostedPdf, Buffer.from("private bytes"), 418);
    const failure = await coldFile(hostedPdf.id).catch((error: unknown) => error);
    const outcome = classifySlackError(failure, slack.endpoints.slackFileDownloadOrigin);
    expect(outcome).toEqual({ kind: "fatal", reason: "Slack file download answered 418" });
    expect(slack.downloads).toHaveLength(1);
  });
});


describe("Slack conversion cancellation boundary", () => {
  it("does not call Converter when the session is aborted just after GET completes", async () => {
    const file = slack.addFile(hostedPdf, Buffer.from("private bytes"));
    const controller = new AbortController();
    const transport = new FetchHttpTransport({ allowedHosts: [slack.downloadHost],
      authorize: tokenAuthorizer(slackSource.authKind, "xoxp-a-user-token") });
    const opened = new RuntimeSourceSession({ sourceType: SLACK_SOURCE_TYPE, connectionId: CONNECTION_ID,
      cursor: undefined, mode: "full", signal: controller.signal, http: { async send(request) {
        const response = await transport.send(request);
        controller.abort();
        return response;
      } } });
    let conversions = 0;
    await expect(convertSlackFile(opened, { async convert() {
      conversions++;
      return { kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "should not convert" }] };
    } }, requireSlackFile(admitSlackFile(file, slack.endpoints)))).rejects.toThrow();
    expect(conversions).toBe(0);
  });
});


describe("Slack metadata resolution contract", () => {
  it("keeps a file without a name or supported MIME pending rather than declaring its type unsupported", () => {
    expect(admitSlackFile({ id: "F-UNKNOWN", mode: "hosted", is_external: false,
      url_private_download: "https://files.slack.com/original" }, SLACK_ENDPOINTS)).toMatchObject({ kind: "pending" });
  });
  it("resolves a redacted observation once, while complete metadata avoids the info call", async () => {
    const complete = slack.addFile(hostedPdf, Buffer.from("private"));
    const opened = new RuntimeSourceSession({ sourceType: SLACK_SOURCE_TYPE, connectionId: CONNECTION_ID,
      cursor: undefined, mode: "full", signal: new AbortController().signal,
      http: new FetchHttpTransport({ allowedHosts: [slack.host, slack.downloadHost],
        authorize: tokenAuthorizer(slackSource.authKind, "xoxp-a-user-token") }) });
    const api = new SlackApi(opened, slack.endpoints);
    expect(await resolveSlackFile(api, complete, slack.endpoints)).toMatchObject({ kind: "admitted" });
    expect(slack.requests).toEqual([]);
    expect(await resolveSlackFile(api, { id: hostedPdf.id, mode: "file_access", file_access: "check_file_info" }, slack.endpoints)).toMatchObject({ kind: "admitted" });
    expect(slack.requests.filter((request) => request.startsWith("files.info"))).toHaveLength(1);
    expect(slack.downloads).toEqual([]);
  });
});

describe("Slack production original origin admission", () => {
  it("refuses every origin other than the canonical files.slack.com", () => {
    for (const url of ["http://files.slack.com/original", "https://files.slack.com.evil.invalid/original", "https://sub.files.slack.com/original",
      "https://files.slack.com./original", "https://files.slack.com:444/original", "https://127.0.0.1/original",
      "https://slack.com/original", "https://user@files.slack.com/original", "https://files.slack.com/original#fragment",
      "https:/@files.slack.com/file", "https:////@files.slack.com/file", "https:\\@files.slack.com/file"]) {
      expect(admitSlackFile({ ...hostedPdf, url_private_download: url }, SLACK_ENDPOINTS), `refuses ${url}`).toMatchObject({ kind: "refused" });
    }
  });
  it("admits the direct canonical origin", () => {
    for (const url of ["https://files.slack.com/original?private=secret", "https://files.slack.com:443/original"]) {
      expect(admitSlackFile({ ...hostedPdf, url_private_download: url }, { slackApiBaseUrl: SLACK_ENDPOINTS.slackApiBaseUrl }), `admits ${url}`).toMatchObject({ kind: "admitted" });
    }
  });
  it("falls back only when the preferred original is empty and never takes a preview", () => {
    expect(admitSlackFile({ ...hostedPdf, url_private_download: "", url_private: "https://files.slack.com/original" }, SLACK_ENDPOINTS)).toMatchObject({ kind: "admitted" });
    expect(admitSlackFile({ ...hostedPdf, url_private_download: "https://foreign.invalid/original", url_private: "https://files.slack.com/original" }, SLACK_ENDPOINTS)).toMatchObject({ kind: "refused" });
    expect(admitSlackFile({ ...hostedPdf, thumb_1024: "https://files.slack.com/preview" } as SlackFile, SLACK_ENDPOINTS)).toMatchObject({ kind: "pending" });
  });
  it("uses only accepted Converter hints", () => {
    for (const hint of [{ name: null, mimetype: "application/pdf" }, { name: "report.pdf", mimetype: "application/octet-stream" }, { name: "report.pdf", mimetype: undefined }]) {
      expect(admitSlackFile({ ...hostedPdf, ...hint, url_private: "https://files.slack.com/original" }, SLACK_ENDPOINTS), JSON.stringify(hint)).toMatchObject({ kind: "admitted" });
    }
  });
});


describe("Slack raw original authority", () => {
  it.each(["single slash", "extra slashes", "backslashes"])("rejects parser-repaired empty-userinfo with %s before GET", async (spelling) => {
    const origin = slack.endpoints.slackFileDownloadOrigin!;
    const original = spelling === "single slash" ? origin.replace("://", ":/@") :
      spelling === "extra slashes" ? origin.replace("://", ":////@") : origin.replace("://", ":\\\\@");
    slack.addFile({ ...hostedPdf, url_private_download: original + "/F-PDF" }, Buffer.from("private bytes"));
    const entity = await coldFile(hostedPdf.id);
    expect((entity.raw as { content: unknown }).content).toMatchObject({ code: "refused_by_source" });
    expect(slack.downloads).toEqual([]);
  });
});

// Existing public Source/HTTP and Converter/Exporter seams, approved for attachment build.
describe("ordinary Slack parent discovery", () => {
  it("drains quiet replies in every census and exports reply-only hosted files with actual leaves", async () => {
    const parentTs = tsOf("2026-02-20T10:00:00.000000Z");
    const replyTs = tsOf("2026-02-20T11:00:00.000000Z");
    const file = slack.addFile(hostedPdf, Buffer.from("pdf bytes"));
    slack.post({ channelId: "C-ALERTS", ts: replyTs, user: "U-DANA", text: "reply only", threadTs: parentTs, files: [file, file] });
    extractor = slackExtractor(slack.endpoints, () => NOW, { async convert() {
      return { kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "converted reply file" }] };
    } });
    const opened = new RuntimeSourceSession({ sourceType: SLACK_SOURCE_TYPE, connectionId: CONNECTION_ID,
      cursor: undefined, mode: "full", signal: new AbortController().signal,
      http: new FetchHttpTransport({ allowedHosts: [slack.host, slack.downloadHost], authorize: tokenAuthorizer(slackSource.authKind, "xoxp-a-user-token") }) });
    const entries = [];
    for await (const entry of (await extractor.census(opened, context()))!) entries.push(entry);
    expect(slack.requests.some((request) => request.startsWith("conversations.replies"))).toBe(true);
    expect(slack.downloads).toEqual([]);
    const parent = entries.find((entry) => entry.kind === SLACK_THREAD_KIND)!;
    const events = [];
    for await (const event of extractor.fetchParent!(opened, context(), parent)) events.push(event);
    const children = events.filter((event) => event.kind === "entity" && event.entity.kind === "uploaded_file");
    expect(children).toHaveLength(1);
    const child = children[0]!;
    if (child.kind !== "entity") throw new Error("expected child entity");
    const output = new Exporter().export(child.entity, normalizeSlackEntity)[0]!;
    const finalParent = events.filter((event) => event.kind === "entity" && event.entity.kind === SLACK_THREAD_KIND).at(-1)!;
    if (finalParent.kind !== "entity") throw new Error("expected parent entity");
    expect(Buffer.from(new Exporter().export(finalParent.entity, normalizeSlackEntity)[0]!.content!).toString()).toContain(output.object.path.split("/").at(-1));
    expect(events.filter((event) => event.kind === "membership")).toHaveLength(1);
    expect(events.at(-1)).toEqual({ kind: "complete", parent, settlement: { version: parent.version } });
  });
});

async function attachmentParentPass(converter: Converter | undefined, overrides: Partial<ExtractorContext<SlackConfig>> = {}, beforeBody?: () => void) {
  const plugin = slackExtractor(slack.endpoints, () => NOW, converter);
  const opened = new RuntimeSourceSession({ sourceType: SLACK_SOURCE_TYPE, connectionId: CONNECTION_ID,
    cursor: undefined, mode: "full", signal: new AbortController().signal,
    http: new FetchHttpTransport({ allowedHosts: [slack.host, slack.downloadHost], authorize: tokenAuthorizer(slackSource.authKind, "xoxp-a-user-token") }) });
  const ctx = context(overrides);
  const entries: CensusEntry[] = [];
  for await (const entry of (await plugin.census(opened, ctx))!) entries.push(entry);
  const parent = entries.find((entry) => entry.kind === SLACK_THREAD_KIND)!;
  beforeBody?.();
  const events = [];
  for await (const event of plugin.fetchParent!(opened, ctx, parent)) events.push(event);
  return { plugin, opened, ctx, entries, parent, events };
}
const attachmentRoot = tsOf("2026-02-20T10:00:00.000000Z");
const attachmentReply = tsOf("2026-02-20T11:00:00.000000Z");
const documentConverter: Converter = { async convert() { return { kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "document content" }] }; } };
function shareAttachment(file: SlackFile) {
  slack.post({ channelId: "C-ALERTS", ts: attachmentReply, user: "U-DANA", text: "reply", threadTs: attachmentRoot, files: [file] });
}

describe("ordinary Slack parent canonical proof", () => {
  it.each(commonFileContract)("common file contract: Slack $name", async (example) => {
    const file = slack.addFile({ id: "F-CONTRACT", name: example.name, mimetype: example.mime, mode: "hosted", is_external: false, size: example.bytes.byteLength }, example.bytes, 200,
      example.responseMime ? { "content-type": example.responseMime } : {});
    shareAttachment(file);
    const converter: Converter = { convert: async (input) => {
      expect(Buffer.from(input.bytes)).toEqual(Buffer.from(example.bytes));
      if (!example.converted) throw new Error("text/refused input reached Converter");
      return { kind: "converted", artifacts: example.converted };
    } };
    const first = await attachmentParentPass(converter);
    const child = first.events.find((event) => event.kind === "entity" && ["uploaded_file", "spreadsheet_tab"].includes(event.entity.kind));
    if (child?.kind !== "entity") throw new Error("expected contract child");
    const output = new Exporter().export(child.entity, normalizeSlackEntity)[0]!;
    if (example.text === undefined) expect(output.content).toBeUndefined();
    else {
      expect(Buffer.from(output.content!).toString()).toBe(example.text);
      const key = example.converted?.[0]?.ext === "csv" ? "7" : undefined;
      const prepared = new Exporter().export(await coldFile(file.id!, key, converter), normalizeSlackEntity)[0]!;
      expect(prepared.object.path).toBe(output.object.path);
      expect(Buffer.from(prepared.content!).toString()).toBe(example.text);
    }
  });

  it.each([
    { name: "config.yaml", mime: "application/octet-stream", mode: "hosted", responseMime: "application/yaml; charset=windows-1252", bytes: Buffer.from([99, 97, 102, 0xe9]), expected: "café" },
    { name: "code.py", mime: " Text/Plain; charset=UTF-16LE ", mode: "snippet", responseMime: "application/octet-stream", bytes: Buffer.from("print(42)", "utf16le"), expected: "print(42)" },
  ])("processes common text $name ($mode) through ordinary and cold reads", async ({ name, mime, mode, responseMime, bytes, expected }) => {
    const file = slack.addFile({ id: "F-COMMON", name, mimetype: mime, mode, editable: mode === "snippet", filetype: "text", is_external: false, size: bytes.length }, bytes, 200, { "content-type": responseMime });
    shareAttachment(file);
    const noConverter: Converter = { async convert() { throw new Error("common text reached Converter"); } };
    const first = await attachmentParentPass(noConverter);
    const child = first.events.find((event) => event.kind === "entity" && event.entity.kind === "uploaded_file");
    if (child?.kind !== "entity") throw new Error("expected common text child");
    const output = new Exporter().export(child.entity, normalizeSlackEntity)[0]!;
    expect(Buffer.from(output.content!).toString()).toBe(expected);
    expect(output.object.path).toContain(`/attachments/${name.split(".")[0]}__`);
    expect(output.object.path.endsWith(".txt")).toBe(true);
    const prepared = new Exporter().export(await coldFile(file.id!, undefined, noConverter), normalizeSlackEntity)[0]!;
    expect(prepared.object.path).toBe(output.object.path);
    expect(Buffer.from(prepared.content!).toString()).toBe(expected);
  });

  it.each([
    ["data.json", "application/json", "hosted", undefined, "refused", false],
    ["data.json", "text/plain", "hosted", undefined, "refused", false],
    ["data.json", "text/plain", "snippet", undefined, "refused", false],
    ["page.html", "application/octet-stream", "hosted", undefined, "excluded", false],
    ["page.xhtml", "application/xml", "hosted", undefined, "excluded", false],
    ["page.html", "text/html", "hosted", undefined, "excluded", false],
    ["page.HTM", "application/json", "hosted", undefined, "excluded", false],
    ["page.HTML", "invalid MIME", "hosted", undefined, "excluded", false],
    ["document.pdf", "Application/XHTML+XML; charset=utf-8", "hosted", undefined, "excluded", false],
    ["document.json", " Application/PDF ", "hosted", undefined, "converted", true],
    ["document.json", "application/pdf; charset=utf-8", "hosted", undefined, "refused", false],
    ["document.html", "application/pdf", "snippet", undefined, "excluded", false],
    ["document.pdf", "application/pdf", "hosted", "text/html", "refused", true],
    ["notes.txt", "text/plain; charset=utf-16le", "snippet", "application/json", "raw", true],
    ["notes.md", "text/plain", "hosted", "text/html; charset=utf-16le", "refused", true],
    ["notes.csv", "application/csv", "snippet", "application/json", "raw", true],
    ["script.py", "text/plain", "snippet", "text/html", "refused", true],
    ["notes.txt", "text/json", "hosted", undefined, "refused", false],
  ])("keeps Slack JSON semantics and excludes original/response HTML for %s %s %s %s", async (name, mimetype, mode, responseMime, result, downloaded) => {
    const bytes = Buffer.from([0xff, 0xfe, 65, 0]);
    const file = slack.addFile({ id: "F-COMPAT", name, mimetype, mode, editable: mode === "snippet", is_external: false }, bytes, 200, responseMime ? { "content-type": responseMime } : {});
    shareAttachment(file);
    const first = await attachmentParentPass(documentConverter);
    const child = first.events.find((event) => event.kind === "entity" && event.entity.kind === "uploaded_file");
    if (result === "excluded") {
      expect(child).toBeUndefined(); expect(first.events.some((event) => event.kind === "membership")).toBe(false);
      expect(first.events.at(-1)).toMatchObject({ kind: "complete", settlement: { version: first.parent.version } });
      const parent = first.events.find((event) => event.kind === "entity")!;
      if (parent.kind !== "entity") throw new Error("expected parent entity");
      const text = Buffer.from(new Exporter().export(parent.entity, normalizeSlackEntity)[0]!.content!).toString();
      expect(text).toContain("format excluded"); expect(text).not.toContain("waiting for ordinary discovery");
      expect(slack.downloads).toHaveLength(0);
      expect(new Exporter().export(await coldFile(file.id!, undefined, documentConverter), normalizeSlackEntity)[0]!.content).toBeUndefined();
      return;
    }
    if (child?.kind !== "entity") throw new Error("expected compatibility child");
    const output = new Exporter().export(child.entity, normalizeSlackEntity)[0]!;
    if (result === "refused") expect(output.content).toBeUndefined();
    else expect(Buffer.from(output.content!)).toEqual(result === "raw" ? bytes : Buffer.from("document content"));
    expect(slack.downloads.length).toBe(downloaded ? 1 : 0);
    const cold = new Exporter().export(await coldFile(file.id!, undefined, documentConverter), normalizeSlackEntity)[0]!;
    expect(cold.content === undefined ? undefined : Buffer.from(cold.content)).toEqual(output.content === undefined ? undefined : Buffer.from(output.content));
  });

  it.each([
    ["text/plain; charset=windows-1252", "processed"],
    ["image/png", "refused"],
  ])("uses response MIME %s before needing a Converter", async (responseMime, outcome) => {
    const file = slack.addFile({ ...hostedPdf, mimetype: "application/octet-stream" }, Buffer.from([99, 97, 102, 0xe9]), 200, { "content-type": responseMime });
    shareAttachment(file);
    const ordinary = await attachmentParentPass(undefined);
    const child = ordinary.events.find((event) => event.kind === "entity" && event.entity.kind === "uploaded_file");
    if (child?.kind !== "entity") throw new Error("expected response-selected child");
    const ordinaryOutput = new Exporter().export(child.entity, normalizeSlackEntity)[0]!;
    if (outcome === "processed") expect(Buffer.from(ordinaryOutput.content!).toString()).toBe("café");
    else expect(ordinaryOutput.object.unretrievable?.detail).toContain("unsupported concrete MIME");
    const source = slackExtractor(slack.endpoints, () => NOW);
    const opened = new RuntimeSourceSession({ sourceType: SLACK_SOURCE_TYPE, connectionId: CONNECTION_ID,
      cursor: undefined, mode: "full", signal: new AbortController().signal,
      http: new FetchHttpTransport({ allowedHosts: [slack.host, slack.downloadHost], authorize: tokenAuthorizer(slackSource.authKind, "xoxp-a-user-token") }) });
    const ctx = context();
    const cold = await source.fetchObject(opened, ctx, { sourceObjectId: slackFileAddress(file.id!), kind: "uploaded_file" });
    const output = new Exporter().export(cold, normalizeSlackEntity)[0]!;
    if (outcome === "processed") {
      expect(Buffer.from(output.content!).toString()).toBe("café");
      expect(output.object.path).toContain("report.pdf__file_Ri1QREY.md");
    } else expect(output.object.unretrievable?.detail).toContain("unsupported concrete MIME");
  });

  it.each([
    ["text/plain", "application/octet-stream", Buffer.from([0xff]), "malformed text"],
    ["text/plain; charset=utf-8", "application/octet-stream", Buffer.from([0xff, 0xfe, 65, 0]), "conflicting charset/BOM"],
    ["text/plain; charset=unknown", "application/octet-stream", Buffer.from("hi"), "unsupported charset"],
    ["text/plain", "text/csv", Buffer.from("hi"), "disagrees"],
    ["text/plain", "application/pdf", Buffer.from("%PDF-fixture"), "output kind changed"],
  ])("explains text refusal for metadata %s and response %s", async (mimetype, responseMime, bytes, detail) => {
    const file = slack.addFile({ id: "F-BAD-TEXT", name: "notes.txt", mimetype, mode: "snippet", editable: true, is_external: false }, bytes, 200, { "content-type": responseMime });
    shareAttachment(file);
    const noConverter: Converter = { async convert() { throw new Error("text snippet reached binary conversion"); } };
    const first = await attachmentParentPass(noConverter);
    const child = first.events.find((event) => event.kind === "entity" && event.entity.kind === "uploaded_file");
    if (child?.kind !== "entity") throw new Error("expected refused text child");
    const output = new Exporter().export(child.entity, normalizeSlackEntity)[0]!;
    expect(output.object.unretrievable?.detail).toContain(detail);
    const cold = new Exporter().export(await coldFile(file.id!, undefined, noConverter), normalizeSlackEntity)[0]!;
    expect(cold.object.unretrievable?.detail).toContain(detail);
  });

  it.each([
    { extension: "txt", mode: "snippet", mime: "text/plain", bytes: Buffer.from("\ufeff# Привет\r\n\r\n- пункт\r\n") },
    { extension: "md", mode: "snippet", mime: "text/plain", bytes: Buffer.from("\ufeff# Привет\r\n\r\n- пункт\r\n") },
    { extension: "csv", mode: "hosted", mime: "text/csv; charset=utf-8", bytes: Buffer.from('\ufeffname;note\r\nПривет;"quoted\r\nline"\r\n') },
    { extension: "csv", mode: "snippet", mime: "application/csv", bytes: Buffer.from([0xff, 0xfe, 0x61, 0, 0x2c, 0, 0x62, 0, 0x0d, 0, 0x0a, 0]), expected: Buffer.from("\ufeffa,b\r\n") },
    { extension: "csv", mode: "hosted", mime: "text/plain", bytes: Buffer.alloc(0) },
  ])("downloads .$extension ($mode, $mime) using declared encoding, reuses metadata versions and restores cold bytes", async ({ extension, mode, mime, bytes, expected }) => {
    const file = slack.addFile({ id: "F-TEXT", name: `note.${extension}`, mimetype: mime,
      mode, editable: mode === "snippet", filetype: "text", is_external: false, size: bytes.length }, bytes);
    shareAttachment(file);
    const noConverter: Converter = { async convert() { throw new Error("Text attachments must not use Converter"); } };
    const first = await attachmentParentPass(noConverter);
    const child = first.events.find((event) => event.kind === "entity" && event.entity.kind === "uploaded_file");
    if (child?.kind !== "entity") throw new Error("expected text attachment");
    const output = new Exporter().export(child.entity, normalizeSlackEntity)[0]!;
    expect(output.object.kind).toBe("uploaded_file");
    expect(output.object.sourceObjectId).toBe(slackFileAddress(file.id!));
    expect(output.object.path).toContain("/attachments/note__");
    expect(output.object.path.endsWith(`.${extension}`)).toBe(true);
    expect(Buffer.from(output.content!)).toEqual(expected ?? bytes);
    const renderedParent = first.events.filter((event) => event.kind === "entity" && event.entity.kind === SLACK_THREAD_KIND).at(-1)!;
    if (renderedParent.kind !== "entity") throw new Error("expected parent entity");
    expect(Buffer.from(new Exporter().export(renderedParent.entity, normalizeSlackEntity)[0]!.content!).toString())
      .toContain(output.object.path.split("/").at(-1));
    expect(slack.downloads).toHaveLength(1);

    const fact = { sourceObjectId: output.object.sourceObjectId, kind: output.object.kind, path: output.object.path,
      contentHash: output.object.contentHash!, sourceVersion: child.version, unretrievableCode: null, parents: [], children: [] };
    const parentOutput = new Exporter().export(renderedParent.entity, normalizeSlackEntity)[0]!;
    const parentFact = { sourceObjectId: first.parent.sourceObjectId, kind: first.parent.kind, path: parentOutput.object.path,
      contentHash: parentOutput.object.contentHash!, sourceVersion: first.parent.version!, unretrievableCode: null, parents: [], children: [fact] };
    const coldParent = await first.plugin.fetchObject(session(), context({ storedFiles: async () => [parentFact] }), first.parent);
    expect(Buffer.from(new Exporter().export(coldParent, normalizeSlackEntity)[0]!.content!)).toEqual(Buffer.from(parentOutput.content!));
    expect(slack.downloads).toHaveLength(1);

    const reused = await attachmentParentPass(noConverter, { storedFiles: async (refs) =>
      refs.some((ref) => ref.sourceObjectId === fact.sourceObjectId && ref.kind === fact.kind) ? [fact] : [] });
    expect(reused.parent.version).toBe(first.parent.version);
    expect(reused.events.some((event) => event.kind === "entity" && event.entity.kind === "uploaded_file")).toBe(false);
    expect(reused.events.some((event) => event.kind === "membership")).toBe(true);
    expect(slack.downloads).toHaveLength(1);

    const cold = new Exporter().export(await coldFile(file.id!, undefined, noConverter), normalizeSlackEntity)[0]!;
    expect(cold.object.path).toBe(output.object.path);
    expect(Buffer.from(cold.content!)).toEqual(expected ?? bytes);
    expect(slack.downloads).toHaveLength(2);
  });

  it("admits named CSV with compatible MIME", () => {
    for (const mime of ["text/csv", " Text/CSV ; charset=windows-1251", "application/csv", "text/plain", "application/octet-stream", undefined]) {
      expect(admitSlackFile({ ...hostedPdf, name: "report.CSV", mimetype: mime, mode: "snippet", editable: true,
        url_private_download: "https://files.slack.com/original" }, SLACK_ENDPOINTS), String(mime)).toMatchObject({ kind: "admitted", shape: "document", extension: "csv" });
    }
  });

  it.each([{ mimetype: "image/png" }, { mimetype: "application/pdf" },
    { mimetype: "application/vnd.ms-excel" }, { mode: "post" }, { filetype: "canvas" }, { is_external: true },
    { external_type: "gdrive" }, { url_private_download: "https://foreign.invalid/private" }, { size: 33 * 1024 * 1024 }])(
    "keeps CSV snippet admission and download guards %j", async (metadata) => {
      const file = slack.addFile({ ...hostedPdf, name: "report.csv", mimetype: "text/csv", mode: "snippet", editable: true,
        ...metadata }, Buffer.from("a,b\r\n"));
      const entity = await coldFile(file.id!, undefined, { async convert() { throw new Error("Refused CSV reached Converter"); } });
      expect((entity.raw as { content: unknown }).content).toMatchObject({ code: "size" in metadata ? "too_large" : "refused_by_source" });
      expect(slack.downloads).toEqual([]);
    });

  it.each([{ mime: "application/pdf", shape: "document" }, { mime: "application/vnd.ms-excel", shape: "book" }])(
    "preserves specific MIME dispatch for hosted .csv named $mime", ({ mime, shape }) => {
      const admission = admitSlackFile({ ...hostedPdf, name: "report.csv", mimetype: mime,
        url_private_download: "https://files.slack.com/original" }, SLACK_ENDPOINTS);
      expect(admission).toMatchObject({ kind: "admitted", shape });
      expect(admission).not.toHaveProperty("extension");
    });

  it.each([
    ["txt", "text/plain", "n1eTpJrwiJIFcZqgc67Tdf6wSVqPuP2kn94FQBeOIZM"],
    ["md", "text/markdown", "SfCn52bdjSEqztrQP9NE5saXZOuXv1vXrUdJUsxDxEI"],
    ["csv", "text/csv", "KaRbzx_0QzROFOcwR4xu3B5rx5ZNtZfExiZZk4mb9o0"],
  ])("recovers a saved force-download refusal for %s once, then reuses the recovered bytes", async (extension, mime, descriptor) => {
    const bytes = Buffer.from("Привет!!\r\n");
    const file = slack.addFile({ id: "F-FORCE", name: `note.${extension}`, mimetype: mime, mode: "hosted", is_external: false, size: bytes.length },
      bytes, 200, { "content-type": "application/force-download" });
    shareAttachment(file);
    // Literal versions captured with common-text-v1 before the force-download fix.
    const fact = { sourceObjectId: slackFileAddress(file.id!), kind: "uploaded_file", path: `slack/Northwind Labs__T024BE7LD/attachments/note__file_Ri1GT1JDRQ.${extension}`,
      contentHash: null as string | null, sourceVersion: `slack-files-v1:${descriptor}:document:lcubT4TO_xMsx6h12MGSv0mXAWqTnuZBQcH9YowOhzg`,
      unretrievableCode: "refused_by_source" as "refused_by_source" | null, parents: [], children: [] };
    const storedFiles: NonNullable<ExtractorContext<SlackConfig>["storedFiles"]> = async (refs) =>
      refs.some((ref) => ref.sourceObjectId === fact.sourceObjectId && ref.kind === fact.kind) ? [fact] : [];
    const { events } = await attachmentParentPass(undefined, { storedFiles });
    const child = events.find((event) => event.kind === "entity" && event.entity.kind === "uploaded_file");
    if (child?.kind !== "entity") throw new Error("expected recovered attachment");
    const output = new Exporter().export(child.entity, normalizeSlackEntity)[0]!;
    expect(output.object.path).toBe(fact.path);
    expect(Buffer.from(output.content!)).toEqual(bytes);
    expect(slack.downloads).toHaveLength(1);
    fact.contentHash = output.object.contentHash!;
    fact.sourceVersion = child.version!;
    fact.unretrievableCode = null;
    const repeated = await attachmentParentPass(undefined, { storedFiles });
    expect(repeated.events.some((event) => event.kind === "entity" && event.entity.kind === "uploaded_file")).toBe(false);
    expect(slack.downloads).toHaveLength(1);
  });

  it("replaces a previously refused CSV child with the original CSV bytes", async () => {
    const bytes = Buffer.from("a,b\r\n1,2\r\n");
    const file = slack.addFile({ ...hostedPdf, name: "report.csv", mimetype: "text/csv" }, bytes);
    shareAttachment(file);
    const fact = { sourceObjectId: slackFileAddress(file.id!), kind: "uploaded_file", path: "slack/old/attachments/report.csv__old.md",
      contentHash: null, sourceVersion: "previous-unsupported-csv", unretrievableCode: "refused_by_source" as const, parents: [], children: [] };
    const { events } = await attachmentParentPass({ async convert() { throw new Error("CSV must not use Converter"); } }, {
      storedFiles: async (refs) => refs.some((ref) => ref.sourceObjectId === fact.sourceObjectId && ref.kind === fact.kind) ? [fact] : [],
    });
    const child = events.find((event) => event.kind === "entity" && event.entity.kind === "uploaded_file");
    if (child?.kind !== "entity") throw new Error("expected recovered CSV");
    const output = new Exporter().export(child.entity, normalizeSlackEntity)[0]!;
    expect(output.object.sourceObjectId).toBe(fact.sourceObjectId);
    expect(output.object.path).toMatch(/\/attachments\/report__.+\.csv$/);
    expect(Buffer.from(output.content!)).toEqual(bytes);
    expect(slack.downloads).toHaveLength(1);
  });

  it("admits TXT/MD with compatible editable text metadata", () => {
    for (const metadata of [{ mode: "hosted", editable: true }, { mimetype: "text/markdown" }, { filetype: "snippet" }]) {
      expect(admitSlackFile({ ...hostedPdf, name: "note.md", mimetype: "text/plain", mode: "snippet", editable: true,
        ...metadata, url_private_download: "https://files.slack.com/original" }, SLACK_ENDPOINTS), JSON.stringify(metadata)).toMatchObject({ kind: "admitted", extension: "md" });
    }
  });

  it("keeps the TXT-specific snippet exclusions", () => {
    // Mode, external, canvas, foreign-host and size exclusions are the CSV table's above.
    for (const metadata of [{ mimetype: "application/pdf" }, { name: "note.json" }, { name: 7 }, { mimetype: 7 }, { editable: "true" }]) {
      expect(admitSlackFile({ ...hostedPdf, name: "note.txt", mimetype: "text/plain", mode: "snippet", editable: true,
        url_private_download: "https://files.slack.com/original", ...metadata } as SlackFile, SLACK_ENDPOINTS).kind, JSON.stringify(metadata)).not.toBe("admitted");
    }
  });

  it("ignores query/TTL rotation but invalidates changed admission and reply file-only edits", async () => {
    const file = slack.addFile(hostedPdf, Buffer.from("pdf"));
    shareAttachment(file);
    const first = await attachmentParentPass(documentConverter);
    slack.setMessageFiles("C-ALERTS", attachmentReply, [{ ...file, url_private_download: file.url_private_download + "?ttl=changed" }]);
    const rotated = await attachmentParentPass(documentConverter);
    expect(rotated.parent.version).toBe(first.parent.version);
    slack.setMessageFiles("C-ALERTS", attachmentReply, [{ ...file, url_private_download: "https://foreign.invalid/file" }]);
    const refused = await attachmentParentPass(documentConverter);
    expect(refused.parent.version).not.toBe(first.parent.version);
    expect(refused.events.some((event) => event.kind === "entity" && event.entity.kind === "uploaded_file" &&
      "content" in event.entity.raw && typeof event.entity.raw.content !== "string")).toBe(true);
    slack.setMessageFiles("C-ALERTS", attachmentReply, []);
    expect((await attachmentParentPass(documentConverter)).parent.version).not.toBe(first.parent.version);
  });

  it.each(["unsupported", "size", "host"])("emits an explained first-seen %s document without GET", async (refusal) => {
    const file = slack.addFile({ ...hostedPdf, ...(refusal === "unsupported" ? { name: "clip.mp4", mimetype: "video/mp4" } :
      refusal === "size" ? { size: 33 * 1024 * 1024 } : { url_private_download: "https://foreign.invalid/private" }) }, Buffer.from("private"));
    shareAttachment(file);
    const { events } = await attachmentParentPass(documentConverter);
    const children = events.filter((event) => event.kind === "entity" && event.entity.kind === "uploaded_file");
    expect(children).toHaveLength(1);
    expect(slack.downloads).toEqual([]);
    expect(events.filter((event) => event.kind === "membership")).toHaveLength(1);
    expect(events.at(-1)?.kind).toBe("complete");
  });

  it("does not call a pending new book a complete-empty discovery", async () => {
    shareAttachment({ id: "F-UNKNOWN" });
    const { events } = await attachmentParentPass(documentConverter);
    expect(events.filter((event) => event.kind === "entity" && event.entity.kind === "uploaded_file")).toEqual([]);
    expect(events.at(-1)).toEqual({ kind: "awaiting", discoveryUnknown: true });
  });

  it("preserves literal old document paths when metadata refusal follows a workspace/file rename", async () => {
    const file = slack.addFile({ ...hostedPdf, name: "renamed.pdf", size: 33 * 1024 * 1024 }, Buffer.from("pdf"));
    shareAttachment(file);
    const ref = { sourceObjectId: slackFileAddress(file.id!), kind: "uploaded_file" };
    const path = "slack/Previous Workspace__T024BE7LD/attachments/previous__file_Ri1QREY.md";
    const fact = { ...ref, path, contentHash: "old-hash", sourceVersion: null, unretrievableCode: null, parents: [], children: [] };
    const { events } = await attachmentParentPass(documentConverter, { storedFiles: async (refs) => refs.some((one) => one.sourceObjectId === ref.sourceObjectId) ? [fact] : [] });
    const child = events.find((event) => event.kind === "entity" && event.entity.kind === "uploaded_file")!;
    if (child.kind !== "entity") throw new Error("expected child");
    const exported = new Exporter().export(child.entity, normalizeSlackEntity)[0]!;
    expect(exported.object.path).toBe(path);
    expect(exported.content).toBeUndefined();
  });

  it.each(["document-as-csv", "book-as-md", "duplicate-book-keys"])("refuses mismatched Converter output %s", async (mismatch) => {
    const book = mismatch !== "document-as-csv";
    shareAttachment(slack.addFile({ ...hostedPdf, ...(book ? { name: "book.xlsx", mimetype: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" } : {}) }, Buffer.from("file")));
    const { events } = await attachmentParentPass({ async convert() { return { kind: "converted", artifacts:
      mismatch === "duplicate-book-keys" ? [{ key: "same", title: "One", ext: "csv", text: "a" }, { key: "same", title: "Two", ext: "csv", text: "b" }] :
      [{ key: "", title: "", ext: book ? "md" : "csv", text: "wrong kind" }] }; } });
    expect(events.some((event) => event.kind === "entity" && "content" in event.entity.raw && typeof event.entity.raw.content === "string")).toBe(false);
    if (book) expect(events.at(-1)).toEqual({ kind: "awaiting", discoveryUnknown: true });
  });

  it("a replies/body metadata race cannot settle the earlier census proof", async () => {
    const file = slack.addFile(hostedPdf, Buffer.from("pdf"));
    shareAttachment(file);
    const { events } = await attachmentParentPass(documentConverter, {}, () => {
      const updated = slack.addFile({ ...file, id: file.id!, name: "new-name.pdf" }, Buffer.from("pdf"));
      slack.setMessageFiles("C-ALERTS", attachmentReply, [updated]);
    });
    expect(events.at(-1)).toMatchObject({ kind: "complete", settlement: null });
    expect(slack.requests.filter((request) => request.startsWith("files.info"))).toHaveLength(1);
  });

  it.each(["missing cursor", "malformed timestamp", "late page failure"])("never calls a %s replies prefix complete", async (defect) => {
    shareAttachment(slack.addFile(hostedPdf, Buffer.from("pdf")));
    slack.historyPageSize = 1;
    let calls = 0;
    slack.rewriteResponse("conversations.replies", (body) => {
      calls++;
      if (defect === "missing cursor") return { ...body, has_more: true, response_metadata: {} };
      if (defect === "malformed timestamp") return { ...body, messages: [{ ts: "invalid", text: "prefix" }] };
      return calls % 2 === 0 ? { ok: false, error: "internal_error" } : body;
    });
    const { opened, events } = await attachmentParentPass(documentConverter);
    expect(opened.incompleteReasons.length).toBeGreaterThan(0);
    expect(events.some((event) => event.kind === "complete")).toBe(false);
    expect(events.at(-1)).toEqual({ kind: "awaiting", discoveryUnknown: true });
  });

  it("withholds oversized parent bytes while discovery still reaches later attachments", async () => {
    slack.editMessage("C-ALERTS", attachmentRoot, "x".repeat(5 * 1024 * 1024));
    slack.post({ channelId: "C-ALERTS", ts: attachmentReply, threadTs: attachmentRoot, text: "y".repeat(5 * 1024 * 1024) });
    const late = tsOf("2026-02-20T12:00:00.000000Z");
    slack.post({ channelId: "C-ALERTS", ts: late, threadTs: attachmentRoot, text: "tail", files: [slack.addFile(hostedPdf, Buffer.from("pdf"))] });
    slack.historyPageSize = 1;
    const { events } = await attachmentParentPass(documentConverter);
    const parents = events.filter((event) => event.kind === "entity" && event.entity.kind === SLACK_THREAD_KIND);
    for (const parent of parents) {
      if (parent.kind !== "entity") throw new Error("expected parent");
      const exported = new Exporter().export(parent.entity, normalizeSlackEntity)[0]!;
      expect(exported.content).toBeUndefined();
      expect(exported.object.unretrievable).toMatchObject({ code: "too_large" });
    }
    expect(events.filter((event) => event.kind === "entity" && event.entity.kind === "uploaded_file")).toHaveLength(1);
  });
});

describe("Slack cold parent names and scoped proof", () => {
  it.each([SLACK_DAY_KIND, SLACK_THREAD_KIND])("preserves ordinary %s bytes with a retained refused snippet", async (kind) => {
    const file = slack.addFile({ id: "F-REFUSED", name: "unsupported.json", mimetype: "text/plain", mode: "snippet",
      editable: true, filetype: "javascript", is_external: false }, Buffer.from('{"unsupported":true}'));
    shareAttachment(file);
    slack.setMessageFiles("C-ALERTS", attachmentRoot, [file]);
    const first = await attachmentParentPass(documentConverter);
    const parent = first.entries.find((entry) => entry.kind === kind &&
      entry.sourceObjectId === `C-ALERTS:${kind === SLACK_DAY_KIND ? "2026-02-20" : attachmentRoot}`)!;
    const events = [];
    for await (const event of first.plugin.fetchParent!(first.opened, first.ctx, parent)) events.push(event);
    const child = events.find((event) => event.kind === "entity" && event.entity.kind === "uploaded_file");
    const renderedParent = events.filter((event) => event.kind === "entity" && event.entity.kind === kind).at(-1);
    if (child?.kind !== "entity" || renderedParent?.kind !== "entity") throw new Error("expected attachment and parent");
    const exporter = new Exporter();
    const output = exporter.export(child.entity, normalizeSlackEntity)[0]!;
    expect(output.object.unretrievable).toEqual({ code: "refused_by_source", detail: "Not a supported uploaded hosted file" });
    const fact = { sourceObjectId: output.object.sourceObjectId, kind: output.object.kind, path: output.object.path,
      contentHash: null, sourceVersion: child.version ?? null, unretrievableCode: "refused_by_source" };
    const ordinary = exporter.export(renderedParent.entity, normalizeSlackEntity)[0]!;
    const stored = { ...parent, path: ordinary.object.path, contentHash: ordinary.object.contentHash!,
      sourceVersion: parent.version!, unretrievableCode: null, parents: [], children: [fact] };
    const coldPlugin = slackExtractor(slack.endpoints, () => NOW, documentConverter);
    const cold = await coldPlugin.fetchObject(session(), context({ storedFiles: async () => [stored] }), parent);
    const restored = exporter.export(cold, normalizeSlackEntity)[0]!;
    expect(Buffer.from(restored.content!).toString()).toContain("Not a supported uploaded hosted file");
    expect(Buffer.from(restored.content!)).toEqual(Buffer.from(ordinary.content!));
    expect(restored.object.contentHash).toBe(ordinary.object.contentHash);
    expect(slack.downloads).toEqual([]);
  });

  it("maps retained sheets only onto current message file references without converting or mutating ownership", async () => {
    const file = slack.addFile({ ...hostedPdf, id: "F-COLD-BOOK", name: "book.xlsx", mimetype: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }, Buffer.from("book"));
    shareAttachment(file);
    const ref = { sourceObjectId: `C-ALERTS:${attachmentRoot}`, kind: SLACK_THREAD_KIND };
    const leaf = "Stored Actual Title__file_Ri1DT0xELUJPT0s.a2VwdA.csv";
    const stored = { ...ref, path: "slack/old-thread.md", contentHash: "parent-hash", sourceVersion: "parent-version", unretrievableCode: null, parents: [],
      children: [{ sourceObjectId: slackFileAddress(file.id!, "kept"), kind: "spreadsheet_tab", path: `slack/old/${leaf}`, contentHash: "child-hash", sourceVersion: "child-version", unretrievableCode: null }] };
    let conversions = 0;
    const opened = session();
    const ctx = context({ storedFiles: async () => [stored] });
    const plugin = slackExtractor(slack.endpoints, () => NOW, { async convert() { conversions++; return { kind: "converted", artifacts: [] }; } });
    const current = await plugin.fetchObject(opened, ctx, ref);
    const text = Buffer.from(new Exporter().export(current, normalizeSlackEntity)[0]!.content!).toString();
    expect(text).toContain(leaf); expect(text).toContain("retained result");
    slack.setMessageFiles("C-ALERTS", attachmentReply, []);
    const cold = slackExtractor(slack.endpoints, () => NOW, documentConverter);
    const removed = await cold.fetchObject(session(), ctx, ref);
    expect(Buffer.from(new Exporter().export(removed, normalizeSlackEntity)[0]!.content!).toString()).not.toContain(leaf);
    expect(conversions).toBe(0); expect(slack.downloads).toEqual([]);
    expect(stored.sourceVersion).toBe("parent-version"); expect(stored.children[0]!.sourceVersion).toBe("child-version");
  });

  it("resolves conflicting embedded metadata once to a coherent files.info snapshot", async () => {
    const file = slack.addFile({ ...hostedPdf, name: "canonical.pdf" }, Buffer.from("pdf"));
    shareAttachment({ ...file, name: "reply-observation.pdf" });
    slack.setMessageFiles("C-ALERTS", attachmentRoot, [{ ...file, name: "root-observation.pdf" }]);
    const { events } = await attachmentParentPass(documentConverter);
    expect(slack.requests.filter((request) => request.startsWith("files.info"))).toHaveLength(1);
    const parent = events.filter((event) => event.kind === "entity" && event.entity.kind === SLACK_THREAD_KIND).at(-1)!;
    if (parent.kind !== "entity") throw new Error("expected parent");
    const text = Buffer.from(new Exporter().export(parent.entity, normalizeSlackEntity)[0]!.content!).toString();
    expect(text).toContain("canonical.pdf"); expect(text).not.toContain("reply-observation.pdf");
  });

  it("keeps failed conflict resolution pending and changes the admission proof", async () => {
    const file = slack.addFile(hostedPdf, Buffer.from("pdf")); shareAttachment(file);
    const first = await attachmentParentPass(documentConverter);
    slack.setMessageFiles("C-ALERTS", attachmentRoot, [{ ...file, name: "conflicting.pdf" }]);
    slack.rewriteResponse("files.info", () => ({ ok: false, error: "file_not_found" }));
    const unresolved = await attachmentParentPass(documentConverter);
    expect(unresolved.parent.version).not.toBe(first.parent.version);
    expect(unresolved.opened.incompleteReasons.length).toBeGreaterThan(0);
    expect(unresolved.events.at(-1)).toEqual({ kind: "awaiting", discoveryUnknown: true });
  });
});

it("renders hostile file names and actual leaves as literal code rather than Markdown markup", async () => {
  const filename = "[open](https://evil.invalid) `inline`\n**bold**.pdf";
  shareAttachment(slack.addFile({ ...hostedPdf, name: filename }, Buffer.from("pdf")));
  const { events } = await attachmentParentPass(documentConverter);
  const parent = events.filter((event) => event.kind === "entity" && event.entity.kind === SLACK_THREAD_KIND).at(-1)!;
  if (parent.kind !== "entity") throw new Error("expected parent");
  const text = Buffer.from(new Exporter().export(parent.entity, normalizeSlackEntity)[0]!.content!).toString();
  expect(text).toContain("File: `` [open](https://evil.invalid) `inline`\\n**bold**.pdf ``");
  const fileLine = text.split("\n").find((line) => line.startsWith("File:"))!;
  expect(fileLine.match(/``/g)).toHaveLength(4);
});

it("cannot stamp old proof when a new body observation follows the census's authoritative metadata snapshot", async () => {
  const file = slack.addFile({ ...hostedPdf, name: "canonical.pdf" }, Buffer.from("pdf"));
  shareAttachment({ ...file, name: "reply-old.pdf" });
  slack.setMessageFiles("C-ALERTS", attachmentRoot, [{ ...file, name: "root-old.pdf" }]);
  const { events } = await attachmentParentPass(documentConverter, {}, () => {
    const current = slack.addFile({ ...file, id: file.id!, name: "body-new.pdf" }, Buffer.from("pdf"));
    slack.setMessageFiles("C-ALERTS", attachmentReply, [current]);
  });
  expect(slack.requests.filter((request) => request.startsWith("files.info"))).toHaveLength(1);
  expect(events.at(-1)).toEqual({ kind: "awaiting", discoveryUnknown: true });
});

it("bounds repeated message file-name metadata before GET and leaves overflow discovery pending", async () => {
  const file = slack.addFile({ ...hostedPdf, name: "x".repeat(7600) + ".pdf" }, Buffer.from("pdf"));
  for (let index = 1; index <= 1200; index++) {
    slack.post({ channelId: "C-ALERTS", ts: `${Number(attachmentRoot.slice(0, -7)) + index}.000000`, threadTs: attachmentRoot, text: "shared", files: [file] });
  }
  slack.historyPageSize = 999;
  const { events } = await attachmentParentPass(documentConverter);
  expect(slack.downloads).toEqual([]);
  expect(events.at(-1)).toEqual({ kind: "awaiting", discoveryUnknown: true });
  for (const event of events) {
    if (event.kind === "entity" && event.entity.kind === SLACK_THREAD_KIND) {
      const output = new Exporter().export(event.entity, normalizeSlackEntity)[0]!;
      expect(output.content).toBeUndefined(); expect(output.object.unretrievable).toMatchObject({ code: "too_large" });
    }
  }
});

it.each([17, { unexpected: "name" }, ["name"]])("keeps malformed provider filename %j pending in ordinary and cold parents", async (name) => {
  const file = slack.addFile({ ...hostedPdf, name } as unknown as SlackFile & { id: string }, Buffer.from("pdf"));
  shareAttachment(file);
  const { events, plugin, opened, ctx, parent } = await attachmentParentPass(documentConverter);
  expect(events.at(-1)).toEqual({ kind: "awaiting", discoveryUnknown: true });
  const cold = await plugin.fetchObject(opened, ctx, parent);
  expect(Buffer.from(new Exporter().export(cold, normalizeSlackEntity)[0]!.content!).toString()).toContain(`File: \` ${file.id} \``);
  expect(slack.downloads).toEqual([]);
});

it.each([403, 404])("emits the original ordinary CDN%s failure and keeps document discovery unsettled", async (status) => {
  const file = slack.addFile(hostedPdf, Buffer.from("pdf"), status); shareAttachment(file);
  const { events, parent } = await attachmentParentPass(documentConverter);
  const failure = events.find((event) => event.kind === "failure");
  expect(failure?.kind).toBe("failure");
  if (failure?.kind !== "failure") throw new Error("expected original download failure");
  expect(failure.error).toBeInstanceOf(HttpResponseError);
  expect(events.filter((event) => event.kind === "entity" && event.entity.kind === "uploaded_file")).toEqual([]);
  expect(events.at(-1)).toEqual({ kind: "complete", parent, settlement: null });
  expect(slack.downloads).toHaveLength(1);
});

it("keeps a named Converter document refusal canonical and explicitly explained", async () => {
  shareAttachment(slack.addFile(hostedPdf, Buffer.from("pdf")));
  const { events, parent } = await attachmentParentPass({ async convert() { return { kind: "refused", reason: "encrypted" }; } });
  expect(events.filter((event) => event.kind === "entity" && event.entity.kind === "uploaded_file")).toHaveLength(1);
  expect(events.filter((event) => event.kind === "failure")).toEqual([]);
  expect(events.at(-1)).toEqual({ kind: "complete", parent, settlement: { version: parent.version } });
});
