import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tokenAuthorizer } from "../src/modules/ingestion/credential-authorizer.js";
import type { CensusEntry, CensusExtractor, ExtractorContext } from "../src/modules/ingestion/source-plugin.js";
import { RuntimeSourceSession } from "../src/modules/ingestion/source-session.js";
import { SLACK_SOURCE_TYPE, type SlackConfig, slackConfigSchema } from "../src/modules/ingestion/sources/slack/config.js";
import { classifySlackError } from "../src/modules/ingestion/sources/slack/errors.js";
import { slackExtractor } from "../src/modules/ingestion/sources/slack/extractor.js";
import { SLACK_WORKSPACE_KIND, type SlackRaw } from "../src/modules/ingestion/sources/slack/raw.js";
import { browseSlack, slackChannelsToRead } from "../src/modules/ingestion/sources/slack/selection.js";
import { SlackApi, type SlackConversation } from "../src/modules/ingestion/sources/slack/slack-api.js";
import { defineSlackSource, slackSource } from "../src/modules/ingestion/sources/slack/slack.js";
import { FetchHttpTransport } from "../src/modules/ingestion/transport.js";
import { type FakeSlack, startFakeSlack } from "./support/fake-slack.js";

/**
 * **Choosing channels: the read law, and the flat picker that fills it**.
 *
 * Three questions, and each is answered against the fake workspace rather than against a stub:
 *
 * 1. **What does a pass read?** Everything the listing returns, until somebody narrows it — and then
 *    the selection **filtered to what the listing returned**, which is the exact inverse of
 *    Calendar's *absence never suppresses a call*.
 * 2. **What does a stale selection cost?** A pass that ends up with no channel to read is
 *    `markIncomplete`, never a complete census over nothing. The guard is on **channels read**, so a
 *    channel that legitimately holds nothing still earns the permit.
 * 3. **What can a person see in the picker?** Id, name, kind, and whether it has children — and
 *    nothing else, which is why a private channel, an archived one and one nobody has opened are
 *    indistinguishable on that screen.
 *
 * ⚠ Read `support/fake-slack.ts`'s header for what a fake workspace can and cannot prove. The
 * property this file leans on hardest is its `channel_not_found` in an HTTP `200`.
 */

const CONNECTION_ID = "018f5b3c-0000-7000-8000-00000000f32f";
const TEAM_ID = "T024BE7LD";
const NOW = Date.UTC(2026, 2, 5, 11, 30, 0);

let slack: FakeSlack;
let extractor: CensusExtractor<SlackConfig, SlackRaw>;
let selection: string[];

function seedWorkspace(): void {
  slack.addChannel({ id: "C-ALERTS", name: "eng-alerts" });
  slack.addChannel({ id: "C-SOCIAL", name: "social", isPrivate: true });
  slack.addChannel({ id: "C-OLD", name: "retired", isArchived: true });

  slack.post({ channelId: "C-ALERTS", ts: tsOf("2026-03-04T09:43:32.918329Z"), user: "U-DANA", text: "the deploy is out" });
  slack.post({ channelId: "C-SOCIAL", ts: tsOf("2026-03-04T12:00:00.000000Z"), user: "U-PRIYA", text: "lunch?" });
  slack.post({ channelId: "C-OLD", ts: tsOf("2026-03-03T12:00:00.000000Z"), user: "U-DANA", text: "sealed" });
}

function tsOf(iso: string): string {
  const millis = Date.parse(`${iso.slice(0, 23)}Z`);
  const micros = iso.slice(23, 26) || "000";
  return `${Math.floor(millis / 1000)}.${String(millis % 1000).padStart(3, "0")}${micros}`;
}

beforeEach(async () => {
  slack = await startFakeSlack();
  slack.teamId = TEAM_ID;
  slack.historyPageSize = 999;
  slack.listPageSize = 200;
  extractor = slackExtractor(slack.endpoints, () => NOW);
  selection = [];
  seedWorkspace();
});

