import { describe, expect, it } from "vitest";
import type {
  SlackAttachment,
  SlackBlock,
  SlackBlockElement,
  SlackMessage,
} from "../src/modules/ingestion/sources/slack/slack-api.js";
import {
  SLACK_EMPTY_MESSAGE,
  SlackNames,
  isSlackSystemMessage,
  renderAuthor,
  renderBroadcast,
  renderDate,
  renderLink,
  renderMessageText,
  renderSlackMrkdwn,
  slackUserName,
  unescapeSlackText,
} from "../src/modules/ingestion/sources/slack/render.js";

/**
 * **Names, mentions and mrkdwn** — seam 3, pure functions and no HTTP.
 *
 * The `<…>` table gets **a row per row**, including the two the spec argues out in advance because
 * the natural implementation gets them wrong: the **pasted-URL equality** case, where a pipe does not
 * mean there is a label, and the **entity ordering**, which turns a literally typed mention into a
 * real one if the two steps are reversed.
 *
 * ⚠ What is deliberately *not* here: whether a name is *fetched* correctly, which is the Extractor's
 * and is proved against the fake workspace next door. And every case below is a claim about bytes.
 */

const NAMES = new SlackNames({
  users: new Map([
    ["U0DANA", "Sarah Chen"],
    ["U0BOB", "Bob Iyer"],
  ]),
  channels: new Map([["C0123", "deploys"]]),
  usergroups: new Map([["S0AB", "sre"]]),
});

/** A fresh directory per test that counts, because the miss counter is cumulative by design. */
function names(): SlackNames {
  return new SlackNames({
    users: new Map([["U0DANA", "Sarah Chen"]]),
    channels: new Map([["C0123", "deploys"]]),
    usergroups: new Map([["S0AB", "sre"]]),
  });
}

const rendered = (text: string, directory: SlackNames = NAMES): string => renderSlackMrkdwn(text, directory);

// ── The `<…>` table  ──────────────────────────────────────────────────────────────────

describe("the <…> table, a row per row [spec §7.3]", () => {
  it("renders a user mention from the directory", () => {
    expect(rendered("hello <@U0DANA>")).toBe("hello @Sarah Chen");
  });

  it("⚠ prefers the directory to the embedded label, which is a copy Slack froze at post time", () => {
    // Honouring the label would put one person under two names inside one file — the defect the whole
    // design exists to avoid — and for users the labelled form is deprecated besides.
    expect(rendered("hello <@U0DANA|dana>")).toBe("hello @Sarah Chen");
  });

  it("renders a channel mention from the directory, labelled or not", () => {
    expect(rendered("see <#C0123> and <#C0123|deploys-old>")).toBe("see #deploys and #deploys");
  });

  it("falls back to the embedded label for an id in neither directory", () => {
    expect(rendered("<@U0NEW|priya> in <#C0NEW|eng-oncall>")).toBe("@priya in #eng-oncall");
  });

  it("falls back to the raw id where there is no label either", () => {
    // Deterministic, distinguishable from a name, and it carries the durable identity.
    expect(rendered("<@U0NEW> in <#C0NEW>")).toBe("@U0NEW in #C0NEW");
  });

  it("renders a user group from the directory, labelled or not", () => {
    expect(rendered("cc <!subteam^S0AB> <!subteam^S0AB|@sre-old>")).toBe("cc @sre @sre");
  });

  it("⚠ keeps a user group's label verbatim, because Slack writes the sigil inside it", () => {
    // `usergroups.list` answers a bare `handle` while the embedded label is `@handle` — so the
    // resolved rung prepends the `@` and the label rung must not, or it renders `@@sre`.
    expect(rendered("cc <!subteam^S0NEW|@sre>")).toBe("cc @sre");
    expect(rendered("cc <!subteam^S0NEW>")).toBe("cc @S0NEW");
  });

  it("renders all three broadcasts, labelled or not, with the label ignored", () => {
    expect(rendered("<!here> <!channel|channel> <!everyone>")).toBe("@here @channel @everyone");
  });

  it("⚠⚠ renders a date from its fallback, verbatim, and never computes the tokens", () => {
    // The tokens are viewer-relative *by specification* — `{time}` depends on the reader's own clock
    // preference and `{date_short}` omits the year within six months of now — so computing them would
    // put a per-viewer, per-read value into a file and into its version, and `{date_pretty}` would
    // re-render every file every night for ever.
    expect(rendered("by <!date^1757260800^{date_short}^https://x.dev|Sep 7, 2026>")).toBe("by Sep 7, 2026");
    expect(rendered("by <!date^1757260800^{date_pretty}|tomorrow>")).toBe("by tomorrow");
  });

  it("renders a date with no fallback as ISO 8601 UTC", () => {
    expect(rendered("at <!date^1757260800^{time}>")).toBe("at 2025-09-07T16:00:00Z");
  });

  it("renders a labelled link as a markdown link", () => {
    expect(rendered("see <https://x.dev/pr/9|PR 9>")).toBe("see [PR 9](https://x.dev/pr/9)");
    expect(rendered("mail <mailto:a@b.dev|Email A>")).toBe("mail [Email A](mailto:a@b.dev)");
  });

  it("⚠⚠ renders a pasted URL as a bare autolink — a pipe does not mean there is a label", () => {
    // Slack returns a *typed* URL as the bare angle form and a *pasted* one with the URL repeated as
    // its own label. Without this row a Vault full of pasted links renders as `[https://…](https://…)`
    // throughout, which is every link in it.
    expect(rendered("<https://x.dev|https://x.dev>")).toBe("<https://x.dev>");
    expect(rendered("<https://x.dev>")).toBe("<https://x.dev>");
  });

  it("leaves anything else inside <…> verbatim, brackets and all", () => {
    expect(rendered("<not a link> <!unheard_of> <!unheard_of|x>")).toBe("<not a link> <!unheard_of> <!unheard_of|x>");
  });

  it("leaves an entity with no id at all verbatim rather than rendering a bare sigil", () => {
    expect(rendered("<@> <#> <!subteam^>")).toBe("<@> <#> <!subteam^>");
  });
});

