import { describe, expect, it } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import type { Entity } from "../src/modules/ingestion/entity.js";
import { unrenderedCount } from "../src/modules/ingestion/sources/telegram/normalizer.js";
import type { TelegramRaw } from "../src/modules/ingestion/sources/telegram/raw.js";
import { telegramSource } from "../src/modules/ingestion/sources/telegram/telegram.js";
import {
  ANONYMOUS_PLACEHOLDER,
  DANA,
  LENA,
  OPS,
  PRIYA,
  type StoredInput,
  TOMAS,
  aMessage,
  aTelegramDay,
  aTelegramDayRaw,
  over,
  renderFailureInputs,
  unix,
  workedDayInputs,
} from "./support/telegram-day.js";
import { type ReadDay, type ReadEntry, isOurBracketLine, readTelegramDay } from "./support/telegram-day-reader.js";

/**
 * **One message's grammar, row by row**.
 *
 * Each row is a Telegram message as the webhook would receive it, through the webhook's reader, the
 * Normalizer and the real Exporter — then read back by the reference reader, so a row asserts what an
 * agent reading the file sees: the sender, the header lines, the body. The golden cases hold whole
 * files; these hold the rows a golden would bury.
 */

const exporter = new Exporter();

function fileOf(entity: Entity<TelegramRaw>): string {
  const [file] = exporter.export(entity, telegramSource.normalizer);
  if (file === undefined) throw new Error("the day landed as no file");
  return Buffer.from(file.content ?? new Uint8Array()).toString("utf8");
}

/** The one entry a single message renders as. */
function entryOf(fields: Readonly<Record<string, unknown>>, chat: Readonly<Record<string, unknown>> = OPS): ReadEntry {
  const day = readTelegramDay(fileOf(aTelegramDay([{ message: aMessage(100, "2026-03-04T12:00:00Z", fields, chat) }])));
  const [entry, ...more] = day.entries;
  if (entry === undefined || more.length > 0) throw new Error(`one message rendered as ${day.entries.length} entries`);
  return entry;
}

function messageOf(fields: Readonly<Record<string, unknown>>, chat?: Readonly<Record<string, unknown>>): ReadEntry & { kind: "message" } {
  const entry = entryOf(fields, chat);
  if (entry.kind !== "message") throw new Error(`an event, not an entry: ${entry.text}`);
  return entry;
}

const headerOf = (entry: ReadEntry & { kind: "message" }, name: string): string | undefined =>
  entry.header.find(([header]) => header === name)?.[1];

const FORUM = { ...OPS, is_forum: true };

describe("the sender, as of the message", () => {
  it.each([
    ["a person with a username", { from: PRIYA }, "Priya Raman (@priya_r, id 5550000001)"],
    ["a person without one", { from: TOMAS }, "Tomás Ibarra (id 5550000002)"],
    ["a bot", { from: { id: 7_000_000_099, is_bot: true, first_name: "Deploy Bot" } }, "Deploy Bot (bot 7000000099)"],
    ["an empty first name", { from: { id: 5_550_000_070, is_bot: false, first_name: "  " } }, "(no name) (id 5550000070)"],
    [
      "names with runs of whitespace and a line break",
      { from: { id: 5_550_000_071, is_bot: false, first_name: " Ana \n Maria ", last_name: "de\tSouza" } },
      "Ana Maria de Souza (id 5550000071)",
    ],
    ["an anonymous admin", { from: ANONYMOUS_PLACEHOLDER, sender_chat: OPS }, "anonymous admin"],
    [
      "an anonymous admin with a title",
      { from: ANONYMOUS_PLACEHOLDER, sender_chat: OPS, author_signature: "Ops lead" },
      'anonymous admin · signed "Ops lead"',
    ],
    [
      "a channel, signed",
      {
        from: { id: 136_817_688, is_bot: true, first_name: "Channel" },
        sender_chat: { id: -1_009_876_543_210, type: "channel", title: "Northwind Status" },
        author_signature: "Dana",
      },
      'Northwind Status (channel, id -1009876543210) · signed "Dana"',
    ],
  ])("%s", (_, fields, sender) => {
    expect(messageOf({ ...fields, text: "x" }).sender).toBe(sender);
  });
});