afterEach(async () => {
  await slack?.close();
});

function session(): RuntimeSourceSession {
  return new RuntimeSourceSession({
    sourceType: SLACK_SOURCE_TYPE,
    connectionId: CONNECTION_ID,
    cursor: undefined,
    mode: "full",
    signal: new AbortController().signal,
    http: new FetchHttpTransport({ allowedHosts: [slack.host], authorize: tokenAuthorizer(slackSource.authKind, "xoxp-a-user-token") }),
  });
}

function context(): ExtractorContext<SlackConfig> {
  return {
    config: slackConfigSchema.parse({ selection }),
    connectionId: CONNECTION_ID,
    cursor: undefined,
    pathName: null,
    mode: "full",
    providerAccountId: TEAM_ID,
  };
}

async function runCensus(): Promise<{
  readonly entries: readonly CensusEntry[];
  readonly session: RuntimeSourceSession;
}> {
  const opened = session();
  const walk = await extractor.census(opened, context());
  const entries: CensusEntry[] = [];
  if (walk !== undefined) for await (const entry of walk) entries.push(entry);
  return { entries, session: opened };
}

/**
 * Which channels the census named anything for.
 *
 * ⚠ The roster is skipped rather than sliced: its id is the bare team id and carries no colon, so a
 * blind split would report a channel named after a truncated workspace.
 */
const channelsNamed = (entries: readonly CensusEntry[]): string[] => [
  ...new Set(
    entries
      .filter((entry) => entry.kind !== SLACK_WORKSPACE_KIND)
      .map((entry) => entry.sourceObjectId.slice(0, entry.sourceObjectId.lastIndexOf(":"))),
  ),
];

const historyCalls = (): string[] =>
  slack.requests.filter((request) => request.startsWith("conversations.history")).map((request) => {
    const channel = new URLSearchParams(request.slice(request.indexOf("?"))).get("channel");
    return channel ?? "";
  });

// ── The read law ─────────────────────────────────────────────────────────────────────────────────

