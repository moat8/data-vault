import { sourceInstructionsPreamble, type SourceInstructions } from "../../../vault/instructions.js";

/**
 * **What an agent is told about the Outlook Mail folder**.
 */
export const outlookMailInstructions: SourceInstructions = {
  directory: "outlook_mail",
  render: () => `# Outlook Mail

${sourceInstructionsPreamble}
Paths relative to each \`<name>__<account-id>\` Connection directory listed in the Vault index:
- \`YYYY/MM/<subject>__<id-token>.md\`: one message per file; YYYY/MM is the UTC month it was received (sent, if there is no received date). A blank subject is named \`(no subject)\`. Filename tokens may be sanitized; use \`moat8_source_object_id\` to join files.
- Front matter: \`moat8_kind\`, \`moat8_source_type\`, \`moat8_source_object_id\`, \`moat8_account\`, \`moat8_title\`, \`moat8_source_url\`, \`moat8_folder\` (the mail folder path), \`moat8_conversation_id\`, \`moat8_internet_message_id\`, \`moat8_received_at\`, \`moat8_sent_at\`. Then the subject, From/To/Cc/Bcc/Reply-To/Date lines and the body.
- The body is plain text as is; an HTML-only body is kept in a fenced \`html\` block.
- Attachments are listed by name, type and size on an "Attachments (content is not saved)" line; their content is never saved.
Read state, flags and categories are not saved: they change by reading mail. Drafts, deleted items, junk and outbox folders are not read. Messages a tenant's archive policy moves into the online archive are no longer in the mailbox, so they leave the Vault.
`,
};