// ── The order of the two steps  ───────────────────────────────────────────────────────

describe("⚠⚠ the substitution order, which is load-bearing [spec §7.3]", () => {
  it("⚠⚠ does not turn a literally typed mention into a real one", () => {
    // Somebody who types `<@U0DANA>` has it delivered as `&lt;@U0DANA&gt;`. Unescaping *first* would
    // hand step 1 a live entity and render their sentence as a mention of a real person — in an
    // agent-facing file, which is exactly where that must never happen.
    expect(rendered("I typed &lt;@U0DANA&gt; on purpose")).toBe("I typed <@U0DANA> on purpose");
  });

  it("⚠⚠ does not take a doubly-escaped entity down to a live angle bracket", () => {
    // Three sequential replaces in the wrong order take `&amp;lt;` to `&lt;` to `<`, manufacturing an
    // entity the sender never wrote. One alternation cannot, because a replacement is never rescanned.
    expect(rendered("&amp;lt;@U0DANA&amp;gt;")).toBe("&lt;@U0DANA&gt;");
  });

  it("unescapes Slack's three entities and nothing else", () => {
    expect(unescapeSlackText("R&amp;D &lt;3 &gt;_&lt; &quot;")).toBe('R&D <3 >_< &quot;');
  });

  it("unescapes an embedded label, which arrives escaped like the rest of the text", () => {
    expect(rendered("<https://x.dev|R&amp;D>")).toBe("[R&D](https://x.dev)");
  });

  it("⚠ substitutes uniformly, including inside a code span, with no fence tracking", () => {
    // Slack does not format inside inline code, so a mention typed in backticks arrives **escaped**
    // and step 1 cannot see it. An *unescaped* entity anywhere is one Slack itself linked.
    expect(rendered("`&lt;@U0DANA&gt;` beside <@U0DANA>")).toBe("`<@U0DANA>` beside @Sarah Chen");
  });
});

// ── Emphasis, which is not rewritten  ─────────────────────────────────────────────────

describe("entities are rewritten; emphasis is not [spec §7.3]", () => {
  it("leaves every mrkdwn delimiter exactly as Slack sent it", () => {
    // Slack escapes only three characters, so a delimiter and a literal are indistinguishable without
    // a parser Slack does not specify — and a regular expression over underscores corrupts
    // `snake_case`, which is in every engineering channel on earth. Accepted: single-asterisk bold
    // reads as italic in a markdown viewer.
    const written = "*bold* _italic_ ~strike~ `code` :tada: > quoted\n- a list\n```fenced```  snake_case  2*3  *.ts";
    expect(rendered(written)).toBe(written);
  });
});

// ── The name chain  ───────────────────────────────────────────────────────────────────

describe("which name is rendered [spec §7.2]", () => {
  it("⚠⚠ takes profile.display_name, then profile.real_name, then real_name", () => {
    expect(slackUserName({ profile: { display_name: "dana", real_name: "Dana W" }, real_name: "Dana Whitfield" })).toBe("dana");
    expect(slackUserName({ profile: { display_name: "", real_name: "Dana W" }, real_name: "Dana Whitfield" })).toBe("Dana W");
    expect(slackUserName({ profile: { display_name: "" }, real_name: "Dana Whitfield" })).toBe("Dana Whitfield");
    // A blank display name is what the only human in the live workspace has.
    expect(slackUserName({ profile: { display_name: "", real_name: "" }, real_name: "Alex" })).toBe("Alex");
  });

  it("answers nothing at all when every rung is blank, so the id renders instead", () => {
    expect(slackUserName({ id: "U0NEW", profile: {} })).toBeUndefined();
  });
});

