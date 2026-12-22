import { describe, expect, it } from "vitest";
import {
  addedByOf,
  familyKeyOf,
  readMessageDocument,
  foldedGroupDocument,
  migratedAtOf,
  migrationSplitOf,
  splitGroupDocument,
  withMigrationRecord,
  groupDocument,
  groupTitlesOf,
  groupTopicsOf,
  namedTopicDocument,
  retitledGroupDocument,
  withAdmissionEvidence,
} from "../src/modules/ingestion/sources/telegram/document.js";
import { readTelegramUpdate } from "../src/modules/ingestion/sources/telegram/update.js";

/**
 * **What the webhook does with each shape of delivery, before any database work**.
 *
 * The reader is pure — bytes in, a verdict out — so its table is a unit test; the webhook's end-to-end
 * behaviour for the verdicts is `integration/telegram-day-files.test.ts`'s. Every fixture is synthetic.
 */

const bytes = (value: unknown): Uint8Array => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));

const SUPERGROUP = { id: -1_001_234_567_890, type: "supergroup", title: "Northwind Ops" };
const TOMAS = { id: 5_550_000_002, is_bot: false, first_name: "Tomás", last_name: "Ibarra", language_code: "es" };

const message = (fields: Record<string, unknown>): Record<string, unknown> => ({
  message_id: 4104,
  date: Date.parse("2026-03-04T08:15:03Z") / 1000,
  chat: SUPERGROUP,
  from: TOMAS,
  ...fields,
});

