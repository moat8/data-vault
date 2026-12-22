import { afterEach, describe, expect, it, vi } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import { normalizeTldvEntity } from "../src/modules/ingestion/sources/tldv/normalizer.js";
import { TLDV_MEETING_KIND, type TldvMeetingRaw } from "../src/modules/ingestion/sources/tldv/raw.js";
import type { TldvStructuredNote, TldvTopic, TldvTranscriptSegment } from "../src/modules/ingestion/sources/tldv/tldv-api.js";
import {
  GOLDEN_FINGERPRINT,
  GOLDEN_MEETING_ID,
  aTldvMeeting,
  aTldvMeetingFetchedAs,
  tldvEntityOf,
} from "./support/tldv-meeting.js";

/**
 * **What a tl;dv meeting's `.md` holds** — seam 2, pure functions and no HTTP.
 *
 * Byte for byte: the golden fixture. Everything after it is a
 * case the sample could not show. The renderer reads no clock — the band a not-ready part is worded by
 * is on its input, sampled by the fetch — and the tests that say so run with the system clock moved.
 */

const exporter = new Exporter();

function rendered(meeting: TldvMeetingRaw): string {
  const files = exporter.export(tldvEntityOf(meeting), normalizeTldvEntity);
  expect(files).toHaveLength(1);
  return Buffer.from(files[0]?.content ?? []).toString("utf8");
}

