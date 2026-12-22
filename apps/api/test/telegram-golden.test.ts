import { describe, expect, it } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import { MAX_SEGMENT_BYTES, leafCarriesStableId } from "../src/modules/export/path-rules.js";
import type { Entity } from "../src/modules/ingestion/entity.js";
import { readMessageDocument } from "../src/modules/ingestion/sources/telegram/document.js";
import { telegramBotEntity } from "../src/modules/ingestion/sources/telegram/extractor.js";
import { telegramKeyOf } from "../src/modules/ingestion/sources/telegram/paths.js";
import type { TelegramDayRaw, TelegramRaw, TelegramRosterGroup } from "../src/modules/ingestion/sources/telegram/raw.js";
import { telegramSource } from "../src/modules/ingestion/sources/telegram/telegram.js";
import { expectGoldenFile } from "./support/golden.js";
import {
  BOOK_CLUB,
  G12_TITLES,
  MEDIA_SECRETS,
  WORKED_DAY_SECRETS,
  aTelegramDay,
  basicGroupInputs,
  brokenEntitiesInputs,
  createdTopicInputs,
  entitiesInputs,
  foldedDayInputs,
  forgeryInputs,
  generalDayInputs,
  migrationDayInputs,
  mediaAndServiceInputs,
  renderFailureInputs,
  reversedDay,
  storedFrom,
  titleCheckInputs,
  topicDayInputs,
  topicsTurnedOnInputs,
  unnamedTopicInputs,
  workedDayInputs,
} from "./support/telegram-day.js";
import { isOurBracketLine, readTelegramDay } from "./support/telegram-day-reader.js";
import { aTelegramRoster } from "./support/telegram-roster.js";

/**
 * **Telegram's golden files**.
 *
 * Each case is an Entity through the shipped Normalizer and the real Exporter, held byte for byte
 * against `test/golden/telegram/<case>.{md,path}`. A diff is a renderer change and ships with the cursor reset the harness
 * prints. Tickets 37–39 add their cases here (G3, G4, G3b, the split README).
 *
 * The invariants every case owes  are asserted by {@link expectInvariants}, beside
 * the golden rather than inside the harness, which is every Source's.
 */

const exporter = new Exporter();

/** The one file an Entity lands as: its Vault path and its text. */
function landed(entity: Entity<TelegramRaw>): { readonly path: string; readonly text: string } {
  const [file] = exporter.export(entity, telegramSource.normalizer);
  if (file === undefined) throw new Error("the case landed as no file");
  return { path: file.object.path, text: Buffer.from(file.content ?? new Uint8Array()).toString("utf8") };
}

/**
 * **What every golden case holds, whatever its bytes**: the leaf carries the object's id token; no
 * segment starts with `-` and each fits the Exporter's cut; and the input in reverse order renders the
 * same bytes, so a delivery or query order never shows.
 */
function expectInvariants(entity: Entity<TelegramRaw>, reversed: Entity<TelegramRaw>): void {
  const file = landed(entity);
  const again = landed(reversed);
  const segments = file.path.split("/");
  expect(leafCarriesStableId(segments.at(-1) ?? "", entity.stableId)).toBe(true);
  for (const segment of segments) {
    expect(segment.startsWith("-"), segment).toBe(false);
    expect(Buffer.byteLength(segment, "utf8"), segment).toBeLessThanOrEqual(MAX_SEGMENT_BYTES);
  }
  expect(again.path).toBe(file.path);
  expect(again.text).toBe(file.text);
}

/**
 * **What a day case owes besides**: its group folder ends in `__<key>`; the reference reader recovers
 * exactly one entry per stored message, every entry with a body and its `msg:` line; and every
 * unescaped `[` line outside a fence is one this copy writes.
 */
