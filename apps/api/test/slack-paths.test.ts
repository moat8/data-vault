import { describe, expect, it } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import type { Entity } from "../src/modules/ingestion/entity.js";
import { providerObjectId } from "../src/modules/ingestion/provider-object-id.js";
import { normalizeSlackEntity } from "../src/modules/ingestion/sources/slack/normalizer.js";
import {
  SLACK_CORPUS_SEGMENT,
  slackChannelUrl,
  slackFileAddress,
  parseSlackFileAddress,
  slackDaySourceObjectId,
  slackDayVaultPath,
  slackThreadSourceObjectId,
  slackThreadStartedMs,
  slackThreadTitle,
  slackThreadUrl,
  slackWorkspaceUrl,
} from "../src/modules/ingestion/sources/slack/paths.js";
import {
  SLACK_DAY_KIND,
  SLACK_THREAD_KIND,
  SLACK_WORKSPACE_KIND,
  type SlackDayRaw,
  type SlackMessageRaw,
  type SlackRaw,
  type SlackRosterRow,
  type SlackThreadRaw,
  type SlackWorkspaceRaw,
} from "../src/modules/ingestion/sources/slack/raw.js";

/**
 * **The Slack day file and the Slack thread file: where each lands, and what is in it** — seam 3,
 * pure functions and no HTTP.
 *
 * Every expected path below is what `Exporter.export` **actually returned**, not what
 * `slackDayVaultPath` proposed — `gmail-paths.test.ts`'s discipline, and it is load-bearing here for a
 * reason Gmail did not have: a Slack day's leaf is the object's id and **nothing else**, and that id
 * carries a `:` which is an illegal path character. So the leaf on disk is not the id — it is the id
 * through the Exporter's own `stableIdToken`, and the only way to know the two agree is to construct
 * against the thing that would reject them.
 */

const TEAM_ID = "T024BE7LD";
const CHANNEL_ID = "CDEMOCHAN01";

const exporter = new Exporter();

function aDay(overrides: Partial<SlackDayRaw> = {}): SlackDayRaw {
  return {
    teamId: TEAM_ID,
    workspaceName: "Northwind Labs",
    channelId: CHANNEL_ID,
    channelName: "eng-alerts",
    date: "2026-03-04",
    messages: [aMessage()],
    ...overrides,
  };
}

function aMessage(overrides: Partial<SlackMessageRaw> = {}): SlackMessageRaw {
  return { ts: "1772617412.918329", author: "U02D4NAQ7", text: "the deploy is out", system: false, ...overrides };
}

/** The parent of {@link aThread}. */
const THREAD_TS = "1772617412.918329";

function aThread(overrides: Partial<SlackThreadRaw> = {}): SlackThreadRaw {
  return {
    teamId: TEAM_ID,
    workspaceName: "Northwind Labs",
    channelId: CHANNEL_ID,
    channelName: "eng-alerts",
    threadTs: THREAD_TS,
    messages: [
      aMessage({
        ts: THREAD_TS,
        author: "Dana Whitfield (U02D4NAQ7)",
        text: "Prod checkout latency is spiking — p99 is 4.2s since the 09:30 deploy. @eng-oncall can someone look?",
      }),
      aMessage({ ts: "1772617519.771830", author: "Priya Raman (U03PR7YM1)", text: "Looking." }),
    ],
    ...overrides,
  };
}

/**
 * A workspace whose listing carries the two shapes the roster has to render differently: a channel
 * that has been renamed twice, and one that never has.
 */
function aWorkspace(overrides: Partial<SlackWorkspaceRaw> = {}): SlackWorkspaceRaw {
  return {
    teamId: TEAM_ID,
    workspaceName: "Northwind Labs",
    channels: [aChannel(), aChannel({ id: "C0G9QF9GW", name: "social", previousNames: [] })],
    ...overrides,
  };
}

