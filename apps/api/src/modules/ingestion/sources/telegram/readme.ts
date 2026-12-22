import { tableCell } from "../table-cell.js";
import { isSupergroupId } from "./admission.js";
import { TELEGRAM_SOURCE_TYPE } from "./config.js";
import {
  readableTitle,
  telegramBotUrl,
  telegramGroupDirectory,
  telegramKeyOf,
  telegramTopicDirectory,
  topicHalf,
} from "./paths.js";
import {
  TELEGRAM_BOT_KIND,
  type TelegramRosterGroup,
  type TelegramRosterRaw,
  type TelegramRosterSplit,
  type TelegramRosterTopic,
} from "./raw.js";

/**
 * ⚠⚠ **The bot's README: the one file in this corpus that is not messages**.
 *
 * An agent that has never seen this folder learns from it which groups are here, where their files
 * are, how a day file is written — its bracket lines and its escapes — how to read an object id, how
 * to build a link to one message, and what is never in the archive. The prose is the point of the
 * file, not decoration around a table.
 *
 * The shape: the five front-matter keys, the heading, the fixed opening, the groups table, the topics
 * table when any group has topics, then the fixed sections. Only the bot's id and username and the
 * tables' rows vary between two Connections.
 *
 * ## What it lists, and what it never carries
 *
 * - **Only the groups it is handed**, and the store hands over only groups with a message a day file
 *   renders [`raw.ts`]: a refused or held-only group's title never reaches the Vault.
 * - **No admission state**, no coverage date and no message count: they change often and the
 *   dashboard shows them.
 * - **Rows ordered by the key, numerically**, and each group's chat ids with its key's own first, so
 *   the bytes are a function of the set and never of the order a query returned it in.
 *
 * ## Migration
 *
 * *A group that became a supergroup* and each linked group's *became a supergroup*; a split
 * pair's key ids.
 *
 * ## ⚠⚠ Changing {@link README_OPENING} or {@link README_SECTIONS} is a **renderer change**
 *
 * An edit here ships with the cursor reset a golden diff prints.
 */
export function renderReadme(roster: TelegramRosterRaw): string {
  return [
    frontMatter(roster),
    "",
    `# ${telegramReadmeHeading(roster.botId)}`,
    "",
    ...README_OPENING,
    "",
    "## The groups",
    "",
    ...groupsTable(roster.groups),
    "",
    ...topicsSection(roster.groups),
    ...README_SECTIONS,
    "",
  ].join("\n");
}

/** The heading and the Entity's title: the bot's id, never its mutable username. */
export function telegramReadmeHeading(botId: string): string {
  return `Telegram · bot ${botId}`;
}

/**
 * **The same five keys as a day's, in the same order**: the object id and the bot id are
 * both the bot id — one says which object the Manifest holds, the other which bot this file is about
 * — and the link is the bot's `t.me` address.
 */
function frontMatter(roster: TelegramRosterRaw): string {
  return [
    "---",
    `moat8_kind: ${TELEGRAM_BOT_KIND}`,
    `moat8_source_type: ${TELEGRAM_SOURCE_TYPE}`,
    `moat8_source_object_id: ${JSON.stringify(roster.botId)}`,
    `moat8_bot_id: ${JSON.stringify(roster.botId)}`,
    `moat8_source_url: ${JSON.stringify(telegramBotUrl(roster.botUsername))}`,
    "---",
  ].join("\n");
}

/**
 * **One row per group: its current title, its key, every chat id it has had, and the folders its older
 * days may still sit in**.
 *
 * The title is whole, with invisibles and bidi controls removed and whitespace collapsed, and
 * `(untitled)` for an empty title or a document that would not open, through the
 * shared table cell — so a title chosen by whoever added the bot can neither break the row nor make it
 * lie about itself. Chat ids are signed, as Telegram sends them; the key is the one without its minus
 * sign, and it is what the group's folder ends in.
 */
function groupsTable(unordered: readonly TelegramRosterGroup[]): readonly string[] {
  const groups = byKey(unordered);
  return [
    "| group | key | chat ids | older directories |",
    "|---|---|---|---|",
    ...groups.map(
      (group) =>
        `| ${tableCell(readableTitle(group.title))} | ${telegramKeyOf(group.fileKey)} | ${chatIdsOf(group).join(", ")} | ` +
        `${olderDirectoriesOf(group)} |`,
    ),
  ];
}

/** Groups ascending by key, which is descending by the signed file key. */
function byKey(groups: readonly TelegramRosterGroup[]): readonly TelegramRosterGroup[] {
  return [...groups].sort((left, right) => right.fileKey - left.fileKey);
}