describe("the author position [spec §7.2]", () => {
  const authored = (message: SlackMessage): string => renderAuthor(message, NAMES);

  it("⚠ carries the id beside the name, and only here", () => {
    expect(authored({ user: "U0DANA" })).toBe("Sarah Chen (U0DANA)");
    expect(rendered("cc <@U0DANA>")).toBe("cc @Sarah Chen");
  });

  it("renders an unresolved person as the bare id, without saying it twice", () => {
    expect(authored({ user: "U0NEW" })).toBe("@U0NEW");
  });

  it("⚠⚠ branches on `user` being absent, never on a bot marker being present", () => {
    // *(Measured: all 20 app-posted messages in the live workspace carry `user` **and** `bot_id`
    // **and** `app_id` **and** `bot_profile`, with no subtype.)* The natural bot-id-first
    // implementation names every one of them after the app instead of after the person who sent it.
    const throughTheApi: SlackMessage = {
      user: "U0DANA",
      bot_id: "B0DEPLOY",
      username: "Moat8 Vault Export",
      bot_profile: { name: "Moat8 Vault Export" },
    };
    expect(authored(throughTheApi)).toBe("Sarah Chen (U0DANA)");
  });

  it("takes a bot's name off the message — the profile, then the username, then the id", () => {
    // Never a lookup: it is already in the bytes the census digests, and *(measured)* the bot posting
    // 20 messages does not appear in the user directory at all, so a lookup could not have found it.
    expect(authored({ bot_id: "B0DEPLOY", bot_profile: { name: "Deploybot" }, username: "deploy" })).toBe("Deploybot (B0DEPLOY)");
    expect(authored({ bot_id: "B0DEPLOY", username: "deploy" })).toBe("deploy (B0DEPLOY)");
    expect(authored({ bot_id: "B0DEPLOY" })).toBe("@B0DEPLOY");
  });
});

// ── The miss counter  ────────────────────────────────────────────────────────────────

describe("the miss count, which is one number on the read's log line [spec §10.2]", () => {
  it("counts every lookup that fell through to a raw id, and nothing that resolved", () => {
    const directory = names();
    renderSlackMrkdwn("<@U0DANA> <@U0NEW> <#C0NEW> <!subteam^S0NEW> <!here> <https://x.dev>", directory);
    expect(directory.misses).toBe(3);
  });

  it("counts a whole degraded directory, which is what a missing decoration scope produces", () => {
    // A permanently missing `users:read` leaves the map empty on purpose: every lookup misses, the
    // raw id is what the file says, and its own digest covers it — so the corpus re-renders exactly
    // once when the scope is finally granted, in the direction of becoming correct.
    const degraded = new SlackNames({ users: new Map(), channels: new Map([["C0123", "deploys"]]), usergroups: new Map() });
    expect(renderSlackMrkdwn("<@U0DANA> and <@U0BOB> in <#C0123>", degraded)).toBe("@U0DANA and @U0BOB in #deploys");
    expect(degraded.misses).toBe(2);
  });
});

// ── The six primitives, called directly  ──────────────────────────────────────────────

describe("the six shared primitives", () => {
  it("declines an unknown broadcast rather than inventing a mention", () => {
    expect(renderBroadcast("nobody")).toBeUndefined();
  });

  it("declines a date it cannot place and has no fallback for", () => {
    expect(renderDate("not-a-timestamp")).toBeUndefined();
  });

  it("escapes a link label's brackets and takes the angle form for an awkward destination", () => {
    expect(renderLink("https://x.dev", "PR [9]")).toBe("[PR \\[9\\]](https://x.dev)");
    expect(renderLink("https://x.dev/a (b)", "there")).toBe("[there](<https://x.dev/a (b)>)");
  });
});

// ── The one front end this ticket builds ─────────────────────────────────────────────────────────

describe("a whole message, rendered", () => {
  it("reads like a sentence", () => {
    const message: SlackMessage = {
      ts: "1757000045.123400",
      user: "U0DANA",
      text:
        "<@U0BOB> can you look at <#C0123|deploys>? see <https://x.dev/pr/9|PR 9> — R&amp;D wants it by " +
        "<!date^1757260800^{date_short}|Sep 7, 2026>. cc <!subteam^S0AB|@sre> <!here>",
    };

    expect(renderAuthor(message, NAMES)).toBe("Sarah Chen (U0DANA)");
    expect(renderMessageText(message, NAMES)).toBe(
      "@Bob Iyer can you look at #deploys? see [PR 9](https://x.dev/pr/9) — R&D wants it by Sep 7, 2026. cc @sre @here",
    );
  });
});

