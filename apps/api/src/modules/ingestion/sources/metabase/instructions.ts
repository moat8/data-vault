import { sourceInstructionsPreamble, type SourceInstructions } from "../../../vault/instructions.js";

export const metabaseInstructions: SourceInstructions = {
  directory: "metabase",
  render: () => `# Metabase

${sourceInstructionsPreamble}
Paths relative to each instance-host Connection directory listed in the Vault index:
- \`questions/<collections>/<name>__<id>.md\` + optional \`.csv\`
- \`dashboards/<collections>/<name>__<id>.md\`
Collection hierarchy is mirrored in paths. Markdown describes saved questions/dashboard structure with object id/title/source URL; CSV is a current question result, not a dashboard export or database copy. A dashboard's cards need not all have result files.
Native SQL is shown when available; query-builder questions point to Metabase for their query. Questions requiring parameters explicitly have no CSV; refusal/provider limits may also prevent results. Results are provider CSV unchanged, requested without formatted rows or pivoting. Parse quoted fields/newlines; use returned column/value semantics, not PostgreSQL NULL rules. Result limits belong to Metabase; files do not establish complete underlying data or a common snapshot. No Sync timestamp is inferred.
`,
};
