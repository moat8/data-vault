import { describe, expect, it } from "vitest";
import { agentPrompt } from "../src/shared/agent-prompt.js";

/**
 * The prompt is a product surface, not a string constant: it is what the Owner hands an assistant
 * in the first minute of using this, and nobody proofreads it on the way out. These guard the
 * three properties whose absence is a real failure, not a wording preference.
 */
describe("agentPrompt", () => {
  const folder = "/Users/someone/Moat8Vault/personal";

  it("stamps the folder in, leaving no placeholder behind", () => {
    const prompt = agentPrompt(folder);

    expect(prompt).toContain(folder);
    // A surviving placeholder would send the agent looking at a path that does not exist.
    expect(prompt).not.toMatch(/\{[A-Z_]+\}/);
  });

  it("tells the agent not to write into the Vault", () => {
    // Sync compares the recorded hash, not the file on disk, so an edit inside the folder is
    // overwritten without a word. This line is the only thing standing between an agent's
    // "I tidied your notes" and silent data loss.
    expect(agentPrompt(folder)).toMatch(/Do not write into this folder/);
  });

  it("names no Source, so it stays true for whatever the Owner connected", () => {
    const prompt = agentPrompt(folder).toLowerCase();

    for (const connector of ["gmail", "notion", "jira", "slack", "telegram", "metabase"]) {
      expect(prompt).not.toContain(connector);
    }
  });
});