describe("replies, quotes, forwards and edits", () => {
  const parent = aMessage(90, "2026-03-04T11:00:00Z", { from: PRIYA, text: "the parent" });

  it.each([
    ["a parent's text", { reply_to_message: parent }, 'msg 90 · Priya Raman · "the parent"'],
    [
      "a parent's text past 80 code points, clipped with … and never inside an emoji",
      { reply_to_message: { ...parent, text: `${"👋".repeat(79)}ab\n\ncd` } },
      `msg 90 · Priya Raman · "${"👋".repeat(79)}a…"`,
    ],
    [
      "quotes and backslashes in the excerpt, JSON-escaped on one line",
      { reply_to_message: { ...parent, text: 'say "hi"\\now' } },
      'msg 90 · Priya Raman · "say \\"hi\\"\\\\now"',
    ],
    [
      "a parent's caption",
      { reply_to_message: { ...aMessage(91, "2026-03-04T11:00:00Z", { from: LENA, photo: [], caption: "the chart" }) } },
      'msg 91 · Lena Vogt · "the chart"',
    ],
    [
      "a parent with neither: its bracket kind",
      { reply_to_message: aMessage(92, "2026-03-04T11:00:00Z", { from: LENA, voice: { file_id: "AwACAgVoice" } }) },
      "msg 92 · Lena Vogt · [voice message]",
    ],
    [
      "a service parent",
      { reply_to_message: aMessage(93, "2026-03-04T11:00:00Z", { from: LENA, new_chat_title: "Ops" }) },
      "msg 93 · Lena Vogt · [service message]",
    ],
    [
      "a parent of a shape v1 does not keep",
      { reply_to_message: aMessage(94, "2026-03-04T11:00:00Z", { from: LENA, game: { title: "x" } }) },
      "msg 94 · Lena Vogt · [unsupported message: game]",
    ],
    [
      "an anonymous admin's parent",
      { reply_to_message: aMessage(95, "2026-03-04T11:00:00Z", { from: ANONYMOUS_PLACEHOLDER, sender_chat: OPS, text: "t" }) },
      'msg 95 · anonymous admin · "t"',
    ],
    [
      "a quote, clipped to 200 code points, in place of the excerpt",
      { reply_to_message: parent, quote: { text: `${"q".repeat(199)}\n rest`, position: 0 } },
      `msg 90 · Priya Raman · quoting "${"q".repeat(199)} "`,
    ],
    [
      "a reply to another chat with no chat of its own",
      { external_reply: { origin: { type: "hidden_user", sender_user_name: "Sam", date: unix("2026-03-01T00:00:00Z") } } },
      "another chat · Sam (hidden user)",
    ],
    [
      "a reply to a channel's post, quoting it",
      {
        external_reply: {
          origin: {
            type: "channel",
            chat: { id: -1_009_876_543_210, type: "channel", title: "Northwind Status" },
            message_id: 88,
            date: unix("2026-03-03T22:10:00Z"),
          },
          chat: { id: -1_009_876_543_210, type: "channel", title: "Northwind Status" },
          message_id: 88,
        },
        quote: { text: "failover", position: 0 },
      },
      'another chat · Northwind Status (channel, id -1009876543210) · msg 88 · msg 88 in Northwind Status (id -1009876543210) · quoting "failover"',
    ],
  ])("%s", (_, fields, reply) => {
    expect(headerOf(messageOf({ from: TOMAS, text: "x", ...fields }), "reply")).toBe(reply);
  });

  it("draws no reply line for the topic root every forum topic message carries, and one for a real reply", () => {
    const root = aMessage(27, "2026-03-01T00:00:00Z", { from: PRIYA, forum_topic_created: { name: "Releases", icon_color: 1 } });
    const inTopic = { from: TOMAS, text: "x", message_thread_id: 27, is_topic_message: true };
    expect(headerOf(messageOf({ ...inTopic, reply_to_message: root }, FORUM), "reply")).toBeUndefined();
    // The root by its id alone, without the creation it usually carries.
    expect(headerOf(messageOf({ ...inTopic, reply_to_message: { ...root, forum_topic_created: undefined } }, FORUM), "reply")).toBeUndefined();
    // A real reply inside a topic, and one in General (no thread id at all).
    expect(headerOf(messageOf({ ...inTopic, reply_to_message: parent }, FORUM), "reply")).toBe('msg 90 · Priya Raman · "the parent"');
    expect(headerOf(messageOf({ from: TOMAS, text: "x", reply_to_message: parent }, FORUM), "reply")).toBe(
      'msg 90 · Priya Raman · "the parent"',
    );
    // A reply to another chat from inside a topic carries the root too: the root goes, the reply stays.
    const elsewhere = { origin: { type: "hidden_user", sender_user_name: "Sam", date: unix("2026-03-01T00:00:00Z") } };
    expect(headerOf(messageOf({ ...inTopic, reply_to_message: root, external_reply: elsewhere }, FORUM), "reply")).toBe(
      "another chat · Sam (hidden user)",
    );
    // Outside a forum, a thread id names a reply thread, and its parent is a reply like any other.
    expect(headerOf(messageOf({ from: TOMAS, text: "x", message_thread_id: 90, reply_to_message: parent }), "reply")).toBe(
      'msg 90 · Priya Raman · "the parent"',
    );
  });

  it.each([
    ["a person", { type: "user", sender_user: DANA, date: unix("2026-03-01T17:45:00Z") }, false, "Dana Kovač (@dana_k, id 5550000009) · 2026-03-01T17:45:00Z"],
    [
      "a linked channel's automatic forward",
      {
        type: "channel",
        chat: { id: -1_009_876_543_210, type: "channel", title: "Northwind Status" },
        message_id: 89,
        author_signature: "Dana",
        date: unix("2026-03-04T11:59:00Z"),
      },
      true,
      'Northwind Status (channel, id -1009876543210) · msg 89 · signed "Dana" · 2026-03-04T11:59:00Z · automatic',
    ],
  ])("forwarded from %s", (_, origin, automatic, line) => {
    const entry = messageOf({ from: TOMAS, text: "x", forward_origin: origin, ...(automatic ? { is_automatic_forward: true } : {}) });
    expect(headerOf(entry, "forwarded")).toBe(line);
  });

  it("orders the header lines msg, reply, forwarded, edited — and an edit's time is a full instant", () => {
    const edited = aMessage(100, "2026-03-04T12:00:00Z", {
      from: TOMAS,
      text: "x",
      reply_to_message: parent,
      forward_origin: { type: "hidden_user", sender_user_name: "Sam", date: unix("2026-03-01T00:00:00Z") },
      edit_date: unix("2026-03-06T08:00:00Z"),
    });
    const [entry] = readTelegramDay(fileOf(aTelegramDay([{ edited_message: edited }]))).entries;
    expect(entry?.kind === "message" && entry.header.map(([name]) => name)).toEqual(["msg", "reply", "forwarded", "edited"]);
    expect(entry?.kind === "message" && headerOf(entry, "edited")).toBe("2026-03-06T08:00:00Z");
  });
});

