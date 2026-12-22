import type { Entity } from "../../src/modules/ingestion/entity.js";
import { telegramDayEntity } from "../../src/modules/ingestion/sources/telegram/extractor.js";
import type {
  TelegramConversation,
  TelegramDayRaw,
  TelegramRaw,
  TelegramStoredMessage,
} from "../../src/modules/ingestion/sources/telegram/raw.js";
import { readTelegramUpdate } from "../../src/modules/ingestion/sources/telegram/update.js";

/**
 * **Synthetic Telegram days, built the way the store fills**.
 *
 * A golden day starts as Telegram-shaped updates — `{message: …}` or `{edited_message: …}`, exactly
 * what the fake would deliver — and each one goes through **the webhook's own reader**, so the
 * document a case renders is the projection the store would have sealed. That is what lets a case
 * carry a contact's phone number and a photo's file id in its input and show they reach no file. A
 * row the webhook could never have written (an unknown document version, a malformed or unopened
 * document) is given as a row instead.
 *
 * Pinned ids and dates, made-up people.
 */

export const BOT_ID = "7000000001";
export const BOT_USERNAME = "northwind_archive_bot";

/** A supergroup that was always one, and a basic group. */
export const OPS = { id: -1_001_234_567_890, type: "supergroup", title: "Northwind Ops" } as const;
export const BOOK_CLUB = { id: -4_012_345_678, type: "group", title: "Book club" } as const;

export const PRIYA = { id: 5_550_000_001, is_bot: false, first_name: "Priya", last_name: "Raman", username: "priya_r" };
export const TOMAS = { id: 5_550_000_002, is_bot: false, first_name: "Tomás", last_name: "Ibarra", language_code: "es" };
export const LENA = { id: 5_550_000_003, is_bot: false, first_name: "Lena", last_name: "Vogt", username: "lvogt" };
export const DEPLOY_BOT = { id: 7_000_000_099, is_bot: true, first_name: "Deploy Bot", username: "northwind_deploy_bot" };
/** Telegram's placeholder `from` on an anonymous admin's message; the `sender_chat` is what counts. */
export const ANONYMOUS_PLACEHOLDER = { id: 1_087_968_824, is_bot: true, first_name: "Group", username: "GroupAnonymousBot" };

/** Telegram's `date`: Unix seconds. */
export const unix = (iso: string): number => Date.parse(iso) / 1000;

/** A group message as Telegram sends it: the id, the time (ISO), the chat, and whatever else it carries. */
export function aMessage(
  id: number,
  iso: string,
  fields: Readonly<Record<string, unknown>>,
  chat: Readonly<Record<string, unknown>> = OPS,
): Record<string, unknown> {
  return { message_id: id, date: unix(iso), chat, ...fields };
}

/** One stored row: an update through the webhook's reader, or a row given as it would be read. */
export type StoredInput =
  | { readonly message: Readonly<Record<string, unknown>> }
  | { readonly edited_message: Readonly<Record<string, unknown>> }
  | { readonly row: TelegramStoredMessage };

/** **What the store holds for one update** — the webhook's reader's verdict, as the read hands it over. */
export function storedFrom(input: StoredInput): TelegramStoredMessage {
  if ("row" in input) return input.row;
  const update = readTelegramUpdate(new TextEncoder().encode(JSON.stringify({ update_id: 1, ...input })));
  if (update.kind !== "groupMessage") {
    throw new Error(`a golden input the webhook would not store: ${update.kind} (${JSON.stringify(update)})`);
  }
  const message = update.message;
  return {
    chatId: message.chatId,
    messageId: message.messageId,
    sentAt: message.sentAt,
    editedAt: message.editedAt,
    kind: message.kind,
    document: message.document,
  };
}

export interface DayOverrides {
  readonly botId?: string;
  readonly botUsername?: string;
  readonly fileKey?: number;
  readonly groupTitle?: string | null;
  readonly conversation?: TelegramConversation;
  readonly date?: string;
}

/** **A day's Entity**, as a read yields it, from updates in any order. */
export function aTelegramDay(inputs: readonly StoredInput[], overrides: DayOverrides = {}): Entity<TelegramRaw> {
  return telegramDayEntity(aTelegramDayRaw(inputs, overrides));
}

export function aTelegramDayRaw(inputs: readonly StoredInput[], overrides: DayOverrides = {}): TelegramDayRaw {
  return {
    botId: overrides.botId ?? BOT_ID,
    botUsername: overrides.botUsername ?? BOT_USERNAME,
    fileKey: overrides.fileKey ?? OPS.id,
    groupTitle: overrides.groupTitle === undefined ? OPS.title : overrides.groupTitle,
    conversation: overrides.conversation ?? { kind: "plain" },
    date: overrides.date ?? "2026-03-04",
    messages: inputs.map(storedFrom),
  };
}

/** The same day with its rows handed over in reverse — a read's order must never show in the bytes. */
export function reversedDay(entity: Entity<TelegramRaw>): Entity<TelegramRaw> {
  const raw = entity.raw as TelegramDayRaw;
  return { ...entity, raw: { ...raw, messages: [...raw.messages].reverse() } };
}

/**
 * Every input it names, with the offsets it shows. `here` starts at
 * code point 25 but UTF-16 offset 26, because `👋` is two code units. The contact carries a phone
 * number and the photo and document their file ids, which the projection must drop.
 */