function aChannel(overrides: Partial<SlackRosterRow> = {}): SlackRosterRow {
  return { id: CHANNEL_ID, name: "eng-alerts", previousNames: ["alerts"], ...overrides };
}

function entityOf(raw: Exclude<SlackRaw, { fileId: string }>): Entity<SlackRaw> {
  if ("channels" in raw) {
    return {
      stableId: providerObjectId(raw.teamId),
      sourceType: "slack",
      title: `Slack · ${raw.teamId}`,
      kind: SLACK_WORKSPACE_KIND,
      // ⚠ The roster dates itself with nothing, because its path buckets on no month and the pass's
      // own clock is *when we read it* — see `extractor.ts`, `workspaceEntityOf`.
      contentAt: undefined,
      breadcrumbs: [raw.workspaceName],
      sourceUrl: slackWorkspaceUrl(raw.teamId),
      body: undefined,
      raw,
    };
  }
  if ("threadTs" in raw) {
    return {
      stableId: providerObjectId(slackThreadSourceObjectId(raw)),
      sourceType: "slack",
      title: slackThreadTitle(raw),
      kind: SLACK_THREAD_KIND,
      contentAt: new Date(slackThreadStartedMs(raw)),
      breadcrumbs: [raw.workspaceName, raw.channelName],
      sourceUrl: slackThreadUrl(raw.teamId, raw.channelId, raw.threadTs),
      body: undefined,
      raw,
    };
  }
  return {
    stableId: providerObjectId(slackDaySourceObjectId(raw)),
    sourceType: "slack",
    title: `${raw.date} · ${raw.channelId}`,
    kind: SLACK_DAY_KIND,
    contentAt: new Date(`${raw.date}T00:00:00.000Z`),
    breadcrumbs: [raw.workspaceName, raw.channelName],
    sourceUrl: slackChannelUrl(raw.teamId, raw.channelId),
    body: undefined,
    raw,
  };
}

/** The path this object lands at on a Device's disk — sanitised, capped and id-checked. */
function exportedPath(raw: Exclude<SlackRaw, { fileId: string }>): string {
  const files = exporter.export(entityOf(raw), normalizeSlackEntity);
  expect(files).toHaveLength(1);
  return files[0]?.object.path ?? "";
}

const contentOf = (raw: Exclude<SlackRaw, { fileId: string }>): string =>
  Buffer.from(exporter.export(entityOf(raw), normalizeSlackEntity)[0]?.content ?? new Uint8Array()).toString("utf8");

// ── The path ─────────────────────────────────────────────────────────────────────────────────────

describe("where a day lands [spec §8.1]", () => {
  it("is slack/<workspace>__<T…>/<channel>__<C…>/days/<yyyy>/<mm>/<id>.md", () => {
    expect(exportedPath(aDay())).toBe(
      "slack/Northwind Labs__T024BE7LD/eng-alerts__CDEMOCHAN01/days/2026/03/CDEMOCHAN01_2026-03-04.md",
    );
  });

  it("buckets on the object's own date, not on the day it was read", () => {
    expect(exportedPath(aDay({ date: "2025-12-05" }))).toContain("/days/2025/12/");
  });

  it("⚠⚠ splits a renamed channel across two directories, and one id glob still reads it whole", () => {
    // Only objects whose version moves migrate, so the frozen past keeps the name it had. That is the
    // *point*: making the name legal in the bytes would move a file's content while its version
    // compared equal.
    const before = exportedPath(aDay({ channelName: "alerts", date: "2025-12-05" }));
    const after = exportedPath(aDay({ channelName: "eng-alerts", date: "2026-03-04" }));

    expect(before).toContain("/alerts__CDEMOCHAN01/");
    expect(after).toContain("/eng-alerts__CDEMOCHAN01/");
    expect(before).not.toBe(after);
    for (const path of [before, after]) expect(path).toContain(CHANNEL_ID);
  });

  it("⚠ keeps two workspaces apart even when they share a channel id", () => {
    // `corpus: null` permits two Slack Connections in one Vault, and a channel id is unique only
    // within a workspace — so a bare `slack/` would trip `manifest_files_vault_id_path_key`.
    const here = exportedPath(aDay());
    const there = exportedPath(aDay({ teamId: "TTESTTEAM01", workspaceName: "Example Workspace" }));
    expect(here).not.toBe(there);
  });

  it("sanitises a channel name with a slash in it rather than smuggling a directory", () => {
    expect(exportedPath(aDay({ channelName: "eng/alerts" }))).toContain("/eng_alerts__CDEMOCHAN01/");
  });
});

