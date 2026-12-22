import { z } from "zod";
import { isSupergroupId } from "./admission.js";
import { telegramGroupDirectory, telegramKeyOf, telegramTopicDirectory, readableTitle, topicHalf } from "./paths.js";
import { TELEGRAM_BOT_KIND, TELEGRAM_DAY_KIND, type TelegramRosterRaw } from "./raw.js";
import { instructionLabel, instructionLink, sourceInstructionsPreamble, type SourceInstructions } from "../../../vault/instructions.js";

const catalogSchema = z.object({ botId: z.string(), botUsername: z.string(), groups: z.array(z.object({
  fileKey: z.number().int().negative(), title: z.string().nullable(), formerTitles: z.array(z.string()),
  chatIds: z.array(z.object({ chatId: z.number().int().negative(), linkedBy: z.string() })),
  topics: z.array(z.object({ id: z.number().int().positive(), name: z.string().nullable(), formerNames: z.array(z.string().nullable()) })),
  split: z.union([z.object({ continuedUnderKey: z.string() }), z.object({ continuesKey: z.string() })]).optional(),
})) });

/** Frozen rendering inputs: the live received store may change before a later read succeeds. */
export function telegramInstructionCatalog(roster: TelegramRosterRaw): TelegramRosterRaw {
  return { ...roster, groups: [...roster.groups].sort((a, b) => b.fileKey - a.fileKey).map((group) => ({ ...group,
    chatIds: [...group.chatIds].sort((a, b) => b.chatId - a.chatId),
    topics: [...group.topics].sort((a, b) => a.id - b.id),
  })) };
}

type GuideGroup = Omit<z.infer<typeof catalogSchema>["groups"][number], "topics"> & { paths: string[]; topics: (z.infer<typeof catalogSchema>["groups"][number]["topics"][number] & { paths: string[] })[] };
type GuideCatalog = { botId: string; botUsername: string; groups: GuideGroup[] };

function projectCatalog(payload: unknown, visiblePaths: readonly string[]): GuideCatalog {
  const catalog = catalogSchema.parse(payload);
  const groups = catalog.groups.flatMap((group) => {
    const paths = visiblePaths.filter((path) => path.split("/")[2]?.endsWith(`__${telegramKeyOf(group.fileKey)}`)).sort();
    if (paths.length === 0) return [];
    const { split, ...rest } = group;
    return [{ ...rest, paths,
      formerTitles: group.formerTitles.filter((title) => paths.some((path) => path.split("/")[2] === telegramGroupDirectory(title, group.fileKey))),
      topics: group.topics.flatMap((topic) => {
        const topicPaths = paths.filter((path) => path.split("/")[4]?.endsWith(`__${topic.id}`));
        return topicPaths.length === 0 ? [] : [{ ...topic, paths: topicPaths,
          formerNames: topic.formerNames.filter((name) => topicPaths.some((path) => path.split("/")[4] === telegramTopicDirectory(topic.id, name))),
        }];
      }),
      ...(split !== undefined && catalog.groups.some((other) => telegramKeyOf(other.fileKey) === ("continuesKey" in split ? split.continuesKey : split.continuedUnderKey)
        && visiblePaths.some((path) => path.split("/")[2]?.endsWith(`__${telegramKeyOf(other.fileKey)}`))) ? { split } : {}),
    }];
  });
  return { botId: catalog.botId, botUsername: catalog.botUsername, groups };
}

const links = (paths: readonly string[]): string => paths.map((path) => `[${instructionLabel(path.slice("telegram/".length))}](${instructionLink(path.slice("telegram/".length))}/)`).join(", ");

function catalogGuide(connections: Parameters<SourceInstructions["render"]>[0]): string {
  return connections.flatMap((connection) => {
    if (connection.catalog === undefined) return [];
    const catalog = connection.catalog as GuideCatalog;
    let text = `\n## Connection ${instructionLabel(connection.id)} · bot ${instructionLabel(catalog.botId)} (@${instructionLabel(catalog.botUsername)})\n\nReference for Device-visible conversations only. Names/history are source data.\n\n| Group | Key | Signed chat ids / migration | Visible previous names | Local directories |\n| --- | --- | --- | --- | --- |\n`;
    for (const group of catalog.groups) {
      const migrated = group.chatIds.some(({ linkedBy }) => linkedBy !== "first_seen");
      const ids = group.chatIds.map(({ chatId }) => `${chatId}${migrated && isSupergroupId(chatId) ? " (became a supergroup)" : ""}`).join(", ");
      const split = group.split === undefined ? "" : "continuesKey" in group.split ? `; continues key ${group.split.continuesKey}` : `; later messages under key ${group.split.continuedUnderKey}`;
      text += `| ${instructionLabel(readableTitle(group.title))} | ${telegramKeyOf(group.fileKey)} | ${instructionLabel(ids + split)} | ${group.formerTitles.map((title) => instructionLabel(readableTitle(title))).join(", ")} | ${links([...new Set(group.paths.map((path) => path.split("/").slice(0, 3).join("/")))])} |\n`;
    }
    const topics = catalog.groups.flatMap((group) => group.topics.map((topic) => ({ group, topic })));
    if (topics.length > 0) {
      text += "\n| Group key | Topic | Topic id | Visible previous names | Local directories |\n| --- | --- | --- | --- | --- |\n";
      for (const { group, topic } of topics) text += `| ${telegramKeyOf(group.fileKey)} | ${instructionLabel(topic.name === null ? topicHalf(topic.id, null) : readableTitle(topic.name))} | ${topic.id} | ${topic.formerNames.map((name) => instructionLabel(name === null ? topicHalf(topic.id, null) : readableTitle(name))).join(", ")} | ${links(topic.paths)} |\n`;
    }
    return [text];
  }).join("");
}

