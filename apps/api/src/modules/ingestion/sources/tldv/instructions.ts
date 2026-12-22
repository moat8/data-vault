import { sourceInstructionsPreamble, type SourceInstructions } from "../../../vault/instructions.js";

export const tldvInstructions: SourceInstructions = {
  directory: "tldv",
  render: () => `# tl;dv

${sourceInstructionsPreamble}
Paths relative to each \`<name>__<account-fingerprint-prefix>\` Connection directory listed in the Vault index (first 12 fingerprint characters):
- \`YYYY/MM/YYYY-MM-DD <title>__<meeting-id>.md\`: one meeting per file; id is 24 lowercase hex characters.
Dates use UTC happenedAt; optional end derives from duration. Front matter carries id/title, start/end and provider URL when available; dates describe the meeting, not Sync.
Read notes and transcript with speaker/time labels. Pending, refused and not-provided labels distinguish unavailable parts. Links reference the service; recording/media bytes are not exported. Search ids when titles are ambiguous.
`,
};
