import { describe, expect, it } from "vitest";
import { jiraInstructions } from "../src/modules/ingestion/sources/jira/instructions.js";

describe("Jira instructions", () => {
  it("describes both issue files and their distinct histories", () => {
    const text = jiraInstructions.render([]);
    for (const expected of ["issues/", "data/", "moat8.jira.issue/1", "status.category", "Markdown history is filtered", "JSON history is complete"]) expect(text).toContain(expected);
  });
});