// ── The bytes ────────────────────────────────────────────────────────────────────────────────────

describe("what is in a day file [spec §8.2, §8.3]", () => {
  it("carries exactly five front-matter keys", () => {
    const front = contentOf(aDay()).split("---\n")[1] ?? "";
    expect(front.trimEnd().split("\n")).toEqual([
      "moat8_kind: slackDay",
      "moat8_source_type: slack",
      'moat8_source_object_id: "CDEMOCHAN01:2026-03-04"',
      'moat8_team_id: "T024BE7LD"',
      'moat8_source_url: "https://app.slack.com/client/T024BE7LD/CDEMOCHAN01"',
    ]);
  });

  it("⚠⚠ never renders the channel's name, in the front matter or anywhere else", () => {
    // The one failure a census version may not have: neither version formula contains a channel name,
    // so a rendered one would move the bytes while the version compared equal.
    const rendered = contentOf(aDay({ channelName: "eng-alerts" }));
    expect(rendered).not.toContain("eng-alerts");
    // And the same file with a different name is byte-identical, which is the property stated as a test.
    expect(contentOf(aDay({ channelName: "alerts" }))).toBe(rendered);
  });

  it("⚠ builds the deep link from ids only, never from the mutable workspace domain", () => {
    const rendered = contentOf(aDay({ workspaceName: "Northwind Labs" }));
    expect(rendered).toContain("https://app.slack.com/client/T024BE7LD/CDEMOCHAN01");
    expect(rendered).not.toContain(".slack.com/archives");
  });

  it("heads the file with the date and the channel id", () => {
    expect(contentOf(aDay())).toContain("# 2026-03-04 · CDEMOCHAN01");
  });

  it("renders one message as a heading, a timestamp line and the body", () => {
    const rendered = contentOf(aDay({ messages: [aMessage()] }));
    expect(rendered).toContain("## 09:43:32Z  U02D4NAQ7\nts: 1772617412.918329\n\nthe deploy is out");
  });

  it("renders messages oldest first, whatever order they arrive in", () => {
    const rendered = contentOf(
      aDay({
        messages: [
          aMessage({ ts: "1772617500.000200", text: "second" }),
          aMessage({ ts: "1772617412.918329", text: "first" }),
        ],
      }),
    );
    expect(rendered.indexOf("first")).toBeLessThan(rendered.indexOf("second"));
  });

  it("separates messages with ---", () => {
    const rendered = contentOf(
      aDay({
        messages: [aMessage({ ts: "1772617412.918329", text: "a" }), aMessage({ ts: "1772617500.000200", text: "b" })],
      }),
    );
    expect(rendered).toContain("\n\n---\n\n");
  });

  it("renders the body exactly as the Extractor rendered it, with no substitution of its own", () => {
    // ⚠ The Normalizer is downstream of the digest. Anything it rewrote would be bytes the version was
    // already computed from — so a mention arrives here already resolved, and stays as it arrived.
    expect(contentOf(aDay({ messages: [aMessage({ text: "ping @Sarah Chen" })] }))).toContain("ping @Sarah Chen");
  });

  it("names the message's author in the heading and nowhere else", () => {
    const rendered = contentOf(aDay({ messages: [aMessage({ author: "U0DANA", text: "hello" })] }));
    expect(rendered.match(/U0DANA/g)).toHaveLength(1);
  });

  it("⚠ renders a join, a leave and a rename as one line each, with no heading and no separator", () => {
    // The audience decides it: a reading agent gets nothing from three lines per join, and compact is
    // exactly as stable as full — so the version is unaffected. Each of the three already names its
    // own actor, which is why dropping the author heading loses nothing.
    const rendered = contentOf(
      aDay({
        messages: [
          aMessage({ ts: "1772620924.000100", author: "Priya Raman (U0PRIYA)", text: "@Priya Raman has joined the channel", system: true }),
          aMessage({
            ts: "1772623181.000200",
            author: "Marcus Oyelaran (U0MARC)",
            text: "@Marcus Oyelaran has renamed the channel from alerts to eng-alerts",
            system: true,
          }),
        ],
      }),
    );
    expect(rendered).toContain(
      "10:42:04Z  @Priya Raman has joined the channel\n11:19:41Z  @Marcus Oyelaran has renamed the channel from alerts to eng-alerts",
    );
    expect(rendered).not.toContain("##");
    expect(rendered).not.toContain("ts: ");
    expect(rendered).not.toContain("\n\n---\n\n");
  });

  it("⚠ resumes the separator between full messages and puts a blank line beside a system line", () => {
    const rendered = contentOf(
      aDay({
        messages: [
          aMessage({ ts: "1772617412.918329", text: "before" }),
          aMessage({ ts: "1772620924.000100", text: "@Priya Raman has joined the channel", system: true }),
          aMessage({ ts: "1772623181.000200", text: "after" }),
        ],
      }),
    );
    expect(rendered).toContain("before\n\n10:42:04Z  @Priya Raman has joined the channel\n\n## 11:19:41Z");
    // The one `---` left in the file is the front matter's own fence.
    expect(rendered).not.toContain("\n\n---\n\n");
  });

});