describe("reading one delivery", () => {
  it("projects a group text message into the whitelisted document and nothing more", () => {
    const update = readTelegramUpdate(
      bytes({ update_id: 1, message: message({ text: "Morning, the runbook is up.", reply_markup: { inline_keyboard: [] } }) }),
    );

    expect(update).toEqual({
      kind: "groupMessage",
      updateType: "message",
      message: {
        chatId: -1_001_234_567_890,
        chatType: "supergroup",
        isForum: false,
        groupDocument: '{"v":1,"title":"Northwind Ops","title_date":1772612103}',
        messageId: 4104,
        topicId: null,
        sentAt: new Date("2026-03-04T08:15:03Z"),
        day: "2026-03-04",
        editedAt: null,
        kind: "content",
        // Only the sender's kept fields — no `language_code` — and the text. Never the keyboard.
        document:
          '{"v":1,"from":{"id":5550000002,"first_name":"Tomás","last_name":"Ibarra","is_bot":false},"text":"Morning, the runbook is up."}',
        newTitle: null,
        familyKey: null,
        // Not in a forum: no topic to name.
        topicNaming: null,
        signal: null,
        migration: null,
      },
    });
  });

  it("carries the title a title change sets, for the group's document — and no other message carries one", () => {
    const renamed = readTelegramUpdate(
      bytes({ update_id: 5, message: message({ chat: { ...SUPERGROUP, title: "Ops" }, new_chat_title: "Ops" }) }),
    );
    const unreadable = readTelegramUpdate(bytes({ update_id: 6, message: message({ new_chat_title: { text: "Ops" } }) }));
    const text = readTelegramUpdate(bytes({ update_id: 7, message: message({ text: "Ops" }) }));

    expect(renamed.kind === "groupMessage" && renamed.message).toMatchObject({ kind: "service", newTitle: "Ops" });
    // A title that does not read is a marked line, and the group keeps the title it had.
    expect(unreadable.kind === "groupMessage" && unreadable.message).toMatchObject({ kind: "service", newTitle: null });
    expect(text.kind === "groupMessage" && text.message).toMatchObject({ kind: "content", newTitle: null });
  });

  it("keeps a contact's name and a photo's kind, and never a phone number or a file id", () => {
    const contact = readTelegramUpdate(
      bytes({
        update_id: 2,
        message: message({ contact: { phone_number: "+15550100199", first_name: "Marta" }, has_protected_content: true }),
      }),
    );
    const photo = readTelegramUpdate(
      bytes({
        update_id: 3,
        message: message({ photo: [{ file_id: "AgACAgQAAxkBAAIFile", file_unique_id: "AQADu", width: 90, height: 90 }] }),
      }),
    );

    for (const [update, media] of [
      [contact, { kind: "contact", first_name: "Marta" }],
      [photo, { kind: "photo" }],
    ] as const) {
      expect(update.kind).toBe("groupMessage");
      if (update.kind !== "groupMessage") continue;
      expect(JSON.parse(update.message.document)).toEqual({
        v: 1,
        from: { id: 5_550_000_002, first_name: "Tomás", last_name: "Ibarra", is_bot: false },
        media,
      });
    }
    const kept = JSON.stringify([contact, photo]);
    expect(kept).not.toContain("+15550100199");
    expect(kept).not.toContain("AgACAgQAAxkBAAIFile");
    expect(kept).not.toContain("AQADu");
  });

  it("marks a shape this version does not keep by its field, and keeps none of its content", () => {
    const checklist = readTelegramUpdate(
      bytes({ update_id: 4, message: message({ checklist: { title: "secret plans", tasks: [] }, has_protected_content: true }) }),
    );

    expect(checklist.kind === "groupMessage" && JSON.parse(checklist.message.document)).toEqual({
      v: 1,
      from: { id: 5_550_000_002, first_name: "Tomás", last_name: "Ibarra", is_bot: false },
      unsupported: "checklist",
    });
    expect(JSON.stringify(checklist)).not.toContain("secret plans");
  });

  /**
   * **Tolerant parsing**: a known message whose kept part arrives in a
   * shape this version does not know is kept, and only that part is marked — never the whole message
   * acknowledged as unparseable and lost.
   */
  it("keeps a message with a part this version cannot read, marking only that part", () => {
    for (const [name, fields, marked] of [
      ["a fifth forward-origin kind", { text: "x", forward_origin: { type: "story_author", date: 1, story: {} } }, { forward_origin: { type: "unsupported" } }],
      ["a forward origin missing its sender", { text: "x", forward_origin: { type: "user", date: 1 } }, { forward_origin: { type: "unsupported" } }],
      ["an entity list that does not read", { text: "x", entities: [{ type: "bold", offset: "0", length: 1 }] }, { entities: { unsupported: true } }],
      ["a caption entity list that does not read", { photo: [{ file_id: "f" }], caption: "c", caption_entities: "bold" }, { caption_entities: { unsupported: true } }],
      ["a parent that does not read", { text: "x", reply_to_message: { date: 1 } }, { reply: { unsupported: true } }],
      [
        "a quote that does not read",
        { text: "x", reply_to_message: message({ message_id: 90, text: "p" }), quote: { position: 0 } },
        { quote: { unsupported: true } },
      ],
      ["a reply to another chat that does not read", { text: "x", external_reply: "elsewhere" }, { external_reply: { origin: { type: "unsupported" } } }],
      [
        "a reply to another chat from an unknown origin kind",
        { text: "x", external_reply: { origin: { type: "future", date: 1 }, chat: SUPERGROUP, message_id: 57 } },
        { external_reply: { origin: { type: "unsupported" }, chat: { id: SUPERGROUP.id, type: "supergroup", title: "Northwind Ops" }, message_id: 57 } },
      ],
      ["a document payload that does not read", { document: { file_name: 7 } }, { media: { kind: "unsupported", field: "document" } }],
      ["a sticker payload that does not read", { sticker: "🔥" }, { media: { kind: "unsupported", field: "sticker" } }],
      ["dice without a value", { dice: { emoji: "🎲" } }, { media: { kind: "unsupported", field: "dice" } }],
      ["a venue without its place", { venue: { title: "Pier 4", address: "Harbour Rd 1" } }, { media: { kind: "unsupported", field: "venue" } }],
      ["a location without coordinates", { location: { heading: 90 } }, { media: { kind: "unsupported", field: "location" } }],
      ["a contact without a name", { contact: { phone_number: "+15550100199" } }, { media: { kind: "unsupported", field: "contact" } }],
      ["a poll with options that do not read", { poll: { type: "regular", question: "q", options: ["a"] } }, { media: { kind: "unsupported", field: "poll" } }],
      ["members that do not read", { new_chat_members: [{ id: 1 }] }, { service: { kind: "unsupported", field: "new_chat_members" } }],
      ["a leaving member that does not read", { left_chat_member: { first_name: "x" } }, { service: { kind: "unsupported", field: "left_chat_member" } }],
      ["a pin that does not read", { pinned_message: { message_id: "12" } }, { service: { kind: "unsupported", field: "pinned_message" } }],
      // Already tolerated by shape, pinned here beside the rest.
      ["an entity type nobody knows yet", { text: "x", entities: [{ type: "sparkle", offset: 0, length: 1 }] }, { entities: [{ type: "sparkle", offset: 0, length: 1 }] }],
      ["a media kind nobody knows yet", { hologram: { file_id: "h" } }, { unsupported: "hologram" }],
    ] as const) {
      const update = readTelegramUpdate(bytes({ update_id: 20, message: message(fields) }));
      expect(update.kind, name).toBe("groupMessage");
      if (update.kind !== "groupMessage") continue;
      expect(JSON.parse(update.message.document), name).toMatchObject(marked);
      expect(update.message.document, name).not.toContain("+15550100199");
    }
  });

  it("still refuses a message whose identity or placement does not read", () => {
    for (const fields of [{ message_id: "4104" }, { date: "yesterday" }, { chat: { id: SUPERGROUP.id } }, { from: { id: 5 } }]) {
      expect(readTelegramUpdate(bytes({ update_id: 21, message: message({ text: "x", ...fields }) })).kind).toBe("unparseable");
    }
  });

  it("reads an event as a service message, and an edit with its time on the original day", () => {
    const joined = readTelegramUpdate(bytes({ update_id: 5, message: message({ new_chat_members: [TOMAS] }) }));
    const edit = readTelegramUpdate(
      bytes({ update_id: 6, edited_message: message({ text: "fixed", edit_date: Date.parse("2026-03-05T09:00:00Z") / 1000 }) }),
    );

    expect(joined.kind === "groupMessage" && [joined.message.kind, joined.message.editedAt]).toEqual(["service", null]);
    expect(edit.kind === "groupMessage" && edit.updateType).toBe("edited_message");
    expect(edit.kind === "groupMessage" && [edit.message.kind, edit.message.editedAt, edit.message.day]).toEqual([
      "content",
      new Date("2026-03-05T09:00:00Z"),
      "2026-03-04",
    ]);
    // An edit without its time cannot be ordered against the others: it is not an edit we can store.
    expect(readTelegramUpdate(bytes({ update_id: 7, edited_message: message({ text: "x" }) })).kind).toBe("unparseable");
  });

  it("keeps a forum topic's id only for a topic message, and the UTC day of the message's own date", () => {
    const forum = { ...SUPERGROUP, is_forum: true };
    const inTopic = readTelegramUpdate(
      bytes({
        update_id: 4,
        message: message({ chat: forum, message_thread_id: 27, is_topic_message: true, text: "t", date: 1_772_668_799 }),
      }),
    );
    const general = readTelegramUpdate(bytes({ update_id: 5, message: message({ chat: forum, message_thread_id: 27, text: "g" }) }));

    expect(inTopic.kind === "groupMessage" && [inTopic.message.topicId, inTopic.message.isForum, inTopic.message.day]).toEqual([
      27,
      true,
      "2026-03-04",
    ]);
    expect(general.kind === "groupMessage" && general.message.topicId).toBeNull();
  });

  /**
   * **A forum message's topic, and what it says about the topic's name**.
   */
  describe("in a forum", () => {
    const forum = { ...SUPERGROUP, is_forum: true };
    const created = Date.parse("2026-02-10T09:00:00Z") / 1000;
    const sent = Date.parse("2026-03-04T08:15:03Z") / 1000;
    const root = { message_id: 27, date: created, chat: forum, from: TOMAS, message_thread_id: 27, is_topic_message: true };
    const inTopic = (fields: Record<string, unknown>) =>
      message({ chat: forum, message_thread_id: 27, is_topic_message: true, ...fields });
    const read = (fields: Record<string, unknown>) => {
      const update = readTelegramUpdate(bytes({ update_id: 30, message: fields }));
      if (update.kind !== "groupMessage") throw new Error(`not a group message: ${update.kind}`);
      return update.message;
    };

    it.each([
      [
        "a topic message fills its topic's name from the creation it replies to",
        inTopic({ text: "x", reply_to_message: { ...root, forum_topic_created: { name: "Releases", icon_color: 1 } } }),
        27,
        { topicId: 27, naming: { kind: "root", name: "Releases", date: created } },
      ],
      [
        "a topic's creation names it, as of its own date — in its own topic even unmarked",
        message({ chat: forum, message_id: 4140, forum_topic_created: { name: "Incidents", icon_color: 1 } }),
        4140,
        { topicId: 4140, naming: { kind: "named", name: "Incidents", date: sent } },
      ],
      [
        "a rename names it, as of its own date",
        inTopic({ forum_topic_edited: { name: "Releases 2026" }, reply_to_message: root }),
        27,
        { topicId: 27, naming: { kind: "named", name: "Releases 2026", date: sent } },
      ],
      ["an icon change names nothing", inTopic({ forum_topic_edited: { icon_custom_emoji_id: "53" } }), 27, { topicId: 27, naming: { kind: "seen" } }],
      ["a root without its creation names nothing", inTopic({ text: "x", reply_to_message: root }), 27, { topicId: 27, naming: { kind: "seen" } }],
      [
        "a message with no topic is General's, and names nothing",
        message({ chat: forum, text: "g" }),
        null,
        { topicId: 1, naming: { kind: "seen" } },
      ],
      [
        "General renamed, in General",
        message({ chat: forum, forum_topic_edited: { name: "Lobby" } }),
        null,
        { topicId: 1, naming: { kind: "named", name: "Lobby", date: sent } },
      ],
    ])("%s", (_, fields, topicId, topicNaming) => {
      const got = read(fields);
      expect(got.topicId).toBe(topicId);
      expect(got.topicNaming).toEqual(topicNaming);
    });

    it("names no topic outside a forum, whatever the message carries", () => {
      const threaded = read(message({ message_thread_id: 27, text: "x", forum_topic_created: { name: "Releases" } }));
      expect([threaded.topicId, threaded.topicNaming]).toEqual([null, null]);
    });
  });

  it("ignores what this slice does not keep, and message id 0, writing nothing for any of them", () => {
    const ignored: readonly [string, Record<string, unknown>][] = [
      ["a channel", { message: message({ chat: { id: -1_009_876_543_210, type: "channel", title: "Status" }, text: "x" }) }],
      ["message id 0", { message: message({ message_id: 0, text: "x" }) }],
      ["an edit in a private chat", { edited_message: message({ chat: { id: 5_550_000_002, type: "private" }, text: "x", edit_date: 1_772_612_200 }) }],
      ["an edit of message id 0", { edited_message: message({ message_id: 0, text: "x", edit_date: 1_772_612_200 }) }],
      ["the bot's membership in a channel", { my_chat_member: { chat: { id: -1_009_876_543_210, type: "channel" } } }],
      ["a user blocking the bot in private", { my_chat_member: { chat: { id: 5_550_000_002, type: "private" } } }],
      ["a channel post", { channel_post: { message_id: 1 } }],
      ["an edited channel post", { edited_channel_post: { message_id: 1 } }],
      ["a callback", { callback_query: { id: "1" } }],
      ["an inline query", { inline_query: { id: "1" } }],
      ["a reaction", { message_reaction: { chat: SUPERGROUP } }],
      ["a reaction count", { message_reaction_count: { chat: SUPERGROUP } }],
      ["a Business connection", { business_connection: { id: "b1" } }],
      ["a Business message", { business_message: { message_id: 1 } }],
      ["an edited Business message", { edited_business_message: { message_id: 1 } }],
      ["deleted Business messages", { deleted_business_messages: { message_ids: [1] } }],
      ["a type nobody knows yet", { some_future_update: { anything: true } }],
    ];
    for (const [what, update] of ignored) {
      expect(readTelegramUpdate(bytes({ update_id: 9, ...update })).kind, what).toBe("ignored");
    }
  });

  describe("membership, read as the owner gate's free signals", () => {
    const BOT = { id: 7_000_000_001, is_bot: true, first_name: "Archive", username: "northwind_archive_bot" };
    const date = Date.parse("2026-03-04T09:00:00Z") / 1000;
    const change = (fields: Record<string, unknown>): Record<string, unknown> => ({
      chat: SUPERGROUP,
      from: TOMAS,
      date,
      old_chat_member: { status: "left", user: BOT },
      new_chat_member: { status: "member", user: BOT },
      ...fields,
    });

    it("reads the bot's own membership with its performer, in a group or a supergroup", () => {
      expect(readTelegramUpdate(bytes({ update_id: 30, my_chat_member: change({}) }))).toEqual({
        kind: "membership",
        updateType: "my_chat_member",
        membership: {
          chatId: SUPERGROUP.id,
          chatType: "supergroup",
          isForum: false,
          groupDocument: `{"v":1,"title":"Northwind Ops","title_date":${date}}`,
          at: new Date("2026-03-04T09:00:00Z"),
          // The performer as the group document keeps a person — never `language_code`.
          signal: {
            kind: "botMembership",
            at: new Date("2026-03-04T09:00:00Z"),
            performer: { id: TOMAS.id, first_name: "Tomás", last_name: "Ibarra", is_bot: false },
            old: { status: "left" },
            now: { status: "member" },
          },
        },
      });
      const basic = readTelegramUpdate(
        bytes({ update_id: 31, my_chat_member: change({ chat: { id: -4_012_345_678, type: "group", title: "Book club" } }) }),
      );
      expect(basic).toMatchObject({ kind: "membership", membership: { chatId: -4_012_345_678, chatType: "group" } });
    });

    it("keeps is_member for a restricted status only", () => {
      const restricted = readTelegramUpdate(
        bytes({
          update_id: 32,
          my_chat_member: change({ old_chat_member: { status: "restricted", is_member: false, user: BOT }, new_chat_member: { status: "member", is_member: true, user: BOT } }),
        }),
      );
      expect(restricted).toMatchObject({
        membership: { signal: { old: { status: "restricted", isMember: false }, now: { status: "member" } } },
      });
      expect(restricted.kind === "membership" && restricted.membership.signal).not.toHaveProperty("now.isMember");
    });

    it("reads a member update as that member joining or leaving, whoever it names", () => {
      const joined = readTelegramUpdate(
        bytes({
          update_id: 33,
          chat_member: change({ old_chat_member: { status: "left", user: TOMAS }, new_chat_member: { status: "member", user: TOMAS } }),
        }),
      );
      const removed = readTelegramUpdate(
        bytes({
          update_id: 34,
          chat_member: change({ old_chat_member: { status: "member", user: TOMAS }, new_chat_member: { status: "kicked", user: TOMAS } }),
        }),
      );
      expect(joined).toMatchObject({
        kind: "membership",
        updateType: "chat_member",
        membership: { signal: { kind: "memberJoined", userIds: [TOMAS.id], via: "chat_member" } },
      });
      expect(removed).toMatchObject({
        membership: { signal: { kind: "memberLeft", userId: TOMAS.id, via: "chat_member" } },
      });
    });

    it("refuses a membership update whose identity does not read, and ignores one outside a group", () => {
      for (const fields of [{ date: "now" }, { from: { id: 5 } }, { new_chat_member: { status: "promoted_to_owl", user: BOT } }, { chat: { id: 7, type: "supergroup" } }]) {
        expect(readTelegramUpdate(bytes({ update_id: 35, my_chat_member: change(fields) })).kind).toBe("unparseable");
      }
      expect(readTelegramUpdate(bytes({ update_id: 36, chat_member: { chat: SUPERGROUP } })).kind).toBe("unparseable");
      expect(readTelegramUpdate(bytes({ update_id: 37, chat_member: change({ chat: { id: -1_009_876_543_210, type: "channel" } }) })).kind).toBe("ignored");
    });

    it("carries a join or a leave in a service message as a signal naming its members, and nothing else carries one", () => {
      const joined = readTelegramUpdate(bytes({ update_id: 38, message: message({ new_chat_members: [TOMAS, BOT] }) }));
      const left = readTelegramUpdate(bytes({ update_id: 39, message: message({ left_chat_member: TOMAS }) }));
      const unreadable = readTelegramUpdate(bytes({ update_id: 40, message: message({ left_chat_member: { first_name: "x" } }) }));
      const text = readTelegramUpdate(bytes({ update_id: 41, message: message({ text: "joined" }) }));
      const sentAt = new Date("2026-03-04T08:15:03Z");
      expect(joined.kind === "groupMessage" && joined.message.signal).toEqual({
        kind: "memberJoined",
        at: sentAt,
        userIds: [TOMAS.id, BOT.id],
        via: "service_message",
      });
      expect(left.kind === "groupMessage" && left.message.signal).toEqual({ kind: "memberLeft", at: sentAt, userId: TOMAS.id, via: "service_message" });
      expect(unreadable.kind === "groupMessage" && unreadable.message.signal).toBeNull();
      expect(text.kind === "groupMessage" && text.message.signal).toBeNull();
    });
  });

  it("reads a private message for pairing and the one reply only — never as a group message", () => {
    const privateChat = { id: 5_550_000_002, type: "private", first_name: "Tomás" };
    expect(readTelegramUpdate(bytes({ update_id: 9, message: message({ chat: privateChat, text: "/start" }) }))).toEqual({
      kind: "privateMessage",
      updateType: "message",
      message: {
        chatId: 5_550_000_002,
        from: { id: 5_550_000_002, isBot: false, firstName: "Tomás", lastName: "Ibarra", username: null },
        text: "/start",
        forwarded: false,
        viaBot: false,
      },
    });
    const forwardedViaABot = message({
      chat: privateChat,
      text: "/start",
      forward_origin: { type: "hidden_user", date: 1_772_612_000, sender_user_name: "Someone" },
      via_bot: { id: 5_550_000_099, is_bot: true, first_name: "Relay" },
    });
    expect(readTelegramUpdate(bytes({ update_id: 9, message: forwardedViaABot }))).toMatchObject({
      kind: "privateMessage",
      message: { forwarded: true, viaBot: true },
    });
    // A photo has no text; it is still a private message, answered and never kept.
    const photo = message({ chat: privateChat, photo: [{ file_id: "never-kept", width: 1, height: 1 }] });
    expect(readTelegramUpdate(bytes({ update_id: 9, message: photo }))).toMatchObject({
      kind: "privateMessage",
      message: { text: null },
    });
  });

  it("answers a body it cannot read as unparseable, naming only paths and codes", () => {
    expect(readTelegramUpdate(bytes("{not json"))).toEqual({
      kind: "unparseable",
      updateType: undefined,
      issues: [{ path: "", code: "invalid_json" }],
    });
    expect(readTelegramUpdate(bytes({ message: message({ text: "x" }) })).kind).toBe("unparseable");
    expect(readTelegramUpdate(bytes({ update_id: 10 }))).toEqual({
      kind: "unparseable",
      updateType: undefined,
      issues: [{ path: "", code: "no_update_field" }],
    });

    const broken = readTelegramUpdate(bytes({ update_id: 11, message: { message_id: 1, date: 1, text: "a secret" } }));
    expect(broken).toEqual({ kind: "unparseable", updateType: "message", issues: [{ path: "message.chat", code: "invalid_type" }] });
    // The issues quote nothing the update carried.
    expect(JSON.stringify(broken)).not.toContain("a secret");

    const notAGroup = readTelegramUpdate(bytes({ update_id: 12, message: message({ chat: { ...SUPERGROUP, id: 42 }, text: "x" }) }));
    expect(notAGroup).toEqual({
      kind: "unparseable",
      updateType: "message",
      issues: [{ path: "message.chat.id", code: "invalid_value" }],
    });
  });
});