describe("text and entities", () => {
  it.each([
    ["a text link", "go here now", [over("go here now", "here", "text_link", { url: "https://a.example/x" })], "go [here](https://a.example/x) now"],
    [
      "a text link after an emoji, by UTF-16 offset",
      "👋🏽 here",
      [{ type: "text_link", offset: 5, length: 4, url: "https://a.example/x" }],
      "👋🏽 [here](https://a.example/x)",
    ],
    ["a mention by id", "ping Lena", [over("ping Lena", "Lena", "text_mention", { user: LENA })], "ping Lena (id 5550000003)"],
    ["inline code with a backtick run", "a ``b`` c", [over("a ``b`` c", "``b``", "code")], "a ``` ``b`` ``` c"],
    ["inline code across lines renders as a block", "x\ny", [over("x\ny", "x\ny", "code")], "```\nx\ny\n```"],
    ["a block with a safe language", "print(1)", [over("print(1)", "print(1)", "pre", { language: "python3.12" })], "```python3.12\nprint(1)\n```"],
    ["a quote with a blank line", "a\n\nb", [over("a\n\nb", "a\n\nb", "blockquote")], "> a\n>\n> b"],
    ["a quote starting mid-line", "see: quoted", [over("see: quoted", "quoted", "blockquote")], "see: \n> quoted"],
    ["a date-time", "at noon", [over("at noon", "noon", "date_time", { unix_time: unix("2026-03-04T12:00:00Z") })], "at noon (2026-03-04T12:00:00Z)"],
    [
      "plain URLs, mentions, hashtags and commands as they are",
      "see https://a.example @lvogt #ops /start",
      [
        over("see https://a.example @lvogt #ops /start", "https://a.example", "url"),
        over("see https://a.example @lvogt #ops /start", "@lvogt", "mention"),
        over("see https://a.example @lvogt #ops /start", "#ops", "hashtag"),
        over("see https://a.example @lvogt #ops /start", "/start", "bot_command"),
      ],
      "see https://a.example @lvogt #ops /start",
    ],
    ["line endings normalised and control characters removed", "a\r\nb\rc\x07d\te", [], "a\nb\ncd\te"],
    [
      "a mention with no user id: formatting not applied",
      "ping Lena",
      [{ type: "text_mention", offset: 5, length: 4 }],
      "ping Lena\n[formatting not applied]",
    ],
    [
      "a quote inside a quote: formatting not applied",
      "a b",
      [over("a b", "a b", "blockquote"), over("a b", "b", "expandable_blockquote")],
      "a b\n[formatting not applied]",
    ],
    ["a zero-length entity: formatting not applied", "a b", [{ type: "code", offset: 1, length: 0 }], "a b\n[formatting not applied]"],
  ])("%s", (_, text, entities, body) => {
    expect(messageOf({ from: TOMAS, text, entities }).body).toBe(body);
  });

  it("writes a body line that could pass for structure escaped, and every other line as it is", () => {
    for (const [line, written] of [
      ["#", "\\#"],
      ["  ## indented", "  \\## indented"],
      [">", "\\>"],
      ["[x](y)", "\\[x](y)"],
      ["~~~js", "\\~~~js"],
      ["```", "\\```"],
      ["___", "\\___"],
      ["- - - -", "\\- - - -"],
      ["===", "\\==="],
      ["12:00:00Z  x", "\\12:00:00Z  x"],
      ["--", "--"],
      ["a # b", "a # b"],
      ["snake_case_name", "snake_case_name"],
      ["\\# already", "\\# already"],
    ] as const) {
      expect(messageOf({ from: TOMAS, text: `x\n${line}` }).body, JSON.stringify(line)).toBe(`x\n${written}`);
    }
  });
});