// ── The thread's path ────────────────────────────────────────────────────────────────────────────

describe("where a thread lands [spec §8.1]", () => {
  it("is slack/<workspace>__<T…>/<channel>__<C…>/threads/<yyyy>/<mm>/<date> <HHMM> <first line>__<id>.md", () => {
    // ⚠ Byte for byte the spec's own worked example, through the **real Exporter** — which is what
    // proves the 60-byte title budget plus the fixed parts stays inside `MAX_SEGMENT_BYTES` rather
    // than getting cut and hashed on the way to disk.
    expect(exportedPath(aThread())).toBe(
      "slack/Northwind Labs__T024BE7LD/eng-alerts__CDEMOCHAN01/threads/2026/03/" +
        "2026-03-04 0943 Prod checkout latency is spiking — p99 is 4.2s since the__CDEMOCHAN01_1772617412.918329.md",
    );
  });

  it("⚠ buckets on the parent's month and never on the last reply's", () => {
    // A live thread that dated itself by its newest reply would change directory the first time
    // somebody answered it in a new month — a Manifest row moved and a Device download bought for a
    // file whose content did not change.
    const path = exportedPath(
      aThread({
        messages: [
          aMessage({ ts: THREAD_TS, text: "the incident" }),
          // Six weeks later, in a different month and a different quarter.
          aMessage({ ts: "1776240000.000000", text: "and the postmortem" }),
        ],
      }),
    );

    expect(path).toContain("/threads/2026/03/");
    expect(path).toContain("2026-03-04 0943 ");
  });

  it("⚠ leads the leaf with the date and the UTC time, so the directory sorts chronologically", () => {
    const morning = exportedPath(aThread());
    const evening = exportedPath(
      aThread({ threadTs: "1772672400.000100", messages: [aMessage({ ts: "1772672400.000100", text: "later" })] }),
    );

    expect(morning.split("/").pop()?.startsWith("2026-03-04 0943 ")).toBe(true);
    expect(evening.split("/").pop()?.startsWith("2026-03-05 0100 ")).toBe(true);
    expect(morning < evening).toBe(true);
  });

  it("⚠ clips the title to 60 bytes at a space boundary, counting bytes and not characters", () => {
    // Bytes, because the Exporter's segment ceiling is a byte ceiling — so a Cyrillic title of the
    // same *length* costs twice as much room and has to be clipped twice as early.
    const latin = slackThreadTitle(
      aThread({ messages: [aMessage({ ts: THREAD_TS, text: "a".repeat(20) + " " + "b".repeat(50) })] }),
    );
    const cyrillic = slackThreadTitle(
      aThread({ messages: [aMessage({ ts: THREAD_TS, text: "я".repeat(20) + " " + "ю".repeat(50) })] }),
    );

    expect(latin).toBe("a".repeat(20));
    expect(cyrillic).toBe("я".repeat(20));
    expect(Buffer.byteLength(cyrillic, "utf8")).toBe(40);
    for (const title of [latin, cyrillic]) expect(Buffer.byteLength(title, "utf8")).toBeLessThanOrEqual(60);
  });

  it("takes the first non-empty line of the parent, and only that line", () => {
    const title = slackThreadTitle(
      aThread({ messages: [aMessage({ ts: THREAD_TS, text: "\n  \nSEV-2 declared\nand the detail below" })] }),
    );
    expect(title).toBe("SEV-2 declared");
  });

  it("names a thread with no readable first line with the fixed English constant", () => {
    expect(slackThreadTitle(aThread({ messages: [aMessage({ ts: THREAD_TS, text: "   " })] }))).toBe("(no first line)");
    expect(exportedPath(aThread({ messages: [aMessage({ ts: THREAD_TS, text: "" })] }))).toContain(
      "2026-03-04 0943 (no first line)__CDEMOCHAN01_1772617412.918329.md",
    );
  });

  it("⚠ does not sanitise the title — the Exporter's leaf sanitiser does", () => {
    // A colon is legal in a Slack message and illegal in a path. The Normalizer's job is to say what
    // the title *is*; deciding how a name looks on disk is the Exporter's, in one place, once.
    const raw = aThread({ messages: [aMessage({ ts: THREAD_TS, text: "SEV-2: checkout is down" })] });

    expect(slackThreadTitle(raw)).toBe("SEV-2: checkout is down");
    expect(exportedPath(raw)).toContain("2026-03-04 0943 SEV-2_ checkout is down__");
  });

  it("takes the title from the parent even when the parent is not the array's head", () => {
    const raw = aThread({
      messages: [aMessage({ ts: "1772617519.771830", text: "a reply" }), aMessage({ ts: THREAD_TS, text: "the parent" })],
    });
    expect(slackThreadTitle(raw)).toBe("the parent");
  });

  it("puts threads beside days rather than under them", () => {
    const day = exportedPath(aDay()).split("/").slice(0, 3).join("/");
    const thread = exportedPath(aThread()).split("/").slice(0, 3).join("/");
    expect(thread).toBe(day);
  });
});