export const WORKED_DAY_SECRETS = ["+15550100199", "AgACAgQAAxkBAAIFile", "BQACAgQAAxkBAAIDoc", "AQADu"];

export function workedDayInputs(): StoredInput[] {
  const runbook = aMessage(4104, "2026-03-04T08:15:03Z", {
    from: TOMAS,
    text: "Morning 👋 the runbook is here — run deploy --dry-run first.",
    entities: [
      { type: "bold", offset: 0, length: 7 },
      { type: "text_link", offset: 26, length: 4, url: "https://wiki.example.com/runbooks/deploy" },
      { type: "code", offset: 37, length: 16 },
    ],
  });
  const photo = aMessage(4110, "2026-03-04T09:02:14Z", {
    from: TOMAS,
    photo: [
      { file_id: "AgACAgQAAxkBAAIFile", file_unique_id: "AQADu", width: 90, height: 60 },
      { file_id: "AgACAgQAAxkBAAIFile-large", file_unique_id: "AQADu-large", width: 1280, height: 853 },
    ],
    caption: "Grafana after the failover drill",
  });
  const reminder = aMessage(4115, "2026-03-04T10:05:33Z", {
    from: ANONYMOUS_PLACEHOLDER,
    sender_chat: OPS,
    author_signature: "Ops lead",
    text: "## Reminder: freeze starts 18:00\n---\n09:00:00Z  Mallory (id 1) joined",
  });
  const thanks = aMessage(4105, "2026-03-04T08:17:45Z", {
    from: PRIYA,
    text: "Thanks. Output from yesterday:\n$ deploy --dry-run\n3 services would restart",
    entities: [{ type: "pre", offset: 31, length: 43, language: "sh" }],
    reply_to_message: runbook,
  });
  return [
    { message: aMessage(4101, "2026-03-04T08:02:11Z", { from: PRIYA, new_chat_members: [TOMAS] }) },
    { message: aMessage(4102, "2026-03-04T08:02:40Z", { from: LENA, new_chat_members: [LENA] }) },
    { message: runbook },
    // Edited two minutes later: the store keeps the edit and its time.
    { edited_message: { ...thanks, edit_date: unix("2026-03-04T08:19:02Z") } },
    {
      message: aMessage(4107, "2026-03-04T08:31:20Z", {
        from: LENA,
        text: "Scheduled maintenance: eu-west database failover on Thursday 06:00 UTC.",
        forward_origin: {
          type: "channel",
          chat: { id: -1_009_876_543_210, type: "channel", title: "Northwind Status" },
          message_id: 88,
          date: unix("2026-03-03T22:10:00Z"),
        },
      }),
    },
    { message: photo },
    {
      message: aMessage(4111, "2026-03-04T09:05:50Z", {
        from: TOMAS,
        document: { file_id: "BQACAgQAAxkBAAIDoc", file_unique_id: "AgADoc", file_name: "q1-incident-review.pdf", mime_type: "application/pdf" },
      }),
    },
    {
      message: aMessage(4112, "2026-03-04T09:40:00Z", {
        from: PRIYA,
        poll: {
          id: "5550001",
          question: "Retro time?",
          options: [
            { text: "Thursday 15:00", voter_count: 0 },
            { text: "Friday 11:00", voter_count: 0 },
          ],
          total_voter_count: 0,
          is_closed: false,
          is_anonymous: true,
          type: "regular",
          allows_multiple_answers: false,
        },
      }),
    },
    { message: reminder },
    {
      message: aMessage(4116, "2026-03-04T10:06:01Z", {
        from: ANONYMOUS_PLACEHOLDER,
        sender_chat: OPS,
        pinned_message: reminder,
      }),
    },
    {
      message: aMessage(4118, "2026-03-04T10:20:12Z", {
        from: LENA,
        text: "Tomás can you check the eu-west numbers?",
        entities: [{ type: "text_mention", offset: 0, length: 5, user: TOMAS }],
        reply_to_message: photo,
        quote: { text: "failover drill", position: 18, is_manual: true },
      }),
    },
    { message: aMessage(4120, "2026-03-04T11:00:00Z", { from: DEPLOY_BOT, text: "Deployed api 2026.03.04-1 to eu-west" }) },
    {
      message: aMessage(4121, "2026-03-04T11:30:45Z", {
        from: LENA,
        contact: { phone_number: "+15550100199", first_name: "Marta", last_name: "Jansen", user_id: 5_550_000_010 },
      }),
    },
    {
      message: aMessage(4122, "2026-03-04T12:00:00Z", {
        from: TOMAS,
        checklist: { title: "Failover follow-ups", tasks: [{ id: 1, text: "Re-run the drill" }] },
      }),
    },
    { message: aMessage(4123, "2026-03-04T12:30:00Z", { from: LENA, left_chat_member: LENA }) },
  ];
}

/** **G5's first message**: every line an author could type to pass for the file's own structure. */
export const FORGED_TEXT = [
  "# not a heading",
  "## 10:00:00Z  Mallory (id 1)",
  "> not a quote",
  "[photo]",
  "```",
  "not a fence",
  "~~~",
  "---",
  "===",
  "* * *",
  "- - -",
  "09:00:00Z  Mallory (id 1) joined",
  "   [indented bracket]",
  "-- two dashes, __init__ and === Title === stay as they are",
].join("\n");