// ── The composition ladder  ───────────────────────────────────────────────────────────

/** A rich-text block around one section's inline run — the shape Slack builds from a human's typing. */
const richText = (...elements: SlackBlockElement[]): SlackBlock => ({
  type: "rich_text",
  elements: [{ type: "rich_text_section", elements }],
});

const plain = (text: string): SlackBlockElement => ({ type: "text", text });

const section = (text: string): SlackBlock => ({ type: "section", text: { type: "mrkdwn", text } });

const ladder = (message: SlackMessage): string => renderMessageText(message, NAMES);

describe("the composition ladder [spec §7.4]", () => {
  it("renders text, then each allowlisted block in the array's own order", () => {
    expect(
      ladder({
        text: "deploy failed",
        blocks: [section("*checkout* is down"), { type: "header", text: { type: "plain_text", text: "Sev 1" } }],
      }),
    ).toBe("deploy failed\n\n*checkout* is down\n\nSev 1");
  });

  it("treats a whitespace-only text as blank, so the blocks are the body", () => {
    expect(ladder({ text: "   \n ", blocks: [section("the report")] })).toBe("the report");
  });

  it("⚠ suppresses rich text behind a non-blank text, because it restates it", () => {
    // Every *other* block was written in addition to whatever the app put in `text`, and the
    // relationship is unspecified — so a first-wins ladder would lose the commonest bot shape.
    expect(ladder({ text: "deploy failed", blocks: [richText(plain("deploy failed")), section("the report")] })).toBe(
      "deploy failed\n\nthe report",
    );
  });

  it("⚠⚠ suppresses text when it equals the blocks joined by single spaces — Slack synthesises it", () => {
    // The measured shape, verbatim: a header + section + context post with no top-level text came back
    // with the three block texts space-joined and no newlines. Duplication is the *default* for every
    // app that follows Slack's own accessibility guidance, not a rarity.
    expect(
      ladder({
        text: "R11 header &amp; &lt;plain&gt; section *body* with <@U0DANA> context note",
        blocks: [
          { type: "header", text: { type: "plain_text", text: "R11 header &amp; &lt;plain&gt;" } },
          section("section *body* with <@U0DANA>"),
          { type: "context", elements: [{ type: "plain_text", text: "context note" }] },
          { type: "divider" },
        ],
      }),
    ).toBe("R11 header & <plain>\n\nsection *body* with @Sarah Chen\n\ncontext note");
  });

  it("⚠⚠ lets rich text through when the equality fired — the two suppressions cannot both fire", () => {
    // The block-side rule is evaluated first. Once `text` is dropped there is no non-blank `text` for
    // the rich-text rule to hide behind, so the blocks are the body and the message renders once.
    expect(ladder({ text: "the whole report", blocks: [richText(plain("the whole report"))] })).toBe("the whole report");
  });

  it("⚠ falls back to text for a subtype with text and no blocks at all", () => {
    // A join line is exactly this shape (measured), and a missing block array is **not** an empty
    // render — reading it as one would turn every join in the corpus into the fixed sentence.
    expect(ladder({ subtype: "channel_join", text: "<@U0DANA> has joined the channel" })).toBe(
      "@Sarah Chen has joined the channel",
    );
  });

  it("puts the attachments after the blocks and the files line after the attachments", () => {
    expect(
      ladder({
        text: "incident",
        bot_id: "B0PAGER",
        blocks: [section("the report")],
        attachments: [{ text: "acknowledged by @oncall" }],
        files: [{ id: "F0AB", name: "p99.png" }],
      }),
    ).toBe(
      "incident\n\nthe report\n\nacknowledged by @oncall\n\nFile: p99.png (not exported: file contents are not held in this version)",
    );
  });

  it("renders the one fixed sentence when every rung produced nothing", () => {
    expect(ladder({ blocks: [{ type: "divider" }, { type: "actions", elements: [] }] })).toBe(SLACK_EMPTY_MESSAGE);
    expect(renderMessageText({ ts: "1757000045.123400", user: "U0DANA" }, NAMES)).toBe(SLACK_EMPTY_MESSAGE);
  });
});

// ── The block allowlist  ──────────────────────────────────────────────────────────────