/**
 * **A group's titles after a title change**: titles are ordered by the service message's date, never by arrival, and a
 * change with nothing to revise answers the document unchanged, so the store writes nothing.
 */
describe("the group document after a title change", () => {
  const t1 = 1_772_611_200;
  const t2 = t1 + 3600;
  const document = (fields: Record<string, unknown>): string => JSON.stringify({ v: 1, ...fields });

  it.each([
    [
      "a newer title becomes current, and the one it replaces a former one",
      groupDocument("A", t1),
      "B",
      t2,
      { title: "B", title_date: t2, former_titles: ["A"] },
    ],
    [
      "a change sent before the message the group was first seen in only adds a former title",
      groupDocument("B", t2),
      "A",
      t1,
      { title: "B", title_date: t2, former_titles: ["A"] },
    ],
    [
      "an older change delivered after a newer one adds a former title and leaves the current one",
      document({ title: "C", title_date: t2, former_titles: ["A"] }),
      "B",
      t1,
      { title: "C", title_date: t2, former_titles: ["A", "B"] },
    ],
    [
      "two changes in one second: the first to land stays current",
      document({ title: "B", title_date: t1 }),
      "X",
      t1,
      { title: "B", title_date: t1, former_titles: ["X"] },
    ],
    [
      "renamed back: the old title is current again, and never also a former one",
      document({ title: "B", title_date: t1, former_titles: ["A"] }),
      "A",
      t2,
      { title: "A", title_date: t2, former_titles: ["B"] },
    ],
    [
      "a topic's names, and a field a later ticket adds, stay where they were",
      document({ title: "A", topics: { "27": { name: "Releases" } }, migration: { at: 1, linked_by: "migrate_to", continued_under_key: "1004012345678" } }),
      "B",
      t1,
      { title: "B", topics: { "27": { name: "Releases" } }, migration: { at: 1, linked_by: "migrate_to", continued_under_key: "1004012345678" }, title_date: t1, former_titles: ["A"] },
    ],
    ["a document that would not open starts again from the title", null, "B", t1, { title: "B", title_date: t1 }],
  ])("%s", (_, opened, title, date, revised) => {
    expect(JSON.parse(retitledGroupDocument(opened, title, date))).toEqual({ v: 1, ...revised });
  });

  it("answers the document unchanged, byte for byte, when a title change adds nothing", () => {
    for (const [name, opened, title, date] of [
      ["the same change again", document({ title: "B", title_date: t1, former_titles: ["A"] }), "B", t1],
      ["the change that created the group", groupDocument("B", t1), "B", t1],
      ["an older change whose title is already a former one", document({ title: "C", title_date: t2, former_titles: ["B"] }), "B", t1],
      // A document this version cannot read is never overwritten by it: a later version's, or a broken one.
      ["a document of a later version", JSON.stringify({ v: 2, name: "A" }), "B", t2],
      ["a document that does not read", "{not json", "B", t2],
    ] as const) {
      expect(retitledGroupDocument(opened, title, date), name).toBe(opened);
    }
  });

  it("hands the README the current title and the former ones, and nothing for a document that would not open", () => {
    expect(groupTitlesOf(document({ title: "C", title_date: t2, former_titles: ["A", "B"] }))).toEqual({
      title: "C",
      formerTitles: ["A", "B"],
    });
    expect(groupTitlesOf(groupDocument("Ops", t1))).toEqual({ title: "Ops", formerTitles: [] });
    expect(groupTitlesOf(null)).toEqual({ title: null, formerTitles: [] });
  });
});

