import { afterEach, describe, expect, it, vi } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import type { Entity } from "../src/modules/ingestion/entity.js";
import { providerObjectId } from "../src/modules/ingestion/provider-object-id.js";
import type { FirefliesSentence, FirefliesSummary } from "../src/modules/ingestion/sources/fireflies/fireflies-api.js";
import { firefliesSource } from "../src/modules/ingestion/sources/fireflies/fireflies.js";
import { normalizeFirefliesEntity } from "../src/modules/ingestion/sources/fireflies/normalizer.js";
import type { FirefliesMeetingProjection } from "../src/modules/ingestion/sources/fireflies/projection.js";
import { FIREFLIES_MEETING_KIND, type FirefliesMeetingRaw } from "../src/modules/ingestion/sources/fireflies/raw.js";
import { expectGoldenFile } from "./support/golden.js";

/**
 * **What a Fireflies meeting's `.md` holds** — seam 2, pure functions and no HTTP. As a golden file through the
 * real Exporter (`test/golden/fireflies/weekly-sync.md` and `.path`). everything after it is a case the
 * sample could not show.
 */

const exporter = new Exporter();

const GOLDEN_ID = "ASxwZxCstx";

const goldenListing = (): FirefliesMeetingProjection => ({
  title: "Weekly sync",
  date: Date.parse("2026-09-23T13:30:00Z"),
  dateString: "2026-09-23T13:30:00.000Z",
  duration: 60,
  organizer_email: "organizer@example.com",
  participants: ["organizer@example.com", "guest@example.com", "silent@example.com"],
  meeting_attendees: [
    { displayName: "Organizer Person", email: "organizer@example.com" },
    { displayName: "Guest Person", email: "guest@example.com" },
  ],
  transcript_url: "https://app.fireflies.ai/view/ASxwZxCstx",
  meeting_link: "https://meet.example.com/abc-defg-hij",
  summary_status: "processed",
  is_live: false,
});

const goldenSummary = (): FirefliesSummary => ({
  overview: "The team reviewed the release plan and agreed to ship on Friday.",
  short_summary: "Release on Friday.",
  gist: "Ship Friday.",
  keywords: ["release", "plan", "Friday"],
  outline: "**Release plan** (00:01:10) — scope confirmed\n**Risks** (00:20:45) — one open dependency",
  topics_discussed: ["Release plan", "Risks"],
  extended_sections: [{ title: "Next steps", content: "Ship on Friday; review the dependency on Monday." }],
  action_items:
    "**Organizer Person** Ship the release on Friday (00:25:10)\n**Guest Person** Review the open dependency on Monday (00:31:02)",
});

const goldenSentences = (): readonly FirefliesSentence[] => [
  { index: 0, speaker_name: "Organizer Person", text: "Let's start with the release plan.", raw_text: "lets start", start_time: "0.0", end_time: "3.1" },
  { index: 1, speaker_name: "Guest Person", text: "Scope is confirmed on our side.", raw_text: "scope", start_time: "12.4", end_time: "15.0" },
];

function aMeeting(change: Partial<FirefliesMeetingRaw> = {}): FirefliesMeetingRaw {
  return {
    id: GOLDEN_ID,
    account: "u_0000000001",
    connectionName: "Fireflies",
    listing: goldenListing(),
    transcript: { state: "present", content: goldenSentences() },
    summary: { state: "present", content: goldenSummary() },
    band: "b1",
    ...change,
  };
}

const listedAs = (change: Partial<FirefliesMeetingProjection>): FirefliesMeetingRaw =>
  aMeeting({ listing: { ...goldenListing(), ...change } });

const summarisedAs = (change: Partial<FirefliesSummary>): FirefliesMeetingRaw =>
  aMeeting({ summary: { state: "present", content: { ...goldenSummary(), ...change } } });

const saying = (...sentences: FirefliesSentence[]): FirefliesMeetingRaw =>
  aMeeting({ transcript: { state: "present", content: sentences } });

const entityOf = (meeting: FirefliesMeetingRaw): Entity<FirefliesMeetingRaw> => ({
  stableId: providerObjectId(meeting.id),
  sourceType: "fireflies",
  title: meeting.listing.title ?? "",
  kind: FIREFLIES_MEETING_KIND,
  contentAt: new Date(meeting.listing.date),
  breadcrumbs: [],
  sourceUrl: meeting.listing.transcript_url ?? undefined,
  body: undefined,
  raw: meeting,
});

