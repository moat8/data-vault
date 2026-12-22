import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sourceCredentialForTest } from "../src/modules/connections/source-credential.testing.js";
import { Exporter } from "../src/modules/export/exporter.js";
import { authorizerFor } from "../src/modules/ingestion/credential-authorizer.js";
import { CredentialRenewalNotBuilt } from "../src/modules/ingestion/credential-renewal.js";
import { InMemoryReadProgress } from "../src/modules/ingestion/read-progress.js";
import { InMemoryRequestBudget, connectionScopedBudgetAccount } from "../src/modules/ingestion/request-budget.js";
import { ExponentialBackoffRetryPolicy } from "../src/modules/ingestion/retry-policy.js";
import type { SourcePlugin } from "../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { SourceRuntime } from "../src/modules/ingestion/source-runtime.js";
import { type StoredRead, readObjectsStoring, readStoring } from "./support/stored-read.js";
import { GOOGLE_CALENDAR_SOURCE_TYPE } from "../src/modules/ingestion/sources/google-calendar/config.js";
import { defineGoogleCalendarSource } from "../src/modules/ingestion/sources/google-calendar/google-calendar.js";
import { CALENDAR_EVENT_SERIES_KIND } from "../src/modules/ingestion/sources/google-calendar/raw.js";
import { CALENDAR_QUOTA_403_MESSAGE, type FakeCalendar, startFakeGoogleCalendar } from "./support/fake-google-calendar.js";

/**
 * **The Calendar Source, driven through the real `SourceRuntime` against a fake account** — the test
 * that proves the *Source* rather than its pieces.
 *
 * `google-calendar-read.test.ts` builds the Extractor by hand and proves the walk, the grouping and
 * the addressed read's shape; this file registers the **plugin** and hands it to the runtime, so every
 * declaration in `google-calendar.ts` has a caller here and a slot that is wrong fails rather than
 * reads well. Everything between the plugin and the socket is the real thing: the runtime's branch on
 * `enumeration.kind`, its coverage decision and therefore the **deletion permit**, its addressed batch
 * at `PROVIDER_CONCURRENCY`, its cursor gate; the budgeted transport with the host allowlist and the
 * quota bucket this plugin declares; the real `Exporter` with its path rules and its refusals. Only
 * the two things that need a database — the Connection lookup and the credential store — are stood in
 * for, exactly as `gmail-source.test.ts` does and for the same reason.
 *
 * ## ⚠⚠ What this Source has that neither shipped Source does: `full-connection` coverage
 *
 * Drive and Gmail both declare a census, and a census read's coverage is **always** `incremental` —
 * its permit is the census's *presence*. Calendar is the first registered Source whose read is a walk
 * that ends on its own terms, so `#coverage` answers `full-connection` and
 * `deleteAbsentFromConnection` is entitled to remove every row the walk did not name. That is the
 * single most dangerous property in this plugin, and the four assertions about it below are the point
 * of this file: **a walk that completes earns the permit, and a walk that throws must not.**
 *
 * ⚠ Read `support/fake-google-calendar.ts`'s header for what a fake account can and cannot prove. The
 * properties this file leans on hardest are its deliberate cruelties: a `calendarList` entry and a
 * calendar's events are **two separate stores**, so an Extractor reading the intersection comes back
 * short here too; and `singleEvents=true` is **refused** rather than expanded.
 */

const VAULT_ID = "018f5b3c-0000-7000-8000-00000000d31e";
const CONNECTION_ID = "018f5b3c-0000-7000-8000-00000000d31f";
const scope = { vaultId: VAULT_ID } as never;

/** The primary calendar's id, which at Google **is** the account address, and the path's second segment. */
const ACCOUNT = "work@example.test";
const TEAM = "team@example.test";
/** ⚠ Google's own holiday calendars carry a `#` **and** an `@`. */
const HOLIDAYS = "en.uk#holiday@group.v.calendar.google.com";
const SHARED_FREE_BUSY = "busy@example.test";

const STANDUP = `google_calendar/${ACCOUNT}/${ACCOUNT}/2026/03/Standup__${ACCOUNT}~standup.md`;
const COFFEE = `google_calendar/${ACCOUNT}/${ACCOUNT}/2026/04/Coffee with Dana__${ACCOUNT}~one-off.md`;
const MAY_DAY = `google_calendar/${ACCOUNT}/${HOLIDAYS}/2026/05/Early May bank holiday__${HOLIDAYS}~may-day.md`;
const RETRO = `google_calendar/${ACCOUNT}/${TEAM}/2026/03/Retro__${TEAM}~retro.md`;