// ── The thread's bytes ───────────────────────────────────────────────────────────────────────────

describe("what is in a thread file [spec §8.2, §8.3]", () => {
  it("carries the day's five front-matter keys plus a title and the parent's instant", () => {
    const front = contentOf(aThread()).split("---\n")[1] ?? "";
    expect(front.trimEnd().split("\n")).toEqual([
      "moat8_kind: slackThread",
      "moat8_source_type: slack",
      'moat8_source_object_id: "CDEMOCHAN01:1772617412.918329"',
      'moat8_team_id: "T024BE7LD"',
      'moat8_title: "Prod checkout latency is spiking — p99 is 4.2s since the"',
      'moat8_started_at: "2026-03-04T09:43:32Z"',
      'moat8_source_url: "https://app.slack.com/client/T024BE7LD/CDEMOCHAN01/p1772617412918329' +
        '?thread_ts=1772617412.918329&cid=CDEMOCHAN01"',
    ]);
  });

  it("⚠⚠ builds the thread link as a query string, and never as the dead path-segment grammar", () => {
    // The composition of two rulings: Slack's own thread permalink is a query string *(measured via
    // `chat.getPermalink`)*, and the host stays the ids-only `app.slack.com/client/…` because Slack's
    // own is the **mutable** `<workspace>.slack.com/archives/…`. The `p…` half keeps all six
    // fractional digits and loses only the dot.
    const rendered = contentOf(aThread());

    expect(rendered).toContain("/p1772617412918329?thread_ts=1772617412.918329&cid=CDEMOCHAN01");
    expect(rendered).not.toContain("/thread/CDEMOCHAN01-");
    expect(rendered).not.toContain(".slack.com/archives");
  });

  it("⚠ says the same title three times, from one call", () => {
    // The leaf, the front matter and the heading are one function's answer — so all three agree by
    // construction rather than by three writers remembering to clip the same way.
    const title = "Prod checkout latency is spiking — p99 is 4.2s since the";
    expect(exportedPath(aThread())).toContain(`2026-03-04 0943 ${title}__`);
    expect(contentOf(aThread())).toContain(`moat8_title: ${JSON.stringify(title)}`);
    expect(contentOf(aThread())).toContain(`# ${title}\n`);
  });

  it("renders the parent and its replies in the day file's own message shape, oldest first", () => {
    const rendered = contentOf(aThread());
    expect(rendered).toContain("## 09:43:32Z  Dana Whitfield (U02D4NAQ7)\nts: 1772617412.918329\n\nProd checkout");
    expect(rendered).toContain("\n\n---\n\n");
    expect(rendered.indexOf("Prod checkout")).toBeLessThan(rendered.indexOf("Looking."));
  });

  it("⚠⚠ carries no thread pointer of its own — every message here is already in this thread", () => {
    expect(contentOf(aThread({ messages: [aMessage({ ts: THREAD_TS, text: "the parent" })] }))).not.toContain("thread:");
  });

  it("⚠⚠ says nothing on disk about the seal, the reply count or the last reply", () => {
    // A sealed thread's file is byte-for-byte a live one's. A flag would be a fact about our reading
    // cadence, and it would turn version churn into content churn at exactly the moment the seal
    // exists to stop paying — every one-to-seven-day-old thread rewriting itself daily.
    const rendered = contentOf(aThread());
    for (const word of ["sealed", "reply_count", "latest_reply", "moat8_replies"]) {
      expect(rendered).not.toContain(word);
    }
  });

  it("⚠⚠ never renders the channel's name, for the day file's reason", () => {
    const rendered = contentOf(aThread({ channelName: "eng-alerts" }));
    expect(rendered).not.toContain("eng-alerts");
    expect(contentOf(aThread({ channelName: "alerts" }))).toBe(rendered);
  });

  it("renders a tombstoned parent as the message it is, with no branch of its own", () => {
    // A parent deleted while its replies survive comes back with Slack's own fixed sentence.
    const rendered = contentOf(
      aThread({
        messages: [
          aMessage({ ts: THREAD_TS, author: "@USLACKBOT", text: "This message was deleted." }),
          aMessage({ ts: "1772617519.771830", text: "Looking." }),
        ],
      }),
    );

    expect(rendered).toContain("# This message was deleted.");
    expect(rendered).toContain("## 09:43:32Z  @USLACKBOT\nts: 1772617412.918329\n\nThis message was deleted.");
    expect(rendered).toContain("Looking.");
  });

});