function rendered(meeting: FirefliesMeetingRaw): string {
  const files = exporter.export(entityOf(meeting), normalizeFirefliesEntity);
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

// ── The golden fixture ───────────────────────────────────────────────────────────────────────────

describe("the golden fixture [spec §6.3]", () => {
  it("⚠⚠ renders spec §6.3's sample byte for byte, at the path §6.1 decides", () => {
    expectGoldenFile("weekly-sync", firefliesSource, entityOf(aMeeting()));
  });

  it("is one file, of the meeting kind, under the bare transcript id", () => {
    const files = exporter.export(entityOf(aMeeting()), normalizeFirefliesEntity);

    expect(files).toHaveLength(1);
    expect(files[0]?.object.kind).toBe(FIREFLIES_MEETING_KIND);
    expect(files[0]?.object.sourceObjectId).toBe(GOLDEN_ID);
  });

  it("⚠ reads no field outside the projection and the parts: nothing raw in the file [spec §6.5]", () => {
    const file = rendered(aMeeting());

    expect(file).not.toContain("{");
    expect(file).not.toContain("lets start");
    expect(file).not.toContain("is_live");
    expect(file).not.toContain("Release on Friday.");
  });
});

// ── The header ───────────────────────────────────────────────────────────────────────────────────

describe("the front matter and the details [spec §6.3]", () => {
  it("drops a key whose value is empty or null", () => {
    const front = frontMatterOf(rendered(listedAs({ transcript_url: "", summary_status: null })));

    expect(front.some((line) => line.startsWith("moat8_source_url"))).toBe(false);
    expect(front.some((line) => line.startsWith("moat8_summary_status"))).toBe(false);
  });

  it("JSON-quotes every value, so a quote or a backslash in a title stays YAML", () => {
    expect(rendered(listedAs({ title: 'The "big" one \\ Q3' }))).toContain('moat8_title: "The \\"big\\" one \\\\ Q3"');
  });

  it("writes Untitled meeting for a blank title, in the front matter and the heading", () => {
    const file = rendered(listedAs({ title: " " }));

    expect(file).toContain('moat8_title: "Untitled meeting"');
    expect(file).toContain("\n# Untitled meeting\n");
  });

  it("keeps the heading on one line when a title carries a line break", () => {
    expect(rendered(listedAs({ title: "Weekly\nsync" }))).toContain("\n# Weekly sync\n");
  });

  it.each([null, 0])("⚠ without a duration (%s), writes the start alone and no end", (duration) => {
    const file = rendered(listedAs({ duration }));

    expect(file).toContain("- **Recorded:** 2026-09-23 13:30 UTC\n");
    expect(file).toContain('moat8_started_at: "2026-09-23T13:30:00Z"');
    expect(file).not.toContain("moat8_ended_at");
  });

  it("gives the end its own date when the call crosses midnight UTC, and rounds to whole minutes", () => {
    const file = rendered(listedAs({ date: Date.parse("2026-09-23T23:40:00Z"), duration: 45.4 }));

    expect(file).toContain("- **Recorded:** 2026-09-23 23:40–2026-09-24 00:25 UTC, 45 min\n");
    expect(file).toContain('moat8_ended_at: "2026-09-24T00:25:24Z"');
  });

  it("never writes a duration below one minute", () => {
    expect(rendered(listedAs({ duration: 0.1 }))).toContain("- **Recorded:** 2026-09-23 13:30–13:30 UTC, 1 min\n");
  });

  it("⚠ prints no Meeting line when meeting_link is null, and keeps the others in order", () => {
    const file = rendered(listedAs({ meeting_link: null }));

    expect(file).not.toContain("**Meeting:**");
    expect(file).toContain(
      "- **Recorded:** 2026-09-23 13:30–14:30 UTC, 60 min\n- **Organizer:** organizer@example.com\n- **Fireflies:** https://app.fireflies.ai/view/ASxwZxCstx\n",
    );
  });

  it("prints only the Recorded line when nothing else is known", () => {
    const file = rendered(listedAs({ organizer_email: null, meeting_link: "", transcript_url: null }));

    expect(file).toContain("# Weekly sync\n\n- **Recorded:** 2026-09-23 13:30–14:30 UTC, 60 min\n\n## Participants");
  });
});

// ── Participants ─────────────────────────────────────────────────────────────────────────────────

describe("the participants [spec §6.3]", () => {
  it("⚠ lists attendees as Name <email>, then bare emails no attendee named, each once", () => {
    const file = rendered(
      listedAs({
        meeting_attendees: [
          { displayName: "Anna", email: "Anna@Acme.com" },
          { displayName: "Bob", email: null },
          { displayName: null, email: "carol@client.com" },
          { displayName: " ", email: "" },
        ],
        participants: ["anna@acme.com", "carol@client.com", "dave@client.com", "dave@client.com", ""],
      }),
    );

    expect(section(file, "Participants")).toBe("- Anna <Anna@Acme.com>\n- Bob\n- carol@client.com\n- dave@client.com");
  });

  it("prints an attendee whose name is only its email once, and does not repeat it as a bare email", () => {
    const file = rendered(
      listedAs({
        meeting_attendees: [
          { displayName: "guest@example.com", email: "Guest@Example.com" },
          { displayName: "silent@example.com", email: null },
        ],
        participants: ["guest@example.com", "silent@example.com"],
      }),
    );

    expect(section(file, "Participants")).toBe("- Guest@Example.com\n- silent@example.com");
  });

  it.each<[string, Partial<FirefliesMeetingProjection>]>([
    ["both lists are empty", { meeting_attendees: [], participants: [] }],
    ["both lists are absent", { meeting_attendees: null, participants: null }],
  ])("omits the section when %s", (_label, change) => {
    expect(rendered(listedAs(change))).not.toContain("## Participants");
  });
});

// ── Summary ──────────────────────────────────────────────────────────────────────────────────────

describe("the summary [spec §6.3]", () => {
  const summaryOf = (change: Partial<FirefliesSummary>): string | undefined => section(rendered(summarisedAs(change)), "Summary");

  it("⚠ leads with overview, else short_summary, else gist", () => {
    const bare = { keywords: null, outline: null, topics_discussed: null, extended_sections: null };

    expect(summaryOf({ ...bare })).toBe("The team reviewed the release plan and agreed to ship on Friday.");
    expect(summaryOf({ ...bare, overview: " " })).toBe("Release on Friday.");
    expect(summaryOf({ ...bare, overview: null, short_summary: "" })).toBe("Ship Friday.");
  });

  it("⚠ keeps the order lead, Keywords, Outline, Topics, then each extended section", () => {
    const body = summaryOf({
      extended_sections: [
        { title: "First", content: "one" },
        { title: "Empty", content: " " },
        null,
        { title: "Second", content: "two" },
      ],
    });

    const headings = (body ?? "").split("\n").filter((line) => line.startsWith("#"));
    expect(headings).toEqual(["### Keywords", "### Outline", "### Topics", "### First", "### Second"]);
  });

  it("writes keywords given as a string as they are", () => {
    expect(summaryOf({ keywords: "release; plan" })).toContain("### Keywords\n\nrelease; plan\n\n### Outline");
  });

  it("drops a section with nothing in it", () => {
    const body = summaryOf({ keywords: [], outline: "", topics_discussed: [null, " "], extended_sections: [] });

    expect(body).toBe("The team reviewed the release plan and agreed to ship on Friday.");
  });

  it("⚠ shifts the lead's headings to ### and a field's under its own ###", () => {
    const body = summaryOf({
      overview: "## Main\n\ntext\n\n### Detail",
      keywords: null,
      topics_discussed: null,
      outline: "# Part\n\n```\n# comment\n```",
      extended_sections: [{ title: "Notes", content: "## A\n\n###### F\n\n#hashtag" }],
    });

    expect(body).toBe(
      "### Main\n\ntext\n\n#### Detail\n\n### Outline\n\n#### Part\n\n```\n# comment\n```\n\n### Notes\n\n#### A\n\n###### F\n\n#hashtag",
    );
  });

  it("titles an extended section without a title Section", () => {
    expect(summaryOf({ extended_sections: [{ title: null, content: "x" }] })).toContain("### Section\n\nx");
  });
});

// ── Action items ─────────────────────────────────────────────────────────────────────────────────

describe("the action items [spec §6.3, §6.4]", () => {
  const itemsOf = (items: FirefliesSummary["action_items"]): string | undefined =>
    section(rendered(summarisedAs({ action_items: items })), "Action items");

  it("⚠ opens a box for each non-empty line of the string, as given", () => {
    expect(itemsOf("\nFirst thing\n  \nSecond thing\r\n")).toBe("- [ ] First thing\n- [ ] Second thing");
  });

  it("opens a box for each element of a list", () => {
    expect(itemsOf(["One", null, "", "Two\nlines"])).toBe("- [ ] One\n- [ ] Two lines");
  });

  it.each<[string, FirefliesSummary["action_items"]]>([
    ["an empty string", ""],
    ["an empty list", []],
    ["absent", null],
  ])("writes _None._ for %s when the summary is present", (_label, items) => {
    expect(itemsOf(items)).toBe("_None._");
  });

  it("writes no Action items section when the summary is missing", () => {
    expect(rendered(aMeeting({ summary: { state: "notReady" } }))).not.toContain("## Action items");
  });

  it("lands action items alone without an empty Summary section", () => {
    const file = rendered(
      aMeeting({ summary: { state: "present", content: { action_items: "Do it" } } }),
    );

    expect(file).not.toContain("## Summary");
    expect(section(file, "Action items")).toBe("- [ ] Do it");
  });
});

// ── Transcript ───────────────────────────────────────────────────────────────────────────────────

describe("the transcript [spec §6.3]", () => {
  const transcriptOf = (...sentences: FirefliesSentence[]): string | undefined => section(rendered(saying(...sentences)), "Transcript");

  it("⚠ names an unnamed speaker Speaker and writes _No text_ for an empty sentence", () => {
    expect(
      transcriptOf(
        { speaker_name: "", text: "a", start_time: "1" },
        { speaker_name: null, text: null, raw_text: " ", start_time: "2" },
      ),
    ).toBe("[1] **Speaker:** a\n\n[2] **Speaker:** _No text_");
  });

  it("prefers text over raw_text, and falls back to raw_text", () => {
    expect(
      transcriptOf(
        { speaker_name: "A", text: "Clean.", raw_text: "clean", start_time: "1" },
        { speaker_name: "A", text: "", raw_text: "only raw", start_time: "2" },
      ),
    ).toBe("[1] **A:** Clean.\n\n[2] **A:** only raw");
  });

  it("⚠ prints start_time exactly as given, never parsed, in the order given", () => {
    expect(
      transcriptOf(
        { speaker_name: "A", text: "b", start_time: 90.25 },
        { speaker_name: "A", text: "a", start_time: "00:00:01" },
        { speaker_name: "A", text: "c", start_time: null },
      ),
    ).toBe("[90.25] **A:** b\n\n[00:00:01] **A:** a\n\n[] **A:** c");
  });

  it("keeps a sentence on one line when its text carries a line break", () => {
    expect(transcriptOf({ speaker_name: "A", text: "one\ntwo", start_time: "1" })).toBe("[1] **A:** one two");
  });
});

// ── A missing part ───────────────────────────────────────────────────────────────────────────────

describe("a missing part [spec §6.4]", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("⚠ reads 'has not finished' before m and 'did not provide' from m, by the band on its input whatever the system clock says", () => {
    vi.useFakeTimers({ now: new Date("2126-01-01T00:00:00Z") });
    const pending = rendered(aMeeting({ band: "b0", transcript: { state: "notReady" }, summary: { state: "notReady" } }));
    const overdue = rendered(aMeeting({ band: "m", transcript: { state: "notReady" }, summary: { state: "notReady" } }));

    expect(section(pending, "Transcript")).toBe("_Fireflies has not finished the transcript yet._");
    expect(section(pending, "Summary")).toBe("_Fireflies has not finished the summary yet._");
    expect(section(overdue, "Transcript")).toBe("_Fireflies did not provide a transcript._");
    expect(section(overdue, "Summary")).toBe("_Fireflies did not provide a summary._");
  });

  it("reads 'has not finished' in b1", () => {
    expect(section(rendered(aMeeting({ band: "b1", summary: { state: "notReady" } })), "Summary")).toBe(
      "_Fireflies has not finished the summary yet._",
    );
  });

  it("⚠ reads 'did not provide' for notProvided, whatever the band", () => {
    for (const band of ["b0", "m"] as const) {
      const file = rendered(aMeeting({ band, transcript: { state: "notProvided" }, summary: { state: "notProvided" } }));
      expect(section(file, "Summary")).toBe("_Fireflies did not provide a summary._");
      expect(section(file, "Transcript")).toBe("_Fireflies did not provide a transcript._");
    }
  });

  it("⚠ marks both refused parts, whatever the band", () => {
    for (const band of ["b0", "m"] as const) {
      const file = rendered(aMeeting({ band, transcript: { state: "refused" }, summary: { state: "refused" } }));
      expect(section(file, "Summary")).toBe("_Fireflies does not share the summary with you._");
      expect(section(file, "Transcript")).toBe("_Fireflies does not share the transcript with you._");
    }
  });

  it("keeps every other section when a part is missing, and no front-matter flag", () => {
    const file = rendered(aMeeting({ transcript: { state: "notReady" }, summary: { state: "refused" } }));
    const golden = rendered(aMeeting());

    expect(frontMatterOf(file)).toEqual(frontMatterOf(golden));
    expect(file).toContain("## Participants");
  });

  it("reads a present part with nothing in it as not ready", () => {
    const file = rendered(aMeeting({ transcript: { state: "present", content: [] }, summary: { state: "present", content: {} } }));

    expect(section(file, "Transcript")).toBe("_Fireflies has not finished the transcript yet._");
    expect(section(file, "Summary")).toBe("_Fireflies has not finished the summary yet._");
    expect(file).not.toContain("## Action items");
  });
});
