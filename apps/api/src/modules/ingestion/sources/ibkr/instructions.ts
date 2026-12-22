import { sourceInstructionsPreamble, type SourceInstructions } from "../../../vault/instructions.js";

export const ibkrInstructions: SourceInstructions = {
  directory: "ibkr",
  render: () => `# Interactive Brokers

${sourceInstructionsPreamble}
Paths relative to each \`<name>__<account-id>\` Connection directory:
- \`positions.md\`: open positions from the newest Activity statement.
- \`YYYY/YYYY-MM.md\`: one complete UTC month of trades, cash movements, transfers and corporate actions.
Months are retained until a complete statement covers them again; values are reported by Interactive Brokers and are not recalculated.
`,
};