/**
 * **One row per forum topic: its group's key, its name, its id, and the folders its older days may
 * still sit in**  — rows by the group's
 * key, then the topic's id, each as a number.
 *
 * The name is the whole current one, as the groups table shows a title, or `General` for an unnamed
 * topic 1 and `(name unknown)` for any other name never seen — what its folder is called. A bot whose
 * groups have no topics has no such section: an empty table would only say so at more length.
 */
function topicsSection(groups: readonly TelegramRosterGroup[]): readonly string[] {
  const rows = byKey(groups).flatMap((group) =>
    [...group.topics]
      .sort((left, right) => left.id - right.id)
      .map(
        (topic) =>
          `| ${telegramKeyOf(group.fileKey)} | ${tableCell(topicName(topic))} | ${topic.id} | ${olderTopicDirectoriesOf(topic)} |`,
      ),
  );
  if (rows.length === 0) return [];
  return ["## The topics", "", "| group key | topic | id | older directories |", "|---|---|---|---|", ...rows, ""];
}

/** A topic's current name as the README shows it: whole, like a title, or what its folder calls it. */
function topicName(topic: TelegramRosterTopic): string {
  return topic.name === null ? topicHalf(topic.id, null) : readableTitle(topic.name);
}

/**
 * **The folders a renamed topic's older days may still sit in** — one per former name, `(name unknown)`
 * (or `General`) for the time its days were written with no name known, named as on disk, each once,
 * never the current folder. Listed by name, as a group's are, not by whether a day still sits there.
 */
function olderTopicDirectoriesOf(topic: TelegramRosterTopic): string {
  const current = telegramTopicDirectory(topic.id, topic.name);
  const older = [...new Set(topic.formerNames.map((name) => telegramTopicDirectory(topic.id, name)))].filter(
    (directory) => directory !== current,
  );
  return older.length === 0 ? NO_OLDER_DIRECTORIES : older.map(tableCell).join(", ");
}

/** What a group that has never been renamed shows, so the column is never blank (Slack's mark). */
const NO_OLDER_DIRECTORIES = "—";

/**
 * **The folders a renamed group's older days may still sit in**: one
 * per former title, named exactly as it is on disk — the title half, the key, the Exporter's sanitiser
 * — in the order the titles were learned, each once, and never the folder the current title names.
 *
 * ⚠ A folder is listed by its title, not by whether a day still sits in it: the README is rendered
 * from the store, which knows titles and not the Manifest. So a title the group had only between two
 * reads — or whose every day has since rendered again and moved — names a folder that holds nothing.
 */
function olderDirectoriesOf(group: TelegramRosterGroup): string {
  const current = telegramGroupDirectory(group.title, group.fileKey);
  const older = [...new Set(group.formerTitles.map((title) => telegramGroupDirectory(title, group.fileKey)))].filter(
    (directory) => directory !== current,
  );
  return older.length === 0 ? NO_OLDER_DIRECTORIES : older.map(tableCell).join(", ");
}

/**
 * The key's own chat id first — the id the group was first seen under — then the others, ascending; in a
 * group that became a supergroup here (a migration link attached one of its ids, whichever), its
 * supergroup id says so. In a **split
 * pair** the key's own id names the other half. the old group's, the key its later messages
 * are under; the new group's, the key it continues.
 */
function chatIdsOf(group: TelegramRosterGroup): readonly string[] {
  const ids = new Set(group.chatIds.map(({ chatId }) => chatId));
  const others = [...ids].filter((chatId) => chatId !== group.fileKey).sort((left, right) => left - right);
  const migrated = group.chatIds.some(({ linkedBy }) => linkedBy !== "first_seen");
  return [group.fileKey, ...others].map((chatId) => {
    if (chatId === group.fileKey && group.split !== undefined) return `${chatId} ${splitNote(group.split)}`;
    return migrated && isSupergroupId(chatId) ? `${chatId} ${BECAME_A_SUPERGROUP}` : String(chatId);
  });
}

/** What a linked group's supergroup id says beside it. */
const BECAME_A_SUPERGROUP = "(became a supergroup)";

/** What a split pair's key id says beside it, naming the other half. */
function splitNote(split: TelegramRosterSplit): string {
  return "continuedUnderKey" in split
    ? `(became a supergroup; later messages under key ${split.continuedUnderKey})`
    : `(continues key ${split.continuesKey})`;
}

/**
 * **The fixed prose above the table**. Lines rather than one template literal, so
 * markdown's own punctuation needs no escaping to survive being TypeScript.
 */
const README_OPENING: readonly string[] = [
  "This directory is one Telegram bot's copy of the group chats it is a member of, written as markdown",
  "files. Every other file under it is messages. This one is the map: which groups are here, and how",
  "the message files are written. The examples below use made-up ids; the real ones are in each file's",
  "front matter.",
];