/**
 * **A group's topic names after a forum message**: names are ordered by the date of the message they
 * were learned from, as titles are; a topic's creation embedded in its messages fills only a name never
 * seen; a topic seen with no name is remembered, so its `(name unknown)` folder is named once a name is
 * learned; and nothing to revise answers the document unchanged, so the store writes nothing.
 */
describe("the group document after a forum message", () => {
  const t1 = 1_772_611_200;
  const t2 = t1 + 3600;
  const document = (topics?: Record<string, unknown>): string =>
    JSON.stringify({ v: 1, title: "Northwind Ops", title_date: t1, ...(topics === undefined ? {} : { topics }) });
  const seen = { kind: "seen" } as const;
  const root = (name: string, date = t1) => ({ kind: "root", name, date }) as const;
  const named = (name: string, date: number) => ({ kind: "named", name, date }) as const;

  it.each([
    ["a topic's first message, naming nothing: the topic, with no name", document(), 27, seen, { "27": { name: null } }],
    ["the creation a topic message embeds, for a topic never seen", document(), 27, root("Releases"), { "27": { name: "Releases", name_date: t1 } }],
    [
      "the embedded creation, for a topic seen with no name: the name, and the folder it had",
      document({ "27": { name: null } }),
      27,
      root("Releases"),
      { "27": { name: "Releases", name_date: t1, former_names: [null] } },
    ],
    ["a topic's creation", document(), 4140, named("Incidents", t1), { "4140": { name: "Incidents", name_date: t1 } }],
    [
      "a newer rename: the new name current, the old one former",
      document({ "27": { name: "Releases", name_date: t1 } }),
      27,
      named("Releases 2026", t2),
      { "27": { name: "Releases 2026", name_date: t2, former_names: ["Releases"] } },
    ],
    [
      "an older rename delivered late: only a former name",
      document({ "27": { name: "Releases 2026", name_date: t2 } }),
      27,
      named("Releases", t1),
      { "27": { name: "Releases 2026", name_date: t2, former_names: ["Releases"] } },
    ],
    [
      "a rename of a topic seen with no name",
      document({ "27": { name: null } }),
      27,
      named("Releases", t2),
      { "27": { name: "Releases", name_date: t2, former_names: [null] } },
    ],
    [
      "renamed back: the old name current again, and never also a former one",
      document({ "27": { name: "B", name_date: t1, former_names: ["A"] } }),
      27,
      named("A", t2),
      { "27": { name: "A", name_date: t2, former_names: ["B"] } },
    ],
    [
      "General renamed, after its days were written as General",
      document({ "1": { name: null } }),
      1,
      named("Lobby", t2),
      { "1": { name: "Lobby", name_date: t2, former_names: [null] } },
    ],
    [
      "another topic beside it stays where it was",
      document({ "1": { name: null } }),
      27,
      root("Releases"),
      { "1": { name: null }, "27": { name: "Releases", name_date: t1 } },
    ],
  ])("%s", (_, opened, topicId, naming, topics) => {
    const revised = namedTopicDocument(opened, topicId, naming);
    expect(JSON.parse(revised ?? "null")).toEqual({ v: 1, title: "Northwind Ops", title_date: t1, topics });
  });

  it("answers the document unchanged, byte for byte, when a forum message adds nothing", () => {
    for (const [name, opened, topicId, naming] of [
      ["a message in a topic already known", document({ "27": { name: null } }), 27, seen],
      ["the embedded creation, for a topic already named — a rename since outranks it", document({ "27": { name: "Releases 2026", name_date: t2 } }), 27, root("Releases")],
      ["the same rename again", document({ "27": { name: "B", name_date: t2, former_names: ["A"] } }), 27, named("B", t2)],
      ["an older rename whose name is already a former one", document({ "27": { name: "C", name_date: t2, former_names: ["B"] } }), 27, named("B", t1)],
      // A document this version cannot read is never overwritten by it: a later version's, or a broken one.
      ["a document of a later version", JSON.stringify({ v: 2, name: "A" }), 27, named("B", t2)],
      ["a document that does not read", "{not json", 27, named("B", t2)],
      ["a document that would not open", null, 27, named("B", t2)],
    ] as const) {
      expect(namedTopicDocument(opened, topicId, naming), name).toBe(opened);
    }
  });

  it("hands the README each topic's current name and former ones, and nothing for a document that would not open", () => {
    const opened = document({ "1": { name: null }, "27": { name: "Releases 2026", name_date: t2, former_names: [null, "Releases"] } });
    expect([...groupTopicsOf(opened)]).toEqual([
      [1, { name: null, formerNames: [] }],
      [27, { name: "Releases 2026", formerNames: [null, "Releases"] }],
    ]);
    expect(groupTopicsOf(groupDocument("Ops", t1)).size).toBe(0);
    expect(groupTopicsOf(null).size).toBe(0);
  });

  it("keeps the topics through a title change, and the title through a topic's name", () => {
    const withTopic = namedTopicDocument(document(), 27, root("Releases"));
    const retitled = retitledGroupDocument(withTopic, "Northwind Operations", t2);
    expect(groupTitlesOf(retitled)).toEqual({ title: "Northwind Operations", formerTitles: ["Northwind Ops"] });
    expect(groupTopicsOf(retitled).get(27)).toEqual({ name: "Releases", formerNames: [] });
  });
});