/** The part of the file under one `##` section, without its heading. */
function section(file: string, heading: string): string | undefined {
  const start = file.indexOf(`\n## ${heading}\n\n`);
  if (start < 0) return undefined;
  const body = file.slice(start + `\n## ${heading}\n\n`.length);
  const next = body.search(/\n\n## /);
  return (next < 0 ? body : body.slice(0, next)).replace(/\n$/, "");
}

const frontMatterOf = (file: string): readonly string[] => (file.split("---\n")[1] ?? "").trimEnd().split("\n");

const notesOf = (content: {
  markdownContent?: string | null;
  structuredNotes?: readonly (TldvStructuredNote | null)[];
  topics?: readonly (TldvTopic | null)[];
}): string | undefined =>
  section(
    rendered(
      aTldvMeeting({
        notes: {
          state: "present",
          content: { markdownContent: null, structuredNotes: [], topics: [], ...content },
        },
      }),
    ),
    "Notes",
  );

const transcriptOf = (segments: readonly (TldvTranscriptSegment | null)[]): string | undefined =>
  section(rendered(aTldvMeeting({ transcript: { state: "present", content: segments } })), "Transcript");

// ── The golden fixture ───────────────────────────────────────────────────────────────────────────

const GOLDEN_FILE = `---
moat8_kind: meeting
moat8_source_type: tldv
moat8_source_object_id: "65a1b2c3d4e5f6a7b8c9d0e1"
moat8_title: "Weekly sync"
moat8_source_url: "https://tldv.io/app/meetings/65a1b2c3d4e5f6a7b8c9d0e1"
moat8_started_at: "2026-01-05T10:30:00Z"
moat8_ended_at: "2026-01-05T10:51:00Z"
---
# Weekly sync

- **Recorded:** 2026-01-05 10:30–10:51 UTC, 21 min
- **Organizer:** Anna Petrova <anna@acme.com>
- **tl;dv:** https://tldv.io/app/meetings/65a1b2c3d4e5f6a7b8c9d0e1

## Invitees

- Anna Petrova <anna@acme.com>
- bob@client.com

## Notes

### Цель встречи

- …

## Transcript

[00:00:00] **Anna Petrova:** Hi everyone, let's start.

[00:00:07] **Bob:** Hi.
`;

describe("the golden fixture [spec §6.3]", () => {
  it("renders spec §6.3's sample byte for byte", () => {
    expect(rendered(aTldvMeeting())).toBe(GOLDEN_FILE);
  });

  it("is one file, of the meeting kind, under the meeting's object id", () => {
    const files = exporter.export(tldvEntityOf(aTldvMeeting()), normalizeTldvEntity);

    expect(files).toHaveLength(1);
    expect(files[0]?.object.kind).toBe(TLDV_MEETING_KIND);
    expect(files[0]?.object.sourceObjectId).toBe(GOLDEN_MEETING_ID);
  });

  it("⚠ never writes the key's fingerprint, and names no account at all", () => {
    const file = rendered(aTldvMeeting());

    expect(file).not.toContain(GOLDEN_FINGERPRINT);
    expect(file).not.toContain(GOLDEN_FINGERPRINT.slice(0, 12));
    expect(frontMatterOf(file).some((line) => line.includes("user_id") || line.includes("account"))).toBe(false);
  });
});

// ── The law: nothing unprojected reaches the file ────────────────────────────────────────────────

describe("a meeting field the file does not render [spec §6.2]", () => {
  it.each([
    ["template", { template: { id: "other", label: "Other" } }],
    ["extraProperties", { extraProperties: { conferenceId: "zzz-zzzz-zzz" } }],
    ["phoneNumber", { phoneNumber: "+1 555 0100" }],
    ["metadata", { metadata: { anything: true } }],
  ])("⚠ %s changes nothing in the file", (_field, change) => {
    expect(rendered(aTldvMeetingFetchedAs(change))).toBe(GOLDEN_FILE);
  });
});

// ── The header ───────────────────────────────────────────────────────────────────────────────────

describe("the front matter and the details [spec §6.3]", () => {
  it("drops a key whose value is empty or null", () => {
    const front = frontMatterOf(rendered(aTldvMeetingFetchedAs({ url: "" })));

    expect(front.some((line) => line.startsWith("moat8_source_url"))).toBe(false);
    expect(rendered(aTldvMeetingFetchedAs({ url: null }))).not.toContain("**tl;dv:**");
  });

  it("JSON-quotes every value, so a quote or a backslash in a title stays YAML", () => {
    expect(rendered(aTldvMeetingFetchedAs({ name: 'The "big" one \\ Q3' }))).toContain(
      'moat8_title: "The \\"big\\" one \\\\ Q3"',
    );
  });

  it("keeps the heading on one line when a title carries a line break", () => {
    const file = rendered(aTldvMeetingFetchedAs({ name: "Weekly\nsync" }));

    expect(file).toContain("\n# Weekly sync\n");
    expect(file).toContain('moat8_title: "Weekly\\nsync"');
  });

  it("⚠ writes a blank name as Untitled meeting, in the front matter and the heading", () => {
    const file = rendered(aTldvMeetingFetchedAs({ name: " " }));

    expect(file).toContain('moat8_title: "Untitled meeting"');
    expect(file).toContain("\n# Untitled meeting\n");
  });

  it("computes moat8_ended_at from happenedAt and duration, rounded to the second", () => {
    expect(rendered(aTldvMeetingFetchedAs({ duration: 1260.6 }))).toContain('moat8_ended_at: "2026-01-05T10:51:01Z"');
    expect(rendered(aTldvMeetingFetchedAs({ duration: 1260.4 }))).toContain('moat8_ended_at: "2026-01-05T10:51:00Z"');
  });

  it("⚠ gives the end its own date when the meeting crosses midnight UTC", () => {
    const file = rendered(aTldvMeetingFetchedAs({ happenedAt: "2026-01-05T23:40:00.000Z", duration: 2700 }));

    expect(file).toContain("- **Recorded:** 2026-01-05 23:40–2026-01-06 00:25 UTC, 45 min\n");
    expect(file).toContain('moat8_ended_at: "2026-01-06T00:25:00Z"');
  });

  it("rounds the duration to whole minutes, and says < 1 min below thirty seconds", () => {
    expect(rendered(aTldvMeetingFetchedAs({ duration: 1771 }))).toContain(
      "- **Recorded:** 2026-01-05 10:30–10:59 UTC, 30 min\n",
    );
    expect(rendered(aTldvMeetingFetchedAs({ duration: 34 }))).toContain(
      "- **Recorded:** 2026-01-05 10:30–10:30 UTC, 1 min\n",
    );
    expect(rendered(aTldvMeetingFetchedAs({ duration: 29 }))).toContain(
      "- **Recorded:** 2026-01-05 10:30–10:30 UTC, < 1 min\n",
    );
  });

  it.each<[string, number | null]>([
    ["missing", null],
    ["negative", -1],
    ["not a number", Number.NaN],
  ])("⚠ drops the end and moat8_ended_at when duration is %s", (_label, duration) => {
    const file = rendered(aTldvMeetingFetchedAs({ duration }));

    expect(file).toContain("- **Recorded:** 2026-01-05 10:30 UTC\n");
    expect(file).not.toContain("moat8_ended_at");
    expect(file).toContain('moat8_started_at: "2026-01-05T10:30:00Z"');
  });

  it.each<[string, { name?: string | null; email?: string | null } | null, string | undefined]>([
    ["a name alone", { name: "Anna Petrova", email: null }, "- **Organizer:** Anna Petrova\n"],
    ["an email alone", { name: "", email: "anna@acme.com" }, "- **Organizer:** anna@acme.com\n"],
    ["neither", { name: null, email: " " }, undefined],
    ["nobody at all", null, undefined],
  ])("prints the organizer from %s", (_label, organizer, line) => {
    const file = rendered(aTldvMeetingFetchedAs({ organizer }));

    if (line === undefined) expect(file).not.toContain("Organizer");
    else expect(file).toContain(line);
  });
});

// ── Invitees ─────────────────────────────────────────────────────────────────────────────────────

describe("the invitees [spec §6.3]", () => {
  it("⚠ prints each as Name <email>, the email alone when name is empty, and keeps tl;dv's order", () => {
    const file = rendered(
      aTldvMeetingFetchedAs({
        invitees: [
          { name: "", email: "carol@client.com" },
          { name: "Anna Petrova", email: "anna@acme.com" },
          { name: "Bob", email: null },
          { name: " ", email: "" },
        ],
      }),
    );

    expect(section(file, "Invitees")).toBe("- carol@client.com\n- Anna Petrova <anna@acme.com>\n- Bob");
  });

  it("does not de-duplicate the organizer out of the list", () => {
    const file = rendered(aTldvMeetingFetchedAs({ invitees: [{ name: "Anna Petrova", email: "anna@acme.com" }] }));

    expect(file).toContain("- **Organizer:** Anna Petrova <anna@acme.com>");
    expect(section(file, "Invitees")).toBe("- Anna Petrova <anna@acme.com>");
  });

  it.each<[string, readonly ({ name?: string | null; email?: string | null } | null)[] | null]>([
    ["empty", []],
    ["absent", null],
    ["all nameless", [{ name: null, email: null }]],
  ])("omits the section when the list is %s", (_label, invitees) => {
    expect(rendered(aTldvMeetingFetchedAs({ invitees }))).not.toContain("## Invitees");
  });
});

// ── Notes ────────────────────────────────────────────────────────────────────────────────────────

describe("the notes [spec §6.3]", () => {
  it.each([
    ["shifts ## and ### to ### and ####", "## A\n\ntext\n\n### B\n\nmore", "### A\n\ntext\n\n#### B\n\nmore"],
    ["caps a deep heading at ######", "## A\n\n###### F", "### A\n\n###### F"],
    ["puts a # shallowest heading at ###", "# Top\n\n## Next", "### Top\n\n#### Next"],
    ["puts a #### shallowest heading at ###", "#### Deep\n\n##### Deeper", "### Deep\n\n#### Deeper"],
    [
      "leaves a # that is not a heading alone, including inside a code fence",
      "## A\n\n#hashtag and C# code\n\n```\n# comment\n```",
      "### A\n\n#hashtag and C# code\n\n```\n# comment\n```",
    ],
  ])("⚠ %s", (_what, markdownContent, expected) => {
    expect(notesOf({ markdownContent })).toBe(expected);
  });

  it("trims the blank lines around it, so the file's sections stay one blank line apart", () => {
    expect(rendered(aTldvMeeting({ notes: { state: "present", content: { markdownContent: "\n\n## A\n\ntext\n\n\n" } } }))).toContain(
      "## Notes\n\n### A\n\ntext\n\n## Transcript",
    );
  });

  it("⚠ rebuilds from the structure when markdownContent is null, by topic in order", () => {
    expect(
      notesOf({
        markdownContent: null,
        topics: [
          { id: "t2", order: 1, title: "Сроки", summary: "" },
          { id: "t1", order: 0, title: "Цель встречи", summary: "" },
        ],
        structuredNotes: [
          { segmentId: "s3", topicId: "t2", timestamp: 754, text: "Запуск в марте" },
          { segmentId: "s2", topicId: "t1", timestamp: 120, text: "Второй" },
          { segmentId: "s1", topicId: "t1", timestamp: 12, text: "Первый" },
        ],
      }),
    ).toBe(
      "### Цель встречи\n\n- [00:00:12] Первый\n- [00:02:00] Второй\n\n### Сроки\n\n- [00:12:34] Запуск в марте",
    );
  });

  it("⚠ puts a note whose topic nobody knows last, under ### Notes", () => {
    expect(
      notesOf({
        markdownContent: "  ",
        topics: [{ id: "t1", order: 0, title: "Цель встречи" }],
        structuredNotes: [
          { topicId: null, timestamp: 3, text: "Orphan" },
          { topicId: "t1", timestamp: 12, text: "Первый" },
          { topicId: "gone", timestamp: 1, text: "Another orphan" },
        ],
      }),
    ).toBe("### Цель встречи\n\n- [00:00:12] Первый\n\n### Notes\n\n- [00:00:01] Another orphan\n- [00:00:03] Orphan");
  });

  it("puts every note under ### Notes when tl;dv sent no topics", () => {
    expect(notesOf({ structuredNotes: [{ timestamp: 0, text: "One" }] })).toBe("### Notes\n\n- [00:00:00] One");
  });

  it("skips a topic with no notes, drops a blank topic heading, and keeps a note with no usable timestamp", () => {
    expect(
      notesOf({
        topics: [
          { id: "t1", order: 0, title: "Пусто" },
          { id: "t2", order: 1, title: "  " },
        ],
        structuredNotes: [
          { topicId: "t2", timestamp: null, text: "No time" },
          { topicId: "t2", timestamp: 61, text: "Timed" },
        ],
      }),
    ).toBe("- No time\n- [00:01:01] Timed");
  });

  it("keeps tl;dv's order for two topics sharing one order, and for one it gave no order at all", () => {
    expect(
      notesOf({
        topics: [
          { id: "t1", order: 0, title: "First" },
          { id: "t2", order: 0, title: "Second" },
          { id: "t3", title: "Third" },
        ],
        structuredNotes: [
          { topicId: "t3", timestamp: 3, text: "c" },
          { topicId: "t2", timestamp: 2, text: "b" },
          { topicId: "t1", timestamp: 1, text: "a" },
        ],
      }),
    ).toBe("### First\n\n- [00:00:01] a\n\n### Second\n\n- [00:00:02] b\n\n### Third\n\n- [00:00:03] c");
  });

  it("writes _No text_ for a note with nothing in it", () => {
    expect(notesOf({ structuredNotes: [{ timestamp: 5, text: "" }] })).toBe("### Notes\n\n- [00:00:05] _No text_");
  });

  it("keeps a note on one line when its text carries a line break", () => {
    expect(notesOf({ structuredNotes: [{ timestamp: 5, text: "one\ntwo" }] })).toBe("### Notes\n\n- [00:00:05] one two");
  });
});

// ── Transcript ───────────────────────────────────────────────────────────────────────────────────

describe("the transcript [spec §6.3]", () => {
  it("prints one line per segment, a blank line between, never merged", () => {
    expect(
      transcriptOf([
        { speaker: "Anna", text: "one", startTime: 1 },
        { speaker: "Anna", text: "two", startTime: 2 },
      ]),
    ).toBe("[00:00:01] **Anna:** one\n\n[00:00:02] **Anna:** two");
  });

  it("formats startTime as HH:MM:SS and drops endTime", () => {
    expect(transcriptOf([{ speaker: "Anna", text: "a", startTime: 3661, endTime: 3999 }])).toBe(
      "[01:01:01] **Anna:** a",
    );
    expect(transcriptOf([{ speaker: "Anna", text: "a", startTime: 36061 }])).toBe("[10:01:01] **Anna:** a");
  });

  it("⚠ names an unnamed speaker Speaker and writes _No text_ for an empty segment", () => {
    expect(
      transcriptOf([
        { speaker: "", text: "a", startTime: 1 },
        { speaker: null, text: "b", startTime: 1 },
        { speaker: "Anna", text: "", startTime: 1 },
        { speaker: "Anna", text: null, startTime: 1 },
      ]),
    ).toBe(
      "[00:00:01] **Speaker:** a\n\n[00:00:01] **Speaker:** b\n\n[00:00:01] **Anna:** _No text_\n\n[00:00:01] **Anna:** _No text_",
    );
  });

  it("keeps a segment on one line when its text carries a line break", () => {
    expect(transcriptOf([{ speaker: "Anna", text: "one\ntwo", startTime: 1 }])).toBe("[00:00:01] **Anna:** one two");
  });

  it("says no time it was not given", () => {
    expect(transcriptOf([{ speaker: "Anna", text: "a", startTime: null }])).toBe("**Anna:** a");
    expect(transcriptOf([{ speaker: "Anna", text: "a", startTime: -5 }])).toBe("**Anna:** a");
  });
});

// ── A missing part ───────────────────────────────────────────────────────────────────────────────

describe("a missing part [spec §6.4]", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("⚠ reads 'has not finished' in b2 and 'did not provide' in the monthly band, with no clock read", () => {
    // The system clock is moved a century on: were the renderer reading it, every part would read as
    // long overdue. Only the band on the input decides.
    vi.useFakeTimers({ now: new Date("2126-01-01T00:00:00Z") });
    const pending = rendered(aTldvMeeting({ band: "b2", transcript: { state: "notReady" }, notes: { state: "notReady" } }));
    vi.setSystemTime(new Date("2026-01-05T10:51:01Z"));
    const overdue = rendered(aTldvMeeting({ band: "m", transcript: { state: "notReady" }, notes: { state: "notReady" } }));

    expect(section(pending, "Transcript")).toBe("_tl;dv has not finished the transcript yet._");
    expect(section(pending, "Notes")).toBe("_tl;dv has not finished the notes yet._");
    expect(section(overdue, "Transcript")).toBe("_tl;dv did not provide a transcript._");
    expect(section(overdue, "Notes")).toBe("_tl;dv did not provide notes._");
  });

  it.each(["b0", "b1"] as const)("reads 'has not finished' in %s", (band) => {
    expect(section(rendered(aTldvMeeting({ band, notes: { state: "notReady" } })), "Notes")).toBe(
      "_tl;dv has not finished the notes yet._",
    );
  });

  it("⚠ marks a refused part whatever the band, and leaves the other one alone", () => {
    for (const band of ["b0", "m"] as const) {
      const transcript = rendered(aTldvMeeting({ band, transcript: { state: "refused" } }));
      expect(section(transcript, "Transcript")).toBe("_tl;dv does not share the transcript with you._");
      expect(section(transcript, "Notes")).toContain("### Цель встречи");

      const notes = rendered(aTldvMeeting({ band, notes: { state: "refused" } }));
      expect(section(notes, "Notes")).toBe("_tl;dv does not share the notes with you._");
      expect(section(notes, "Transcript")).toContain("**Anna Petrova:**");
    }
  });

  it("keeps every other section when a part is missing, and writes no front-matter flag", () => {
    const file = rendered(aTldvMeeting({ transcript: { state: "notReady" }, notes: { state: "refused" } }));

    expect(frontMatterOf(file)).toEqual(frontMatterOf(GOLDEN_FILE));
    expect(file).toContain("## Invitees");
    expect(file).toContain("- **Recorded:**");
  });

  it("reads a present part with nothing in it as not ready", () => {
    const file = rendered(
      aTldvMeeting({
        band: "b1",
        transcript: { state: "present", content: [] },
        notes: { state: "present", content: { markdownContent: " \n", structuredNotes: [], topics: [] } },
      }),
    );

    expect(section(file, "Transcript")).toBe("_tl;dv has not finished the transcript yet._");
    expect(section(file, "Notes")).toBe("_tl;dv has not finished the notes yet._");
  });
});