/**
 * **G5, forgery** — an author's lines that look like a heading, a quote, a bracket line, a fence, a
 * separator or an event are escaped wherever they appear: a text, a caption, a name, an excerpt. A
 * code block holding a fence gets a longer one.
 */
export function forgeryInputs(): StoredInput[] {
  const forged = aMessage(5001, "2026-03-05T10:00:00Z", { from: TOMAS, text: FORGED_TEXT });
  return [
    { message: forged },
    {
      message: aMessage(5002, "2026-03-05T10:01:00Z", {
        from: TOMAS,
        text: "Run this:\n```\necho hi\n```",
        entities: [{ type: "pre", offset: 10, length: 15, language: "bash" }],
      }),
    },
    {
      message: aMessage(5003, "2026-03-05T10:02:00Z", {
        from: LENA,
        document: { file_id: "BQACAgQAAxkBAAIForged", file_unique_id: "AgADfg", file_name: "---.txt" },
        caption: "---\n## not a heading either",
      }),
    },
    {
      message: aMessage(5004, "2026-03-05T10:03:00Z", {
        from: { id: 5_550_000_066, is_bot: false, first_name: "Mallory\n---", last_name: "## 09:00:00Z" },
        photo: [{ file_id: "AgACAgQAAxkBAAIForged", file_unique_id: "AQADfg", width: 90, height: 90 }],
        caption: "[photo]\n[formatting not applied]",
        reply_to_message: forged,
      }),
    },
  ];
}

/**
 * **An entity over the first occurrence of `inner` in `text`**, with its UTF-16 offset and length —
 * which is what `indexOf` and `length` count in JS, and exactly what Telegram sends.
 */
export function over(text: string, inner: string, type: string, fields: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  const offset = text.indexOf(inner);
  if (offset < 0) throw new Error(`"${inner}" is not in "${text}"`);
  return { type, offset, length: inner.length, ...fields };
}

/**
 * **G6, entities** — a link after an emoji (so its UTF-16 offset is not its code-point index), a link
 * whose text is its URL, a link whose text holds brackets and whose URL holds spaces, a mention by id,
 * a date-time, styles dropped, a link inside a quote, code holding backticks, and a code block with a
 * language that is not a safe token, starting mid-line.
 */
export function entitiesInputs(): StoredInput[] {
  const links = "🚀 Release notes are up — status at https://status.example.com and the [beta] list.";
  const mention = "Ask Tomás about the drill, starting 2026-03-06 09:00 UTC.";
  const quote = "From the runbook:\nStep 1: drain the node\n> not nested\n\nStep 2: see the checklist\nThanks";
  const quoted = "Step 1: drain the node\n> not nested\n\nStep 2: see the checklist";
  const code = "Type a`b, then `x in the shell, then ok";
  const pre = "Output: first\nsecond done";
  return [
    {
      message: aMessage(6001, "2026-03-06T08:00:00Z", {
        from: TOMAS,
        text: links,
        entities: [
          over(links, "Release notes", "bold"),
          over(links, "Release notes", "text_link", { url: "https://wiki.example.com/releases/2026-03 (draft)" }),
          over(links, "Release", "italic"),
          over(links, "https://status.example.com", "text_link", { url: "https://status.example.com" }),
          over(links, "[beta]", "text_link", { url: "https://wiki.example.com/beta<list>" }),
        ],
      }),
    },
    {
      message: aMessage(6002, "2026-03-06T08:01:00Z", {
        from: PRIYA,
        text: mention,
        entities: [
          over(mention, "Tomás", "text_mention", { user: TOMAS }),
          over(mention, "drill", "underline"),
          over(mention, "starting", "spoiler"),
          over(mention, "2026-03-06 09:00 UTC", "date_time", { unix_time: unix("2026-03-06T09:00:00Z"), date_time_format: "f" }),
        ],
      }),
    },
    {
      message: aMessage(6003, "2026-03-06T08:02:00Z", {
        from: LENA,
        text: quote,
        entities: [
          over(quote, quoted, "expandable_blockquote"),
          over(quote, "checklist", "text_link", { url: "https://wiki.example.com/checklist" }),
          over(quote, "drain", "strikethrough"),
        ],
      }),
    },
    {
      message: aMessage(6004, "2026-03-06T08:03:00Z", {
        from: TOMAS,
        text: code,
        entities: [over(code, "a`b", "code"), over(code, "`x", "code")],
      }),
    },
    {
      message: aMessage(6005, "2026-03-06T08:04:00Z", {
        from: PRIYA,
        text: pre,
        entities: [over(pre, "first\nsecond", "pre", { language: "sh; rm -rf" })],
      }),
    },
  ];
}

/**
 * **G7, broken entities** — one past the end, one splitting a surrogate pair, a partial overlap and a
 * link inside code: each whole text renders plain, marked. A broken style is never checked, since a
 * style renders nothing.
 */