describe("the owner gate's evidence in the group document", () => {
  const t1 = 1_772_611_200;
  const adder = { id: 5_550_000_901, first_name: "Ilse", is_bot: false, at: t1 };

  it("records who added the bot and which signal decided, keeps the titles, and a title change keeps them", () => {
    const withEvidence = withAdmissionEvidence(groupDocument("Ops", t1), {
      addedBy: adder,
      decidedBy: { source: "my_chat_member", at: t1, paired_user_id: adder.id, status: "member" },
    });
    expect(withEvidence).not.toBeNull();
    expect(addedByOf(withEvidence)).toEqual(adder);
    expect(groupTitlesOf(withEvidence)).toEqual({ title: "Ops", formerTitles: [] });
    const renamed = retitledGroupDocument(withEvidence, "Ops EU", t1 + 60);
    expect(addedByOf(renamed)).toEqual(adder);
    expect(JSON.parse(renamed)).toMatchObject({ admission_evidence: { source: "my_chat_member", paired_user_id: adder.id } });
  });

  it("writes nothing into a document it cannot read, and nothing when it already says so", () => {
    expect(withAdmissionEvidence(null, { addedBy: adder })).toBeNull();
    expect(withAdmissionEvidence(JSON.stringify({ v: 2, name: "A" }), { addedBy: adder })).toBeNull();
    const once = withAdmissionEvidence(groupDocument("Ops", t1), { addedBy: adder });
    expect(withAdmissionEvidence(once, { addedBy: adder })).toBeNull();
    expect(addedByOf(groupDocument("Ops", t1))).toBeNull();
  });
});

