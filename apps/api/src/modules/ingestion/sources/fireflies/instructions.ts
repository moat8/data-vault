import { sourceInstructionsPreamble, type SourceInstructions } from "../../../vault/instructions.js";

export const firefliesInstructions: SourceInstructions = {
  directory: "fireflies",
  render: () => `# Fireflies

${sourceInstructionsPreamble}
Paths relative to each \`<name>__<provider-user-id>\` Connection directory listed in the Vault index:
- \`YYYY/MM/YYYY-MM-DD <title>__<transcript-id-token>.md\`: one meeting per file, UTC date from the provider's meeting date.
The object id is the transcript id; filename tokens may be sanitized. Front matter identifies user/id/title, start/optional end, summary status and provider transcript URL when available. These are meeting dates, not Sync times.
Read summary, action items and transcript with speaker/time labels. Pending, refused and not-provided labels distinguish unavailable parts. Links refer to the service; recording/media bytes are not exported.
`,
};