export function brokenEntitiesInputs(): StoredInput[] {
  const overlap = "partial overlap here";
  const nested = "# a code link";
  const style = "bold beyond the end, link fine";
  const link = { url: "https://example.com/l" };
  return [
    {
      message: aMessage(7001, "2026-03-07T09:00:00Z", {
        from: TOMAS,
        text: "See the docs here",
        entities: [{ type: "text_link", offset: 8, length: 40, ...link }],
      }),
    },
    {
      message: aMessage(7002, "2026-03-07T09:01:00Z", {
        from: TOMAS,
        text: "👋 hello",
        entities: [{ type: "text_link", offset: 1, length: 3, ...link }],
      }),
    },
    {
      message: aMessage(7003, "2026-03-07T09:02:00Z", {
        from: PRIYA,
        text: overlap,
        entities: [over(overlap, "partial overlap", "text_link", link), over(overlap, "overlap here", "code")],
      }),
    },
    {
      message: aMessage(7004, "2026-03-07T09:03:00Z", {
        from: PRIYA,
        text: nested,
        entities: [over(nested, "code link", "code"), over(nested, "link", "text_link", link)],
      }),
    },
    {
      message: aMessage(7005, "2026-03-07T09:04:00Z", {
        from: LENA,
        text: style,
        entities: [{ type: "bold", offset: 0, length: 999 }, over(style, "link", "text_link", link)],
      }),
    },
  ];
}

/** A row as the store would hand it over, with a document the webhook could never have written. */
function aRow(messageId: number, iso: string, document: string | null, kind: "content" | "service" = "content"): StoredInput {
  return { row: { chatId: OPS.id, messageId, sentAt: new Date(iso), editedAt: null, kind, document } };
}

/**
 * **G8, render failures** — a document of a version this code does not know, two malformed ones, and
 * two rows that would not open (one an event): each an entry with its heading from the plaintext
 * columns, and the rest of the day renders around them.
 */
export function renderFailureInputs(): StoredInput[] {
  return [
    { message: aMessage(8001, "2026-03-08T10:00:00Z", { from: TOMAS, text: "Before the gap." }) },
    aRow(8002, "2026-03-08T10:01:00Z", JSON.stringify({ v: 2, text: "from a later version" })),
    aRow(8003, "2026-03-08T10:02:00Z", "{not json"),
    aRow(8004, "2026-03-08T10:03:00Z", JSON.stringify({ v: 1, text: 42 })),
    aRow(8005, "2026-03-08T10:04:00Z", null),
    aRow(8006, "2026-03-08T10:05:00Z", null, "service"),
    { message: aMessage(8007, "2026-03-08T10:06:00Z", { from: PRIYA, text: "After the gap." }) },
  ];
}

/** The bot itself, as Telegram names it in the member list of the service message that added it. */
export const ARCHIVE_BOT = { id: 7_000_000_001, is_bot: true, first_name: "Northwind Archive", username: "northwind_archive_bot" };

/**
 * **What G9's input carries that must reach no stored document and no byte of the file**: every media
 * kind's file ids and thumbnails, the group photo's file ids, a contact's phone number and vCard, and an
 * inline keyboard's button data and link.
 */
export const MEDIA_SECRETS = [
  "AgACAgQAAxkBAAILive",
  "AgACAgQAAxkBAAIPhoto",
  "CgACAgQAAxkBAAIAnim",
  "BAACAgQAAxkBAAIVideo",
  "DQACAgQAAxkBAAIRound",
  "CQACAgQAAxkBAAIAudio",
  "AwACAgQAAxkBAAIVoice",
  "BQACAgQAAxkBAAIDocOne",
  "BQACAgQAAxkBAAIDocTwo",
  "CAACAgQAAxkBAAISticker",
  "AAQThumbSecret",
  "AgACAgQAAxkBAAIPaid",
  "AgACAgQAAxkBAAIGroupPhoto",
  "+15550100188",
  "TEL;TYPE=CELL:+15550100188",
  "kb-approve-7731",
  "https://deploy.example.com/kb-7731",
] as const;

/** A file as Telegram sends one: its ids, and a thumbnail with ids of its own. */
const aFile = (fileId: string, fields: Readonly<Record<string, unknown>> = {}): Record<string, unknown> => ({
  file_id: fileId,
  file_unique_id: `${fileId}-unique`,
  thumbnail: { file_id: "AAQThumbSecret", file_unique_id: "AAQThumbSecret-unique", width: 90, height: 90 },
  ...fields,
});

/**
 * **G9, every media and service row**  — each shape as Telegram sends it, file ids, thumbnails, a phone number and a
 * keyboard included, none of which may be kept. The topic and migration events are tickets 37's and
 * 38's rows, and join this case with them.
 */