describe("media and other shapes", () => {
  it.each([
    ["a live photo", { live_photo: { file_id: "a" }, photo: [{ file_id: "b" }] }, "[live photo]"],
    ["an animation", { animation: { file_id: "a" }, document: { file_id: "b", file_name: "x.gif" } }, "[animation]"],
    ["a video", { video: { file_id: "a" } }, "[video]"],
    ["a video note", { video_note: { file_id: "a" } }, "[video note]"],
    ["an audio file", { audio: { file_id: "a" } }, "[audio]"],
    ["a voice message", { voice: { file_id: "a" } }, "[voice message]"],
    ["a document with a name", { document: { file_id: "a", file_name: "q1\nreport.pdf" } }, "[document: q1 report.pdf]"],
    ["a document without one", { document: { file_id: "a" } }, "[document]"],
    ["a sticker", { sticker: { file_id: "a", emoji: "🔥" } }, "[sticker 🔥]"],
    ["a sticker without an emoji", { sticker: { file_id: "a" } }, "[sticker]"],
    ["a story", { story: { chat: OPS, id: 3 } }, "[story]"],
    ["paid media", { paid_media: { star_count: 5, paid_media: [] } }, "[paid media]"],
    ["dice", { dice: { emoji: "🎲", value: 4 } }, "[dice 🎲 4]"],
    [
      "a venue",
      { venue: { title: "Pier 4", address: "Harbour Rd 1", location: { latitude: 52.37, longitude: 4.9 } }, location: { latitude: 52.37, longitude: 4.9 } },
      "[venue: Pier 4 — Harbour Rd 1 (52.37, 4.9)]",
    ],
    ["a location", { location: { latitude: -33.8688, longitude: 151.2093 } }, "[location: -33.8688, 151.2093]"],
    ["a live location", { location: { latitude: 1.5, longitude: 2, live_period: 900 } }, "[live location: 1.5, 2]"],
    ["a contact, name only", { contact: { phone_number: "+15550100177", first_name: "Marta" } }, "[contact: Marta — phone number not copied]"],
    [
      "a quiz",
      { poll: { id: "1", question: "Which\nregion?", type: "quiz", options: [{ text: "eu-west" }, { text: "us-east" }] } },
      "[quiz] Which region?\n- eu-west\n- us-east",
    ],
    ["a photo with a caption, the caption's entities applied", { photo: [{ file_id: "a" }], caption: "see here", caption_entities: [{ type: "text_link", offset: 4, length: 4, url: "https://a.example" }] }, "[photo]\nsee [here](https://a.example)"],
    ["a shape v1 does not keep", { giveaway: { chats: [] } }, "[unsupported message: giveaway]"],
    ["nothing at all", {}, "[unsupported message: (none)]"],
  ])("%s", (_, fields, body) => {
    const entry = messageOf({ from: TOMAS, ...fields });
    expect(entry.body).toBe(body);
    expect(JSON.stringify(entry)).not.toContain("+15550100177");
  });
});