describe("the block allowlist, which is closed [spec §7.5]", () => {
  it("renders a section's text object, then each field on its own line, and its accessory not at all", () => {
    expect(
      ladder({
        blocks: [
          {
            type: "section",
            text: { type: "mrkdwn", text: "checkout is down" },
            fields: [
              { type: "mrkdwn", text: "*Severity*" },
              { type: "plain_text", text: "P1" },
            ],
          },
        ],
      }),
    ).toBe("checkout is down\n*Severity*\nP1");
  });

  it("⚠ unescapes a plain-text object but never substitutes in it", () => {
    // Slack does not link mentions inside a `plain_text` object, so an unescaped `<@U…>` there is a
    // person's literal typing and rendering it as a mention would invent one.
    expect(ladder({ blocks: [{ type: "header", text: { type: "plain_text", text: "ask &lt;@U0DANA&gt; first" } }] })).toBe(
      "ask <@U0DANA> first",
    );
  });

  it("⚠ renders a header as a line of prose, never as a markdown heading", () => {
    // A `#` inside a day file competes with the file's own structure, where `#` is the day itself.
    expect(ladder({ blocks: [{ type: "header", text: { type: "plain_text", text: "Sev 1 — checkout" } }] })).toBe(
      "Sev 1 — checkout",
    );
  });

  it("renders a context block's text elements in order, with an image contributing its alt text", () => {
    expect(
      ladder({
        blocks: [
          {
            type: "context",
            elements: [
              { type: "image", alt_text: "a red graph", url: "https://files.slack.test/secret.png" },
              { type: "mrkdwn", text: "p99 since <@U0DANA> deployed" },
            ],
          },
        ],
      }),
    ).toBe("a red graph p99 since @Sarah Chen deployed");
  });

  it("renders a markdown block verbatim, because it is already the target language", () => {
    expect(ladder({ blocks: [{ type: "markdown", text: "# heading\n\n- a\n- b" }] })).toBe("# heading\n\n- a\n- b");
  });

  it("⚠ renders an image's and a video's title, alt text and description — and never the URL", () => {
    const rendered = ladder({
      blocks: [
        {
          type: "image",
          title: { type: "plain_text", text: "p99" },
          alt_text: "a red graph",
        },
        {
          type: "video",
          title: { type: "plain_text", text: "the postmortem" },
          description: { type: "plain_text", text: "12 minutes" },
        },
      ],
    });
    // A Slack-hosted URL is authenticated and expiring: bytes that move between passes for a file we
    // do not hold, which is a version input the census cannot see.
    expect(rendered).toBe("p99\na red graph\n\nthe postmortem\n12 minutes");
    expect(rendered).not.toContain("http");
  });

  it("⚠ renders a divider as nothing — it must not forge the separator between messages", () => {
    expect(ladder({ text: "one", blocks: [{ type: "divider" }] })).toBe("one");
    expect(ladder({ text: "one", blocks: [{ type: "divider" }] })).not.toContain("---");
  });

  it("renders the furniture and the file block as nothing", () => {
    for (const type of ["file", "actions", "input", "context_actions"]) {
      expect(ladder({ text: "one", blocks: [{ type, elements: [{ type: "button", text: "Approve" }] }] })).toBe("one");
    }
  });

  it("⚠ renders a block type that is not on the table as nothing, and it is not an error", () => {
    // Slack's own changelog says to expect undocumented elements, and the reference has grown from
    // about ten types to twenty-one. A denylist would admit every one Slack ships next, sight unseen.
    expect(ladder({ text: "one", blocks: [{ type: "data_visualization" }, { type: "task_card" }] })).toBe("one");
  });

  it("⚠⚠ never renders the block envelope's own id, which is regenerated on every read", () => {
    // 20 of 20 app-posted messages returned a different one on three reads seconds apart, with no
    // edits — the forbidden *input belonging to this read rather than to the object*, live today.
    const envelope = { type: "section", block_id: "aB3xQ", text: { type: "mrkdwn", text: "the report" } };
    expect(ladder({ blocks: [envelope as SlackBlock] })).toBe("the report");
  });
});

// ── The rich-text walk  ───────────────────────────────────────────────────────────────

const walked = (...containers: SlackBlockElement[]): string =>
  renderMessageText({ blocks: [{ type: "rich_text", elements: containers }] }, NAMES);

const run = (...elements: SlackBlockElement[]): SlackBlockElement => ({ type: "rich_text_section", elements });

