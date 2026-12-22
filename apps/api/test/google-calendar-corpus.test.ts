import { describe, expect, it } from "vitest";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { calendarConfigSchema } from "../src/modules/ingestion/sources/google-calendar/config.js";
import {
  CALENDAR_FREE_BUSY_ACCESS_ROLE,
  type CalendarCorpusEntry,
  calendarsToRead,
  offersEventDetails,
} from "../src/modules/ingestion/sources/google-calendar/corpus.js";
import { aTestPlugin, testConfigSchema } from "./support/source-plugin.js";

/**
 * **The Calendar corpus law — twenty lines that decide whether a person keeps their files**.
 *
 * ⚠⚠ **This file is a guard for code a later wave writes, and that is why it lands before the
 * Extractor**:
 *
 * > *The no-intersection test must land with or before `extractor.ts`.
 *
 * The mechanism, stated once so the assertions below read as consequences rather than as taste. A
 * selected calendar that is un-shared or deleted at Google answers **`404` on `events.list`**, which
 * `errors.ts` row 17 classifies `fatal`: the read ends, `#coverage` never reaches `full-connection`,
 * no deletion permit is earned, and reconciliation removes nothing. **De-listing a calendar is a
 * different operation at Google from losing access to it**, and whether `events.list` still succeeds
 * on a de-listed-but-accessible calendar is undocumented. So an Extractor that reads the
 * **intersection** of `selection` with `calendarList.list` — which is what anyone writes who has not
 * read this — turns an absent entry into *no call, no error, and an empty corpus for that calendar*:
 * the silent-empty failure mode arriving through a door the classifier cannot see. Row 17 never
 * fires, `google-calendar-classifier.test.ts` stays green, the classifier looks correct in review,
 * and a person's calendar quietly leaves every Device the next time a complete read earns its permit.
 *
 * The second rule is the one that looks like the same rule and is its opposite: **a
 * present entry saying `freeBusyReader` always suppresses the call.** That is not an inference from
 * silence — it is Google stating, in a documented closed enum, that the role *"does not allow access
 * to event details"*. The two rules disagree about exactly one case, an explicitly selected id whose
 * present entry says `freeBusyReader`, and the distinction is the whole of §2.C1's resolution.
 */

const entry = (id: string, accessRole?: string): CalendarCorpusEntry => ({ id, ...(accessRole === undefined ? {} : { accessRole }) });

/** The shape of a real list: the primary, a colleague's share, a generated holiday calendar. */
const PRIMARY = entry("alice@example.com", "owner");
const TEAM = entry("c_9f8e7d6c@group.calendar.google.com", "reader");
const HOLIDAYS = entry("en.uk#holiday@group.v.calendar.google.com", "reader");
const FREE_BUSY = entry("bob@example.com", CALENDAR_FREE_BUSY_ACCESS_ROLE);