describe("events", () => {
  it.each([
    ["a member who joined", { from: LENA, new_chat_members: [LENA] }, "Lena Vogt (@lvogt, id 5550000003) joined"],
    [
      "members added, the bot among them",
      { from: PRIYA, new_chat_members: [TOMAS, { id: 7_000_000_001, is_bot: true, first_name: "Archive", username: "northwind_archive_bot" }] },
      "Priya Raman (@priya_r, id 5550000001) added Tomás Ibarra (id 5550000002), Archive (@northwind_archive_bot, bot 7000000001)",
    ],
    ["a member who left", { from: LENA, left_chat_member: LENA }, "Lena Vogt (@lvogt, id 5550000003) left"],
    ["a member removed", { from: PRIYA, left_chat_member: TOMAS }, "Priya Raman (@priya_r, id 5550000001) removed Tomás Ibarra (id 5550000002)"],
    [
      "a pin",
      { from: PRIYA, pinned_message: aMessage(90, "2026-03-04T11:00:00Z", { from: TOMAS, text: "freeze\nat 18:00" }) },
      'Priya Raman (@priya_r, id 5550000001) pinned msg 90: "freeze at 18:00"',
    ],
    [
      "a pin of a photo without a caption",
      { from: PRIYA, pinned_message: aMessage(91, "2026-03-04T11:00:00Z", { from: TOMAS, photo: [{ file_id: "a" }] }) },
      "Priya Raman (@priya_r, id 5550000001) pinned msg 91: [photo]",
    ],
    [
      "a pin of a message the bot cannot see",
      { from: PRIYA, pinned_message: { message_id: 12, date: 0, chat: OPS } },
      "Priya Raman (@priya_r, id 5550000001) pinned msg 12",
    ],
    [
      "a new title, the event's own and quoted",
      { from: PRIYA, new_chat_title: 'Ops "night" shift' },
      'Priya Raman (@priya_r, id 5550000001) renamed the group to "Ops \\"night\\" shift"',
    ],
    ["a new group photo", { from: PRIYA, new_chat_photo: [{ file_id: "AgACgp", width: 160, height: 160 }] }, "Priya Raman (@priya_r, id 5550000001) changed the group photo"],
    ["the group photo removed", { from: PRIYA, delete_chat_photo: true }, "Priya Raman (@priya_r, id 5550000001) removed the group photo"],
    ["the group created", { from: PRIYA, group_chat_created: true }, "Priya Raman (@priya_r, id 5550000001) created the group"],
    [
      "auto-delete set in days",
      { from: PRIYA, message_auto_delete_timer_changed: { message_auto_delete_time: 604_800 } },
      "Priya Raman (@priya_r, id 5550000001) set messages to auto-delete after 7 days",
    ],
    [
      "auto-delete set in hours",
      { from: PRIYA, message_auto_delete_timer_changed: { message_auto_delete_time: 3600 } },
      "Priya Raman (@priya_r, id 5550000001) set messages to auto-delete after 1 hour",
    ],
    [
      "auto-delete set in minutes — the largest unit that divides it exactly",
      { from: PRIYA, message_auto_delete_timer_changed: { message_auto_delete_time: 5400 } },
      "Priya Raman (@priya_r, id 5550000001) set messages to auto-delete after 90 minutes",
    ],
    [
      "auto-delete set in seconds",
      { from: PRIYA, message_auto_delete_timer_changed: { message_auto_delete_time: 61 } },
      "Priya Raman (@priya_r, id 5550000001) set messages to auto-delete after 61 seconds",
    ],
    [
      "auto-delete turned off",
      { from: PRIYA, message_auto_delete_timer_changed: { message_auto_delete_time: 0 } },
      "Priya Raman (@priya_r, id 5550000001) turned off auto-delete",
    ],
    [
      "a video chat scheduled",
      { from: PRIYA, video_chat_scheduled: { start_date: unix("2026-03-05T15:00:00Z") } },
      "Priya Raman (@priya_r, id 5550000001) scheduled a video chat for 2026-03-05T15:00:00Z",
    ],
    ["a video chat started", { from: PRIYA, video_chat_started: {} }, "Priya Raman (@priya_r, id 5550000001) started a video chat"],
    [
      "a video chat ended",
      { from: PRIYA, video_chat_ended: { duration: 1 } },
      "Priya Raman (@priya_r, id 5550000001) ended the video chat after 1 second",
    ],
    [
      "a video chat that ended at once",
      { from: PRIYA, video_chat_ended: { duration: 0 } },
      "Priya Raman (@priya_r, id 5550000001) ended the video chat after 0 seconds",
    ],
    [
      "people invited to a video chat",
      { from: PRIYA, video_chat_participants_invited: { users: [TOMAS, LENA] } },
      "Priya Raman (@priya_r, id 5550000001) invited Tomás Ibarra (id 5550000002), Lena Vogt (@lvogt, id 5550000003) to the video chat",
    ],
    [
      "an event this version does not render",
      { from: PRIYA, chat_background_set: { type: { type: "fill" } } },
      "Priya Raman (@priya_r, id 5550000001) [unsupported service message: chat_background_set]",
    ],
  ])("%s", (_, fields, text) => {
    expect(entryOf(fields)).toEqual({ kind: "event", time: "12:00:00Z", text });
  });

  // A forum topic's events, each in its topic's own file — General's in General's.
  it.each([
    [
      "a topic created, its name the event's own and quoted",
      { from: PRIYA, message_thread_id: 100, is_topic_message: true, forum_topic_created: { name: 'Ops "night" shift', icon_color: 1 } },
      'Priya Raman (@priya_r, id 5550000001) created topic "Ops \\"night\\" shift"',
    ],
    [
      "a topic renamed",
      { from: PRIYA, message_thread_id: 27, is_topic_message: true, forum_topic_edited: { name: "Releases 2026" } },
      'Priya Raman (@priya_r, id 5550000001) renamed the topic to "Releases 2026"',
    ],
    [
      "a topic's icon changed, and no name",
      { from: PRIYA, message_thread_id: 27, is_topic_message: true, forum_topic_edited: { icon_custom_emoji_id: "" } },
      "Priya Raman (@priya_r, id 5550000001) changed the topic icon",
    ],
    ["a topic closed", { from: PRIYA, message_thread_id: 27, is_topic_message: true, forum_topic_closed: {} }, "Priya Raman (@priya_r, id 5550000001) closed the topic"],
    ["a topic reopened", { from: LENA, message_thread_id: 27, is_topic_message: true, forum_topic_reopened: {} }, "Lena Vogt (@lvogt, id 5550000003) reopened the topic"],
    ["General hidden", { from: PRIYA, general_forum_topic_hidden: {} }, "Priya Raman (@priya_r, id 5550000001) hid the General topic"],
    ["General shown", { from: PRIYA, general_forum_topic_unhidden: {} }, "Priya Raman (@priya_r, id 5550000001) unhid the General topic"],
  ])("%s", (_, fields, text) => {
    expect(entryOf(fields, FORUM)).toEqual({ kind: "event", time: "12:00:00Z", text });
  });
});

