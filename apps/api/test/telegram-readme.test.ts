import { describe, expect, it } from "vitest";
import { telegramBotEntity } from "../src/modules/ingestion/sources/telegram/extractor.js";
import { normalizeTelegramEntity } from "../src/modules/ingestion/sources/telegram/normalizer.js";
import type { TelegramRosterRaw } from "../src/modules/ingestion/sources/telegram/raw.js";
import { aTelegramRoster, groupsTableRows, topicsTableRows } from "./support/telegram-roster.js";

/**
 * **The README's groups table, row by row**. The whole file is golden case G11 (`telegram-golden.test.ts`); these are the rules a
 * single golden cannot show on its own.
 */

/** Chat ids the group was found under, none of them linked. */
const seen = (...chatIds: number[]) => chatIds.map((chatId) => ({ chatId, linkedBy: "first_seen" as const }));

function tableOf(roster: TelegramRosterRaw): string[] {
  const [file] = normalizeTelegramEntity(telegramBotEntity(roster));
  return groupsTableRows(new TextDecoder().decode(file?.content));
}

describe("the README's groups table", () => {
  it("orders its rows by the key as a number, not as text", () => {
    const rows = tableOf(
      aTelegramRoster({
        groups: [
          { fileKey: -1_001_234_567_890, title: "Northwind Ops", formerTitles: [], chatIds: seen(-1_001_234_567_890), topics: [] },
          { fileKey: -4_012_345_678, title: "Book club", formerTitles: [], chatIds: seen(-4_012_345_678), topics: [] },
          { fileKey: -987_654_321, title: "Chess", formerTitles: [], chatIds: seen(-987_654_321), topics: [] },
        ],
      }),
    );
    expect(rows).toEqual([
      "| Chess | 987654321 | -987654321 | — |",
      "| Book club | 4012345678 | -4012345678 | — |",
      "| Northwind Ops | 1001234567890 | -1001234567890 | — |",
    ]);
  });

  it("shows a group's whole current title, with no bidi control, no line break and no bare pipe", () => {
    const rows = tableOf(
      aTelegramRoster({
        groups: [{ fileKey: -4_012_345_678, title: "\u202EOps | on-call\nrota", formerTitles: [], chatIds: seen(-4_012_345_678), topics: [] }],
      }),
    );
    expect(rows).toEqual(["| Ops \\| on-call rota | 4012345678 | -4012345678 | — |"]);
  });

  it("does not clip a long title or strip its leading dots, as the group's folder does", () => {
    const title = ".\u041E\u043F\u0435\u0440\u0430\u0446\u0438\u043E\u043D\u043D\u0430\u044F \u0433\u0440\u0443\u043F\u043F\u0430 \u0441\u0435\u0432\u0435\u0440\u043D\u043E\u0433\u043E \u0432\u0435\u0442\u0440\u0430 \u043F\u043E \u0432\u044B\u043F\u0443\u0441\u043A\u0443 \u0440\u0435\u043B\u0438\u0437\u043E\u0432 \u0438 \u0434\u0435\u0436\u0443\u0440\u0441\u0442\u0432\u0430\u043C";
    const rows = tableOf(
      aTelegramRoster({ groups: [{ fileKey: -1_001_234_567_890, title, formerTitles: [], chatIds: seen(-1_001_234_567_890), topics: [] }] }),
    );
    expect(rows).toEqual([`| ${title} | 1001234567890 | -1001234567890 | — |`]);
  });

  it("calls a group whose document would not open, or whose title is empty, (untitled)", () => {
    const rows = tableOf(
      aTelegramRoster({
        groups: [
          { fileKey: -4_012_345_678, title: null, formerTitles: [], chatIds: seen(-4_012_345_678), topics: [] },
          { fileKey: -4_012_345_679, title: "\u200F ", formerTitles: [], chatIds: seen(-4_012_345_679), topics: [] },
        ],
      }),
    );
    expect(rows).toEqual([
      "| (untitled) | 4012345678 | -4012345678 | — |",
      "| (untitled) | 4012345679 | -4012345679 | — |",
    ]);
  });

  it("lists the key's own chat id first, then every other id the group has had", () => {
    const rows = tableOf(
      aTelegramRoster({
        groups: [
          {
            fileKey: -1_004_012_345_678,
            title: "Book club",
            formerTitles: [],
            chatIds: [
              { chatId: -4_012_345_678, linkedBy: "migrate_from" },
              { chatId: -1_004_012_345_678, linkedBy: "first_seen" },
            ],
            topics: [],
          },
        ],
      }),
    );
    expect(rows).toEqual(["| Book club | 1004012345678 | -1004012345678 (became a supergroup), -4012345678 | — |"]);
  });

  // ⚠
  it("marks the supergroup id of a group that became one here — whichever of its ids was linked — and no other", () => {
    const rows = tableOf(
      aTelegramRoster({
        groups: [
          {
            fileKey: -4_012_345_678,
            title: "Book club",
            formerTitles: [],
            chatIds: [
              { chatId: -1_004_012_345_678, linkedBy: "api_error" },
              { chatId: -4_012_345_678, linkedBy: "first_seen" },
            ],
            topics: [],
          },
          // A supergroup from the start, never linked: nothing to say.
          { fileKey: -1_001_234_567_890, title: "Northwind Ops", formerTitles: [], chatIds: seen(-1_001_234_567_890), topics: [] },
        ],
      }),
    );
    expect(rows).toEqual([
      "| Book club | 4012345678 | -4012345678, -1004012345678 (became a supergroup) | — |",
      "| Northwind Ops | 1001234567890 | -1001234567890 | — |",
    ]);
  });

  // ⚠
  it("shows a split pair: the old group's id says which key its later messages are under, the new group's which key it continues", () => {
    const rows = tableOf(
      aTelegramRoster({
        groups: [
          { fileKey: -4_012_345_678, title: "Book club", formerTitles: [], chatIds: seen(-4_012_345_678), topics: [], split: { continuedUnderKey: "1004012345678" } },
          { fileKey: -1_004_012_345_678, title: "Book club", formerTitles: [], chatIds: seen(-1_004_012_345_678), topics: [], split: { continuesKey: "4012345678" } },
        ],
      }),
    );
    expect(rows).toEqual([
      "| Book club | 4012345678 | -4012345678 (became a supergroup; later messages under key 1004012345678) | — |",
      "| Book club | 1004012345678 | -1004012345678 (continues key 4012345678) | — |",
    ]);
  });
});