let calendar: FakeCalendar;
let plugin: SourcePlugin;
let runtime: SourceRuntime;
let selection: string[];
/** A clock the budget's own pause advances, so a `throttled` bucket unblocks in one hop. */
let clock: number;

/**
 * The account every test starts from: the person's own calendar with a recurring series and a
 * one-off, a shared calendar, a hidden holiday calendar whose id needs escaping, and a
 * `freeBusyReader` share that must never be read.
 */
function seedCalendars(): void {
  calendar.addCalendar({ id: ACCOUNT, summary: ACCOUNT, primary: true, accessRole: "owner" });
  calendar.addCalendar({ id: TEAM, summary: "Team standups", accessRole: "reader" });
  calendar.addCalendar({ id: HOLIDAYS, summary: "Holidays in the UK", accessRole: "reader", hidden: true });
  calendar.addCalendar({ id: SHARED_FREE_BUSY, summary: "Someone else", accessRole: "freeBusyReader" });

  // A series: a master, one moved occurrence and one cancelled one. At the fake's small page size the
  // three do not fit on one page, which is the whole of 24 item 5 — a group is closed only when the
  // **calendar's** last page has been drained, never when a page ends.
  calendar.schedule(ACCOUNT, {
    id: "standup",
    summary: "Standup",
    start: { dateTime: "2026-03-02T09:00:00+00:00", timeZone: "Europe/London" },
    end: { dateTime: "2026-03-02T09:15:00+00:00", timeZone: "Europe/London" },
    recurrence: ["RRULE:FREQ=WEEKLY;WKST=MO;COUNT=6;BYDAY=MO"],
  });
  calendar.schedule(ACCOUNT, {
    id: "standup_20260309T090000Z",
    summary: "Standup (moved)",
    recurringEventId: "standup",
    originalStartTime: { dateTime: "2026-03-09T09:00:00+00:00", timeZone: "Europe/London" },
    start: { dateTime: "2026-03-09T11:00:00+00:00", timeZone: "Europe/London" },
    end: { dateTime: "2026-03-09T11:15:00+00:00", timeZone: "Europe/London" },
  });
  calendar.schedule(ACCOUNT, {
    id: "one-off",
    summary: "Coffee with Dana",
    start: { dateTime: "2026-04-01T14:00:00+02:00", timeZone: "Europe/Berlin" },
    end: { dateTime: "2026-04-01T15:00:00+02:00", timeZone: "Europe/Berlin" },
  });
  // A shared calendar with something on it. ⚠ It is not decoration: this fake answers `404 notFound`
  // for a calendar with no event store at all — which is exactly what a deleted calendar looks like
  // from here — so a `calendarList` entry alone is not a readable calendar.
  calendar.schedule(TEAM, { id: "retro", summary: "Retro", start: { dateTime: "2026-03-05T15:00:00Z" } });
  calendar.schedule(HOLIDAYS, {
    id: "may-day",
    summary: "Early May bank holiday",
    start: { date: "2026-05-04" },
    end: { date: "2026-05-05" },
  });
  // Never read, and the assertion is over `requests` rather than over the corpus [ruling 2 amended].
  calendar.schedule(SHARED_FREE_BUSY, { id: "not-ours", summary: "Busy", start: { dateTime: "2026-03-02T10:00:00Z" } });
}