function expectDayInvariants(entity: Entity<TelegramRaw>): void {
  const raw = entity.raw as TelegramDayRaw;
  const file = landed(entity);
  expect(file.path.split("/")[2]?.endsWith(`__${telegramKeyOf(raw.fileKey)}`)).toBe(true);
  const day = readTelegramDay(file.text);
  // One entry per stored message — the migration pair's two service rows being one line a day.
  expect(day.entries).toHaveLength(raw.messages.length - repeatedMigrationLines(raw));
  const ids = new Set(raw.messages.map((message) => message.messageId));
  for (const entry of day.entries) {
    if (entry.kind !== "message") continue;
    expect(entry.body, `${entry.time} ${entry.sender}`).not.toBe("");
    const msg = entry.header.find(([name]) => name === "msg")?.[1] ?? "";
    expect(ids.has(Number(/^\d+/.exec(msg)?.[0])), msg).toBe(true);
  }
  for (const line of day.bodyLines.filter((candidate) => candidate.startsWith("["))) {
    expect(isOurBracketLine(line), line).toBe(true);
  }
}

/**
 * How many of a day's rows are the second of a migration pair — the same link said again, which renders
 * nothing: both service messages are stored, and the day shows the line once.
 */
function repeatedMigrationLines(raw: TelegramDayRaw): number {
  const pairs = raw.messages.flatMap((message) => {
    const opened = readMessageDocument(message.document);
    const service = opened.ok ? opened.document.service : undefined;
    return service?.kind === "migrate_to_chat_id" || service?.kind === "migrate_from_chat_id" ? [`${service.old_chat_id} ${service.new_chat_id}`] : [];
  });
  return pairs.length - new Set(pairs).size;
}

/** Every day case of this ticket: its golden's name, what it holds, and its Entity. */
const DAY_CASES: readonly (readonly [string, string, () => Entity<TelegramRaw>])[] = [
  ["g1-worked-day", "G1 — complete worked day file", () => aTelegramDay(workedDayInputs())],
  [
    "g2-basic-group",
    "G2 — a basic group writes `moat8_source_url: null`; the other origin kinds; a reply to another chat",
    () => aTelegramDay(basicGroupInputs(), { fileKey: BOOK_CLUB.id, groupTitle: BOOK_CLUB.title }),
  ],
  // G3 — a group that became a supergroup.
  [
    "g3-migration-day",
    "G3 — the migration day: both chat ids, ` · chat` only on the new id's, one line for the pair, the link from the first supergroup message",
    () => aTelegramDay(migrationDayInputs(), { fileKey: BOOK_CLUB.id, groupTitle: BOOK_CLUB.title }),
  ],
  [
    "g3b-folded-migration-day",
    "G3b — the migration day after a fold: the new chat's message the fold moved, and the pair's second message saying nothing",
    () => aTelegramDay(foldedDayInputs(), { fileKey: BOOK_CLUB.id, groupTitle: BOOK_CLUB.title }),
  ],
  // G3c — topics turned on, which converts the group: the pair lands in two conversations, and each day file
  // says it once — once per file, since a file's bytes are its own rows.
  [
    "g3c-topics-on-plain-day",
    "G3c — the old chat's half of the pair in the group's plain days, once",
    () => aTelegramDay(topicsTurnedOnInputs().plain, { fileKey: BOOK_CLUB.id, groupTitle: BOOK_CLUB.title }),
  ],
  [
    "g3c-topics-on-general-day",
    "G3c — the new forum's half of the pair in General's day, once",
    () =>
      aTelegramDay(topicsTurnedOnInputs().general, {
        fileKey: BOOK_CLUB.id,
        groupTitle: BOOK_CLUB.title,
        conversation: { kind: "topic", topicId: 1, topicName: null },
      }),
  ],
  // G4 — a forum: a topic's day, General's, a topic made that day, and a topic
  // whose name was never seen. The topic's name is the one its group's document holds after the day.
  [
    "g4-topic-day",
    "G4 — a topic's day: the root every topic message replies to draws no line, a real reply does, and the topic's events are lines in its file",
    () => aTelegramDay(topicDayInputs(), { conversation: { kind: "topic", topicId: 27, topicName: "Releases 2026" } }),
  ],
  [
    "g4-general-day",
    "G4 — General's day holds a forum's messages with no topic and those marked topic 1, and General hidden and shown",
    () => aTelegramDay(generalDayInputs(), { conversation: { kind: "topic", topicId: 1, topicName: null } }),
  ],
  [
    "g4-created-topic",
    "G4 — a topic made that day opens its own file with its creation",
    () => aTelegramDay(createdTopicInputs(), { conversation: { kind: "topic", topicId: 4140, topicName: "Incidents" } }),
  ],
  [
    "g4-name-unknown",
    "G4 — a topic whose name was never seen is written to (name unknown)",
    () => aTelegramDay(unnamedTopicInputs(), { conversation: { kind: "topic", topicId: 31, topicName: null } }),
  ],
  [
    "g5-forgery",
    "G5 — every line an author typed that would pass for the file's structure is escaped",
    () => aTelegramDay(forgeryInputs(), { date: "2026-03-05" }),
  ],
  [
    "g6-entities",
    "G6 — links, mentions, date-times, quotes and code render; styles are dropped",
    () => aTelegramDay(entitiesInputs(), { date: "2026-03-06" }),
  ],
  [
    "g7-broken-entities",
    "G7 — an invalid, overlapping or illegally nested entity renders the whole text plain, marked",
    () => aTelegramDay(brokenEntitiesInputs(), { date: "2026-03-07" }),
  ],
  [
    "g8-render-failures",
    "G8 — a document that cannot be read is a marked entry, and the rest of the day renders",
    () => aTelegramDay(renderFailureInputs(), { date: "2026-03-08" }),
  ],
  [
    "g9-media-and-service",
    "G9 — every media line and every event line, and a shape v1 does not keep, marked",
    () => aTelegramDay(mediaAndServiceInputs(), { date: "2026-03-09" }),
  ],
  // G12 — the title half: the same day under each title, so the path is all that differs.
  ...Object.entries(G12_TITLES).map(
    ([name, title]) =>
      [
        name,
        `G12 — a group titled ${JSON.stringify(title)} gets a folder that ends in its key`,
        () => aTelegramDay(titleCheckInputs(), { date: "2026-03-12", groupTitle: title }),
      ] as const,
  ),
];