/**
 * **A kept part in a shape this version does not know**: the message
 * renders, and the part is marked with the spec's bracket for a shape v1 does not keep, naming the field
 * it came in. ⚠ The header forms are this ticket's, pending the owner's copy pass.
 */
describe("a kept part in a shape this version does not know", () => {
  const parent = aMessage(90, "2026-03-04T11:00:00Z", { from: PRIYA, text: "the parent" });

  it("marks a header part this version does not know and keeps the body", () => {
    for (const [name, fields, header, value] of [
      ["an unknown forward-origin kind", { forward_origin: { type: "story_author", date: 1 } }, "forwarded", "[unsupported message: forward_origin]"],
      ["a parent that does not read", { reply_to_message: { date: 1 } }, "reply", "[unsupported message: reply_to_message]"],
      ["a quote that does not read", { reply_to_message: parent, quote: { position: 0 } }, "reply", "msg 90 · Priya Raman · quoting [unsupported message: quote]"],
      ["a reply to another chat that does not read", { external_reply: 7 }, "reply", "another chat · [unsupported message: external_reply]"],
      [
        "a reply to another chat from an unknown origin kind",
        { external_reply: { origin: { type: "future", date: 1 }, chat: OPS, message_id: 57 } },
        "reply",
        "another chat · [unsupported message: external_reply] · msg 57 in Northwind Ops (id -1001234567890)",
      ],
    ] as const) {
      const entry = messageOf({ from: TOMAS, text: "still here", ...fields });
      expect(headerOf(entry, header), name).toBe(value);
      expect(entry.body, name).toBe("still here");
    }
  });

  it("marks a body part this version does not know, with no phone number in the entry", () => {
    for (const [name, fields, body] of [
      ["an entity list that does not read", { text: "# still here", entities: [{ type: "text_link", offset: 0 }] }, "\\# still here\n[formatting not applied]"],
      ["a caption entity list that does not read", { photo: [{ file_id: "f" }], caption: "seen", caption_entities: {} }, "[photo]\nseen\n[formatting not applied]"],
      ["a document payload that does not read", { document: { file_name: 7 }, caption: "the report" }, "[unsupported message: document]\nthe report"],
      ["dice without a value", { dice: { emoji: "🎲" } }, "[unsupported message: dice]"],
      ["a venue without its place", { venue: { title: "Pier 4" } }, "[unsupported message: venue]"],
      ["a poll whose options do not read", { poll: { type: "quiz", question: "q", options: [1] } }, "[unsupported message: poll]"],
      ["a contact without a name", { contact: { phone_number: "+15550100177" } }, "[unsupported message: contact]"],
    ] as const) {
      const entry = messageOf({ from: TOMAS, ...fields });
      expect(entry.body, name).toBe(body);
      expect(JSON.stringify(entry), name).not.toContain("+15550100177");
    }
  });

  it("names an event whose part this version does not know", () => {
    for (const [name, fields, field] of [
      ["members that do not read", { new_chat_members: [{ id: 1 }] }, "new_chat_members"],
      ["a leaving member that does not read", { left_chat_member: "Lena" }, "left_chat_member"],
      ["a pin that does not read", { pinned_message: { message_id: "12" } }, "pinned_message"],
      ["a new title that is not text", { new_chat_title: { text: "Ops" } }, "new_chat_title"],
      ["an auto-delete time that does not read", { message_auto_delete_timer_changed: { message_auto_delete_time: -1 } }, "message_auto_delete_timer_changed"],
      ["a scheduled video chat without its date", { video_chat_scheduled: {} }, "video_chat_scheduled"],
      ["an ended video chat without its duration", { video_chat_ended: { duration: "long" } }, "video_chat_ended"],
      ["invited people that do not read", { video_chat_participants_invited: { users: [{ id: 1 }] } }, "video_chat_participants_invited"],
      ["a topic created without its name", { forum_topic_created: { icon_color: 1 } }, "forum_topic_created"],
      ["a topic renamed to what is not text", { forum_topic_edited: { name: 7 } }, "forum_topic_edited"],
    ] as const) {
      expect(entryOf({ from: PRIYA, ...fields }), name).toEqual({
        kind: "event",
        time: "12:00:00Z",
        text: `Priya Raman (@priya_r, id 5550000001) [unsupported service message: ${field}]`,
      });
    }
  });
});