/**
 * **The migration pair, read**: each
 * service message on its own is a link between a basic group's id and the supergroup it became, both ids
 * range-checked at parse — which group a row belongs to hangs on them.
 */
describe("the migration pair at parse", () => {
  const OLD = { id: -4_012_345_678, type: "group", title: "Book club" };
  const NEW = { id: -1_004_012_345_678, type: "supergroup", title: "Book club" };
  const at = Date.parse("2026-03-04T10:00:00Z") / 1000;
  const read = (update: Record<string, unknown>) => readTelegramUpdate(bytes({ update_id: 7, ...update }));
  const said = (chat: typeof OLD, fields: Record<string, unknown>) => ({ message: { message_id: 9004, date: at, chat, from: TOMAS, ...fields } });

  it("reads the old chat's migrate_to_chat_id as a link, and keeps both ids in its service document", () => {
    const update = read(said(OLD, { migrate_to_chat_id: NEW.id }));
    expect(update).toMatchObject({
      kind: "groupMessage",
      message: { kind: "service", migration: { oldChatId: OLD.id, newChatId: NEW.id, linkedBy: "migrate_to" } },
    });
    if (update.kind !== "groupMessage") throw new Error("not a group message");
    expect(JSON.parse(update.message.document).service).toEqual({ kind: "migrate_to_chat_id", old_chat_id: OLD.id, new_chat_id: NEW.id });
  });

  it("reads the new chat's migrate_from_chat_id — sent by a bot on the supergroup's behalf — as the same link", () => {
    const update = read({
      message: { message_id: 1, date: at, chat: NEW, from: { id: 1_087_968_824, is_bot: true, first_name: "Group" }, sender_chat: NEW, migrate_from_chat_id: OLD.id },
    });
    expect(update).toMatchObject({
      kind: "groupMessage",
      message: { chatId: NEW.id, migration: { oldChatId: OLD.id, newChatId: NEW.id, linkedBy: "migrate_from" } },
    });
    if (update.kind !== "groupMessage") throw new Error("not a group message");
    expect(JSON.parse(update.message.document).service).toEqual({ kind: "migrate_from_chat_id", old_chat_id: OLD.id, new_chat_id: NEW.id });
  });

  it.each([
    ["a migrate_to naming a basic group's id", said(OLD, { migrate_to_chat_id: -4_012_345_679 }), "message.migrate_to_chat_id"],
    ["a migrate_to sent in a supergroup", said(NEW, { migrate_to_chat_id: -1_004_012_345_679 }), "message.migrate_to_chat_id"],
    ["a migrate_from naming a supergroup's id", said(NEW, { migrate_from_chat_id: -1_004_012_345_679 }), "message.migrate_from_chat_id"],
    ["a migrate_from sent in a basic group", said(OLD, { migrate_from_chat_id: -4_012_345_679 }), "message.migrate_from_chat_id"],
    ["an id past a basic group's range", said(NEW, { migrate_from_chat_id: -1_000_000_000_000 }), "message.migrate_from_chat_id"],
  ])("refuses %s as unparseable: nothing is written", (_, update, path) => {
    expect(read(update)).toEqual({ kind: "unparseable", updateType: "message", issues: [{ path, code: "invalid_value" }] });
  });

  it("carries no link on any other message, nor on an edit", () => {
    expect(read(said(OLD, { text: "hi" }))).toMatchObject({ message: { migration: null } });
    expect(read({ edited_message: { ...said(OLD, { migrate_to_chat_id: NEW.id }).message, edit_date: at + 1 } })).toMatchObject({
      message: { migration: null },
    });
  });
});