describe.each(DAY_CASES)("%s", (name, claim, build) => {
  it(`${claim}, byte for byte at its path, the same in reverse, and as one entry per stored message`, () => {
    expectGoldenFile(name, telegramSource, build());
    expectInvariants(build(), reversedDay(build()));
    expectDayInvariants(build());
  });
});

describe("G1 and G9 — what the projection keeps", () => {
  it("lets no phone number and no file id from the input reach a byte of the file", () => {
    const { text } = landed(aTelegramDay(workedDayInputs()));
    for (const secret of WORKED_DAY_SECRETS) expect(text).not.toContain(secret);
  });

  it("keeps only direct document handles sealed, and no handles, phone number or keyboard in the file", () => {
    const inputs = mediaAndServiceInputs();
    // The input does carry them: the check below would otherwise prove nothing.
    for (const secret of MEDIA_SECRETS) expect(JSON.stringify(inputs)).toContain(secret);
    const documents = inputs.map((input) => {
      const opened = JSON.parse(storedFrom(input).document ?? "{}");
      if (opened.media?.kind === "document") delete opened.media.descriptor;
      return JSON.stringify(opened);
    }).join("\n");
    const { text } = landed(aTelegramDay(inputs, { date: "2026-03-09" }));
    for (const secret of MEDIA_SECRETS) {
      expect(documents, `${secret} outside a sealed direct descriptor`).not.toContain(secret);
      expect(text, `${secret} in the file`).not.toContain(secret);
    }
  });
});

