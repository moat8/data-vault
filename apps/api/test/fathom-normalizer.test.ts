import { afterEach, describe, expect, it, vi } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import type { FathomMeeting, FathomTranscriptSegment } from "../src/modules/ingestion/sources/fathom/fathom-api.js";
import { normalizeFathomEntity } from "../src/modules/ingestion/sources/fathom/normalizer.js";
import { projectFathomMeeting } from "../src/modules/ingestion/sources/fathom/projection.js";
import { FATHOM_MEETING_KIND, type FathomMeetingRaw } from "../src/modules/ingestion/sources/fathom/raw.js";
import { fathomDigest } from "../src/modules/ingestion/sources/fathom/version.js";
import {
  GOLDEN_OBJECT_ID,
  aFathomListedMeeting,
  aFathomMeeting,
  aFathomMeetingListedAs,
  fathomEntityOf,
} from "./support/fathom-meeting.js";

/**
 * **What a Fathom meeting's `.md` holds** — seam 2, pure functions and no HTTP.
 *
 * Byte for byte: the golden fixture. Everything after it is a
 * case the sample could not show. The renderer reads no clock — the band a not-ready part is worded by
 * is on its input, sampled by the fetch — and the tests that say so run with the system clock moved.
 */

const exporter = new Exporter();

function rendered(meeting: FathomMeetingRaw): string {
  const files = exporter.export(fathomEntityOf(meeting), normalizeFathomEntity);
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

const segment = (display: string | null | undefined, text: string | null | undefined, timestamp = "00:00:01"): FathomTranscriptSegment => ({
  speaker: display === undefined ? undefined : { display_name: display },
  text,
  timestamp,
});

// ── The golden fixture ───────────────────────────────────────────────────────────────────────────

const GOLDEN_FILE = `---
moat8_kind: meeting
moat8_source_type: fathom
moat8_source_object_id: "123456789-20260823T143012Z"
moat8_fathom_user_id: "987654"
moat8_title: "Weekly sync"
moat8_source_url: "https://fathom.video/calls/123456789"
moat8_started_at: "2026-08-23T13:30:00Z"
moat8_ended_at: "2026-08-23T14:30:00Z"
moat8_transcript_language: "ru"
---
# Weekly sync

- **Recorded:** 2026-08-23 13:30–14:30 UTC, 60 min
- **Recorded by:** Anna Petrova <anna@acme.com>
- **Calendar event:** Acme × Client weekly
- **Fathom:** https://fathom.video/calls/123456789

## Invitees

- Anna Petrova <anna@acme.com>
- bob@client.com

## Summary

### Цель встречи

- [Обсудить план запуска](https://fathom.video/share/…?tab=summary&timestamp=12.0)

### Темы

#### Сроки

- …

## Action items

- [ ] Send the deck — Anna Petrova — [00:12:34](https://fathom.video/calls/…?timestamp=754.0)
- [x] Book the room — [00:20:01](https://fathom.video/calls/…?timestamp=1201.0)

## Transcript

[00:00:05] **Anna Petrova:** Hi everyone, let's start.

[00:00:12] **Bob:** Hi.
`;

describe("the golden fixture [spec §6.3]", () => {
  it("renders spec §6.3's sample byte for byte", () => {
    expect(rendered(aFathomMeeting())).toBe(GOLDEN_FILE);
  });

  it("is one file, of the meeting kind, under the meeting's object id", () => {
    const files = exporter.export(fathomEntityOf(aFathomMeeting()), normalizeFathomEntity);

    expect(files).toHaveLength(1);
    expect(files[0]?.object.kind).toBe(FATHOM_MEETING_KIND);
    expect(files[0]?.object.sourceObjectId).toBe(GOLDEN_OBJECT_ID);
  });
});

// ── The law: nothing unprojected reaches the file ────────────────────────────────────────────────

describe("a listing field the file does not render [spec §6.2]", () => {
  const golden = aFathomListedMeeting();

  it.each<[string, Partial<FathomMeeting>]>([
    ["share_url", { share_url: "https://fathom.video/share/other" }],
    ["shared_with", { shared_with: "all_teams" }],
    ["meeting_url", { meeting_url: "https://zoom.us/j/1" }],
    ["scheduled_start_time", { scheduled_start_time: "2021-01-01T00:00:00Z" }],
    ["scheduled_end_time", { scheduled_end_time: "2021-01-01T01:00:00Z" }],
    ["meeting_type", { meeting_type: "Sales" }],
    ["calendar_invitees_domains_type", { calendar_invitees_domains_type: "only_internal" }],
    ["transcript", { transcript: [{ text: "x" }] }],
    ["default_summary", { default_summary: { markdown_formatted: "x" } }],
    ["highlights", { highlights: [{ type: "Objection" }] }],
    ["crm_matches", { crm_matches: { error: "No CRM connected" } }],
    ["recorded_by.team", { recorded_by: { ...golden.recorded_by, team: "Sales" } }],
    ["recorded_by.email_domain", { recorded_by: { ...golden.recorded_by, email_domain: "acme.org" } }],
    [
      "an invitee's is_external",
      { calendar_invitees: golden.calendar_invitees?.map((invitee) => ({ ...invitee, is_external: !invitee.is_external })) },
    ],
    [
      "an action item's user_generated",
      { action_items: golden.action_items?.map((item) => ({ ...item, user_generated: !item.user_generated })) },
    ],
  ])("⚠ %s changes neither the digest nor the file", (_field, change) => {
    const changed = aFathomListedMeeting(change);

    expect(fathomDigest(projectFathomMeeting(changed))).toBe(fathomDigest(projectFathomMeeting(golden)));
    expect(rendered(aFathomMeetingListedAs(change))).toBe(GOLDEN_FILE);
  });
});

// ── The header ───────────────────────────────────────────────────────────────────────────────────

describe("the front matter and the details [spec §6.3]", () => {
  it("drops a key whose value is empty or null", () => {
    const front = frontMatterOf(rendered(aFathomMeetingListedAs({ url: "", transcript_language: null })));

    expect(front.some((line) => line.startsWith("moat8_source_url"))).toBe(false);
    expect(front.some((line) => line.startsWith("moat8_transcript_language"))).toBe(false);
  });

  it("JSON-quotes every value, so a quote or a backslash in a title stays YAML", () => {
    expect(rendered(aFathomMeetingListedAs({ title: 'The "big" one \\ Q3' }))).toContain('moat8_title: "The \\"big\\" one \\\\ Q3"');
  });

  it("writes the title after its fallback, in the front matter and the heading", () => {
    const file = rendered(aFathomMeetingListedAs({ title: " ", meeting_title: "Acme × Client weekly" }));

    expect(file).toContain('moat8_title: "Acme × Client weekly"');
    expect(file).toContain("\n# Acme × Client weekly\n");
    // The calendar event is the title now, so it is not said twice.
    expect(file).not.toContain("Calendar event");
  });

  it("keeps the heading on one line when a title carries a line break", () => {
    const file = rendered(aFathomMeetingListedAs({ title: "Weekly\nsync" }));

    expect(file).toContain("\n# Weekly sync\n");
    expect(file).toContain('moat8_title: "Weekly\\nsync"');
  });

  it.each([
    ["unknown", "unknown"],
    ["empty", ""],
    ["absent", null],
  ])("⚠ writes no language for %s", (_label, language) => {
    expect(rendered(aFathomMeetingListedAs({ transcript_language: language }))).not.toContain("language");
  });

  it.each(["de", "en"])("⚠ writes a real language as given, English included: %s", (language) => {
    // An English meeting is not an unknown one.
    const file = rendered(aFathomMeetingListedAs({ transcript_language: language }));

    expect(frontMatterOf(file)).toContain(`moat8_transcript_language: "${language}"`);
    expect(file.match(/language/g)).toHaveLength(1);
  });

  it("gives the end its own date when the call crosses midnight UTC", () => {
    const file = rendered(
      aFathomMeetingListedAs({ recording_start_time: "2026-08-23T23:40:00Z", recording_end_time: "2026-08-24T00:25:00Z" }),
    );

    expect(file).toContain("- **Recorded:** 2026-08-23 23:40–2026-08-24 00:25 UTC, 45 min\n");
  });

  it("rounds the duration to whole minutes, and never below one", () => {
    const rounded = rendered(
      aFathomMeetingListedAs({ recording_start_time: "2026-08-23T13:30:00Z", recording_end_time: "2026-08-23T13:59:31Z" }),
    );
    const instant = rendered(
      aFathomMeetingListedAs({ recording_start_time: "2026-08-23T13:30:00Z", recording_end_time: "2026-08-23T13:30:10Z" }),
    );

    expect(rounded).toContain("- **Recorded:** 2026-08-23 13:30–13:59 UTC, 30 min\n");
    expect(instant).toContain("- **Recorded:** 2026-08-23 13:30–13:30 UTC, 1 min\n");
  });

  it("keeps a start exactly 24 h before the end", () => {
    const file = rendered(
      aFathomMeetingListedAs({ recording_start_time: "2026-08-22T14:30:00Z", recording_end_time: "2026-08-23T14:30:00Z" }),
    );

    expect(file).toContain("- **Recorded:** 2026-08-22 14:30–2026-08-23 14:30 UTC, 1440 min\n");
    expect(file).toContain("moat8_started_at");
  });

  it.each<[string, Partial<FathomMeeting>]>([
    ["missing", { recording_start_time: null }],
    ["not an instant", { recording_start_time: "soon" }],
    ["later than the end", { recording_start_time: "2026-08-23T14:31:00Z" }],
    ["more than 24 h before the end", { recording_start_time: "2026-08-22T14:29:59Z" }],
  ])("⚠ drops a start that is %s, with its duration and moat8_started_at", (_label, change) => {
    const file = rendered(aFathomMeetingListedAs(change));

    expect(file).toContain("- **Recorded:** ended 2026-08-23 14:30 UTC\n");
    expect(file).not.toContain("moat8_started_at");
    expect(file).toContain('moat8_ended_at: "2026-08-23T14:30:00Z"');
  });

  it("says nothing about when a meeting without an end was recorded", () => {
    const file = rendered(aFathomMeetingListedAs({ recording_end_time: null }));

    expect(file).not.toContain("Recorded:**");
    expect(file).not.toContain("moat8_started_at");
    expect(file).not.toContain("moat8_ended_at");
  });

  it.each<[string, FathomMeeting["recorded_by"], string | undefined]>([
    ["a name alone", { name: "Anna Petrova", email: null }, "- **Recorded by:** Anna Petrova\n"],
    ["an email alone", { name: "", email: "anna@acme.com" }, "- **Recorded by:** anna@acme.com\n"],
    ["neither", { name: null, email: " " }, undefined],
    ["nobody at all", null, undefined],
  ])("prints the recorder from %s", (_label, recordedBy, line) => {
    const file = rendered(aFathomMeetingListedAs({ recorded_by: recordedBy }));

    if (line === undefined) expect(file).not.toContain("Recorded by");
    else expect(file).toContain(line);
  });

  it.each<[string, Partial<FathomMeeting>]>([
    ["absent", { meeting_title: null }],
    ["empty", { meeting_title: "" }],
    ["the title itself", { meeting_title: "Weekly sync" }],
  ])("prints no calendar event when it is %s", (_label, change) => {
    expect(rendered(aFathomMeetingListedAs(change))).not.toContain("Calendar event");
  });

  it("prints no Fathom line without a url", () => {
    expect(rendered(aFathomMeetingListedAs({ url: null }))).not.toContain("**Fathom:**");
  });
});

// ── Invitees ─────────────────────────────────────────────────────────────────────────────────────

describe("the invitees [spec §6.3]", () => {
  it("prints each as Name <email>, or whichever half exists, and skips one with neither", () => {
    const file = rendered(
      aFathomMeetingListedAs({
        calendar_invitees: [
          { name: "Anna Petrova", email: "anna@acme.com" },
          { name: "Bob", email: null },
          { name: null, email: "carol@client.com" },
          { name: " ", email: "" },
        ],
      }),
    );

    expect(section(file, "Invitees")).toBe("- Anna Petrova <anna@acme.com>\n- Bob\n- carol@client.com");
  });

  it.each<[string, FathomMeeting["calendar_invitees"]]>([
    ["empty", []],
    ["absent", null],
    ["all nameless", [{ name: null, email: null }]],
  ])("omits the section when the list is %s", (_label, invitees) => {
    expect(rendered(aFathomMeetingListedAs({ calendar_invitees: invitees }))).not.toContain("## Invitees");
  });
});

// ── Summary ──────────────────────────────────────────────────────────────────────────────────────

describe("the summary [spec §6.3]", () => {
  const summaryOf = (markdown: string): string | undefined =>
    section(rendered(aFathomMeeting({ summary: { state: "present", content: markdown } })), "Summary");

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
  ])("⚠ %s", (_what, markdown, expected) => {
    expect(summaryOf(markdown)).toBe(expected);
  });

  it("inserts a summary with no headings as given, share links included", () => {
    expect(summaryOf("- [Point](https://fathom.video/share/x?tab=summary&timestamp=0.0)")).toBe(
      "- [Point](https://fathom.video/share/x?tab=summary&timestamp=0.0)",
    );
  });

  it("trims the blank lines around it, so the file's sections stay one blank line apart", () => {
    expect(rendered(aFathomMeeting({ summary: { state: "present", content: "\n\n## A\n\ntext\n\n\n" } }))).toContain(
      "## Summary\n\n### A\n\ntext\n\n## Action items",
    );
  });
});