describe("the read law [spec §4.2]", () => {
  it("reads every channel the listing returns when no selection is set", async () => {
    // An empty selection is the whole corpus, and the picker is unreachable before a Connection
    // exists — so *connected and syncing nothing* is a state this Source cannot be in.
    const { entries } = await runCensus();

    expect(channelsNamed(entries).sort()).toEqual(["C-ALERTS", "C-OLD", "C-SOCIAL"]);
  });

  it("reads only the selected channels, and does not call the others at all", async () => {
    selection = ["C-ALERTS"];
    const { entries } = await runCensus();

    expect(channelsNamed(entries)).toEqual(["C-ALERTS"]);
    expect(historyCalls()).toEqual(["C-ALERTS"]);
  });

  it("lists on every pass whether or not a selection is set", async () => {
    // Absence from the listing is the **only** way this Source learns a channel is gone, so a pass
    // that trusted a stored selection instead of listing would never retire anything.
    selection = ["C-ALERTS"];
    await runCensus();

    expect(slack.requests.filter((request) => request.startsWith("conversations.list")).length).toBeGreaterThan(0);
  });

  it("⚠⚠ never calls a selected channel the listing did not return", async () => {
    // The exact inverse of Calendar's *absence never suppresses a call*. Calling an absent channel
    // only answers `channel_not_found` — a wasted call per stale id per pass.
    selection = ["C-ALERTS", "C-GONE"];
    const { entries, session: opened } = await runCensus();

    expect(historyCalls()).toEqual(["C-ALERTS"]);
    expect(channelsNamed(entries)).toEqual(["C-ALERTS"]);
    // And the pass is complete: a stale id is not a hole in the bytes, it is a channel that retires.
    expect(opened.incompleteReasons).toEqual([]);
  });

  it("⚠⚠ marks a pass incomplete when every selected channel has gone", async () => {
    // Without this, a wholly stale selection would present as a **complete census over nothing** and
    // reconciliation would empty the Connection — the one shape this design exists to make
    // unreachable, arriving through the selection rather than through a failed listing.
    selection = ["C-GONE", "C-ALSO-GONE"];
    const { entries, session: opened } = await runCensus();

    // ⚠ The roster is still named — it is the listing, and the listing came back fine. What withholds
    // the deletion permit is `markIncomplete` on channels *read*, never an empty entry list.
    expect(channelsNamed(entries)).toEqual([]);
    expect(opened.incompleteReasons.length).toBeGreaterThan(0);
  });

  it("earns the permit for a selection of one channel that legitimately holds nothing", async () => {
    // ⚠ The guard is on **channels read**, never on objects emitted. A quiet channel is a Connection
    // that should hold nothing, and refusing the permit for it would freeze retirement on a
    // workspace that is simply idle.
    slack.addChannel({ id: "C-QUIET", name: "quiet" });
    selection = ["C-QUIET"];
    const { entries, session: opened } = await runCensus();

    expect(channelsNamed(entries)).toEqual([]);
    expect(opened.incompleteReasons).toEqual([]);
  });

  it("deduplicates a repeated id, so no channel is walked twice", async () => {
    // The config is a `PUT` of whatever a client sent. A repeated id would be twice the history
    // calls and two census entries carrying one `sourceObjectId`.
    selection = ["C-ALERTS", "C-ALERTS"];
    const { entries } = await runCensus();

    expect(historyCalls()).toEqual(["C-ALERTS"]);
    expect(entries.filter((entry) => entry.kind !== SLACK_WORKSPACE_KIND)).toHaveLength(1);
  });

  it("retires a channel that has left the listing, with no branch for why it left", async () => {
    // Deleted, removed-from-a-private-channel and a selected id that never existed are one answer:
    // the next complete pass simply stops naming it. Archived is the case that does **not** happen —
    // it stays listed, so nothing changes and the archive stays.
    slack.removeChannel("C-SOCIAL");
    const { entries, session: opened } = await runCensus();

    expect(channelsNamed(entries).sort()).toEqual(["C-ALERTS", "C-OLD"]);
    // No `markIncomplete` on absence: that would be the permanent freeze, arriving by the other door.
    expect(opened.incompleteReasons).toEqual([]);
  });

  it("keeps an archived channel in the corpus, because archiving is when its history stops changing", async () => {
    const { entries } = await runCensus();

    expect(channelsNamed(entries)).toContain("C-OLD");
  });
});

// ── The law as a pure function, where the two empties are decided ─────────────────────────────────

describe("slackChannelsToRead", () => {
  const listed = (...ids: string[]): ReadonlyMap<string, SlackConversation> =>
    new Map(ids.map((id) => [id, { id, name: id.toLowerCase() }]));

  it("answers the whole listing for an empty selection", () => {
    expect(slackChannelsToRead(listed("a", "b"), []).map((channel) => channel.id)).toEqual(["a", "b"]);
  });

  it("answers the intersection, in the listing's own order", () => {
    expect(slackChannelsToRead(listed("a", "b", "c"), ["c", "a"]).map((channel) => channel.id)).toEqual(["a", "c"]);
  });

  it("answers nothing when a selection has gone entirely stale, and that is the caller's problem", () => {
    // ⚠ It does **not** fall back to everything. *This selection is stale* and *there is no
    // selection* are opposite instructions, and answering the corpus for the first would silently
    // re-widen a Connection somebody had narrowed.
    expect(slackChannelsToRead(listed("a"), ["z"])).toEqual([]);
  });
});

// ── The browse arm ───────────────────────────────────────────────────────────────────────────────