/**
 * **The `older directories` column**: where a renamed group's older
 * days may still sit, named as an agent will find the folder on disk.
 */
describe("the README's older directories", () => {
  const rowFor = (title: string | null, formerTitles: readonly string[]): string[] =>
    tableOf(aTelegramRoster({ groups: [{ fileKey: -4_012_345_678, title, formerTitles, chatIds: seen(-4_012_345_678), topics: [] }] }));

  it("names one folder per former title, in the order the titles were learned", () => {
    expect(rowFor("Book club", ["Reading circle", "Readers"])).toEqual([
      "| Book club | 4012345678 | -4012345678 | Reading circle__4012345678, Readers__4012345678 |",
    ]);
  });

  it("names each folder as it is on disk — clipped, stripped and sanitised as the day's own path is", () => {
    const long = "Операционная группа северного ветра по выпуску релизов и дежурствам";
    expect(rowFor("Book club", ["Ops / Infra: EU", ".hidden", "\u202Eevil", "a | b", long])).toEqual([
      "| Book club | 4012345678 | -4012345678 | Ops _ Infra_ EU__4012345678, hidden__4012345678, evil__4012345678, " +
        "a _ b__4012345678, Операционная группа северного__4012345678 |",
    ]);
  });

  it("never names the folder the current title writes to, nor one folder twice", () => {
    // Renamed back to an old name, and two former titles that land in one folder.
    expect(rowFor("Book club", ["Book  club", "Readers", ".Readers"])).toEqual([
      "| Book club | 4012345678 | -4012345678 | Readers__4012345678 |",
    ]);
  });

  it("shows — for a group whose only former title is an empty one and whose title would not open", () => {
    expect(rowFor(null, ["\u200B"])).toEqual(["| (untitled) | 4012345678 | -4012345678 | — |"]);
  });
});

/**
 * **The topics table**: one row per forum
 * topic a day file renders, with the folders its older days may still sit in.
 */
describe("the README's topics table", () => {
  const readmeOf = (roster: TelegramRosterRaw): string => {
    const [file] = normalizeTelegramEntity(telegramBotEntity(roster));
    return new TextDecoder().decode(file?.content);
  };
  const forum = (topics: TelegramRosterRaw["groups"][number]["topics"], fileKey = -1_001_234_567_890) => ({
    fileKey,
    title: "Northwind Ops",
    formerTitles: [],
    chatIds: seen(fileKey),
    topics,
  });

  it("orders its rows by the group's key, then the topic's id, each as a number", () => {
    const rows = topicsTableRows(
      readmeOf(
        aTelegramRoster({
          groups: [
            forum([
              { id: 300, name: "Deploys", formerNames: [] },
              { id: 27, name: "Releases", formerNames: [] },
              { id: 1, name: null, formerNames: [] },
            ]),
            forum([{ id: 5, name: "Chess", formerNames: [] }], -1_000_000_000_999),
          ],
        }),
      ),
    );
    expect(rows).toEqual([
      "| 1000000000999 | Chess | 5 | — |",
      "| 1001234567890 | General | 1 | — |",
      "| 1001234567890 | Releases | 27 | — |",
      "| 1001234567890 | Deploys | 300 | — |",
    ]);
  });

  it("names an unnamed topic 1 General and any other unnamed topic (name unknown); a name shows whole, on one line", () => {
    const rows = topicsTableRows(
      readmeOf(
        aTelegramRoster({
          groups: [
            forum([
              { id: 1, name: null, formerNames: [] },
              { id: 31, name: null, formerNames: [] },
              { id: 32, name: ".\u202EOn-call | EU\nrota", formerNames: [] },
              { id: 33, name: "\u200B", formerNames: [] },
            ]),
          ],
        }),
      ),
    );
    expect(rows).toEqual([
      "| 1001234567890 | General | 1 | — |",
      "| 1001234567890 | (name unknown) | 31 | — |",
      "| 1001234567890 | .On-call \\| EU rota | 32 | — |",
      "| 1001234567890 | (untitled) | 33 | — |",
    ]);
  });

  it("names one folder per former name, as on disk — the time it had none included — never the current one, nor one twice", () => {
    const rows = topicsTableRows(
      readmeOf(
        aTelegramRoster({
          groups: [
            forum([
              { id: 1, name: "Lobby", formerNames: [null] },
              { id: 27, name: "Releases", formerNames: [null, "Ship / it: now", "Releases ", "Rel", ".Rel"] },
            ]),
          ],
        }),
      ),
    );
    expect(rows).toEqual([
      "| 1001234567890 | Lobby | 1 | General__1 |",
      "| 1001234567890 | Releases | 27 | (name unknown)__27, Ship _ it_ now__27, Rel__27 |",
    ]);
  });

  it("is left out of a README whose groups have no topics", () => {
    const readme = readmeOf(aTelegramRoster({ groups: [forum([])] }));
    expect(readme).not.toContain("## The topics");
    expect(topicsTableRows(readme)).toEqual([]);
  });
});