/**
 * **The group document across a link**.
 */
describe("the group document when a link is new, and after a fold", () => {
  const record = { at: 1_772_618_400, linked_by: "migrate_from" as const };
  const document = (fields: Record<string, unknown>): string => JSON.stringify({ v: 1, ...fields });

  it("records the migration once — a second link changes nothing — and never overwrites what it cannot read", () => {
    expect(JSON.parse(withMigrationRecord(document({ title: "Book club", title_date: 5 }), record) ?? "null")).toEqual({
      v: 1,
      title: "Book club",
      title_date: 5,
      migration: record,
    });
    expect(withMigrationRecord(document({ title: "Book club", migration: { at: 9, linked_by: "api_error" } }), record)).toBeNull();
    expect(withMigrationRecord(null, record)).toBeNull();
    expect(migratedAtOf(document({ title: "Book club", migration: record }))).toEqual(new Date(record.at * 1000));
    expect(migratedAtOf(document({ title: "Book club" }))).toBeNull();
  });

  it("keeps the old group's document, taking a newer title, the topic names and the record — never the converter's add", () => {
    const survivor = document({
      title: "Book club",
      title_date: 100,
      added_by: { id: 5_550_000_001, first_name: "Ilse", is_bot: false, at: 50 },
      admission_evidence: { source: "my_chat_member", at: 50 },
      topics: { "27": { name: null } },
    });
    const folded = document({
      title: "Book club (supergroup)",
      title_date: 200,
      added_by: { id: 5_550_000_812, first_name: "Radu", is_bot: false, at: 200 },
      admission_evidence: { source: "my_chat_member", at: 200 },
      topics: { "27": { name: "Releases", name_date: 210 }, "31": { name: "Ops", name_date: 220, former_names: [null] } },
    });
    expect(JSON.parse(foldedGroupDocument(survivor, folded, record) ?? "null")).toEqual({
      v: 1,
      title: "Book club (supergroup)",
      title_date: 200,
      former_titles: ["Book club"],
      added_by: { id: 5_550_000_001, first_name: "Ilse", is_bot: false, at: 50 },
      admission_evidence: { source: "my_chat_member", at: 50 },
      // Topic 27's days were written with no name known, then under its name; 31 came whole.
      topics: { "27": { name: "Releases", name_date: 210, former_names: [null] }, "31": { name: "Ops", name_date: 220, former_names: [null] } },
      migration: record,
    });
  });

  it("keeps the old title when the folded group's is older, remembering the other as a former one", () => {
    const merged = foldedGroupDocument(document({ title: "Book club", title_date: 300 }), document({ title: "Readers", title_date: 200 }), record);
    expect(groupTitlesOf(merged)).toEqual({ title: "Book club", formerTitles: ["Readers"] });
  });

  it("starts from the folded document, its evidence dropped, when the old one would not open; adds nothing from one that would not", () => {
    const folded = document({ title: "Book club", title_date: 200, added_by: { id: 1, first_name: "R", is_bot: false, at: 200 } });
    expect(JSON.parse(foldedGroupDocument(null, folded, record) ?? "null")).toEqual({ v: 1, title: "Book club", title_date: 200, migration: record });
    expect(JSON.parse(foldedGroupDocument(document({ title: "Book club", title_date: 1 }), null, record) ?? "null")).toEqual({
      v: 1,
      title: "Book club",
      title_date: 1,
      migration: record,
    });
    expect(foldedGroupDocument(null, null, record)).toBeNull();
  });
});

/**
 * **The pair's documents after a split**: nothing
 * moves, and each group's document records the migration and the other's key.
 */