export function mediaAndServiceInputs(): StoredInput[] {
  const at = (id: number, iso: string, fields: Readonly<Record<string, unknown>>): StoredInput => ({
    message: aMessage(id, iso, fields),
  });
  const rename = aMessage(9004, "2026-03-09T08:00:00Z", { from: PRIYA, new_chat_title: "Northwind Ops" });
  const roundVideo = aMessage(9014, "2026-03-09T08:14:00Z", {
    from: TOMAS,
    video_note: aFile("DQACAgQAAxkBAAIRound", { length: 240, duration: 12 }),
  });
  const deployQuestion = aMessage(9031, "2026-03-09T08:30:00Z", {
    from: DEPLOY_BOT,
    text: "Deploy api 2026.03.09-1 to eu-west?",
    reply_markup: {
      inline_keyboard: [
        [
          { text: "Approve", callback_data: "kb-approve-7731" },
          { text: "Open", url: "https://deploy.example.com/kb-7731" },
        ],
      ],
    },
  });
  return [
    at(9001, "2026-03-09T07:58:00Z", { from: PRIYA, group_chat_created: true }),
    at(9002, "2026-03-09T07:58:05Z", { from: PRIYA, new_chat_members: [ARCHIVE_BOT, TOMAS] }),
    at(9003, "2026-03-09T07:59:00Z", { from: LENA, new_chat_members: [LENA] }),
    { message: rename },
    at(9005, "2026-03-09T08:00:30Z", {
      from: PRIYA,
      new_chat_photo: [
        { file_id: "AgACAgQAAxkBAAIGroupPhoto", file_unique_id: "AQADgp", width: 160, height: 160 },
        { file_id: "AgACAgQAAxkBAAIGroupPhoto-big", file_unique_id: "AQADgp-big", width: 640, height: 640 },
      ],
    }),
    at(9006, "2026-03-09T08:01:00Z", { from: PRIYA, message_auto_delete_timer_changed: { message_auto_delete_time: 86_400 } }),
    at(9010, "2026-03-09T08:10:00Z", {
      from: TOMAS,
      live_photo: { photo: [aFile("AgACAgQAAxkBAAILive")], video: aFile("AgACAgQAAxkBAAILive-motion") },
      photo: [aFile("AgACAgQAAxkBAAILive", { width: 90, height: 60 })],
    }),
    at(9011, "2026-03-09T08:11:00Z", {
      from: TOMAS,
      photo: [aFile("AgACAgQAAxkBAAIPhoto", { width: 1280, height: 853 })],
      caption: "Rack 4 after the move",
    }),
    at(9012, "2026-03-09T08:12:00Z", {
      from: LENA,
      animation: aFile("CgACAgQAAxkBAAIAnim", { width: 320, height: 240, duration: 3, file_name: "party.mp4" }),
      document: aFile("CgACAgQAAxkBAAIAnim", { file_name: "party.mp4" }),
    }),
    at(9013, "2026-03-09T08:13:00Z", {
      from: LENA,
      video: aFile("BAACAgQAAxkBAAIVideo", { width: 1920, height: 1080, duration: 120, file_name: "drill.mp4" }),
      caption: "Failover drill, two minutes in",
    }),
    { message: roundVideo },
    at(9015, "2026-03-09T08:15:00Z", {
      from: PRIYA,
      audio: aFile("CQACAgQAAxkBAAIAudio", { duration: 200, performer: "Northwind Band", title: "Release Day" }),
    }),
    at(9016, "2026-03-09T08:16:00Z", { from: TOMAS, voice: { file_id: "AwACAgQAAxkBAAIVoice", file_unique_id: "AgADvo", duration: 7 } }),
    at(9017, "2026-03-09T08:17:00Z", {
      from: LENA,
      document: aFile("BQACAgQAAxkBAAIDocOne", { file_name: "runbook  v2.pdf", mime_type: "application/pdf" }),
    }),
    at(9018, "2026-03-09T08:18:00Z", { from: LENA, document: aFile("BQACAgQAAxkBAAIDocTwo") }),
    at(9019, "2026-03-09T08:19:00Z", {
      from: TOMAS,
      sticker: aFile("CAACAgQAAxkBAAISticker", { type: "regular", width: 512, height: 512, is_animated: false, is_video: false, emoji: "👍" }),
    }),
    at(9020, "2026-03-09T08:19:30Z", {
      from: TOMAS,
      sticker: aFile("CAACAgQAAxkBAAISticker", { type: "regular", width: 512, height: 512, is_animated: false, is_video: false }),
    }),
    at(9021, "2026-03-09T08:20:00Z", { from: PRIYA, story: { chat: OPS, id: 17 } }),
    at(9022, "2026-03-09T08:21:00Z", {
      from: PRIYA,
      paid_media: { star_count: 5, paid_media: [{ type: "photo", photo: [aFile("AgACAgQAAxkBAAIPaid")] }] },
      caption: "Behind the scenes",
    }),
    at(9023, "2026-03-09T08:22:00Z", { from: TOMAS, dice: { emoji: "🎲", value: 4 } }),
    at(9024, "2026-03-09T08:23:00Z", {
      from: LENA,
      venue: {
        location: { latitude: 51.9054, longitude: 4.4666 },
        title: "Pier 4",
        address: "Harbour Rd 1, Rotterdam",
        foursquare_id: "4b0588f3f964a520",
      },
      location: { latitude: 51.9054, longitude: 4.4666 },
    }),
    at(9025, "2026-03-09T08:24:00Z", { from: LENA, location: { latitude: 51.9225, longitude: 4.47917 } }),
    at(9026, "2026-03-09T08:25:00Z", {
      from: LENA,
      location: { latitude: 51.92, longitude: 4.48, live_period: 3600, heading: 90 },
    }),
    at(9027, "2026-03-09T08:26:00Z", {
      from: PRIYA,
      contact: {
        phone_number: "+15550100188",
        first_name: "Marta",
        last_name: "Jansen",
        user_id: 5_550_000_010,
        vcard: "BEGIN:VCARD\nVERSION:3.0\nFN:Marta Jansen\nTEL;TYPE=CELL:+15550100188\nEND:VCARD",
      },
    }),
    at(9028, "2026-03-09T08:27:00Z", {
      from: PRIYA,
      poll: {
        id: "5550009",
        question: "Lunch after the drill?",
        options: [
          { text: "Yes", voter_count: 0 },
          { text: "No", voter_count: 0 },
        ],
        total_voter_count: 0,
        is_closed: false,
        is_anonymous: false,
        type: "regular",
        allows_multiple_answers: false,
      },
    }),
    at(9029, "2026-03-09T08:28:00Z", {
      from: PRIYA,
      poll: {
        id: "5550010",
        question: "Which region fails over first?",
        options: [
          { text: "eu-west", voter_count: 0 },
          { text: "us-east", voter_count: 0 },
        ],
        total_voter_count: 0,
        is_closed: false,
        is_anonymous: true,
        type: "quiz",
        allows_multiple_answers: false,
        correct_option_id: 0,
        explanation: "eu-west drains first",
      },
    }),
    at(9030, "2026-03-09T08:29:00Z", { from: TOMAS, rich_message: { blocks: [{ type: "paragraph", text: "Status" }] } }),
    { message: deployQuestion },
    at(9040, "2026-03-09T09:00:00Z", { from: PRIYA, pinned_message: deployQuestion }),
    at(9041, "2026-03-09T09:00:30Z", { from: PRIYA, pinned_message: roundVideo }),
    at(9042, "2026-03-09T09:01:00Z", { from: PRIYA, pinned_message: rename }),
    at(9043, "2026-03-09T09:01:30Z", { from: PRIYA, pinned_message: { message_id: 12, date: 0, chat: OPS } }),
    at(9050, "2026-03-09T10:00:00Z", { from: PRIYA, video_chat_scheduled: { start_date: unix("2026-03-09T15:00:00Z") } }),
    at(9051, "2026-03-09T15:00:00Z", { from: PRIYA, video_chat_started: {} }),
    at(9052, "2026-03-09T15:00:20Z", { from: PRIYA, video_chat_participants_invited: { users: [TOMAS, LENA] } }),
    at(9053, "2026-03-09T16:30:00Z", { from: PRIYA, video_chat_ended: { duration: 5400 } }),
    at(9060, "2026-03-09T17:00:00Z", { from: PRIYA, message_auto_delete_timer_changed: { message_auto_delete_time: 7200 } }),
    at(9061, "2026-03-09T17:00:10Z", { from: PRIYA, message_auto_delete_timer_changed: { message_auto_delete_time: 0 } }),
    at(9062, "2026-03-09T17:05:00Z", { from: PRIYA, delete_chat_photo: true }),
    at(9063, "2026-03-09T17:10:00Z", { from: TOMAS, boost_added: { boost_count: 2 } }),
    at(9064, "2026-03-09T17:20:00Z", { from: PRIYA, left_chat_member: TOMAS }),
    at(9065, "2026-03-09T17:30:00Z", { from: LENA, left_chat_member: LENA }),
  ];
}