// ── Action items ─────────────────────────────────────────────────────────────────────────────────

describe("the action items [spec §6.3]", () => {
  const itemsOf = (items: FathomMeeting["action_items"]): string | undefined =>
    section(rendered(aFathomMeetingListedAs({ action_items: items })), "Action items");

  it("renders [] as _None._", () => {
    expect(itemsOf([])).toBe("_None._");
  });

  it("renders no section when action_items is absent", () => {
    expect(rendered(aFathomMeetingListedAs({ action_items: null }))).not.toContain("Action items");
  });

  it("names the assignee by name, else by email, else not at all", () => {
    const link = { recording_timestamp: "00:00:01", recording_playback_url: "https://f/1" };
    expect(
      itemsOf([
        { description: "a", completed: false, assignee: { name: "Anna", email: "anna@acme.com" }, ...link },
        { description: "b", completed: false, assignee: { name: null, email: "bob@client.com" }, ...link },
        { description: "c", completed: false, assignee: null, ...link },
      ]),
    ).toBe(
      "- [ ] a — Anna — [00:00:01](https://f/1)\n- [ ] b — bob@client.com — [00:00:01](https://f/1)\n- [ ] c — [00:00:01](https://f/1)",
    );
  });

  it("writes _No description_ for an empty description, and checks a completed item", () => {
    expect(
      itemsOf([{ description: "", completed: true, recording_timestamp: "00:00:01", recording_playback_url: "https://f/1" }]),
    ).toBe("- [x] _No description_ — [00:00:01](https://f/1)");
  });

  it("prints a timestamp without a link as plain text, and drops the link part when both are missing", () => {
    expect(
      itemsOf([
        { description: "a", completed: false, recording_timestamp: "00:00:01", recording_playback_url: null },
        { description: "b", completed: false, recording_timestamp: null, recording_playback_url: null },
      ]),
    ).toBe("- [ ] a — 00:00:01\n- [ ] b");
  });
});