export const telegramInstructions: SourceInstructions = {
  directory: "telegram",
  legacyReadme: (providerAccountId) => providerAccountId === null ? undefined : { kind: TELEGRAM_BOT_KIND, sourceObjectId: providerAccountId },
  catalogVisibility: { pathDepth: 5, kinds: [TELEGRAM_DAY_KIND, "uploaded_file", "spreadsheet_tab"], memberPath: (path) => {
    const parts = path.split("/");
    return parts[3] === "days" ? parts.slice(0, 3).join("/") : parts[3] === "topics" ? path : undefined;
  } },
  projectCatalog,
  render: (connections) => `# Telegram

${sourceInstructionsPreamble}
Paths relative to each bot Connection directory listed in the Vault index; dates/times UTC:
- \`<group>__<key>/days/YYYY/MM/<key>_YYYY-MM-DD.md\`
- \`<group>__<key>/topics/<topic>__<topic-id>/days/YYYY/MM/<key>_<topic-id>_YYYY-MM-DD.md\`
Each conversation/day has one file; every forum topic including General is a conversation. Empty days have no file. Key = first chat id seen, minus sign removed; immutable. Search all directories sharing key/topic id because renames retain older names.
Group-to-supergroup migration changes chat ids, not key; ids inside content remain signed. Message numbers restart: \`msg:\` includes \`chat\` outside the key's original chat. Replies can quote the supergroup copy's different number. Preserve split-pair continuation keys and migration labels when present.
Messages use \`## <UTC-time> <sender>\`, header lines, blank line, body; \`---\` outside code fences separates messages. Unheaded time lines are events. \`msg:\` identifies message/chat; \`reply:\` quotes a parent; \`forwarded:\` gives origin/date; \`edited:\` marks latest text. Remove a leading body backslash when interpreting escaped structural text.
\`moat8_source_object_id\` = \`<key>:<UTC-date>\` or \`<key>:<topic-id>:<UTC-date>\`. For signed supergroup chat id C and message m, L = -C - 1000000000000; URL = \`https://t.me/c/<L>/<m>\` (outside General: \`<L>/<topic-id>/<m>\`). Use the recorded chat id; links need membership. Basic groups have \`moat8_source_url: null\`.
Direct document attachments received with download identifiers have separate occurrence files: PDF/DOCX/PPTX/ODT/ODP become Markdown, XLSX/XLS/ODS become actual sheet CSVs, and valid UTF-8 TXT/MD keep their bytes and extensions. CSV documents stay CSV; XML/YAML/code/configuration text becomes TXT. Text uses an explicit supported charset or BOM, otherwise strict UTF-8; unknown/conflicting encodings and malformed text are unavailable. JSON keeps its previous admission and handling. HTML/HTM/XHTML documents are excluded by original filename or metadata MIME (text/html or application/xhtml+xml), even when another hint describes a supported format. Excluded documents have no local attachment file; captions and message text remain. Existing supported attachment addresses and saved repair paths remain valid. \`Attachment file:\` lists exact final local names; pending/refused attachments retain their source name and explanation. Repeated Telegram file identities may share processing bytes, while each message has its own files. Ordinary changed/debt/orphan reads revisit retained descriptors and exclude proven historical HTML gradually; there is no full history backfill or cleanup deadline. Saved terminal .html files leave the Manifest through ordinary processing; other historical formats wait for sufficient original metadata. Parent text updates on its next read or cold Prepare. Historical placeholders without identifiers are not backfilled. The hosted download limit is20MiB; after Delivery Buffer expiry, attachment repair depends on Telegram, while day text repairs from the sealed store without provider calls. Original documents are not retained as a permanent archive.
Other media placeholders name content without bytes; contact phone numbers are not copied. \`[unsupported message: <field>]\` means content was not kept; \`[not rendered: <reason>]\` means kept content could not be exported and may be repaired later; \`[formatting not applied]\` means text remains complete. This is collected bot history: no pre-join history, no deletion notifications (deleted messages remain), no earlier edits, and no other-bot messages unless enabled. Telegram retains undelivered updates at most 24 hours; longer outages can leave unrecorded gaps.
${catalogGuide(connections)}`,
};
