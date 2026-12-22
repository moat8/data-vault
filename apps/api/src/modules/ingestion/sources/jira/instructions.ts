import { sourceInstructionsPreamble, type SourceInstructions } from "../../../vault/instructions.js";

/**
 * **What an agent is told about the Jira folder**  — block A owns this file.
 */
export const jiraInstructions: SourceInstructions = {
  directory: "jira",
  render: () => `# Jira

${sourceInstructionsPreamble}
Paths relative to each \`<name>__<atlassian-account-id>\` Connection directory listed in the Vault index:
- \`<site>/<PROJECT>/issues/<KEY> <summary>__<id-token>.md\`: one issue per file for agents. Its front matter carries \`moat8_*\` identifiers and status category; its history keeps only useful changes.
- \`<site>/<PROJECT>/data/<KEY> <summary>__<id-token>.json\`: the same issue for code, schema \`moat8.jira.issue/1\`. Its keys include id, key, summary, project, type, \`status.category\`, people, labels, links, sprint, dates, description, comments, worklogs, complete history and attachment metadata.
- \`<site>/<PROJECT>/<PROJECT> <name>__<id-token>.md\`: project metadata and description. This is the generic \`<kind>/<title>__<object-id-token>.md\` shape with Jira's project directory as hierarchy.
Markdown history is filtered; JSON history is complete (description/environment values are withheld). Attachments are metadata only, never attachment bytes. Filename tokens may be sanitized; use ids in front matter or JSON to join files.
`,
};