// ── The pointer, in the day file ─────────────────────────────────────────────────────────────────

describe("the thread pointer in a day file [spec §8.3]", () => {
  it("⚠ sits directly under the timestamp line, and is an address with no path", () => {
    // A rendered relative path would contain the **mutable** channel directory and copy the layout
    // itself into the bytes that are the version — a rename would then move every day file's content
    // while every day's version compared equal.
    const rendered = contentOf(
      aDay({ messages: [aMessage({ text: "the parent", thread: `${CHANNEL_ID}:${THREAD_TS}` })] }),
    );

    expect(rendered).toContain("ts: 1772617412.918329\nthread: CDEMOCHAN01:1772617412.918329\n\nthe parent");
    expect(rendered).not.toContain("../threads/");
    expect(rendered).not.toContain("eng-alerts");
  });

  it("is absent from an ordinary message and from a system line", () => {
    const ordinary = contentOf(aDay({ messages: [aMessage({ text: "just a message" })] }));
    const joined = contentOf(
      aDay({ messages: [aMessage({ text: "@Priya Raman has joined the channel", system: true })] }),
    );

    expect(ordinary).not.toContain("thread:");
    expect(joined).not.toContain("thread:");
  });
});

// ── The roster ───────────────────────────────────────────────────────────────────────────────────