beforeEach(async () => {
  calendar = await startFakeGoogleCalendar();
  selection = [];
  clock = 0;

  const registry = new SourceRegistry();
  // The endpoint parameter is what makes this possible at all, and `apiHosts` and the budget key come
  // from the same value — so the plugin under test is allowlisted and budgeted for the fake account
  // with no second edit [`google-calendar.ts`].
  plugin = defineGoogleCalendarSource(calendar.endpoints) as SourcePlugin;
  registry.register(plugin);

  const connections = {
    find: async () => ({
      id: CONNECTION_ID,
      vaultId: VAULT_ID,
      sourceType: GOOGLE_CALENDAR_SOURCE_TYPE,
      displayName: "Google Calendar",
      config: { selection },
      state: "active",
      // ⚠ The account, and the read fails loudly without it: a Calendar path is rooted at
      // `google_calendar/<account>/` and a read may not invent one [`extractor.ts`,
      // `CalendarAccountUnknown`].
      providerAccountId: ACCOUNT,
      credentialOwnerId: null,
      connectedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
    markNeedsReconnect: async () => undefined as never,
  };
  const credentials = {
    open: async () =>
      sourceCredentialForTest({ connectionId: CONNECTION_ID, secret: JSON.stringify({ accessToken: "an-access-token" }) }),
  };
  const renewal = {
    renew: async () => {
      throw new CredentialRenewalNotBuilt("oauth2-refresh");
    },
  };

  runtime = new SourceRuntime(
    registry,
    connections as never,
    credentials as never,
    new Exporter(),
    // The **real** in-memory budget, with the single host-keyed bucket this plugin declares. `sleep`
    // advances the clock rather than the wall, so a `throttled` pause is honoured in one hop.
    new InMemoryRequestBudget({
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    }),
    new ExponentialBackoffRetryPolicy({ maxAttempts: 3, baseDelayMs: 0, random: () => 0 }),
    renewal as never,
    new InMemoryReadProgress(),
  );

  seedCalendars();
});

afterEach(async () => {
  await calendar?.close();
});

const read = (options: { readonly forceFull?: boolean } = {}): Promise<StoredRead> =>
  readStoring(runtime, scope, { connectionId: CONNECTION_ID, ...options });

const pathsOf = (outcome: StoredRead): string[] => outcome.files.map((file) => file.object.path).sort();

const contentOf = (outcome: StoredRead, path: string): string =>
  Buffer.from(outcome.files.find((file) => file.object.path === path)?.content ?? new Uint8Array()).toString("utf8");

/** Every request the fake answered since the marker — how a call count is counted rather than assumed. */
const requestsSince = (marker: number): string[] => calendar.requests.slice(marker);

// ── The first read ───────────────────────────────────────────────────────────────────────────────

describe("a first read of an account nobody has read before", () => {
  it("walks every readable calendar and lands one file per series at the expected path", async () => {
    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    // `google_calendar/<account>/<calendarId>/<yyyy>/<mm>/<summary>__<calendarId>~<masterEventId>.md`.
    // ⚠ For the primary calendar the address appears **twice**, because Google's primary calendar id
    // *is* the account address.
    expect(pathsOf(outcome)).toEqual([COFFEE, MAY_DAY, RETRO, STANDUP].sort());
    expect(outcome.files.every((file) => file.object.kind === CALENDAR_EVENT_SERIES_KIND)).toBe(true);
    expect(outcome.skipped).toEqual([]);
  });

  it("⚠⚠ makes a repeating event **one** file, with its deviations inside it [ruling 3]", async () => {
    const file = contentOf(await read(), STANDUP);

    // The whole reason the blurb says *a repeating event is one file*: the master's rule renders as
    // raw RFC 5545, and the moved occurrence is a section of the same file rather than a file of its
    // own. A per-occurrence corpus would need a time window nobody can derive for an endless series.
    expect(file).toContain(`moat8_kind: ${CALENDAR_EVENT_SERIES_KIND}`);
    expect(file).toContain("# Standup");
    expect(file).toContain("RRULE:FREQ=WEEKLY;WKST=MO;COUNT=6;BYDAY=MO");
    expect(file).toContain("Standup (moved)");
    // And there is no second file carrying the exception's own id anywhere in the read.
    expect(pathsOf(await read()).some((path) => path.includes("standup_20260309"))).toBe(false);
  });

  it("⚠⚠ earns the deletion permit, which no census Source's read can do", async () => {
    const outcome = await read();

    // **This is the property `alwaysFull` buys and the one it risks**. A walk in `full` mode that ended on its own terms with no permit-costing skip is
    // `full-connection`, so `deleteAbsentFromConnection` may remove every row this read did not name.
    // Drive's and Gmail's reads answer `incremental` here **always**, by declaration.
    expect(outcome.enumeration.result.coverage).toBe("full-connection");
    expect(outcome.enumeration.result.outcome).toBe("completed");
  });

  it("⚠⚠ records no cursor at all, and sends no `syncToken` ever", async () => {
    const outcome = await read();

    // `connections.cursor` stays `NULL` for the life of every Calendar Connection. The fake serves a
    // `nextSyncToken` on the final page precisely so that a plugin which started recording one would
    // fail here — and the measurement behind the refusal is that a token does not remember the
    // parameters it was minted under, so a change to `singleEvents` would replay silently and
    // re-identify the whole corpus.
    expect(outcome.cursor).toBeUndefined();
    expect(calendar.requests.some((path) => path.includes("syncToken"))).toBe(false);
  });

  it("sends every listing parameter out rather than inheriting it", async () => {
    await read();

    const events = calendar.requests.filter((path) => path.includes("/events"));
    expect(events.length).toBeGreaterThan(0);
    // ⚠⚠ `singleEvents=false` is Google's own default and the sharpest parameter in the plugin: its
    // flip converts the corpus from series to occurrences, every identity changes, and the Connection
    // re-creates itself under new addresses while the old files are never removed. The fake **refuses**
    // `singleEvents=true` rather than expanding it, so this assertion has teeth.
    expect(events.every((path) => path.includes("singleEvents=false"))).toBe(true);
    expect(events.every((path) => path.includes("showDeleted=false"))).toBe(true);
    // 250 and never 2 500: a page of whole `Event` resources needs only ~13 KiB an event to reach the
    // transport's 32 MiB ceiling.
    expect(events.every((path) => path.includes("maxResults=250"))).toBe(true);

    const listings = calendar.requests.filter((path) => path.includes("/calendarList"));
    // `showHidden=true`, or a person who tidied a calendar out of their sidebar would have its files
    // deleted from every Device at the next pulse.
    expect(listings.every((path) => path.includes("showHidden=true"))).toBe(true);
    expect(listings.every((path) => path.includes("showDeleted=false"))).toBe(true);
  });

  it("costs one `calendarList.list` plus one page per readable calendar", async () => {
    const marker = calendar.requests.length;
    await read();

    // `1 + one page per selected calendar`, and the three readable calendars here are the account's,
    // the team's and the holidays — the `freeBusyReader` share is not one of them.
    const during = requestsSince(marker);
    expect(during.filter((path) => path.includes("/calendarList"))).toHaveLength(1);
    expect(during.filter((path) => path.includes("/events")).length).toBeGreaterThanOrEqual(3);
  });
});

// ── The corpus law, through the runtime ──────────────────────────────────────────────────────────

describe("⚠⚠ which calendars a read calls, which is the plugin's most dangerous rule", () => {
  it("never calls a calendar whose present entry says `freeBusyReader`, even when it is selected", async () => {
    selection = [ACCOUNT, SHARED_FREE_BUSY];

    const outcome = await read();

    // A **positive observation** in a documented closed enum — *"does not allow access to event
    // details"* — and not a membership check. Keeping it would risk one colleague's free/busy share
    // failing every pulse of this Connection for ever.
    expect(calendar.requests.some((path) => path.includes(encodeURIComponent(SHARED_FREE_BUSY)))).toBe(false);
    expect(pathsOf(outcome)).toEqual([COFFEE, STANDUP].sort());
    // ⚠ And the accepted cost, stated so it can be overturned by reading: the read still earns the
    // permit, so a downgrade to `freeBusyReader` deletes that calendar's files at the next pulse,
    // silently, with no skip entry. Byte for byte what an un-share already costs.
    expect(outcome.enumeration.result.coverage).toBe("full-connection");
    expect(outcome.skipped).toEqual([]);
  });

  it("⚠⚠ calls a selected calendar that is absent from `calendarList` — absence never suppresses", async () => {
    selection = [ACCOUNT, TEAM];
    // The fake keeps the entry and the events in **two stores**, so this leaves `events.list`
    // answering `200` for a calendar `calendarList` no longer mentions.
    calendar.delist(TEAM);

    const outcome = await read();

    // And then, having *completed*, would hand reconciliation a permit to remove
    // every file on it. Row 17 would never fire, and would look correct in review.
    expect(pathsOf(outcome)).toContain(RETRO);
    expect(outcome.enumeration.result.coverage).toBe("full-connection");
  });

  it("⚠ omits the calendar's name for a de-listed calendar rather than fetching it [26 A3, 28 §2.C5]", async () => {
    selection = [TEAM];
    const named = contentOf(await read(), RETRO);
    expect(named).toContain("Team standups");

    calendar.delist(TEAM);
    const unnamed = contentOf(await read(), RETRO);

    // The alternative is a `calendars.get` per calendar per read for a display string. The price
    // nobody else priced: **every file on that calendar re-renders** the pulse it leaves the list, and
    // again when it returns — because under `alwaysFull` the compared column is `content_hash`.
    expect(unnamed).not.toContain("Team standups");
    expect(unnamed).not.toBe(named);
    expect(calendar.requests.some((path) => path.includes("/calendars/") && !path.includes("/events"))).toBe(false);
  });

  it("⚠⚠ fails the read and names nothing when a selected calendar answers 404 [row 17]", async () => {
    selection = [ACCOUNT, TEAM];
    // The **other** half of the pair above: the entry stays and the events are gone, which is what a
    // calendar being deleted at Google looks like from here.
    calendar.deleteCalendar(TEAM);

    const outcome = await read();

    // `404` on a **listing** is `fatal` and never `itemGone` — the single change to this plugin that
    // could empty a person's Vault is making it skip. A failed read earns no permit,
    // so the account's other calendar keeps every file it already has.
    expect(outcome.enumeration.result.outcome).toBe("failed");
    expect(outcome.enumeration.result.coverage).toBe("incremental");
    expect(outcome.skipped).toEqual([]);
  });

  it("⚠⚠ a read that read **no calendar at all** earns no permit, and nothing failed for it to [31 F1]", async () => {
    // **The Vault-emptying defect, at the only altitude where it is visible.** `calendarsToRead` can
    // legitimately answer `[]` — every selected calendar downgraded to `freeBusyReader`, or an empty
    // `calendarList` under an empty selection — and the walk's loop body then never runs, so the
    // generator ends **on its own terms**: `ending: "complete"`, no skip, no throw, and `#coverage`
    // answers `full-connection` over an empty kept set. `deleteAbsentFromConnection` then removes
    // every Manifest row of the Connection after a read that issued one request and saw nothing.
    selection = [SHARED_FREE_BUSY];

    const outcome = await read();

    // Nothing failed, so the read is `completed` — and it says it did not see everything, which is
    // the one thing an Extractor may say about coverage.
    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(outcome.files).toEqual([]);
    expect(outcome.skipped).toEqual([]);
    expect(outcome.enumeration.result.coverage).toBe("incremental");
  });

  it("⚠⚠ but one calendar that legitimately holds nothing still earns it — the guard is on containers", async () => {
    // ⚠ **The other direction, and it is not symmetric.** A guard on *zero objects* would suspend
    // deletion for every account whose last event was cancelled, permanently, for a routine
    // condition — `exportSizeLimitExceeded` again, which this map ranks second-worst. A calendar that
    // answers `200 {items: []}` **was read**, so absence is evidence and the permit is earned.
    calendar.emptyCalendar(TEAM);
    selection = [TEAM];

    const outcome = await read();

    expect(outcome.files).toEqual([]);
    expect(outcome.enumeration.result.coverage).toBe("full-connection");
    expect(outcome.enumeration.result.outcome).toBe("completed");
  });

  it("⚠⚠ fails the read when one calendar's listing is over the transport's ceiling [31 F2]", async () => {
    // **The stall this build exists to prevent, reproduced.** `ResponseTooLarge` classified
    // `unretrievable`, which is a *skipping* outcome — and `source-runtime.ts` makes a skipping
    // outcome one object's **with no wrapper needed**, so the oversized page filed as one skipped
    // object: the read reported `completed`, `last_read_at` was stamped, the dashboard stayed
    // healthy, **the holiday calendar after this one was never listed** because the bare generator
    // was finished, and the whole thing repeated identically on every pulse for ever. The page is the
    // same size every time, so nothing could ever clear it.
    selection = [ACCOUNT, TEAM, HOLIDAYS];
    calendar.oversizeCalendar(TEAM);

    const marker = calendar.requests.length;
    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("failed");
    // ⚠ **And no skip**: a listing's refusal is not a fact about any object, so there is nothing for
    // the read to have stepped over. A skip here is what made the failure invisible.
    expect(outcome.skipped).toEqual([]);
    expect(outcome.enumeration.result.coverage).toBe("incremental");
    if (outcome.enumeration.result.outcome !== "failed") throw new Error("the read did not fail");
    // The reason names the calendar whose page will not fit, because the repair is a smaller
    // `maxResults` and somebody has to know which corpus provoked it [31 F5].
    expect(outcome.enumeration.result.reason).toContain(TEAM);
    // `fatal` is not retried, so the read costs one attempt rather than a ladder over a certainty.
    expect(requestsSince(marker).filter((path) => path.includes(encodeURIComponent(TEAM)))).toHaveLength(1);
  });

  it("⚠⚠ a walk that throws part-way earns no permit, whatever it had already emitted", async () => {
    selection = [ACCOUNT, TEAM];
    // A `500` on the *second* calendar, after the first has already yielded entities. Retried three
    // times by the policy above and then given up on.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      calendar.failNext({ status: 500, reason: "backendError", whenPathContains: encodeURIComponent(TEAM) });
    }

    const outcome = await read();

    // ⚠⚠ **This is the assertion that stands between a transient provider error and an emptied
    // Vault.** The runtime's `answeredSinceThrowing` is `false`, the ending is `truncated`, and
    // `#coverage` answers `incremental` — so reconciliation is refused the permit even though the
    // walk had already named the account's own calendar in full.
    expect(outcome.enumeration.result.coverage).toBe("incremental");
    expect(outcome.enumeration.result.outcome).not.toBe("completed");
  });
});

/**
 * ⚠⚠ **The startless resource, through the runtime.
 *
 * The Extractor's half is proved in `google-calendar-read.test.ts`. **The bug was never in a
 * classifier's answer; it was in what the runtime did with it**, and a stage that reviewed the
 * classifier row by row still shipped a Source where one event ended every read of a Connection on
 * every pulse, permanently. So the assertions here are the runtime's: *did the read complete, did the
 * other calendars' files land, and what happened to the deletion permit* — the three facts an owner's
 * Vault is made of, and none of which a classifier test can see.
 *
 * The two reactions and the two permits are the whole decision:
 *
 * | The resource | Reaction | The permit |
 * |---|---|---|
 * | cancelled and startless — Google documents it | not enumerated at all | **kept**: an absence is what deletes |
 * | undated and not cancelled — nothing documents it | one skipped object | **given up**: there was an object here |
 */
describe("⚠⚠ one resource with no start may never end a read of the Connection", () => {
  it("⚠⚠ reads the whole Connection past a cancelled tombstone, and **keeps** the deletion permit", async () => {
    // The live defect, reproduced: `42nkelu3kmjje7fprmpk5ahqjq` on the person's own calendar. Before
    // the repair this read answered `failed`, landed **no** files at all, and did so on every pulse
    // for as long as the resource sat there — the Vault never filled.
    calendar.schedule(ACCOUNT, { id: "42nkelu3kmjje7fprmpk5ahqjq", shape: "deleted-minimal" });

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    // Every other calendar's files, including the ones listed *after* the tombstone's calendar.
    expect(pathsOf(outcome)).toEqual([COFFEE, MAY_DAY, RETRO, STANDUP].sort());
    // ⚠⚠ **And the permit is kept**, which is the half a per-object skip would have thrown away. A
    // tombstone is Google saying *remove your local copy*; this Source removes by absence, so a read
    // that refused to delete on account of one would be refusing to do the thing the tombstone asked
    // — permanently, since Google keeps a tombstone for an unbounded time. That is
    // `exportSizeLimitExceeded` in the other coat.
    expect(outcome.enumeration.result.coverage).toBe("full-connection");
    // Not a skip either: a `SkippedItem` about an object that is not there would be a lie in the list.
    expect(outcome.skipped).toEqual([]);
  });

  it("⚠⚠ skips an undated resource nothing documents, reads the rest, and **gives up** the permit", async () => {
    // Not cancelled, and still no `start` — so it is an object we cannot place rather than an absence,
    // and dropping it would take its file off every Device because a string would not parse.
    calendar.schedule(ACCOUNT, { id: "undated", summary: "No start at all", shape: "details-hidden" });

    const outcome = await read();

    // ⚠ The read **completes**, and every other series still lands — the whole point of the row.
    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(pathsOf(outcome)).toEqual([COFFEE, MAY_DAY, RETRO, STANDUP].sort());
    // One object, named, with the provider's shape in the reason so the next pulse identifies it.
    expect(outcome.skipped.map((skip) => skip.outcome.kind)).toEqual(["unretrievable"]);
    expect(outcome.skipped[0]?.subject).toBe(`the Calendar series ${ACCOUNT}~undated`);
    expect(outcome.skipped[0]?.outcome.reason).toContain("carries no usable start");
    expect(outcome.skipped[0]?.outcome.reason).toContain('status "confirmed"');
    // ⚠⚠ **And this one costs the permit.** `unretrievable` is not a `PERMISSIVE_SKIP`: there was an
    // object here and we did not render it, so this read's absences are not evidence and
    // `deleteAbsentFromConnection` may remove nothing.
    expect(outcome.enumeration.result.coverage).toBe("incremental");
  });

  it("⚠ neither reaction moves the Connection, because neither is a fact about the access", async () => {
    calendar.schedule(ACCOUNT, { id: "42nkelu3kmjje7fprmpk5ahqjq", shape: "deleted-minimal" });
    calendar.schedule(TEAM, { id: "undated", summary: "No start at all", shape: "details-hidden" });

    const outcome = await read();

    expect(outcome.connectionBroken).toBe(false);
    // `fatal` would have failed the read and stamped `last_read_failed_at` on every pulse, with the
    // dashboard showing an error whose only repair was deleting an event nobody could identify.
    expect(outcome.enumeration.result.outcome).toBe("completed");
  });
});

// ── The addressed read ───────────────────────────────────────────────────────────────────────────

describe("the addressed read, which is what `prepare: byObject` escalates a Buffer miss to", () => {
  it("⚠⚠ renders byte-identical bytes to the walk's, which is why it re-lists", async () => {
    const walked = await read();
    const addressed = await readObjectsStoring(runtime, scope, CONNECTION_ID, [
      { sourceObjectId: `${ACCOUNT}~standup`, kind: CALENDAR_EVENT_SERIES_KIND },
    ]);

    expect(pathsOf(addressed)).toEqual([STANDUP]);
    // **The whole reason `fetchObject` looks redundant.** Written as `events.get` + `events.instances`
    // it would compose from a *different resource set* — expanded occurrences rather than master plus
    // exception resources — and under `alwaysFull` the compared column is `content_hash`, so the file
    // would flap on every alternation between a prepare and a pulse, for ever, with no version to even
    // record the disagreement. Byte-identity here is structural rather than a discipline.
    expect(contentOf(addressed, STANDUP)).toBe(contentOf(walked, STANDUP));
    expect(addressed.files[0]?.object.contentHash).toBe(
      walked.files.find((file) => file.object.path === STANDUP)?.object.contentHash,
    );
    // An addressed read is not an enumeration: reconciliation may update the row and may never delete
    // one, which is what makes the `itemGone` below safe.
    expect(addressed.enumeration.result.coverage).toBe("addressed-object");
  });

  it("⚠ memoizes the listing per session, so a batch on one calendar is two requests and not a hundred", async () => {
    // A whole calendar in one page, so *one request* is *one drain* and the assertion below is about
    // the memo rather than about the fake's page size.
    calendar.pageSize = 100;
    const marker = calendar.requests.length;

    const batch = await readObjectsStoring(runtime, 
      scope,
      CONNECTION_ID,
      [`${ACCOUNT}~standup`, `${ACCOUNT}~one-off`].map((sourceObjectId) => ({ sourceObjectId, kind: CALENDAR_EVENT_SERIES_KIND })),
    );

    expect(pathsOf(batch)).toEqual([COFFEE, STANDUP].sort());
    // `#fetchObjects` builds **one** session per batch and maps every ref over it at
    // `PROVIDER_CONCURRENCY`, so without the memo two refs on one calendar are two full listings. The
    // cache stores the **promise**, set synchronously before the first await, or concurrent refs each
    // start their own.
    const during = requestsSince(marker);
    expect(during.filter((path) => path.includes("/calendarList"))).toHaveLength(1);
    expect(during.filter((path) => path.includes("/events"))).toHaveLength(1);
  });

  it("⚠⚠ answers `itemGone` for a series a successful listing no longer holds, and deletes nothing", async () => {
    calendar.cancelEvent(ACCOUNT, "one-off");

    const outcome = await readObjectsStoring(runtime, scope, CONNECTION_ID, [
      { sourceObjectId: `${ACCOUNT}~one-off`, kind: CALENDAR_EVENT_SERIES_KIND },
    ]);

    // The twenty-third classifier row, which **no ticket named**. Safe only
    // because the addressed read carries `addressed-object` coverage: the Device is told *gone for that
    // file*, no Manifest row is removed, and the next full read removes it through the one door that
    // may. A `404` on the same listing would still be row 17's `fatal` and would still fail the batch.
    expect(outcome.skipped.map((skip) => skip.outcome.kind)).toEqual(["itemGone"]);
    expect(outcome.skipped[0]?.outcome.reason).toContain(`${ACCOUNT}~one-off`);
    expect(outcome.files).toEqual([]);
    expect(outcome.enumeration.result.coverage).toBe("addressed-object");
  });

  it("refuses an address it cannot read rather than guessing which calendar was meant", async () => {
    const outcome = await readObjectsStoring(runtime, scope, CONNECTION_ID, [
      { sourceObjectId: "no-tilde-anywhere", kind: CALENDAR_EVENT_SERIES_KIND },
    ]);

    // `fatal`, which is louder than `itemGone` and is the right direction: an address this plugin
    // cannot read is not evidence that anything is gone, and guessing would hand `events.list` a
    // truncated id whose `404` is row 17's `fatal` anyway, for a reason nothing in the failure names.
    expect(outcome.enumeration.result.outcome).toBe("failed");
    expect(outcome.files).toEqual([]);
  });
});

// ── What the runtime does with what this plugin recognises ───────────────────────────────────────

describe("what the runtime does with what this plugin recognises", () => {
  it("⚠⚠ pauses the quota bucket on the 403 whose body is the captured one", async () => {
    // The **measured** body, served whole rather than trimmed, because
    // the two traps it carries are the reason the capture was taken: a top-level
    // `"status": "PERMISSION_DENIED"` that is always a lie here — Calendar documents no permission
    // `403` — and a second, differently-spelled reason in `details[]`. The classifier keys on
    // `errors[0].reason` and deliberately ignores both.
    calendar.failNext({ status: 403, message: CALENDAR_QUOTA_403_MESSAGE, whenPathContains: "/events" });

    const startedAt = Date.now();
    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(pathsOf(outcome)).toEqual([COFFEE, MAY_DAY, RETRO, STANDUP].sort());
    // ⚠ **There is no `Retry-After` on this path at all** — measured across 580 throttles, so
    // `retryAfterMs` is unreachable by measurement rather than by inference. The pause therefore falls
    // to `DEFAULT_THROTTLE_PAUSE_MS`, and the length is the assertion: a 30-second wait can land back
    // inside the same minute and straight back on the same refusal.
    expect(clock - startedAt).toBeGreaterThanOrEqual(60_000);
    expect(clock - startedAt).toBeLessThan(65_000);
  });

  it("retries a 500 rather than merely declaring that it would", async () => {
    // The cautionary tale the whole build is written against: the prototype's retry passed a bare
    // callable as tenacity's `retry=` condition, so it always answered `False` and **nothing ever
    // retried**. A retry policy that is never exercised looks exactly like one that works.
    calendar.failNext({ status: 500, reason: "backendError", whenPathContains: "/events" });

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(pathsOf(outcome)).toHaveLength(4);
  });

  it("moves the Connection to needs_reconnect on a 401 it cannot renew away", async () => {
    calendar.failNext({ status: 401, reason: "authError", message: "Invalid Credentials" });
    calendar.failNext({ status: 401, reason: "authError", message: "Invalid Credentials" });

    const outcome = await read();

    expect(outcome.connectionBroken).toBe(true);
    expect(outcome.cursor).toBeUndefined();
    // ⚠ And a broken read earns nothing: the permit is what stands between a bad credential and an
    // emptied Vault.
    expect(outcome.enumeration.result.coverage).toBe("incremental");
  });

  it("⚠⚠ renders byte-identical files on a second read of an unchanged account [24 item 4]", async () => {
    const first = await read();
    const second = await read();

    // **The purity law, with nothing downstream able to catch its violation.** Under `alwaysFull`
    // there is no `source_version`: change detection is `path ∨ content_hash`, both computed by this
    // read from this read's own resources. A renderer that read a clock, a locale or an iteration
    // order would re-page every Device every pulse for ever, and the compared column would be a hash
    // of bytes we produced — so nothing in the system could notice. `google-calendar-normalizer
    // .test.ts` holds the clock-moved fixture; this is the same claim through the whole stack.
    expect(pathsOf(second)).toEqual(pathsOf(first));
    for (const path of pathsOf(first)) expect(contentOf(second, path)).toBe(contentOf(first, path));
  });

  it("browses the account's calendars through the session the runtime opens", async () => {
    const controller = new AbortController();
    const session = runtime.openSession({
      connectionId: CONNECTION_ID,
      scope,
      budgetIdentity: { kind: "discovery", connectionId: CONNECTION_ID },
      plugin,
      access: authorizerFor(
        plugin.authKind,
        sourceCredentialForTest({ connectionId: CONNECTION_ID, secret: JSON.stringify({ accessToken: "an-access-token" }) }),
      ),
      signal: controller.signal,
    });

    try {
      const roots = await (plugin.selection as NonNullable<SourcePlugin["selection"]>).browse(session, null, undefined);

      // One level, every node a root, and the ids are calendar **ids** — a name is renameable and
      // `calendarList`'s own incremental sync never reports a rename at all.
      expect(roots.nodes.every((node) => node.kind === "root" && !node.hasChildren)).toBe(true);
      expect(roots.nodes.map((node) => node.id)).toContain(HOLIDAYS);
      // ⚠ **The picker and the corpus law agree, and they have to**: offering a `freeBusyReader`
      // calendar would put an id into `selection` that the read then drops silently for ever.
      expect(roots.nodes.map((node) => node.id)).not.toContain(SHARED_FREE_BUSY);
    } finally {
      controller.abort();
    }
  });
});