describe("the group documents after a split", () => {
  const record = { at: 1_772_618_400, linked_by: "migrate_to" as const };
  const document = (fields: Record<string, unknown>): string => JSON.stringify({ v: 1, ...fields });
  const OLD_KEY = -4_012_345_678;
  const NEW_KEY = -1_004_012_345_678;

  it("the old group's says which key later messages are under, the new group's which key it continues", () => {
    const old = splitGroupDocument(document({ title: "Book club", title_date: 5 }), record, { continuedUnderKey: NEW_KEY });
    const continued = splitGroupDocument(document({ title: "Book club", title_date: 9 }), record, { continuesKey: OLD_KEY });
    expect(JSON.parse(old ?? "null")).toEqual({
      v: 1,
      title: "Book club",
      title_date: 5,
      migration: { ...record, continued_under_key: "1004012345678" },
    });
    expect(JSON.parse(continued ?? "null")).toEqual({
      v: 1,
      title: "Book club",
      title_date: 9,
      migration: { ...record, continues_key: "4012345678" },
    });
    expect(migrationSplitOf(old)).toEqual({ continuedUnderKey: "1004012345678" });
    expect(migrationSplitOf(continued)).toEqual({ continuesKey: "4012345678" });
    expect(migratedAtOf(continued)).toEqual(new Date(record.at * 1000));
  });

  it("records the split once — a second link changes nothing — keeps a record already there, and never overwrites what it cannot read", () => {
    const once = splitGroupDocument(document({ title: "Book club" }), record, { continuedUnderKey: NEW_KEY });
    expect(splitGroupDocument(once, record, { continuedUnderKey: NEW_KEY })).toBeNull();
    // A group holds one supergroup: a split naming another key changes nothing either.
    expect(splitGroupDocument(once, record, { continuedUnderKey: NEW_KEY - 1 })).toBeNull();
    const recorded = document({ title: "Book club", migration: { at: 9, linked_by: "api_error" } });
    expect(JSON.parse(splitGroupDocument(recorded, record, { continuesKey: OLD_KEY }) ?? "null").migration).toEqual({
      at: 9,
      linked_by: "api_error",
      continues_key: "4012345678",
    });
    expect(splitGroupDocument(null, record, { continuesKey: OLD_KEY })).toBeNull();
  });

  it("reads no pair from a group that was never split, a document that would not open, or a key that is not one", () => {
    expect(migrationSplitOf(document({ title: "Book club", migration: record }))).toBeNull();
    expect(migrationSplitOf(null)).toBeNull();
    expect(migrationSplitOf(document({ title: "x", migration: { ...record, continues_key: "12 | forged" } }))).toBeNull();
  });
});

describe("sealed direct document descriptors", () => {
  const descriptor = { file_id: "synthetic-download-handle", file_unique_id: "synthetic-family", mime_type: "application/pdf", file_size: 20_971_520 };
  const projected = (fields: Record<string, unknown>) => {
    const update = readTelegramUpdate(bytes({ update_id: 1, message: message(fields) }));
    expect(update.kind).toBe("groupMessage");
    if (update.kind !== "groupMessage") throw new Error("expected group message");
    return { ...update.message, opened: JSON.parse(update.message.document) };
  };

  it("keeps only whitelisted direct handles and hints, with a non-secret family lookup", () => {
    const result = projected({ caption: "kept caption", document: { ...descriptor, file_name: "report.pdf", file_path: "secret/path", token: "secret-token", thumbnail: { file_id: "thumbnail-handle" } } });
    expect(result.opened.media).toEqual({ kind: "document", file_name: "report.pdf", descriptor });
    expect(result.familyKey).toBe(familyKeyOf(descriptor.file_unique_id));
    expect(result.familyKey).toMatch(/^[a-f0-9]{64}$/);
    expect(result.document).not.toMatch(/secret\/path|secret-token|thumbnail-handle/);
  });

  it("keeps direct forwards but never nested reply, pin or external document handles", () => {
    expect(projected({ document: descriptor, forward_origin: { type: "hidden_user", date: 1, sender_user_name: "Someone" } }).familyKey).toBe(familyKeyOf(descriptor.file_unique_id));
    const parent = { message_id: 2, date: 1, document: descriptor };
    for (const fields of [{ text: "reply", reply_to_message: parent }, { pinned_message: parent }, { text: "external", external_reply: { ...parent, origin: { type: "hidden_user", date: 1, sender_user_name: "Someone" } } }]) {
      const result = projected(fields);
      expect(result.familyKey).toBeNull();
      expect(result.document).not.toContain(descriptor.file_id);
    }
  });

  it("honors media precedence even when animation carries a compatible document payload", () => {
    for (const fields of [{ animation: {}, document: descriptor }, { photo: [], document: descriptor }, { text: "text wins", document: descriptor }]) {
      const result = projected(fields);
      expect(result.familyKey).toBeNull();
      expect(result.document).not.toContain(descriptor.file_id);
    }
  });

  it("marks a malformed or over-bound descriptor without losing its caption", () => {
    for (const invalid of [
      { ...descriptor, file_id: "" }, { ...descriptor, file_unique_id: "" },
      { ...descriptor, file_id: "x".repeat(1025) }, { ...descriptor, file_unique_id: "ё".repeat(513) },
      { ...descriptor, file_size: -1 }, { ...descriptor, file_size: 1.2 },
      { ...descriptor, file_size: Number.MAX_SAFE_INTEGER + 1 }, { ...descriptor, mime_type: 123 },
    ]) {
      const result = projected({ caption: "still useful", document: invalid });
      const name = JSON.stringify(invalid).slice(0, 80);
      expect(result.opened.caption, name).toBe("still useful");
      expect(result.opened.media, name).toEqual({ kind: "document", descriptor_issue: "malformed" });
      expect(result.familyKey, name).toBeNull();
    }
  });

  it("keeps an oversize declaration for Source admission to explain, with no download in receiving", () => {
    expect(projected({ document: { ...descriptor, file_size: 20_971_521 } }).opened.media.descriptor.file_size).toBe(20_971_521);
  });

  it("reads legacy v1 without backfill and isolates a malformed stored descriptor", () => {
    expect(readMessageDocument('{"v":1,"caption":"legacy","media":{"kind":"document","file_name":"old.pdf"}}')).toEqual({ ok: true, document: { v: 1, caption: "legacy", media: { kind: "document", file_name: "old.pdf" } } });
    expect(readMessageDocument('{"v":1,"caption":"kept","media":{"kind":"document","descriptor":{"file_id":7}}}')).toEqual({ ok: true, document: { v: 1, caption: "kept", media: { kind: "document", descriptor_issue: "malformed" } } });
  });
});
