import type { TelegramRosterRaw } from "../../src/modules/ingestion/sources/telegram/raw.js";

/**
 * **A synthetic Telegram README's input**.
 *
 * A forum, with General, a topic whose name was learned late and a renamed topic. and a basic group
 * that was renamed and has had a second chat id since it became a supergroup.
 * Everything is plain values, as the Extractor hands them to the Normalizer: the group documents are
 * already opened, and the titles are as Telegram last sent them.
 */
export function aTelegramRoster(overrides: Partial<TelegramRosterRaw> = {}): TelegramRosterRaw {
  return {
    botId: "7000000001",
    botUsername: "northwind_archive_bot",
    groups: [
      {
        fileKey: -1_001_234_567_890,
        title: "Northwind Ops",
        formerTitles: [],
        chatIds: [{ chatId: -1_001_234_567_890, linkedBy: "first_seen" }],
        topics: [
          { id: 4140, name: "Incidents", formerNames: ["Outages"] },
          { id: 1, name: null, formerNames: [] },
          { id: 27, name: "Releases", formerNames: [null] },
        ],
      },
      {
        fileKey: -4_012_345_678,
        title: "Book club",
        formerTitles: ["Reading circle"],
        chatIds: [
          { chatId: -4_012_345_678, linkedBy: "first_seen" },
          { chatId: -1_004_012_345_678, linkedBy: "migrate_from" },
        ],
        topics: [],
      },
    ],
    ...overrides,
  };
}

/**
 * **The README's groups table, as its rows** — what a reader of the file sees under *The groups*, the
 * header and the rule line left out. Fails when the file has no such table.
 */
export function groupsTableRows(readme: string): string[] {
  const rows = tableRows(readme, "| group | key | chat ids | older directories |");
  if (rows === undefined) throw new Error("the README has no groups table");
  return rows;
}

/**
 * **The README's topics table, as its rows** — what a reader of the file sees under *The topics*, the
 * header and the rule line left out. Empty when the file has no such table.
 */
export function topicsTableRows(readme: string): string[] {
  return tableRows(readme, "| group key | topic | id | older directories |") ?? [];
}

/** The rows of the table under `header`, up to the blank line after it — or `undefined` when there is none. */
function tableRows(readme: string, header: string): string[] | undefined {
  const start = readme.indexOf(`${header}\n|---|---|---|---|\n`);
  if (start < 0) return undefined;
  const end = readme.indexOf("\n\n", start);
  return readme.slice(start, end < 0 ? undefined : end).split("\n").slice(2);
}
