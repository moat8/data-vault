import { sourceInstructionsPreamble, type SourceInstructions } from "../../../vault/instructions.js";

export const googleDriveInstructions: SourceInstructions = {
  directory: "google_drive",
  render: () => `# Google Drive

${sourceInstructionsPreamble}
Paths relative to each account Connection directory listed in the Vault index:
- \`My Drive/<folders>/\`: resolved folder ancestry.
- \`Shared drives/<drive-name>/<folders>/\`: shared-drive content; unresolved ancestry stays at that drive's top level.
- \`Shared with me/\`: flat shared/unresolved-ancestry files; infer no parents.
Google Docs become \`<title>__<file-id>.md\`; native spreadsheet tabs become \`<spreadsheet>/<tab>__<file-id>~<sheet-id>.csv\`. Supported uploaded documents become Markdown; converted books use \`<spreadsheet>__<file-id>/\` with CSV tabs. Uploaded text (including CSV, XML, YAML and code/configuration files) uses the common format policy and retains its extension and placement. Missing/generic MIME falls back to supported names such as Makefile; concrete MIME takes precedence. Text uses declared charset/BOM or strict UTF-8; ambiguous or invalid text is refused while previous delivered files survive. JSON retains the existing Drive-specific admission and original bytes. Ordinary HTML-like files are excluded by original .html/.htm/.xhtml name (case-insensitive) or valid text/html or application/xhtml+xml metadata MIME; either hint suffices. HTML only in a download response is refused and preserves the previous file. Saved terminal .html files are retired locally during ordinary live Connection processing; other historical HTML is retired gradually on sufficient ordinary observations, with no full-history deadline. Prepare repairs saved identities and does not run this transition. Native Docs/Sheets exports and shortcuts keep their separate rules. Native folder/shared-drive names carry no ids; same-named folders/shared drives may merge, so disambiguate files by id.
No common metadata header is added: source URLs/update times may be absent. Parse CSV quoted fields/newlines with spreadsheet/tab context. Conversion may omit original formatting/formulas/objects; filesystem mtime does not establish source freshness.
`,
};