/**
 * Where the files are, why one group can
 * have two directories, how to read a day file, an object id and a message link, and what is never
 * here.
 */
const README_SECTIONS: readonly string[] = [
  "## Where the files are",
  "",
  "```",
  "<group>__<key>/days/<yyyy>/<mm>/<key>_<yyyy-mm-dd>.md",
  "<group>__<key>/topics/<topic>__<topic id>/days/<yyyy>/<mm>/<key>_<topic id>_<yyyy-mm-dd>.md",
  "```",
  "",
  "One file per conversation per UTC day: a group without topics is one conversation, and in a group",
  "with topics each topic is one, General included. Every date and time in this corpus is UTC. A day",
  "with no messages has no file, so a missing date is a quiet day.",
  "",
  "A group's key is the first chat id this bot saw for it, with the minus sign removed. It never",
  "changes, even when the group's chat id does.",
  "",
  "## Why one group can have two directories",
  "",
  "A directory is named `<name>__<id>`, and the name half is the name the group or topic had when the",
  "files inside it were last written. Renaming does not rewrite the archive, so a renamed group has one",
  "directory per name: newer days under the newer name, older days under the older one. The `older",
  "directories` columns name them. Nothing is duplicated. The id half never changes, so one glob on the",
  "key, `*__1001234567890`, finds a group whole, whatever it has been called.",
  "",
  "## A group that became a supergroup",
  "",
  "Telegram gives a group a new chat id when it becomes a supergroup. It stays one group here, under its",
  "first key, and the `chat ids` column lists every id it has had. From then on its messages carry a",
  "`chat` part on their `msg:` line (see below), because message numbers restart in a supergroup.",
  "A reply in the supergroup to an older message names the supergroup's copy of it, whose number differs",
  "from the one in the older files.",
  "",
  "## Reading a day file",
  "",
  "A message is a `## ` heading with its UTC time and sender, then header lines, a blank line, and the",
  "body. Messages are separated by `---`. A line that starts with a time and has no `##` is an event,",
  "such as a join, a rename or a pin.",
  "",
  "```",
  "## 08:17:45Z  Priya Raman (@priya_r, id 5550000001)",
  "msg: 4105                     the message's number in its chat",
  "msg: 212 · chat -1001234567890   the same, for a chat other than the key's",
  "reply: msg 4104 · …           what it answers, as Telegram quoted it",
  "forwarded: … · <date>         where it was forwarded from, and when that was written",
  "edited: <date>                it was edited; the text shown is the latest",
  "```",
  "",
  "A backslash at the start of a body line was added here so that the author's text cannot pass for",
  "this file's own structure. It is not part of the message. A line of `---` that is not inside a code",
  "block is always a separator.",
  "",
  "Lines in square brackets are written by this copy, never by the author:",
  "",
  "- `[photo]`, `[document: <name>]` and the like: a file was posted. Files are not copied, only named.",
  "- `[contact: <name> — phone number not copied]`: a shared contact. The number is never kept.",
  "- `[unsupported message: <field>]`: Telegram sent something this copy cannot keep. It is not here.",
  "- `[not rendered: <reason>]`: the message is kept but could not be written out. A later version of",
  "  this copy can repair it.",
  "- `[formatting not applied]`: the text is complete, but its links and code could not be applied.",
  "",
  "## Reading an object id",
  "",
  "`moat8_source_object_id` is `<key>:<yyyy-mm-dd>` for a day, `<key>:<topic id>:<yyyy-mm-dd>` for a",
  "topic's day, and the bare bot id for this file.",
  "",
  "## Linking to one message",
  "",
  "For a supergroup chat id `C` and a message number `m`, the link is `https://t.me/c/<L>/<m>`, with",
  "`L = -C - 1000000000000` (for `-1001234567890`, `L` is `1234567890`). A message in a topic other than",
  "General is `https://t.me/c/<L>/<topic id>/<m>`. These open only for members of the group. A group",
  "that was never a supergroup has no links at all; its files say `moat8_source_url: null`.",
  "",
  "## What is never here",
  "",
  "- Anything posted before this bot joined a group. Telegram does not give a bot history.",
  "- Anything posted while this copy was unreachable for more than 24 hours. Telegram keeps undelivered",
  "  messages for 24 hours only, and nothing records the gap.",
  "- Deletions. Telegram does not tell a bot about them, so a message deleted in Telegram stays here.",
  "- Messages from other bots, unless the bot was set up to see them.",
  "- Earlier versions of an edited message. Only the latest text is kept.",
  "- Files, photos and voice messages themselves. Only their kind and a document's name are kept.",
];
