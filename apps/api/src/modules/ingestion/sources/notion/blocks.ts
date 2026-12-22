import type { ObjectRef } from "../../source-plugin.js";
import { NotionIncomplete } from "./errors.js";
import { NotionApi, type NotionValue, record, text, values, requiredId } from "./notion-api.js";

export interface NotionBody { readonly markdown: string; readonly children: readonly ObjectRef[] }
const MAX_BLOCKS = 20_000;
const MAX_BYTES = 16 * 1024 * 1024;

/** Rich text preserves links, mentions, equations and basic emphasis, without transient file URLs. */
function rich(value: unknown): string {
  return values(value).map((raw) => {
    const run = record(raw);
    let output = text(run.plain_text);
    if (run.type === "equation") output = `$${text(record(run.equation).expression)}$`;
    else if (run.type === "text") output ||= text(record(run.text).content);
    else if (run.type === "mention" && !output) output = `[Mention: ${text(record(run.mention).type)}]`;
    const annotations = run.annotations ? record(run.annotations) : {};
    if (annotations.code) output = `\`${output.replaceAll("`", "\\`")}\``;
    if (annotations.bold) output = `**${output}**`;
    if (annotations.italic) output = `_${output}_`;
    if (annotations.strikethrough) output = `~~${output}~~`;
    const href = text(run.href) || (run.type === "text" && record(run.text).link ? text(record(record(run.text).link).url) : "");
    if (/^https?:\/\//i.test(href)) output = `[${output}](${href.replaceAll(")", "%29")})`;
    return output;
  }).join("");
}

/**
 * A page's own blocks only. Child pages/databases have independent, stable file identities.
 * `childTitle` answering `undefined` means Notion will never resolve that child (a linked database
 * view): it stays a link under the block's own title and is not one of the page's children.
 */
export async function readNotionBody(api: NotionApi, pageId: string, childTitle?: (ref: ObjectRef) => Promise<string | undefined>): Promise<NotionBody> {
  const children: ObjectRef[] = [];
  const active = new Set<string>();
  let blocks = 0, bytes = 0;
  const walk = async (id: string, depth: number, table?: { header: boolean }): Promise<string> => {
    if (depth > 60 || active.has(id)) throw new NotionIncomplete("block recursion did not terminate");
    active.add(id);
    const lines: string[] = [];
    const listed = new Set<string>();
    try {
      for await (const block of api.children(id)) {
        if (++blocks > MAX_BLOCKS) throw new NotionIncomplete("one page exceeded the block safety bound");
        const blockId = requiredId(block.id);
        if (listed.has(blockId)) throw new NotionIncomplete("a block listing repeated an ID");
        listed.add(blockId);
        const type = text(block.type);
        const data = block[type] ? record(block[type]) : {};
        const content = rich(data.rich_text);
        let line: string;
        let recurse = block.has_children === true;
        if (type === "child_page" || type === "child_database") {
          const kind = type === "child_page" ? "page" : "database";
          const ref = { sourceObjectId: blockId, kind };
          const own = text(data.title) || (kind === "page" ? "Untitled" : "Untitled Database");
          const resolved = childTitle ? await childTitle(ref) : own;
          if (resolved !== undefined) children.push(ref);
          line = `[${resolved ?? own}](https://www.notion.so/${blockId.replaceAll("-", "")})`;
          recurse = false;
        } else if (/^heading_[123]$/.test(type)) line = `${"#".repeat(Number(type.slice(-1)))} ${content}`;
        else if (type === "bulleted_list_item") line = `- ${content}`;
        else if (type === "numbered_list_item") line = `1. ${content}`;
        else if (type === "to_do") line = `- [${data.checked ? "x" : " "}] ${content}`;
        else if (type === "quote") line = `> ${content.replaceAll("\n", "\n> ")}`;
        else if (type === "code") { const fence = "`".repeat(Math.max(3, ...[...content.matchAll(/`+/g)].map((m) => m[0].length + 1))); line = `${fence}${text(data.language)}\n${content}\n${fence}`; }
        else if (type === "divider") line = "---";
        else if (type === "equation") line = `$$\n${text(data.expression)}\n$$`;
        else if (type === "table_row") {
          if (!Array.isArray(data.cells)) throw new NotionIncomplete("a table row had no cells");
          const cells = data.cells.map((cell) => rich(cell).replaceAll("|", "\\|").replaceAll("\n", "<br>"));
          line = `| ${cells.join(" | ")} |`;
          if (table && !lines.length) {
            const separator = `| ${cells.map(() => "---").join(" | ")} |`;
            line = table.header ? `${line}\n${separator}` : `| ${cells.map(() => " ").join(" | ")} |\n${separator}\n${line}`;
          }
        }
        else if (["paragraph", "toggle", "callout"].includes(type)) line = content;
        else if (["table", "column_list", "column", "synced_block"].includes(type)) line = "";
        else if (type === "link_to_page") { const target = text(data[text(data.type)]); line = `[Linked page](https://www.notion.so/${target.replaceAll("-", "")})`; }
        else if (["bookmark", "embed", "link_preview"].includes(type)) line = text(data.url) || `[${type}]`;
        else if (["file", "image", "pdf", "video", "audio"].includes(type)) {
          const external = data.type === "external" ? text(record(data.external).url) : "";
          line = `[${rich(data.caption) || text(data.name) || type}](${external || `https://www.notion.so/${pageId.replaceAll("-", "")}#${blockId.replaceAll("-", "")}`})`;
        } else if (type === "table_of_contents" || type === "breadcrumb") line = `[${type.replaceAll("_", " ")}]`;
        else { line = `[Unsupported Notion block: ${type || "unknown"}; ${blockId}]${content ? `\n${content}` : ""}`; recurse = false; }
        if (recurse) {
          const source = type === "synced_block" && data.synced_from ? requiredId(record(data.synced_from).block_id) : blockId;
          const nested = await walk(source, depth + 1, type === "table" ? { header: data.has_column_header === true } : undefined);
          if (nested) line += `${line ? "\n" : ""}${type === "quote" ? nested.replace(/^/gm, "> ") : ["bulleted_list_item", "numbered_list_item", "to_do"].includes(type) ? nested.replace(/^/gm, "  ") : nested}`;
        }
        bytes += Buffer.byteLength(line);
        if (bytes > MAX_BYTES) throw new NotionIncomplete("one page exceeded the text safety bound");
        if (line) lines.push(line);
      }
      return lines.join(table ? "\n" : "\n\n");
    } finally { active.delete(id); }
  };
  return { markdown: await walk(pageId, 0), children };
}