// ── Transcript ───────────────────────────────────────────────────────────────────────────────────

describe("the transcript [spec §6.3]", () => {
  const transcriptOf = (segments: readonly FathomTranscriptSegment[]): string | undefined =>
    section(rendered(aFathomMeeting({ transcript: { state: "present", content: segments } })), "Transcript");

  it("names an unnamed speaker Speaker", () => {
    expect(transcriptOf([segment("", "a"), segment(null, "b"), segment(undefined, "c")])).toBe(
      "[00:00:01] **Speaker:** a\n\n[00:00:01] **Speaker:** b\n\n[00:00:01] **Speaker:** c",
    );
  });

  it("writes _No text_ for an empty segment", () => {
    expect(transcriptOf([segment("Anna", ""), segment("Anna", null)])).toBe(
      "[00:00:01] **Anna:** _No text_\n\n[00:00:01] **Anna:** _No text_",
    );
  });

  it("⚠ prints timestamps exactly as given, never parsed", () => {
    expect(transcriptOf([segment("Anna", "a", "1:02:03"), segment("Anna", "b", "00:61:99")])).toBe(
      "[1:02:03] **Anna:** a\n\n[00:61:99] **Anna:** b",
    );
  });

  it("does not merge one speaker's consecutive segments", () => {
    expect(transcriptOf([segment("Anna", "one", "00:00:01"), segment("Anna", "two", "00:00:02")])).toBe(
      "[00:00:01] **Anna:** one\n\n[00:00:02] **Anna:** two",
    );
  });

  it("keeps a segment on one line when its text carries a line break", () => {
    expect(transcriptOf([segment("Anna", "one\ntwo")])).toBe("[00:00:01] **Anna:** one two");
  });

  it("prints no email for a speaker", () => {
    expect(
      transcriptOf([{ speaker: { display_name: "Anna", matched_calendar_invitee_email: "anna@acme.com" }, text: "hi", timestamp: "00:00:01" }]),
    ).toBe("[00:00:01] **Anna:** hi");
  });
});