describe("where the roster lands [spec §8.1, §8.4]", () => {
  it("is slack/<workspace>__<T…>/README__<T…>.md, one level above the channels it explains", () => {
    expect(exportedPath(aWorkspace())).toBe("slack/Northwind Labs__T024BE7LD/README__T024BE7LD.md");
  });

});

describe("what is in the roster [spec §8.2, §8.4]", () => {
  it("carries the day's five front-matter keys, with the team id as its object id", () => {
    const rendered = contentOf(aWorkspace());

    expect(rendered.split("\n").slice(0, 7)).toEqual([
      "---",
      "moat8_kind: slackWorkspace",
      "moat8_source_type: slack",
      'moat8_source_object_id: "T024BE7LD"',
      'moat8_team_id: "T024BE7LD"',
      'moat8_source_url: "https://app.slack.com/client/T024BE7LD"',
      "---",
    ]);
  });

  it("⚠⚠ holds no coverage date and no per-channel floor column", () => {
    // The hazard that killed this kind the first time was a coverage section implying a cold read
    // that walks the whole horizon, and the coverage section is what left. The coverage
    // sentence is on the Connection card; the per-channel column waits on an open question.
    const rendered = contentOf(aWorkspace());

    expect(rendered).not.toContain("coverage");
    expect(rendered).not.toContain("moat8_coverage_from");
    expect(rendered).not.toContain("reaches back");
  });

  it("⚠⚠ never renders the workspace's name, for the reason a day never renders the channel's", () => {
    // It is mutable and it is in no version formula — including this file's own, which digests the
    // channel rows alone. A rendered one would go silently stale on the first rename.
    const rendered = contentOf(aWorkspace({ workspaceName: "Northwind Labs" }));

    expect(rendered).not.toContain("Northwind Labs");
    expect(rendered).toContain("# Slack · T024BE7LD");
  });

  it("names each channel, its id, and the directories its older files still sit under", () => {
    const rendered = contentOf(aWorkspace());

    expect(rendered).toContain("| eng-alerts | CDEMOCHAN01 | alerts__CDEMOCHAN01 |");
  });

  it("⚠ renders a channel that has never been renamed with no older directory at all", () => {
    expect(contentOf(aWorkspace())).toContain("| social | C0G9QF9GW | — |");
  });

  it("lists every previous name a channel has had, each as the directory it named", () => {
    const rendered = contentOf(
      aWorkspace({ channels: [aChannel({ previousNames: ["pages", "alerts"] })] }),
    );

    expect(rendered).toContain("| eng-alerts | CDEMOCHAN01 | pages__CDEMOCHAN01, alerts__CDEMOCHAN01 |");
  });

  it("⚠ orders the rows by id, whatever order the payload arrived in", () => {
    const rendered = contentOf(
      aWorkspace({
        channels: [
          aChannel({ id: "C-ZULU", name: "zulu", previousNames: [] }),
          aChannel({ id: "C-ALPHA", name: "alpha", previousNames: [] }),
        ],
      }),
    );

    // *Given the same channels, the same bytes* — the order is a function of the set rather than of
    // the care whoever built the payload took, which is also the order the version digests in.
    expect(rendered.indexOf("C-ALPHA")).toBeLessThan(rendered.indexOf("C-ZULU"));
  });

  it("gives the compound-id grammar for both tails", () => {
    const rendered = contentOf(aWorkspace());

    expect(rendered).toContain("C02H8N4TQ9K:2026-03-04");
    expect(rendered).toContain("C02H8N4TQ9K:1772617412.918329");
    expect(rendered).toContain("Split on the last colon");
  });

  it("⚠ gives the per-message permalink formula, and it is `slackThreadUrl`'s own arithmetic", () => {
    const rendered = contentOf(aWorkspace());

    expect(rendered).toContain("p1772617412918329");
    expect(rendered).toContain("All six fractional digits are kept.");
    // The same removal of the dot, on the same timestamp, as the thread link the front matter carries
    // — so the roster's prose and `paths.ts` cannot describe two different formulas.
    expect(slackThreadUrl(TEAM_ID, CHANNEL_ID, THREAD_TS)).toContain("p1772617412918329");
  });

  it("⚠ says each of the five conventions exactly once", () => {
    const rendered = contentOf(aWorkspace());
    const occurrences = (needle: string): number => rendered.split(needle).length - 1;

    expect(occurrences("Renaming a channel does not rewrite the archive")).toBe(1);
    expect(occurrences("Split on the last colon")).toBe(1);
    expect(occurrences("That is the thread's object id and not a path.")).toBe(1);
    expect(occurrences("All six fractional digits are kept.")).toBe(1);
    expect(occurrences("Every thread whose root is inside the selected accessible history is checked in full")).toBe(1);
  });

  it("says the roster is the listing, so a channel that is named and absent from disk is explained", () => {
    expect(contentOf(aWorkspace())).toContain("including any that were not chosen to be copied");
  });
});