describe("G10 — a day's bytes are its rows, the key and the bot id", () => {
  it("renders byte-identical content under two group titles and two bot usernames, at two paths", () => {
    const before = landed(aTelegramDay(workedDayInputs()));
    const after = landed(
      aTelegramDay(workedDayInputs(), { groupTitle: "Northwind Operations (2026)", botUsername: "northwind_ops_bot" }),
    );
    expect(after.text).toBe(before.text);
    expect([before.path, after.path]).toEqual([
      "telegram/northwind_archive_bot__7000000001/Northwind Ops__1001234567890/days/2026/03/1001234567890_2026-03-04.md",
      "telegram/northwind_ops_bot__7000000001/Northwind Operations (2026)__1001234567890/days/2026/03/1001234567890_2026-03-04.md",
    ]);
  });

  it("renders a topic's day byte-identical under two topic names, two group titles and two bot usernames, at two paths", () => {
    const topic = (topicName: string | null) => ({ kind: "topic" as const, topicId: 27, topicName });
    const unnamed = landed(aTelegramDay(topicDayInputs(), { conversation: topic(null) }));
    const before = landed(aTelegramDay(topicDayInputs(), { conversation: topic("Releases") }));
    const after = landed(
      aTelegramDay(topicDayInputs(), {
        conversation: topic("Releases 2026"),
        groupTitle: "Northwind Operations (2026)",
        botUsername: "northwind_ops_bot",
      }),
    );
    expect(after.text).toBe(before.text);
    // A name never seen changes nothing but the folder either.
    expect(unnamed.text).toBe(before.text);
    expect([unnamed.path, before.path, after.path]).toEqual([
      "telegram/northwind_archive_bot__7000000001/Northwind Ops__1001234567890/topics/(name unknown)__27/days/2026/03/1001234567890_27_2026-03-04.md",
      "telegram/northwind_archive_bot__7000000001/Northwind Ops__1001234567890/topics/Releases__27/days/2026/03/1001234567890_27_2026-03-04.md",
      "telegram/northwind_ops_bot__7000000001/Northwind Operations (2026)__1001234567890/topics/Releases 2026__27/days/2026/03/1001234567890_27_2026-03-04.md",
    ]);
  });
});

describe("G11 — the README maps the bot's groups", () => {
  it("renders the groups table and the fixed prose at the bot's folder, byte for byte", () => {
    expectGoldenFile("g11-readme", telegramSource, telegramBotEntity(aTelegramRoster()));
  });

  it("holds every case's invariants, and the groups, their chat ids and their topics in reverse give the same bytes", () => {
    const roster = aTelegramRoster();
    const reversed = aTelegramRoster({
      groups: [...roster.groups]
        .reverse()
        .map((group) => ({ ...group, chatIds: [...group.chatIds].reverse(), topics: [...group.topics].reverse() })),
    });
    expectInvariants(telegramBotEntity(roster), telegramBotEntity(reversed));
  });
});

/**
 * **G11b — a split pair in the README**: *Book club* became a supergroup, and its supergroup had already
 * rendered as a group of its own when the link came — so both folders stay, and each row names the other.
 */
describe("G11b — the README shows a split pair", () => {
  const splitRoster = () => {
    const [northwind, bookClub] = aTelegramRoster().groups as [TelegramRosterGroup, TelegramRosterGroup];
    return aTelegramRoster({
      groups: [
        northwind,
        { ...bookClub, chatIds: [{ chatId: -4_012_345_678, linkedBy: "first_seen" }], split: { continuedUnderKey: "1004012345678" } },
        {
          fileKey: -1_004_012_345_678,
          title: "Book club",
          formerTitles: [],
          chatIds: [{ chatId: -1_004_012_345_678, linkedBy: "first_seen" }],
          topics: [],
          split: { continuesKey: "4012345678" },
        },
      ],
    });
  };

  it("renders both halves of the pair, each naming the other's key, byte for byte", () => {
    expectGoldenFile("g11b-split-readme", telegramSource, telegramBotEntity(splitRoster()));
  });

  it("holds every case's invariants, and the groups in reverse give the same bytes", () => {
    const roster = splitRoster();
    expectInvariants(telegramBotEntity(roster), telegramBotEntity(aTelegramRoster({ groups: [...roster.groups].reverse() })));
  });
});
