import { expect, it } from "vitest";
import { createHash } from "node:crypto";
import { canonicalInstructionsInput, instructionsVersion } from "../src/modules/vault/instructions.js";
import { telegramInstructionCatalog, telegramInstructions } from "../src/modules/ingestion/sources/telegram/instructions.js";
import { aTelegramRoster } from "./support/telegram-roster.js";

it("describes common text/CSV processing while preserving old addresses and retained-only adoption", () => {
  const text = telegramInstructions.render([]);
  expect(text).toContain("CSV documents stay CSV");
  expect(text).toContain("XML/YAML/code/configuration text becomes TXT");
  expect(text).toContain("explicit supported charset or BOM, otherwise strict UTF-8");
  expect(text).toContain("JSON keeps its previous admission");
  expect(text).toContain("HTML/HTM/XHTML");
  expect(text).toContain("original filename or metadata MIME");
  expect(text).toContain("gradually");
  expect(text).toContain("Existing supported attachment addresses and saved repair paths remain valid");
});

it("projects only visible group/topic history and hides inaccessible split counterparts", () => {
  const roster = aTelegramRoster();
  const visible = [
    "telegram/northwind_archive_bot__7000000001/Northwind Ops__1001234567890/topics/Incidents__4140",
    "telegram/northwind_archive_bot__7000000001/Northwind Ops__1001234567890/topics/Outages__4140",
  ];
  const payload = { ...roster, groups: roster.groups.map((group) => ({ ...group,
    split: { continuesKey: "4012345678" },
  })) };
  const catalog = telegramInstructions.projectCatalog!(payload, visible);
  const text = telegramInstructions.render([{ id: "bot-connection", sourceType: "telegram", sourceName: "Telegram", label: null,
    selector: {}, directories: ["telegram/northwind_archive_bot__7000000001"], catalog }]);
  expect(text).toContain("bot-connection");
  expect(text).toContain("-1001234567890");
  expect(text).toContain("Incidents");
  expect(text).toContain("Outages");
  expect(text).toContain("northwind_archive_bot__7000000001/Northwind%20Ops__1001234567890/topics/Incidents__4140/");
  for (const hidden of ["Book club", "4012345678", "Releases", "| General |", "continues key"]) expect(text).not.toContain(hidden);
  const connection = { id: "bot-connection", sourceType: "telegram", sourceName: "Telegram", label: null,
    selector: {}, directories: ["telegram/northwind_archive_bot__7000000001"], catalogRevision: "unchanged", catalogPaths: visible };
  expect(instructionsVersion([connection], "all", {})).not.toBe(
    instructionsVersion([{ ...connection, catalogPaths: visible.slice(0, 1) }], "all", {}));
});

it("canonical roster revisions ignore listing order and cover signed ids, paths, names and split links", () => {
  const roster = aTelegramRoster();
  const hash = (input: typeof roster): string => createHash("sha256").update(canonicalInstructionsInput(telegramInstructionCatalog(input))).digest("hex");
  expect(hash({ ...roster, groups: [...roster.groups].reverse().map((group) => ({ ...group,
    chatIds: [...group.chatIds].reverse(), topics: [...group.topics].reverse(),
  })) })).toBe(hash(roster));
  for (const changed of [
    { ...roster, botUsername: "renamed_bot" },
    { ...roster, groups: [] },
    { ...roster, groups: roster.groups.map((group) => ({ ...group, title: "renamed" })) },
    { ...roster, groups: roster.groups.map((group) => ({ ...group, formerTitles: ["old"] })) },
    { ...roster, groups: roster.groups.map((group) => ({ ...group, chatIds: [{ chatId: -999, linkedBy: "first_seen" as const }] })) },
    { ...roster, groups: roster.groups.map((group) => ({ ...group, topics: group.topics.map((topic) => ({ ...topic, formerNames: ["earlier"] })) })) },
    { ...roster, groups: roster.groups.map((group) => ({ ...group, split: { continuesKey: "987654321" } })) },
  ]) expect(hash(changed)).not.toBe(hash(roster));
});

it("quotes provider labels as data and preserves visible split history", () => {
  const roster = aTelegramRoster();
  const paths = ["telegram/bot__7000000001/old__4012345678", "telegram/bot__7000000001/new__1001234567890"];
  const catalog = telegramInstructions.projectCatalog!({ ...roster, groups: roster.groups.map((group) => ({ ...group,
    title: "[run](evil)\n# command", split: { continuesKey: "4012345678" },
  })) }, paths);
  const guide = telegramInstructions.render([{ id: "connection", sourceType: "telegram", sourceName: "Telegram", label: null,
    directories: ["telegram/bot__7000000001"], selector: {}, catalog }]);
  expect(guide).toContain("&#91;run&#93;&#40;evil&#41; &#35; command");
  expect(guide).toContain("continues key 4012345678");
  expect(guide).toContain("-1004012345678 &#40;became a supergroup&#41;");
});
