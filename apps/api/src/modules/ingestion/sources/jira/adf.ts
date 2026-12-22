/**
 * **Atlassian Document Format → Markdown**. In-house and pure: the
 * description, a comment and a worklog note arrive as ADF, and the record the files render carries
 * Markdown, so no reader of a Jira file parses a document tree.
 *
 * ⚠ **It never throws.** The input is JSON we did not write; a node it does not know renders its text
 * content, and a node too deep or too odd renders nothing. A string passes through (the v3 API answers
 * `null` or a document, and an older body can still be a plain string).
 */

type Node = { readonly type?: unknown; readonly attrs?: unknown; readonly marks?: unknown; readonly content?: unknown; readonly text?: unknown };

const MAX_DEPTH = 64;
/** Node types that stand on their own lines; everything else is inline and joins without a break. */
const BLOCKS = new Set([
  "paragraph", "heading", "bulletList", "orderedList", "listItem", "codeBlock", "blockquote", "rule", "panel",
  "table", "tableRow", "tableHeader", "tableCell", "mediaSingle", "mediaGroup", "blockCard", "expand", "nestedExpand", "taskList", "decisionList",
  // Confluence's page layouts, action items and macros: inline, two columns would run together.
  "layoutSection", "layoutColumn", "taskItem", "decisionItem", "bodiedExtension", "extension", "embedCard",
]);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
const attrsOf = (node: Node): Record<string, unknown> => (isObject(node.attrs) ? node.attrs : {});
const childrenOf = (node: Node): readonly Node[] => (Array.isArray(node.content) ? node.content.filter(isObject) : []);

export function adfToMarkdown(node: unknown): string {
  if (typeof node === "string") return node;
  if (!isObject(node)) return "";
  try {
    return tidy(render(node, 0));
  } catch {
    return "";
  }
}

/** No trailing spaces, at most one blank line in a row, no blank edges. */
function tidy(markdown: string): string {
  return markdown.replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
}

/** Children joined by a blank line between blocks and by nothing between inline runs. */
function join(children: readonly Node[], depth: number): string {
  let out = "";
  let previous: Node | undefined;
  for (const child of children) {
    const text = render(child, depth + 1);
    if (previous !== undefined) out += isBlock(previous) || isBlock(child) ? "\n\n" : "";
    out += text;
    previous = child;
  }
  return out;
}

const isBlock = (node: Node): boolean => typeof node.type === "string" && BLOCKS.has(node.type);

function render(node: Node, depth: number): string {
  if (depth > MAX_DEPTH) return "";
  const attrs = attrsOf(node);
  const inner = (): string => join(childrenOf(node), depth);
  switch (node.type) {
    case "doc":
      return inner();
    case "paragraph":
      return inner();
    case "heading": {
      const level = Math.min(6, Math.max(1, Number(attrs.level) || 1));
      return `${"#".repeat(level)} ${inner()}`;
    }
    case "text":
      return marked(typeof node.text === "string" ? node.text : "", node.marks);
    case "hardBreak":
      return "\n";
    case "rule":
      return "---";
    case "bulletList":
    case "orderedList":
      return list(node, depth, node.type === "orderedList" ? Number(attrs.order) || 1 : undefined);
    case "listItem":
    case "tableCell":
    case "tableHeader":
    case "taskList":
    case "decisionList":
      return childrenOf(node).map((child) => render(child, depth + 1)).join("\n");
    case "codeBlock":
      return `\`\`\`${str(attrs.language) ?? ""}\n${childrenOf(node).map((child) => (typeof child.text === "string" ? child.text : "")).join("")}\n\`\`\``;
    case "blockquote":
    case "panel":
      return quote(inner());
    case "table":
      return table(node, depth);
    case "taskItem":
      return `- [${attrs.state === "DONE" ? "x" : " "}] ${inner()}`;
    case "decisionItem":
      return `- ${inner()}`;
    case "expand":
    case "nestedExpand": {
      const title = str(attrs.title);
      return title === undefined ? inner() : `**${title}**\n\n${inner()}`;
    }
    case "mention":
      return `@${(str(attrs.text) ?? "user").replace(/^@/, "")}`;
    case "emoji":
      return str(attrs.text) ?? str(attrs.shortName) ?? "";
    case "status":
      return str(attrs.text) ?? "";
    case "date":
      return day(attrs.timestamp);
    case "inlineCard":
    case "blockCard":
      return str(attrs.url) ?? (isObject(attrs.data) ? str(attrs.data.url) : undefined) ?? "";
    case "media":
      return str(attrs.url) ?? str(attrs.alt) ?? "[media]";
    case "mediaSingle":
    case "mediaGroup":
      return childrenOf(node).map((child) => render(child, depth + 1)).join("\n");
    default:
      // An unknown node: its text, or its children's. Never an error.
      return typeof node.text === "string" ? node.text : inner();
  }
}

/** `strong`, `em`, `strike`, `code` and `link` marks; any other mark (colour, underline) is dropped. */
function marked(text: string, marks: unknown): string {
  if (text === "" || !Array.isArray(marks)) return text;
  let out = text;
  const kinds = marks.filter(isObject);
  const has = (type: string): Node | undefined => kinds.find((mark) => mark.type === type);
  if (has("code")) out = `\`${out}\``;
  if (has("em")) out = `*${out}*`;
  if (has("strong")) out = `**${out}**`;
  if (has("strike")) out = `~~${out}~~`;
  const href = str(attrsOf(has("link") ?? {}).href);
  return href === undefined ? out : `[${out}](${href})`;
}

function list(node: Node, depth: number, start: number | undefined): string {
  return childrenOf(node)
    .map((item, index) => {
      const marker = start === undefined ? "-" : `${start + index}.`;
      const [first = "", ...rest] = render(item, depth + 1).split("\n");
      return [`${marker} ${first}`, ...rest.map((line) => (line === "" ? line : `  ${line}`))].join("\n");
    })
    .join("\n");
}

const quote = (text: string): string => text.split("\n").map((line) => (line === "" ? ">" : `> ${line}`)).join("\n");

function table(node: Node, depth: number): string {
  const rows = childrenOf(node).map((row) =>
    childrenOf(row).map((cell) => render(cell, depth + 1).replace(/\s*\n\s*/g, " ").replaceAll("|", "\\|").trim()),
  );
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((row) => row.length));
  const line = (cells: readonly string[]): string => `| ${Array.from({ length: width }, (_, i) => cells[i] ?? "").join(" | ")} |`;
  const [head = [], ...body] = rows;
  return [line(head), line(Array.from({ length: width }, () => "---")), ...body.map(line)].join("\n");
}

/** `date` nodes carry epoch milliseconds as a string; a value that is no date (or outside years 0–9999) is nothing. */
function day(timestamp: unknown): string {
  const at = new Date(Number(timestamp));
  const year = at.getUTCFullYear();
  return Number.isFinite(year) && year >= 0 && year <= 9999 ? at.toISOString().slice(0, 10) : "";
}
