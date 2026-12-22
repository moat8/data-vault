import { sourceInstructionsPreamble, type SourceInstructions } from "../../../vault/instructions.js";

export const fathomInstructions: SourceInstructions = {
  directory: "fathom",
  render: () => `# Fathom

${sourceInstructionsPreamble}
Paths relative to each provider-user-id Connection directory listed in the Vault index:
- \`YYYY/MM/YYYY-MM-DD <title>__<object-id>.md\`: one recording per file, UTC creation date from created_at, distinct from recording start/end in front matter/body.
Object id = \`<recording-id>-YYYYMMDDTHHMMSSZ\`, using creation time. Search ids when titles are ambiguous. Front matter identifies the Fathom user, title, provider URL and available recorded times/language; those dates do not establish Sync freshness.
Read summary, action items and transcript with speaker/timestamp labels; playback links are remote references, not local recording bytes. Pending, refused and not-provided labels distinguish unavailable parts. Their absence does not prove nobody spoke or no action was agreed.
`,
};