describe("Slack canonical file addresses", () => {
  it.each(["", "\ufeff\u0000\n\"日本語", "a".repeat(1024), "😀".repeat(256)])("roundtrips the full exact key %j", (key) => {
    const address = slackFileAddress("F-BOOK", key);
    expect(parseSlackFileAddress(address, "spreadsheet_tab")).toEqual({ fileId: "F-BOOK", key });
    expect(Buffer.byteLength(address)).toBeLessThanOrEqual(2048);
  });
  it("keeps document and empty-sheet identities distinct", () => {
    const document = slackFileAddress("F-BOOK");
    const sheet = slackFileAddress("F-BOOK", "");
    expect(document).not.toBe(sheet);
    expect(parseSlackFileAddress(document, "uploaded_file")).toEqual({ fileId: "F-BOOK" });
    expect(parseSlackFileAddress(sheet, "spreadsheet_tab")).toEqual({ fileId: "F-BOOK", key: "" });
    expect(() => parseSlackFileAddress(sheet, "uploaded_file")).toThrow();
    expect(() => parseSlackFileAddress(document, "spreadsheet_tab")).toThrow();
  });
  it.each(["file:", "file:Ri1CT09L=", "file:Rh", "file:_w", "file:A", "file:Ri1CT09L..", "channel:Ri1CT09L"])("refuses invalid/noncanonical/UTF8/arity address %s", (address) => {
    expect(() => parseSlackFileAddress(address, "uploaded_file")).toThrow();
  });
  it("refuses overlong or invalid UTF8 source components without truncating", () => {
    expect(() => slackFileAddress("F", "a".repeat(1025))).toThrow();
    expect(() => slackFileAddress("F".repeat(700), "a".repeat(1024))).toThrow();
    expect(() => slackFileAddress("F", "\ud800")).toThrow();
    expect(() => slackFileAddress("F\u0000")).toThrow();
  });
});