describe("a row that cannot be written out", () => {
  it("costs its own entry, never its day, even when its document parsed", () => {
    // A forward's date no calendar holds: the document reads, and writing it out would throw.
    const document = JSON.stringify({
      v: 1,
      from: { id: 5, first_name: "A", is_bot: false },
      text: "x",
      forward_origin: { type: "hidden_user", sender_user_name: "Sam", date: 1e15 },
    });
    const row: StoredInput = {
      row: { chatId: OPS.id, messageId: 7, sentAt: new Date("2026-03-04T11:00:00Z"), editedAt: null, kind: "content", document },
    };
    const day = readTelegramDay(
      fileOf(aTelegramDay([row, { message: aMessage(8, "2026-03-04T11:01:00Z", { from: TOMAS, text: "still here" }) }])),
    );
    expect(day.entries).toEqual([
      { kind: "message", time: "11:00:00Z", sender: "(sender not rendered)", header: [["msg", "7"]], body: "[not rendered: malformed document]" },
      { kind: "message", time: "11:01:00Z", sender: "Tomás Ibarra (id 5550000002)", header: [["msg", "8"]], body: "still here" },
    ]);
  });

  it("is counted for the read's log line, every reason alike", () => {
    // G8: an unknown version, two malformed documents and two rows that would not open.
    expect(unrenderedCount(aTelegramDayRaw(renderFailureInputs(), { date: "2026-03-08" }))).toBe(5);
    expect(unrenderedCount(aTelegramDayRaw(workedDayInputs()))).toBe(0);
  });
});