// ── A missing part ───────────────────────────────────────────────────────────────────────────────

describe("a missing part [spec §6.4]", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("⚠ reads 'has not finished' in b4 and 'did not provide' in the monthly band, with no clock read", () => {
    // The system clock is moved a century on: were the renderer reading it, every part would read as
    // long overdue. Only the band on the input decides.
    vi.useFakeTimers({ now: new Date("2126-01-01T00:00:00Z") });
    const pending = rendered(aFathomMeeting({ band: "b4", transcript: { state: "notReady" }, summary: { state: "notReady" } }));
    vi.setSystemTime(new Date("2026-08-23T14:30:13Z"));
    const overdue = rendered(aFathomMeeting({ band: "m", transcript: { state: "notReady" }, summary: { state: "notReady" } }));

    expect(section(pending, "Transcript")).toBe("_Fathom has not finished the transcript yet._");
    expect(section(pending, "Summary")).toBe("_Fathom has not finished the summary yet._");
    expect(section(overdue, "Transcript")).toBe("_Fathom did not provide a transcript._");
    expect(section(overdue, "Summary")).toBe("_Fathom did not provide a summary._");
  });

  it.each(["b0", "b1", "b2", "b3"] as const)("reads 'has not finished' in %s", (band) => {
    expect(section(rendered(aFathomMeeting({ band, summary: { state: "notReady" } })), "Summary")).toBe(
      "_Fathom has not finished the summary yet._",
    );
  });

  it.each<["transcript" | "summary", string, string, string]>([
    ["transcript", "Transcript", "_Fathom does not share the transcript with you._", "Summary"],
    ["summary", "Summary", "_Fathom does not share the summary with you._", "Transcript"],
  ])("marks a refused %s, whatever the band, and leaves the other part alone", (part, heading, sentence, otherHeading) => {
    for (const band of ["b0", "m"] as const) {
      const file = rendered(aFathomMeeting({ band, [part]: { state: "refused" } }));
      expect(section(file, heading)).toBe(sentence);
      expect(section(file, otherHeading)).toContain(part === "transcript" ? "### Цель встречи" : "**Anna Petrova:**");
    }
  });

  it("keeps every other section when a part is missing, and no front-matter flag", () => {
    const file = rendered(aFathomMeeting({ transcript: { state: "notReady" }, summary: { state: "refused" } }));

    expect(frontMatterOf(file)).toEqual(frontMatterOf(GOLDEN_FILE));
    expect(file).toContain("## Invitees");
    expect(file).toContain("## Action items");
  });

  it("reads a present part with nothing in it as not ready", () => {
    const file = rendered(
      aFathomMeeting({ band: "b1", transcript: { state: "present", content: [] }, summary: { state: "present", content: " \n" } }),
    );

    expect(section(file, "Transcript")).toBe("_Fathom has not finished the transcript yet._");
    expect(section(file, "Summary")).toBe("_Fathom has not finished the summary yet._");
  });
});
