import { describe, expect, it } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import { providerObjectId } from "../src/modules/ingestion/provider-object-id.js";
import { normalizeTelegramEntity } from "../src/modules/ingestion/sources/telegram/normalizer.js";
import {
  parseTelegramDaySourceObjectId,
  telegramDaySourceObjectId,
  telegramDayUrl,
  telegramDayVaultPath,
  telegramObjectAddress,
  titleHalf,
  topicHalf,
} from "../src/modules/ingestion/sources/telegram/paths.js";
import type { TelegramDayRaw } from "../src/modules/ingestion/sources/telegram/raw.js";

/**
 * **Where a Telegram day lands, and the title half of its group's folder**. The worked values are the spec's; the whole-file grammar is the golden cases'
 * and the end-to-end file's.
 */

describe("a day's object id", () => {
  it("is the key — the file key without its minus sign — and the UTC date, and reads back", () => {
    expect(telegramDaySourceObjectId(-1_001_234_567_890, null, "2026-03-04")).toBe("1001234567890:2026-03-04");
    expect(telegramDaySourceObjectId(-4_012_345_678, null, "2026-03-04")).toBe("4012345678:2026-03-04");
    expect(parseTelegramDaySourceObjectId("1001234567890:2026-03-04")).toEqual({
      fileKey: -1_001_234_567_890,
      topicId: null,
      day: "2026-03-04",
    });
  });

  it("is the key, the topic and the date for a forum topic's day — General, topic 1, included — and reads back", () => {
    expect(telegramDaySourceObjectId(-1_001_234_567_890, 27, "2026-03-04")).toBe("1001234567890:27:2026-03-04");
    expect(telegramDaySourceObjectId(-1_001_234_567_890, 1, "2026-03-04")).toBe("1001234567890:1:2026-03-04");
    expect(parseTelegramDaySourceObjectId("1001234567890:27:2026-03-04")).toEqual({
      fileKey: -1_001_234_567_890,
      topicId: 27,
      day: "2026-03-04",
    });
    expect(parseTelegramDaySourceObjectId("1001234567890:1:2026-03-04")?.topicId).toBe(1);
  });

  it("reads nothing else back", () => {
    for (const other of [
      "7000000001",
      "-100:2026-03-04",
      "0123:2026-03-04",
      "1001234567890:0:2026-03-04",
      "1001234567890:027:2026-03-04",
      "1001234567890:27:1:2026-03-04",
      // A topic id past the column's integer: Postgres would refuse it (22003), and a refusal there reads
      // as an unreachable store and retries for ever.
      "1001234567890:2147483648:2026-03-04",
    ]) {
      expect(parseTelegramDaySourceObjectId(other), other).toBeUndefined();
    }
  });
});

describe("an address prepare hands back [spec §7, *A swept day*]", () => {
  it("reads a day and the README by their shapes, and nothing else", () => {
    expect(telegramObjectAddress({ kind: "telegramDay", sourceObjectId: "1001234567890:2026-03-04" })).toEqual({
      kind: "day",
      fileKey: -1_001_234_567_890,
      topicId: null,
      day: "2026-03-04",
    });
    expect(telegramObjectAddress({ kind: "telegramDay", sourceObjectId: "1001234567890:1:2026-03-04" })).toEqual({
      kind: "day",
      fileKey: -1_001_234_567_890,
      topicId: 1,
      day: "2026-03-04",
    });
    expect(telegramObjectAddress({ kind: "telegramBot", sourceObjectId: "7000000001" })).toEqual({
      kind: "readme",
      botId: "7000000001",
    });
    for (const ref of [
      // A kind and an id that do not belong together.
      { kind: "telegramDay", sourceObjectId: "7000000001" },
      { kind: "telegramBot", sourceObjectId: "1001234567890:2026-03-04" },
      { kind: "telegramBot", sourceObjectId: "1001234567890:27:2026-03-04" },
      { kind: "telegramDay", sourceObjectId: "1001234567890:27:2026-02-30" },
      { kind: "telegramBot", sourceObjectId: "0700" },
      // A date no calendar has: Postgres would refuse it as a `date` (22008), and a refusal there
      // reads as an unreachable store and retries for ever.
      { kind: "telegramDay", sourceObjectId: "1001234567890:2026-02-30" },
      { kind: "telegramDay", sourceObjectId: "1001234567890:2026-13-01" },
      { kind: "telegramDay", sourceObjectId: "1001234567890:2026-00-10" },
      { kind: "slackDay", sourceObjectId: "C0123:2026-03-04" },
    ]) {
      expect(telegramObjectAddress(ref), JSON.stringify(ref)).toBeUndefined();
    }
  });
});