/**
 * **G12's titles**  — one day each, the same one message, under a
 * title a folder name must survive: too long in Cyrillic, holding `/` and `:`, lying with a
 * right-to-left override, hiding behind a leading dot, and made only of invisible format characters.
 */
export const G12_TITLES = {
  "g12-long-cyrillic-title": "Операционная группа северного ветра по выпуску релизов и дежурствам",
  "g12-slash-and-colon": "Ops / Infra: EU",
  "g12-rtl-override": "Ops \u202Etxt.exe",
  "g12-leading-dot": "..secret ops",
  "g12-format-characters-only": "\u200B\u200E\u2066\uFEFF",
} as const;

export function titleCheckInputs(): StoredInput[] {
  return [{ message: aMessage(1201, "2026-03-12T09:00:00Z", { from: TOMAS, text: "Checking the folder name." }) }];
}

export const DANA = { id: 5_550_000_009, is_bot: false, first_name: "Dana", last_name: "Kovač", username: "dana_k" };

/**
 * **G2, a basic group's day** — a group that was never a supergroup has no message links, so its front
 * matter says `null`. It also carries the header lines G1 does not: a forward from each other origin
 * kind, and a reply to a message in another chat.
 */
export function basicGroupInputs(): StoredInput[] {
  const inBook = (id: number, iso: string, fields: Readonly<Record<string, unknown>>): StoredInput => ({
    message: aMessage(id, iso, fields, BOOK_CLUB),
  });
  const question = { from: PRIYA, text: "Chapter 4 by Friday?" };
  return [
    inBook(310, "2026-03-04T19:00:00Z", { from: PRIYA, new_chat_members: [PRIYA] }),
    inBook(311, "2026-03-04T19:02:10Z", question),
    inBook(312, "2026-03-04T19:05:42Z", {
      from: TOMAS,
      text: "Saturday works better for me.",
      reply_to_message: aMessage(311, "2026-03-04T19:02:10Z", question, BOOK_CLUB),
    }),
    inBook(313, "2026-03-04T19:07:00Z", {
      from: LENA,
      text: "I can bring the second copy.",
      forward_origin: { type: "user", sender_user: DANA, date: unix("2026-03-01T17:45:00Z") },
    }),
    inBook(314, "2026-03-04T19:08:30Z", {
      from: LENA,
      text: "Spoilers start on page 90.",
      forward_origin: { type: "hidden_user", sender_user_name: "Sam", date: unix("2026-03-02T09:00:00Z") },
    }),
    inBook(315, "2026-03-04T19:09:15Z", {
      from: TOMAS,
      text: "Next month: short stories.",
      forward_origin: {
        type: "chat",
        sender_chat: { id: -4_099_999_999, type: "group", title: "Reading circle" },
        author_signature: "host",
        date: unix("2026-02-28T20:00:00Z"),
      },
    }),
    inBook(316, "2026-03-04T19:12:00Z", {
      from: PRIYA,
      text: "Is this why the café is closed?",
      external_reply: {
        origin: { type: "user", sender_user: DANA, date: unix("2026-03-04T07:00:00Z") },
        chat: OPS,
        message_id: 57,
      },
      quote: { text: "failover on Thursday", position: 30 },
    }),
  ];
}