describe("calendarsToRead — the corpus law [28 §1.5]", () => {
  it("⚠⚠ calls a selected calendar that `calendarList` does not contain — absence never suppresses a call", () => {
    // **The test this whole wave exists to land before the Extractor.** Read the module header for
    // the mechanism; the assertion is one line and the consequence of getting it wrong is a person's
    // calendar leaving every Device with nothing in the system saying so.
    //
    // The two operations Google distinguishes and we must not conflate:
    //   - the person removed the calendar from their **list** → `events.list` may still answer `200`,
    //     and that calendar is what they selected, so we read it [23 item 4];
    //   - the calendar was deleted or un-shared → `events.list` answers **`404`** → row 17 → `fatal`
    //     → the read fails, nothing is deleted, and the failure names the calendar.
    //
    // An intersection collapses both into *no call at all*, which is the one answer that is wrong for
    // both.
    const readable = calendarsToRead([PRIMARY, TEAM], ["alice@example.com", "delisted@example.com"]);

    expect(readable).toContain("delisted@example.com");
    expect(readable).toEqual(["alice@example.com", "delisted@example.com"]);
  });

  it("⚠⚠ does not call a **present** entry at `freeBusyReader`, even when it is explicitly selected", () => {
    // The case the two rules disagree about, reachable in one gesture: a colleague downgrades a share
    // on a calendar the person had already picked. Reading it risks the hazard ruling 2's amendment
    // was made to prevent — one colleague's free/busy share failing every pulse of this Connection
    // for ever — and Google has *stated*, in a closed enum, that there is nothing to read.
    //
    // ⚠ The accepted cost, taken.C1 and stated so it can be overturned by reading:
    // that calendar's files leave every Device at the next pulse, silently, with no skip entry. It is
    // byte-for-byte what an un-share already costs under `selection: []`.
    expect(calendarsToRead([PRIMARY, FREE_BUSY], ["alice@example.com", "bob@example.com"])).toEqual(["alice@example.com"]);
    expect(calendarsToRead([FREE_BUSY], ["bob@example.com"])).toEqual([]);
  });

  it("⚠ the two rules are not one rule — the same id is called when absent and dropped when present", () => {
    // The distinction, asserted as a pair so a later reader cannot "simplify" either half without a
    // red test: *absence never suppresses a call; a present entry saying `freeBusyReader` always
    // does.* One is an inference from silence, the other is a positive observation.
    //
    // Applying the exclusion only when `selection` is empty*. Pinned here by the fact that the two assertions differ only in whether
    // the entry is in the listing.
    expect(calendarsToRead([], ["bob@example.com"])).toEqual(["bob@example.com"]);
    expect(calendarsToRead([FREE_BUSY], ["bob@example.com"])).toEqual([]);
  });

  it("an empty selection is the whole `calendarList`, minus the `freeBusyReader` entries", () => {
    // *Empty means the whole corpus* is a convention no schema can decide, so it is decided here and
    // stated in `config.ts`'s own comment. The generated calendars are **in** by default [ruling 2,
    // 23 item 2]: no `CalendarListEntry` field marks one as machine-generated, `accessRole` gives a
    // holiday calendar and a colleague's the same value, and the `@group.v.calendar.google.com`
    // suffix is documented nowhere as a contract — so a rule about it would be the heuristic this map
    // has repudiated twice. One config write removes them.
    expect(calendarsToRead([PRIMARY, TEAM, HOLIDAYS, FREE_BUSY], [])).toEqual([PRIMARY.id, TEAM.id, HOLIDAYS.id]);
  });

  it("⚠ an entry with no `accessRole` at all is readable, because absence of a field is not a statement about access", () => {
    // The field is documented as always present, so its absence is an unfamiliar response rather than
    // a refusal. Refusing on it would hide a person's calendar from them with no way to ask for it —
    // and the call itself is what turns an unfamiliar response into a real answer from `errors.ts`.
    expect(calendarsToRead([entry("mystery@example.com")], [])).toEqual(["mystery@example.com"]);
    expect(offersEventDetails(entry("mystery@example.com"))).toBe(true);
    expect(offersEventDetails(FREE_BUSY)).toBe(false);
    for (const role of ["owner", "writer", "reader"]) expect(offersEventDetails(entry("x", role)), role).toBe(true);
  });

  it("reads one calendar once, however many times a config names it", () => {
    // Two identical Entities in one walk collide on `manifest_files_vault_id_path_key`. Drive's own sentence for its dedupe: *prevention is cheaper than detection*.
    expect(calendarsToRead([PRIMARY], ["alice@example.com", "alice@example.com"])).toEqual(["alice@example.com"]);
    expect(calendarsToRead([PRIMARY, PRIMARY], [])).toEqual(["alice@example.com"]);
  });

  it("keeps the person's own order, so a read's request sequence is reproducible", () => {
    // Not a purity input — no rendered file depends on which calendar was read first — but a stable
    // one, so a failing read's logs name the calendars in the order they were tried.
    expect(calendarsToRead([PRIMARY, TEAM, HOLIDAYS], [HOLIDAYS.id, PRIMARY.id])).toEqual([HOLIDAYS.id, PRIMARY.id]);
    expect(calendarsToRead([HOLIDAYS, PRIMARY, TEAM], [])).toEqual([HOLIDAYS.id, PRIMARY.id, TEAM.id]);
  });

  it("⚠ an id holding `#` and `@` survives the law unchanged, because it is a config value and not a URL", () => {
    // `en.uk#holiday@group.v.calendar.google.com` is a real Google calendar id. It passes the browse
    // route's `FORBIDDEN_IN_A_PROVIDER_ID` filter, it survives `sanitiseSegment` byte-for-byte, and
    // it is dangerous in exactly one place — a request URL, where an unencoded `#` truncates the path
    // silently. That obligation is `calendar-api.ts`'s `encodeURIComponent`, not this function's, and
    // this assertion is here so nobody "fixes" it by mangling the id where it is stored.
    expect(calendarsToRead([HOLIDAYS], [HOLIDAYS.id])).toEqual([HOLIDAYS.id]);
  });
});

describe("the config schema, and the boot teeth it has to clear", () => {
  it("makes a `PUT` of `{}` a well-formed *everything*", () => {
    // `.default([])` is what lets *empty means the whole corpus* be expressible at all: a config write
    // that omits the field is a person asking for every calendar, not a malformed body.
    expect(calendarConfigSchema.parse({})).toEqual({ selection: [] });
    expect(calendarConfigSchema.parse({ selection: ["alice@example.com"] })).toEqual({ selection: ["alice@example.com"] });
  });

  it("⚠ refuses anything that is not a list of ids, which is the failure that would otherwise be silent", () => {
    // A `selection` that is not a `string[]` reads as *"no selection"* to `selectionIdsOf`, so
    // `selectionWidened` answers `false` for every config write, the cursor survives a widening it
    // should have discarded, and the newly visible part of the corpus is never enumerated.
    expect(calendarConfigSchema.safeParse({ selection: "alice@example.com" }).success).toBe(false);
    expect(calendarConfigSchema.safeParse({ selection: [42] }).success).toBe(false);
  });

  it("registers with a browse tree, which is the tooth that the field is named `selection` at all", () => {
    // `#assertSelectionHasSomewhereToLive` refuses a Source that offers a picker and has nowhere to
    // write what was picked, and the sibling tooth refuses a `selection` that is not a
    // `z.array(z.string())`.
    //
    // ⚠ The one cast in this file, and it is a *type* cast rather than a value one: `aTestPlugin` is
    // generic over its own config schema — whose `folder` field Calendar's has no reason to carry —
    // while the tooth under test reads the schema at **runtime**, off the `ZodObject`'s shape. So the
    // object registered here is Calendar's real schema and the cast only silences a generic the probe
    // does not use. The whole declaration, unfaked, is wave 6's `google-calendar-plugin.test.ts`.
    const selection = { browse: async () => ({ nodes: [], nextPageToken: undefined }) };
    const configSchema = calendarConfigSchema as unknown as typeof testConfigSchema;
    expect(() => new SourceRegistry().register(aTestPlugin({ selection, configSchema }))).not.toThrow();
  });
});