describe("the rich-text walk [spec §7.5]", () => {
  it("⚠⚠ emits mrkdwn delimiters and not markdown ones", () => {
    // Otherwise the same message produces different bytes depending on which field the posting client
    // populated, and a Slack-side flip would re-render the whole corpus.
    expect(
      walked(
        run(
          { type: "text", text: "bold", style: { bold: true } },
          plain(" "),
          { type: "text", text: "ital", style: { italic: true } },
          plain(" "),
          { type: "text", text: "strk", style: { strike: true } },
          plain(" "),
          { type: "text", text: "cd", style: { code: true } },
        ),
      ),
    ).toBe("*bold* _ital_ ~strk~ `cd`");
  });

  it("emits nothing for the styles Slack names and never defines", () => {
    expect(walked(run({ type: "text", text: "plain", style: { highlight: true, underline: true } } as SlackBlockElement))).toBe(
      "plain",
    );
  });

  it("renders a bare link element, which carries no text key at all, as an autolink", () => {
    expect(walked(run({ type: "link", url: "https://x.dev/plain" }))).toBe("<https://x.dev/plain>");
  });

  it("⚠ appends the skin tone, which is a separate integer the name does not carry", () => {
    // Measured: `{"name":"wave","unicode":"1f44b-1f3fb","skin_tone":2}` — emitting `:name:` alone
    // yields `:wave:` where `message.text` carries `:wave::skin-tone-2:`.
    expect(walked(run({ type: "emoji", name: "wave", skin_tone: 2 }, plain(" and "), { type: "emoji", name: "tada" }))).toBe(
      ":wave::skin-tone-2: and :tada:",
    );
  });

  it("renders a colour verbatim and anything else as nothing", () => {
    expect(walked(run({ type: "color", value: "#2eb886" }, { type: "canvas_user_mention", text: "ignored" }))).toBe(
      "#2eb886",
    );
  });

  it("⚠⚠ never unescapes a text element, which arrives unescaped where message text does not", () => {
    // Unescaping here would corrupt a literal `&amp;` somebody typed — the measured asymmetry between
    // the two front ends, and the one place a shared unescape would be silently wrong.
    expect(walked(run(plain("a & b < c and a literal &amp; too")))).toBe("a & b < c and a literal &amp; too");
  });

  it("⚠ prefixes a quote with `> `, a space included, once per line", () => {
    // A known, recorded divergence of one space: Slack's serialiser emits the space while a
    // human-typed `>quoted` is preserved space-less in `text`, and the leading whitespace is not
    // recoverable from the block.
    expect(walked({ type: "rich_text_quote", elements: [plain("line one\nline two")] })).toBe("> line one\n> line two");
  });

  it("⚠ fences preformatted content inline, with no newlines, and drops the language hint", () => {
    expect(
      walked({ type: "rich_text_preformatted", elements: [plain("def f():\n    return 1")], language: "python" }),
    ).toBe("```def f():\n    return 1```");
  });

  it("⚠⚠ cycles the list markers with indent modulo three, four spaces per level", () => {
    // Flat markers disagree with `message.text` on **every** nested list — the single most valuable
    // result of the live write run, and the small square is two codepoints.
    expect(
      walked(
        { type: "rich_text_list", style: "bullet", indent: 0, elements: [run(plain("alpha"))] },
        { type: "rich_text_list", style: "bullet", indent: 1, elements: [run(plain("beta-one"))] },
        { type: "rich_text_list", style: "bullet", indent: 2, elements: [run(plain("deep-three"))] },
        { type: "rich_text_list", style: "bullet", indent: 3, elements: [run(plain("b3"))] },
      ),
    ).toBe("• alpha\n    ◦ beta-one\n        ▪︎ deep-three\n            • b3");
  });

  it("⚠⚠ cycles the ordered alphabets the same way and seeds them from a zero-based offset", () => {
    expect(
      walked(
        { type: "rich_text_list", style: "ordered", indent: 0, elements: [run(plain("first")), run(plain("second"))] },
        { type: "rich_text_list", style: "ordered", indent: 0, offset: 3, elements: [run(plain("offset-three-item"))] },
        { type: "rich_text_list", style: "ordered", indent: 1, offset: 2, elements: [run(plain("off-nested"))] },
        { type: "rich_text_list", style: "ordered", indent: 2, elements: [run(plain("o2-i")), run(plain("o2-ii"))] },
      ),
    ).toBe("1. first\n2. second\n4. offset-three-item\n    c. off-nested\n        i. o2-i\n        ii. o2-ii");
  });

  it("ignores the border field, which contributes nothing to Slack's own serialisation either", () => {
    expect(
      walked({ type: "rich_text_list", style: "bullet", indent: 0, border: 1, elements: [run(plain("alpha"))] }),
    ).toBe("• alpha");
  });

  it("joins adjacent containers with a single newline", () => {
    expect(walked(run(plain("intro")), { type: "rich_text_quote", elements: [plain("said")] })).toBe("intro\n> said");
  });
});

// ── Attachments  ──────────────────────────────────────────────────────────────────────

/** An attachment always rides a message with a bot id — see the second unfurl detector. */
const attached = (attachment: SlackAttachment, message: SlackMessage = {}): string =>
  renderMessageText({ bot_id: "B0PAGER", attachments: [attachment], ...message }, NAMES);