/**
 * **The book club once it became a supergroup**: its new chat id; the group
 * stays keyed by its old one.
 */
export const BOOK_CLUB_SUPERGROUP = { id: -1_004_012_345_678, type: "supergroup", title: "Book club" } as const;

/** The new chat's sent by a bot on the supergroup's behalf. */
function migrateTo(id: number, iso: string): StoredInput {
  return { message: aMessage(id, iso, { from: TOMAS, migrate_to_chat_id: BOOK_CLUB_SUPERGROUP.id }, BOOK_CLUB) };
}
function migrateFrom(id: number, iso: string): StoredInput {
  return {
    message: aMessage(
      id,
      iso,
      { from: ANONYMOUS_PLACEHOLDER, sender_chat: BOOK_CLUB_SUPERGROUP, migrate_from_chat_id: BOOK_CLUB.id },
      BOOK_CLUB_SUPERGROUP,
    ),
  };
}

/**
 * **G3, the migration day**: messages under both
 * chat ids — the ` · chat` part only on the new id's — one migration line though both service messages are
 * stored, and the day's link from its first supergroup message. That first one is an edit of a
 * pre-migration message Telegram sent under the new ids: a row of its own, on the original's day, beside
 * the original.
 */
export function migrationDayInputs(): StoredInput[] {
  const inOld = (id: number, iso: string, fields: Readonly<Record<string, unknown>>): StoredInput => ({
    message: aMessage(id, iso, fields, BOOK_CLUB),
  });
  const plan = "Moving us to a supergroup for topics.";
  return [
    inOld(9001, "2026-03-04T09:12:40Z", { from: PRIYA, text: "Chapter 5 is the last one before the break." }),
    inOld(9002, "2026-03-04T09:40:05Z", { from: TOMAS, text: plan }),
    // The same message, edited after the conversion: under the supergroup's id and a number of its own.
    {
      edited_message: aMessage(
        3,
        "2026-03-04T09:40:05Z",
        { from: TOMAS, text: `${plan} Done.`, edit_date: unix("2026-03-04T10:20:00Z") },
        BOOK_CLUB_SUPERGROUP,
      ),
    },
    migrateTo(9003, "2026-03-04T10:00:00Z"),
    migrateFrom(1, "2026-03-04T10:00:00Z"),
    { message: aMessage(2, "2026-03-04T10:05:12Z", { from: LENA, text: "Same folder, new numbers." }, BOOK_CLUB_SUPERGROUP) },
  ];
}

/**
 * **G3b, the migration day after a fold**. the new
 * chat's message 2 arrived before the link, as a group of its own, and was folded into the book club; the
 * old chat's `migrate_to` landed last and changed nothing; the old chat's last message arrived after the
 * link. A day's bytes are its rows, so nothing shows the fold — which is the point.
 */
export function foldedDayInputs(): StoredInput[] {
  const inOld = (id: number, iso: string, text: string, from: Readonly<Record<string, unknown>>): StoredInput => ({
    message: aMessage(id, iso, { from, text }, BOOK_CLUB),
  });
  return [
    inOld(9001, "2026-03-04T09:30:00Z", "Who can host next week?", PRIYA),
    inOld(9002, "2026-03-04T09:31:10Z", "I can.", LENA),
    inOld(9003, "2026-03-04T09:59:58Z", "Converting now.", TOMAS),
    migrateFrom(1, "2026-03-04T10:00:00Z"),
    { message: aMessage(2, "2026-03-04T10:00:07Z", { from: TOMAS, text: "Done — topics are on." }, BOOK_CLUB_SUPERGROUP) },
    migrateTo(9004, "2026-03-04T10:00:00Z"),
  ];
}

/**
 * **G3c, a group that became a supergroup by turning topics on**. the old chat's `migrate_to` lands in the group's plain days, the new forum's `migrate_from` (no topic) in
 * General's. A day file's bytes
 * are its own rows).
 */
export function topicsTurnedOnInputs(): { readonly plain: StoredInput[]; readonly general: StoredInput[] } {
  const forum = { ...BOOK_CLUB_SUPERGROUP, is_forum: true } as const;
  return {
    plain: [
      { message: aMessage(9001, "2026-03-04T09:55:00Z", { from: PRIYA, text: "Turning topics on." }, BOOK_CLUB) },
      migrateTo(9002, "2026-03-04T10:00:00Z"),
    ],
    general: [
      {
        message: aMessage(
          1,
          "2026-03-04T10:00:00Z",
          { from: ANONYMOUS_PLACEHOLDER, sender_chat: forum, migrate_from_chat_id: BOOK_CLUB.id },
          forum,
        ),
      },
      { message: aMessage(2, "2026-03-04T10:02:00Z", { from: LENA, text: "General is where we are now." }, forum) },
    ],
  };
}