describe("browse [spec §4.3]", () => {
  const browse = (nodeId: string | null, pageToken?: string) =>
    browseSlack(new SlackApi(session(), slack.endpoints), nodeId, pageToken);

  it("offers one flat page of channels, every node a leaf", async () => {
    const page = await browse(null);

    expect(page.nodes).toEqual([
      { id: "C-ALERTS", name: "eng-alerts", kind: "file", hasChildren: false },
      { id: "C-SOCIAL", name: "social", kind: "file", hasChildren: false },
      { id: "C-OLD", name: "retired", kind: "file", hasChildren: false },
    ]);
  });

  it("⚠ shows a private, an archived and an ordinary channel identically", async () => {
    // A browse node may carry only id, name, kind and whether it has children — adding a field is a
    // port change for **every** Source. So there is no badge, and there must not be a decorated name
    // either: if channel names turn out not to be unique across public and private (which is lore,
    // not citation), the repair is a port field.
    const page = await browse(null);

    expect(new Set(page.nodes.map((node) => node.kind))).toEqual(new Set(["file"]));
    expect(JSON.stringify(page.nodes)).not.toMatch(/private|archived/i);
  });

  it("spells out the same two listing parameters the census does", async () => {
    // ⚠ One spelling of them, in `SlackApi`, so the picker cannot offer a corpus the walk does not
    // read: a browse that inherited Slack's default `types` would show public channels only, and a
    // person would narrow to a set that silently excluded every private channel they are in.
    await browse(null);

    const listing = slack.requests.find((request) => request.startsWith("conversations.list")) ?? "";
    expect(listing).toContain("types=public_channel%2Cprivate_channel");
    expect(listing).toContain("exclude_archived=false");
    expect(listing).toContain("limit=200");
  });

  it("mints node ids a browse route cannot refuse, which is why the selection holds ids and not names", async () => {
    // The route refuses a node id carrying a quote, a backslash, whitespace or a control character
    // [`connections.controller.ts`, `FORBIDDEN_IN_A_PROVIDER_ID`]. A channel id is safe by
    // construction; a channel *name* is a value a person chose, and `#all hands` would be refused
    // before the plugin ever saw it.
    const page = await browse(null);

    expect(page.nodes.every((node) => !/["'`\\\s\u0000-\u001f\u007f]/.test(node.id))).toBe(true);
  });

  it("is one listing call, and passes Slack's own cursor back verbatim as the page token", async () => {
    slack.listPageSize = 2;

    const first = await browse(null);
    const second = await browse(null, first.nextPageToken);

    expect(first.nodes).toHaveLength(2);
    expect(first.nextPageToken).toBeDefined();
    expect(second.nodes.map((node) => node.id)).toEqual(["C-OLD"]);
    // The listing's last page carries an **empty** cursor rather than omitting it, and `nextCursorOf`
    // reads both as one terminator.
    expect(second.nextPageToken).toBeUndefined();
    expect(slack.requests.filter((request) => request.startsWith("conversations.list"))).toHaveLength(2);
  });

  it("resolves one channel to an empty child list, at one conversations.info", async () => {
    const page = await browse("C-ALERTS");

    expect(page).toEqual({ nodes: [], nextPageToken: undefined });
    expect(slack.requests.filter((request) => request.startsWith("conversations.info"))).toHaveLength(1);
    // Nothing optional is asked for: the member count is rendered nowhere and reaches no node.
    expect(slack.requests.find((request) => request.startsWith("conversations.info"))).not.toContain("num_members");
  });

  it("⚠⚠ throws a channel the workspace no longer has, and the classifier calls it skippable", async () => {
    // This is the whole of *kept and reported*: the route catches this, answers a `200` with an empty
    // page and the id in `unresolvable`, and the selection is **not** edited — so a channel a person
    // is re-invited to comes back on its own.
    const thrown = await browse("C-GONE").then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(thrown).toBeDefined();
    expect(classifySlackError(thrown).kind).toBe("itemGone");
  });

  it("is declared by the plugin, so the browse route serves it rather than answering 404", () => {
    expect(defineSlackSource(slack.endpoints, () => NOW).selection).not.toBeNull();
  });
});