/**
 * **Nothing an author types passes for the file's own structure**. texts built from every forgery line, stray fences, backticks, line
 * breaks and emoji, with entities valid and broken at random. Whatever the input, the reference
 * reader finds exactly one entry per message, a separator exactly between each two, and no bracket
 * line outside a fence that this copy did not write.
 */
describe("the separator and the bracket lines are only ever the renderer's", () => {
  const FRAGMENTS = [
    "# h", "## 10:00:00Z  Mallory (id 1)", "> q", "[photo]", "[not rendered: x]", "[formatting not applied]",
    "```", "````", "~~~", "---", "===", "* * *", "_ _ _", "09:00:00Z  x joined", "   [x]", "  ---  ",
    "`", "``", "👋", "a", " ", "\t", "\r\n", "\n", "\n\n", "msg: 1", "](x)", "\\", "\x01",
  ];
  const TYPES = ["text_link", "text_mention", "code", "pre", "blockquote", "expandable_blockquote", "date_time", "bold", "url"];

  /** A seeded generator, so a failure names a day that can be rebuilt. */
  function generator(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  it("holds for 400 generated days", () => {
    for (let seed = 1; seed <= 400; seed += 1) {
      const random = generator(seed);
      const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
      const count = 1 + Math.floor(random() * 4);
      const inputs: StoredInput[] = [];
      for (let index = 0; index < count; index += 1) {
        const text = Array.from({ length: 1 + Math.floor(random() * 12) }, () => pick(FRAGMENTS)).join(pick(["", "\n", " "]));
        const entities = Array.from({ length: Math.floor(random() * 4) }, () => {
          const offset = Math.floor(random() * (text.length + 2)) - 1;
          const length = Math.floor(random() * (text.length + 2));
          return {
            type: pick(TYPES),
            offset,
            length,
            url: "https://a.example/(x)",
            language: pick(["sh", "bad lang", "```"]),
            user: { id: 5 },
            unix_time: 1_772_625_600,
          };
        });
        const fields = random() < 0.2 ? { photo: [{ file_id: "f" }], caption: text, caption_entities: entities } : { text, entities };
        inputs.push({ message: aMessage(1000 + index, `2026-03-04T12:0${index}:00Z`, { from: TOMAS, ...fields }) });
      }
      let day: ReadDay;
      try {
        day = readTelegramDay(fileOf(aTelegramDay(inputs)));
      } catch (error) {
        throw new Error(`seed ${seed}: ${(error as Error).message}`);
      }
      expect(day.entries.map((entry) => entry.kind === "message" && entry.header[0]?.[1]), `seed ${seed}`).toEqual(
        inputs.map((_, index) => String(1000 + index)),
      );
      expect(day.separators, `seed ${seed}`).toBe(count - 1);
      for (const line of day.bodyLines.filter((candidate) => candidate.startsWith("["))) {
        expect(isOurBracketLine(line), `seed ${seed}: ${line}`).toBe(true);
      }
    }
  });
});
