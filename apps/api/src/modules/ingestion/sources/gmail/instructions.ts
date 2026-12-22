import { sourceInstructionsPreamble, type SourceInstructions } from "../../../vault/instructions.js";

export const gmailInstructions: SourceInstructions = {
  directory: "gmail",
  render: () => `# Gmail

${sourceInstructionsPreamble}
Paths relative to each mailbox directory:
- \`YYYY/MM/<subject>__<thread-id>.md\`: chronological conversation; UTC month of oldest rendered message. Search older months even for recent replies.
- \`attachments/\`: converted documents in \`.md\`, workbook sheets and standalone CSV in \`.csv\`, and supported text in \`.txt\` or \`.md\`. Resolve \`Attachments:\` exported names here; otherwise report the recorded availability reason. Named/pending attachments may have no local content. Parse CSV quoted fields and newlines.
- Supported explicit attachments include PDF, DOCX, PPTX, ODT, ODP, XLSX, XLS and ODS; CSV, XML, YAML, code/configuration and supported names such as Makefile use the common text policy. Text uses a supported declared charset or BOM, otherwise strict UTF-8; ambiguous or malformed encoding is refused. JSON attachments keep their existing Gmail eligibility; this does not add support for them. Explicit HTML-like attachments are excluded by original .html/.htm/.xhtml name (case-insensitive) or valid text/html or application/xhtml+xml metadata MIME, even when the other hint disagrees. Both the part MIME and original Content-Type header are file metadata; an HTML MIME in either is sufficient. HTML only in the HTTP attachment response is refused while previous delivered bytes remain. Saved terminal .html paths are retired locally during ordinary Connection processing; other historical artifacts retire gradually on sufficient ordinary observation, with no complete-history deadline. An excluded attachment is explained in the conversation without a local file dependency. Prepare does not start the transition. Inline/CID content without an explicit attachment disposition and attached messages remain excluded. Each decoded attachment is limited to 23 MiB. Newly supported attachments are discovered on the next ordinary read, without a complete historical backfill.
- Front matter: mailbox, thread id, Gmail URL, start/last-message times; these are message dates, not Sync completion. From/To/Cc identify correspondents.
Search subjects and bodies across the mailbox; cite thread/message and source URL. Spam, trash and unsent drafts are excluded. A selected label bounds conversations; a reply rewrites its whole thread. Plain text is preserved; HTML-only bodies retain raw HTML in a fenced block. Message separators may also occur in quoted text and are not an unforgeable parser boundary.
`,
};
