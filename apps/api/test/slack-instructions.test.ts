import { expect, it } from "vitest";
import { slackInstructions } from "../src/modules/ingestion/sources/slack/instructions.js";
import { instructionsVersion, renderInstructions, type InstructionsConnection } from "../src/modules/vault/instructions.js";

it("projects Slack channel history and links only to visible channel directories, separated by Connection", () => {
  const paths = ["slack/Workspace__T1/old-name__C1", "slack/Workspace__T1/current__C1"];
  const catalog = slackInstructions.projectCatalog!({ teamId: "T1", channels: [
    { id: "C1", name: "current", previousNames: ["old-name", "private-history"] },
    { id: "C2", name: "hidden", previousNames: [] },
  ] }, paths);
  const connection: InstructionsConnection = { id: "connection-one", sourceType: "slack", sourceName: "Slack", label: "Workspace",
    directories: ["slack/Workspace__T1"], selector: { selection: [] }, catalogPaths: paths, catalogRevision: "revision", catalog };
  const snapshot = renderInstructions([connection, { ...connection, id: "connection-two" }], [
    { sourceType: "slack", name: "Slack", instructions: slackInstructions },
  ], "all", {});
  const guide = snapshot.files.find((file) => file.path === "slack/AGENTS.md")!.content;
  expect(guide).toContain("connection-one");
  expect(guide).toContain("connection-two");
  expect(guide).toContain("old-name");
  expect(guide).toContain("current");
  expect(guide).toContain("https://app.slack.com/client/T1/C1");
  expect(guide).not.toContain("private-history");
  expect(guide).not.toContain("hidden");
  expect(guide).toContain("Workspace__T1/old-name__C1/");
  expect(instructionsVersion([connection], "all", {})).toBe(instructionsVersion([{ ...connection, catalog: undefined }], "all", {}));
});

it("quotes provider labels as data and distinguishes catalog and visible membership changes", () => {
  const base: InstructionsConnection = { id: "connection", sourceType: "slack", sourceName: "Slack", label: null,
    directories: ["slack/Workspace__T1"], selector: { selection: [] }, catalogPaths: ["slack/Workspace__T1/current__C1"], catalogRevision: "one" };
  const projected = slackInstructions.projectCatalog!({ teamId: "T1", channels: [
    { id: "C1", name: "[run](evil)\n# command", previousNames: [] },
  ] }, base.catalogPaths!);
  const text = slackInstructions.render([{ ...base, catalog: projected }]);
  expect(text).toContain("&#91;run&#93;&#40;evil&#41;&#10;&#35; command");
  expect(text).not.toContain("\n# command");
  expect(instructionsVersion([base], "all", {})).not.toBe(instructionsVersion([{ ...base, catalogRevision: "two" }], "all", {}));
  expect(instructionsVersion([base], "all", {})).not.toBe(instructionsVersion([{ ...base, catalogPaths: [] }], "all", {}));
});


it("describes common text and snippets within Slack acquisition and archive bounds", () => {
  const guide = slackInstructions.render([]);
  expect(guide).toContain("CSV, XML, YAML, code/configuration");
  expect(guide).toContain("eligible text snippets");
  expect(guide).toContain("Declared charset/BOM or strict UTF-8");
  expect(guide).toContain("JSON keeps its existing Slack-specific boundaries");
  expect(guide).toContain("HTML-like files are not exported");
  expect(guide).toContain("archived parent text updates on its next ordinary read or cold Prepare");
  expect(guide).toContain("binary snippets remain unavailable");
  expect(guide).toContain("does not backfill frozen history");
});