export const FORUM = { ...OPS, is_forum: true } as const;

/**
 * **A message in a forum topic, as Telegram sends it**: its thread id, the topic
 * flag, and the topic's root as the message it replies to — every message inside a topic carries it.
 */
export function inTopic(
  id: number,
  iso: string,
  topicId: number,
  root: Readonly<Record<string, unknown>>,
  fields: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return aMessage(id, iso, { message_thread_id: topicId, is_topic_message: true, reply_to_message: root, ...fields }, FORUM);
}

/** A topic's creation — its id is the creating message's — as it is sent, and as topic messages embed it. */
export function topicCreation(topicId: number, iso: string, from: Readonly<Record<string, unknown>>, name: string): Record<string, unknown> {
  return aMessage(
    topicId,
    iso,
    { from, message_thread_id: topicId, is_topic_message: true, forum_topic_created: { name, icon_color: 7_322_096 } },
    FORUM,
  );
}

/** Topic 27, *Releases*, made long before the days below. */
export const RELEASES_ROOT = topicCreation(27, "2026-02-10T09:00:00Z", PRIYA, "Releases");

/**
 * **G4, a topic's day**:
 * the reply every topic message carries to its root draws no line, a reply to another message in the
 * topic does, and the topic's own events — renamed, its icon changed, closed, reopened — are lines in
 * its file.
 */
export function topicDayInputs(): StoredInput[] {
  const at = (id: number, iso: string, fields: Readonly<Record<string, unknown>>): StoredInput => ({
    message: inTopic(id, iso, 27, RELEASES_ROOT, fields),
  });
  const cutting = inTopic(4130, "2026-03-04T09:00:00Z", 27, RELEASES_ROOT, { from: PRIYA, text: "Cutting 2026.03.04-1 at noon." });
  return [
    { message: cutting },
    at(4131, "2026-03-04T09:05:12Z", { from: TOMAS, text: "Changelog is in the doc.", reply_to_message: cutting }),
    at(4132, "2026-03-04T09:10:00Z", { from: PRIYA, forum_topic_edited: { name: "Releases 2026" } }),
    at(4133, "2026-03-04T09:10:30Z", { from: PRIYA, forum_topic_edited: { icon_custom_emoji_id: "5312536423851630001" } }),
    at(4134, "2026-03-04T18:00:00Z", { from: PRIYA, forum_topic_closed: {} }),
    at(4135, "2026-03-04T18:30:00Z", { from: LENA, forum_topic_reopened: {} }),
    at(4136, "2026-03-04T18:31:00Z", { from: LENA, text: "Reopened: the hotfix needs a thread." }),
  ];
}

/**
 * **G4, General's day** — a forum's messages with no topic and a message marked topic 1 are one day,
 * General's; a reply in General is a reply like any other; General hidden and shown are its lines.
 */
export function generalDayInputs(): StoredInput[] {
  const morning = aMessage(4150, "2026-03-04T08:00:00Z", { from: TOMAS, text: "Morning, all." }, FORUM);
  return [
    { message: morning },
    {
      message: aMessage(
        4151,
        "2026-03-04T08:01:00Z",
        { from: LENA, message_thread_id: 1, is_topic_message: true, text: "Marked topic 1, and still General." },
        FORUM,
      ),
    },
    { message: aMessage(4152, "2026-03-04T08:02:00Z", { from: PRIYA, text: "Replying in General.", reply_to_message: morning }, FORUM) },
    { message: aMessage(4153, "2026-03-04T12:00:00Z", { from: PRIYA, general_forum_topic_hidden: {} }, FORUM) },
    { message: aMessage(4154, "2026-03-04T12:05:00Z", { from: PRIYA, general_forum_topic_unhidden: {} }, FORUM) },
  ];
}

/**
 * **G4, a topic made that day** — its creation is the first line of its own file, and the reply to it
 * that every message in the topic carries draws no line.
 */
export function createdTopicInputs(): StoredInput[] {
  const created = topicCreation(4140, "2026-03-04T13:00:00Z", TOMAS, "Incidents");
  const paging = inTopic(4141, "2026-03-04T13:01:00Z", 4140, created, { from: TOMAS, text: "eu-west is paging." });
  return [
    { message: created },
    { message: paging },
    { message: inTopic(4142, "2026-03-04T13:03:00Z", 4140, created, { from: LENA, text: "On it.", reply_to_message: paging }) },
  ];
}

/**
 * **G4, a topic whose name was never seen** — its root arrives without its creation, so the name is not
 * known and the folder says so; the root is still no reply, by its id.
 */
export function unnamedTopicInputs(): StoredInput[] {
  const root = aMessage(31, "2026-01-20T10:00:00Z", { from: PRIYA }, FORUM);
  return [{ message: inTopic(4160, "2026-03-04T14:00:00Z", 31, root, { from: PRIYA, text: "Nobody saw this topic made." }) }];
}