describe("the title half", () => {
  it("removes bidi controls and invisible separators, collapses whitespace and strips leading dots", () => {
    expect(titleHalf("\u202ENorthwind\u200B  Ops\n")).toBe("Northwind Ops");
    expect(titleHalf("..secret group")).toBe("secret group");
    // ZWJ stays: an emoji sequence needs it.
    expect(titleHalf("Family 👨\u200D👩\u200D👧")).toBe("Family 👨\u200D👩\u200D👧");
  });

  it("clips to 60 UTF-8 bytes at a space boundary", () => {
    const cyrillic = "Операционная группа северного ветра по выпуску релизов и дежурствам";
    const clipped = titleHalf(cyrillic);
    expect(Buffer.byteLength(clipped, "utf8")).toBeLessThanOrEqual(60);
    expect(cyrillic.startsWith(clipped)).toBe(true);
    expect(cyrillic[clipped.length]).toBe(" ");
  });

  it("names a group with nothing left, or a document that would not open, (untitled)", () => {
    expect(titleHalf("\u200F\u2066 ")).toBe("(untitled)");
    expect(titleHalf("")).toBe("(untitled)");
    expect(titleHalf(null)).toBe("(untitled)");
  });

  it("keeps the key through the Exporter's cut, however long the title", () => {
    const day: TelegramDayRaw = {
      botId: "7000000001",
      botUsername: "northwind_archive_bot",
      fileKey: -1_001_234_567_890,
      groupTitle: "Очень длинное название группы, которое никак не помещается в один сегмент пути: вот",
      conversation: { kind: "plain" },
      date: "2026-03-04",
      messages: [
        {
          chatId: -1_001_234_567_890,
          messageId: 1,
          sentAt: new Date("2026-03-04T08:00:00Z"),
          editedAt: null,
          kind: "content",
          document: '{"v":1,"text":"x"}',
        },
      ],
    };
    const [file] = new Exporter().export(
      {
        stableId: providerObjectId("1001234567890:2026-03-04"),
        sourceType: "telegram",
        title: "2026-03-04 · 1001234567890",
        kind: "telegramDay",
        contentAt: new Date("2026-03-04T00:00:00Z"),
        breadcrumbs: [],
        sourceUrl: undefined,
        body: undefined,
        raw: day,
      },
      normalizeTelegramEntity,
    );
    const segments = file?.object.path.split("/") ?? [];
    expect(segments[2]?.endsWith("__1001234567890")).toBe(true);
    expect(segments.every((segment) => !segment.startsWith("-") && Buffer.byteLength(segment) <= 120)).toBe(true);
  });
});

describe("the day's link", () => {
  const at = (chatId: number, messageId: number) => ({
    chatId,
    messageId,
    sentAt: new Date(0),
    editedAt: null,
    kind: "content" as const,
    document: null,
  });

  it("is the first supergroup message's t.me/c/ address, and null for a basic group's day", () => {
    expect(telegramDayUrl([at(-1_001_234_567_890, 4101), at(-1_001_234_567_890, 4102)], null)).toBe("https://t.me/c/1234567890/4101");
    expect(telegramDayUrl([at(-4_012_345_678, 11), at(-1_004_012_345_678, 212)], null)).toBe("https://t.me/c/4012345678/212");
    expect(telegramDayUrl([at(-4_012_345_678, 11)], null)).toBeNull();
  });

  it("adds the topic for a topic's day, and keeps the plain form for General", () => {
    expect(telegramDayUrl([at(-1_001_234_567_890, 4130)], 27)).toBe("https://t.me/c/1234567890/27/4130");
    expect(telegramDayUrl([at(-1_001_234_567_890, 4150)], 1)).toBe("https://t.me/c/1234567890/4150");
  });
});

describe("a forum topic's folder", () => {
  it("names a topic by its name, as a group's title half is made", () => {
    expect(topicHalf(27, "Releases")).toBe("Releases");
    expect(topicHalf(27, "..\u202EReleases\u200B  2026\n")).toBe("Releases 2026");
    expect(topicHalf(27, "\u200B")).toBe("(untitled)");
  });

  it("names a topic whose name was never seen (name unknown), and an unnamed topic 1 General", () => {
    expect(topicHalf(27, null)).toBe("(name unknown)");
    expect(topicHalf(1, null)).toBe("General");
    expect(topicHalf(1, "Lobby")).toBe("Lobby");
  });

  it("puts a topic's day under topics/<topic>__<id>/days/, its leaf the object id", () => {
    const day: TelegramDayRaw = {
      botId: "7000000001",
      botUsername: "northwind_archive_bot",
      fileKey: -1_001_234_567_890,
      groupTitle: "Northwind Ops",
      conversation: { kind: "topic", topicId: 27, topicName: "Releases" },
      date: "2026-03-04",
      messages: [],
    };
    expect(telegramDayVaultPath(day)).toEqual({
      segments: [
        "telegram",
        "northwind_archive_bot__7000000001",
        "Northwind Ops__1001234567890",
        "topics",
        "Releases__27",
        "days",
        "2026",
        "03",
        "1001234567890_27_2026-03-04.md",
      ],
      sourceObjectId: "1001234567890:27:2026-03-04",
      kind: "telegramDay",
    });
    expect(telegramDayVaultPath({ ...day, conversation: { kind: "topic", topicId: 1, topicName: null } }).segments.slice(3, 5)).toEqual([
      "topics",
      "General__1",
    ]);
  });
});