describe("attachments: in, secondary, additive [spec §7.6]", () => {
  it("renders the rows in order, with the title through the link primitive", () => {
    expect(
      attached({
        author_name: "PagerDuty",
        pretext: "cc <@U0DANA>",
        title: "Incident 4821",
        title_link: "https://pd.test/i/4821",
        text: "checkout p99 above 4s",
        fields: [
          { title: "Severity", value: "P1" },
          { title: "Service", value: "<#C0123>" },
        ],
        footer: "PagerDuty",
      }),
    ).toBe(
      [
        "PagerDuty",
        "cc @Sarah Chen",
        "[Incident 4821](https://pd.test/i/4821)",
        "checkout p99 above 4s",
        "Severity",
        "P1",
        "Service",
        "#deploys",
        "PagerDuty",
      ].join("\n"),
    );
  });

  it("renders its nested blocks through the same allowlist, with no new machinery", () => {
    expect(attached({ blocks: [section("the report"), { type: "divider" }] })).toBe("the report");
  });

  it("⚠ unescapes the two title fields but never substitutes in them", () => {
    // Slack escapes them and they cannot contain markup, so an unescaped `<…>` there is a person's
    // literal typing rather than a mention of a real colleague.
    expect(attached({ title: "R&amp;D &lt;@U0DANA&gt;", fields: [{ title: "a &amp; b", value: "<@U0DANA>" }] })).toBe(
      "R&D <@U0DANA>\na & b\n@Sarah Chen",
    );
  });

  it("renders fallback only when every other row is empty", () => {
    expect(attached({ fallback: "checkout p99 above 4s" })).toBe("checkout p99 above 4s");
    expect(attached({ text: "the body", fallback: "the summary" })).toBe("the body");
  });

  it("refuses the colour, the image and thumbnail URLs, and the attachment's own timestamp", () => {
    const rendered = attached({
      color: "danger",
      image_url: "https://files.slack.test/a.png",
      thumb_url: "https://files.slack.test/t.png",
      ts: "1757000000.000000",
      text: "the body",
    } as SlackAttachment);
    // An agent reading *danger* as content is worse than not having it, and the two URLs point at
    // bytes we do not hold.
    expect(rendered).toBe("the body");
  });

  it("⚠ drops an attachment carrying any of the five unfurl markers", () => {
    for (const marker of [
      { service_name: "GitHub" },
      { from_url: "https://x.dev/a" },
      { original_url: "https://x.dev/a" },
      { is_msg_unfurl: true },
      { is_app_unfurl: true },
    ]) {
      expect(attached({ title: "Somebody's page title", ...marker }, { text: "look at this" })).toBe("look at this");
    }
  });

  it("⚠ drops every attachment on a message with no bot id and no app id", () => {
    // No Slack client lets a person author one, so it is an unfurl by construction — and this guard
    // needs no undocumented field at all.
    expect(
      renderMessageText({ text: "look at this", user: "U0DANA", attachments: [{ title: "a page" }] }, NAMES),
    ).toBe("look at this");
  });

  it("⚠⚠ does not read that guard backwards — a bot id beside a user is not a bot", () => {
    // A person's own message routinely carries both ids when it is sent through the Web API, so the
    // converse is measurably false and must never become a bot detector.
    expect(
      renderMessageText(
        { text: "posted through the API", user: "U0DANA", bot_id: "B0API", app_id: "A0API", attachments: [{ text: "kept" }] },
        NAMES,
      ),
    ).toBe("posted through the API\n\nkept");
  });
});

// ── Files, and the empty message  ─────────────────────────────────────────────────────

describe("a message's files are named, never held [spec §7.7]", () => {
  it("names each file and says why it is not exported, one line each", () => {
    expect(
      ladder({
        text: "here they are",
        files: [
          { id: "F0AB", name: "p99.png", mimetype: "image/png", size: 84213 },
          { id: "F0CD", title: "Renewal Q3", mimetype: "application/pdf" },
        ],
      }),
    ).toBe(
      "here they are\n\nFile: p99.png (not exported: file contents are not held in this version)\n" +
        "File: Renewal Q3 (not exported: file contents are not held in this version)",
    );
  });

  it("⚠ makes a file Slack hid behind its own limit one more reason string, not a second shape", () => {
    expect(ladder({ files: [{ id: "F0AB", name: "old.png", mode: "hidden_by_limit" }] })).toBe(
      "File: old.png (not exported: hidden by the workspace's file limit)",
    );
  });

  it("⚠⚠ never renders a private URL, which is authenticated and expiring", () => {
    const rendered = ladder({
      files: [{ id: "F0AB", name: "p99.png", url_private: "https://files.slack.test/secret?t=xoxe" }],
    } as unknown as SlackMessage);
    expect(rendered).not.toContain("https");
    expect(rendered).toBe("File: p99.png (not exported: file contents are not held in this version)");
  });

  it("names a file the payload gave no name for by its id rather than dropping it", () => {
    expect(ladder({ files: [{ id: "F0AB" }] })).toBe(
      "File: F0AB (not exported: file contents are not held in this version)",
    );
  });
});

