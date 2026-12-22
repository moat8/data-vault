import { sourceInstructionsPreamble, type SourceInstructions } from "../../vault/instructions.js";
import type { VendoredSourceTable } from "./vendored-normalizer.js";

/** The common Normalizer owns this layout; provider-specific coverage is not inferred from it. */
export function vendoredInstructions(table: VendoredSourceTable, name: string, experimental = false, deferredFiles = false): SourceInstructions {
  return {
    directory: table.corpusSegment,
    render: () => `# ${name}

${sourceInstructionsPreamble}
Paths relative to each Connection directory (\`<connection-name>__<provider-account-id>/\`):
- \`<kind>/<title>__<object-id-token>.md\`. Discover literal kind directories (e.g. \`issue\`, \`page\`); no assumed pluralization. Provider hierarchy is in \`Path\` metadata when available, rather than mirrored directories.
- Front matter: \`moat8_kind\`, \`moat8_source_type\`, \`moat8_source_object_id\`, \`moat8_title\`; optional \`moat8_source_url\`, \`moat8_updated_at\`. Use the original object id to disambiguate sanitized filename tokens.
Update time is provider updated time, else created time; never Sync completion. Paths have no date folders. Search titles/content; read the fields/body actually present. Metadata-only kinds are valid. Layout alone guarantees neither complete service coverage nor attachment content. Cite file and available source URL.
${deferredFiles ? "\nAvailable files: PDF, DOCX, PPTX, ODT and ODP become Markdown; XLSX, XLS and ODS have a Markdown index linking separately keyed CSV sheets. CSV files and workbook sheets keep CSV; TXT, Markdown and code stay inside their existing Markdown files with metadata and one inert text fence. XML/YAML/configuration text follows the same presentation. In-scope text uses an explicit supported charset or BOM, otherwise strict UTF-8; unknown/conflicting encodings and malformed text are unavailable. JSON keeps its existing presentation and handling. Standalone .html/.htm/.xhtml files and files with HTML metadata MIME are excluded; HTML resource fields remain inert text. Saved terminal .html files are removed locally during ordinary processing; other history is excluded only when current file metadata proves its format, with no complete-history deadline. Experimental absence still retains files; only an explicit proven exclusion can remove them. Existing provider file views and permissions still limit availability; omitted or unreadable sheets are not evidence of deletion.\n" : ""}${experimental ? "\nExperimental: not verified with live customer data. Use actual fields/files; state relevant gaps. No additional service-specific coverage guarantees.\n" : ""}`,
  };
}
