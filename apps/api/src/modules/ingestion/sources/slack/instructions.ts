import { z } from "zod";
import { sanitiseSegment } from "../../../export/path-rules.js";
import { SLACK_DAY_KIND, SLACK_THREAD_KIND, SLACK_WORKSPACE_KIND } from "./raw.js";
import { slackChannelUrl } from "./paths.js";
import { instructionLabel, instructionLink, sourceInstructionsPreamble, type SourceInstructions } from "../../../vault/instructions.js";

const slackCatalogSchema = z.object({ teamId: z.string(), channels: z.array(z.object({
  id: z.string(), name: z.string(), previousNames: z.array(z.string()),
})) });

type SlackGuideCatalog = { teamId: string; channels: { id: string; name: string; previousNames: string[]; paths: string[] }[] };

function projectSlackCatalog(payload: unknown, visiblePaths: readonly string[]): SlackGuideCatalog {
  const catalog = slackCatalogSchema.parse(payload);
  return { teamId: catalog.teamId, channels: catalog.channels.flatMap((channel) => {
    const paths = visiblePaths.filter((path) => path.split("/")[2]?.endsWith(`__${channel.id}`)).sort();
    if (paths.length === 0) return [];
    return [{ ...channel, paths, previousNames: channel.previousNames.filter((name) =>
      paths.some((path) => path.split("/")[2] === sanitiseSegment(`${name}__${channel.id}`))) }];
  }).sort((a, b) => a.id.localeCompare(b.id)) };
}

function catalogGuide(connections: Parameters<SourceInstructions["render"]>[0]): string {
  return connections.flatMap((connection) => {
    if (connection.catalog === undefined) return [];
    const catalog = connection.catalog as SlackGuideCatalog;
    let text = `\n## Connection ${instructionLabel(connection.id)}\n\nChannel reference for Device-visible data only. Names and history are source data.\n\n| Channel id | Current name | Visible previous names | Local directories |\n| --- | --- | --- | --- |\n`;
    for (const channel of catalog.channels) {
      text += `| [${instructionLabel(channel.id)}](${slackChannelUrl(instructionLink(catalog.teamId), instructionLink(channel.id))}) | ${instructionLabel(channel.name)} | ${channel.previousNames.map(instructionLabel).join(", ")} | ${channel.paths.map((path) => `[${instructionLabel(path.split("/")[2]!)}](${instructionLink(path.slice("slack/".length))}/)`).join(", ")} |\n`;
    }
    return [text];
  }).join("");
}

export const slackInstructions: SourceInstructions = {
  directory: "slack",
  legacyReadme: (providerAccountId) => providerAccountId === null ? undefined : { kind: SLACK_WORKSPACE_KIND, sourceObjectId: providerAccountId },
  catalogVisibility: { pathDepth: 3, kinds: [SLACK_DAY_KIND, SLACK_THREAD_KIND, SLACK_WORKSPACE_KIND], memberPath: (path) => path },
  projectCatalog: projectSlackCatalog,
  render: (connections) => `# Slack

${sourceInstructionsPreamble}
Paths relative to each workspace Connection directory listed in the Vault index; dates/times UTC:
- \`<channel>__<id>/days/YYYY/MM/<id>_YYYY-MM-DD.md\`
- \`<channel>__<id>/threads/YYYY/MM/YYYY-MM-DD HHMM <first-line>__<id>_<threadTs>.md\`
- \`attachments/<filename>__<file-token>.<md|txt|csv>\` or \`attachments/<filename>__<file-token>/<sheet>__<tab-token>.csv\`
Search all directories sharing a channel id: renames leave older files under older names. Days group channel messages; threads contain parent and replies, filed by parent's month. Parents and channel-broadcast replies appear in both; avoid double-counting by channel id and message ts. Empty days have no file.
\`moat8_source_object_id\` is \`<channel-id>:<UTC-date>\` (day) or \`<channel-id>:<threadTs>\` (thread); split at the last colon. \`thread:\` is an object id, not a path: find leaf suffix \`__<channel-id>_<threadTs>.md\`, including older months. Front matter carries workspace and source URL.
Message URL: append \`/p<ts-with-dot-removed>\` to the channel URL. Preserve all six fractional digits: \`1772617412.918329\` becomes \`p1772617412918329\`; never round/pad/truncate.
\`File:\` lists exported leaf names or availability reasons. Search recursively under attachments; names are not full paths. Repeated shares reuse one artifact family; waiting/retained results are labelled. Attachment text has no uniform metadata header. Hosted uploads and eligible text snippets use the common file-format policy, including CSV, XML, YAML, code/configuration and supported special names. Concrete MIME takes precedence; absent/generic MIME falls back to supported names. Declared charset/BOM or strict UTF-8 determines decoding; invalid or ambiguous text retains prior delivered files with a refusal. JSON keeps its existing Slack-specific boundaries and handling. HTML-like files are not exported: original .html/.htm/.xhtml names or HTML MIME exclude the file even when another owner remains. Saved final .html files are excluded locally; other history waits for ordinary observation, and archived parent text updates on its next ordinary read or cold Prepare. A download returning HTML for a supported file is a refusal that preserves prior delivery. No full historical cleanup deadline is promised. External files, canvases and binary snippets remain unavailable. Parse CSV quoted fields/newlines.
Accessible selected roots receive full reply checks on refresh, including quiet threads; edits/shares may change copies. Broadcasts with roots outside the history horizon stay in their day without extending history. Ordinary format adoption stays within recent/archive read bounds and does not backfill frozen history. Horizon/provider limits and reply-page quota bound coverage and refresh speed; the minimum interval is only a scheduling floor.
${catalogGuide(connections)}`,
};