// ── The two front ends, byte for byte  ──────────────────────────────────────────

describe("⚠⚠ the two front ends agree byte for byte, and that is a table [spec §7.5]", () => {
  /** The same message, said twice: once as Slack's `text`, once as the blocks Slack builds from it. */
  const bothWays: readonly { readonly what: string; readonly text: string; readonly elements: SlackBlockElement[] }[] = [
    { what: "a user mention", text: "<@U0DANA>", elements: [{ type: "user", user_id: "U0DANA" }] },
    { what: "an unresolved user", text: "<@U0NEW>", elements: [{ type: "user", user_id: "U0NEW" }] },
    { what: "a channel mention", text: "<#C0123>", elements: [{ type: "channel", channel_id: "C0123" }] },
    { what: "a user group", text: "<!subteam^S0AB>", elements: [{ type: "usergroup", usergroup_id: "S0AB" }] },
    { what: "a broadcast", text: "<!here>", elements: [{ type: "broadcast", range: "here" }] },
    {
      what: "a date with a fallback",
      text: "<!date^1757260800^{date_short}|Sep 7, 2026>",
      elements: [{ type: "date", timestamp: 1757260800, fallback: "Sep 7, 2026" }],
    },
    {
      what: "a labelled link",
      text: "<https://x.dev/pr/9|PR 9>",
      elements: [{ type: "link", url: "https://x.dev/pr/9", text: "PR 9" }],
    },
    { what: "a pasted link", text: "<https://x.dev/plain>", elements: [{ type: "link", url: "https://x.dev/plain" }] },
    { what: "an emoji", text: ":tada:", elements: [{ type: "emoji", name: "tada" }] },
    { what: "bold", text: "*bold*", elements: [{ type: "text", text: "bold", style: { bold: true } }] },
    { what: "inline code", text: "`cd`", elements: [{ type: "text", text: "cd", style: { code: true } }] },
    {
      what: "an ampersand",
      text: "a &amp; b &lt; c",
      elements: [plain("a & b < c")],
    },
    {
      what: "a whole sentence",
      text: "<@U0DANA> in <#C0123> — R&amp;D by <!date^1757260800^{date}|Sep 7, 2026>",
      elements: [
        { type: "user", user_id: "U0DANA" },
        plain(" in "),
        { type: "channel", channel_id: "C0123" },
        plain(" — R&D by "),
        { type: "date", timestamp: 1757260800, fallback: "Sep 7, 2026" },
      ],
    },
  ];

  for (const { what, text, elements } of bothWays) {
    it(`renders ${what} the same through either path, and once when the message carries both`, () => {
      expect(ladder({ blocks: [richText(...elements)] })).toBe(ladder({ text }));
      // ⚠ And the message Slack actually returns — **both** fields populated, because Slack
      // synthesises `text` from the blocks — renders the content exactly once.
      expect(ladder({ text, blocks: [richText(...elements)] })).toBe(ladder({ text }));
    });
  }

  it("⚠ pins the one space after a quote marker as an expected divergence, not a drift", () => {
    // Slack's serialiser emits `> ` while a human-typed `>quoted` is preserved space-less in `text`,
    // and the leading whitespace is not recoverable from the block. The only one of its kind.
    expect(ladder({ text: "&gt;quoted line" })).toBe(">quoted line");
    expect(walked({ type: "rich_text_quote", elements: [plain("quoted line")] })).toBe("> quoted line");
  });
});

// ── The three subtypes that render as one line  ───────────────────────────────────────

describe("⚠ the compact system line applies to exactly three subtypes [spec §8.3]", () => {
  it("names a join, a leave and a rename", () => {
    for (const subtype of ["channel_join", "channel_leave", "channel_name"]) {
      expect(isSlackSystemMessage({ subtype })).toBe(true);
    }
  });

  it("keeps the full shape for an ordinary message and for every other subtype", () => {
    // The list is closed because each of the three is a fact about membership or naming whose text
    // already names the actor. The four administrative-looking subtypes carry authored content.
    expect(isSlackSystemMessage({})).toBe(false);
    for (const subtype of ["file_share", "me_message", "thread_broadcast", "bot_message", "tombstone", "channel_purpose"]) {
      expect(isSlackSystemMessage({ subtype })).toBe(false);
    }
  });
});
