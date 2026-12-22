import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isSkipping } from "../src/modules/ingestion/source-outcome.js";
import type { BrowseNode } from "../src/modules/ingestion/source-plugin.js";
import type { SourceSession } from "../src/modules/ingestion/source-session.js";
import { CalendarApi } from "../src/modules/ingestion/sources/google-calendar/calendar-api.js";
import { classifyCalendarError } from "../src/modules/ingestion/sources/google-calendar/errors.js";
import { browseCalendars } from "../src/modules/ingestion/sources/google-calendar/selection.js";
import { HttpResponseError, toHttpResponse } from "../src/modules/ingestion/transport.js";
import { type FakeCalendar, startFakeGoogleCalendar } from "./support/fake-google-calendar.js";

/**
 * **The Calendar picker**.
 *
 * Driven against `fake-google-calendar.ts` rather than a stubbed `CalendarApi`, exactly as
 * `gmail-selection.test.ts` is, because two of the things this suite asserts are properties of the
 * *response*: that the roots page is one `calendarList.list` and not a drain, and that the existence
 * check finds a calendar that only appears on a later page. A double would have agreed with any
 * implementation.
 *
 * ⚠ The two sharpest tests here are the last two, and they are the two rules this picker carries
 * beyond Gmail's:
 *
 * 1. **A `freeBusyReader` calendar is not offered**, because `corpus.ts` will drop it from the read —
 *    and a picker that offered it would be a screen inviting a choice the product does not honour,
 *    putting an id into `selection` that is then dropped silently for ever.
 * 2. **A calendar absent from the list reaches the classifier as `itemGone`** — from a *successful*
 *    listing, on a path that cannot reach `enumerate`. Where it would empty a Vault. The two are about different
 *    call sites and the rule that separates them is written over both classes in `errors.ts`.
 */

const ACCOUNT = "work@example.test";
const TEAM = "team@example.test";
/** ⚠ Google's own holiday calendars carry a `#` **and** an `@`. */
const HOLIDAYS = "en.uk#holiday@group.v.calendar.google.com";
const SHARED_FREE_BUSY = "busy@example.test";

let calendar: FakeCalendar;

beforeEach(async () => {
  calendar = await startFakeGoogleCalendar();
  calendar.addCalendar({ id: ACCOUNT, summary: ACCOUNT, primary: true, accessRole: "owner" });
  calendar.addCalendar({ id: TEAM, summary: "Team standups", accessRole: "reader" });
  // ⚠ Hidden, and offered anyway: `hidden` is display state, and a selection names which data. `calendarList.list` sends `showHidden=true` for the same reason.
  calendar.addCalendar({ id: HOLIDAYS, summary: "Holidays in the UK", accessRole: "reader", hidden: true });
  calendar.addCalendar({ id: SHARED_FREE_BUSY, summary: "Someone else", accessRole: "freeBusyReader" });
});

afterEach(async () => {
  await calendar?.close();
});

/**
 * A session carrying the one member `CalendarApi` reaches for.
 *
 * Cast rather than implemented: `SourceSession`'s other members exist for a *read*, and a browse has
 * no cursor to record and no incompleteness to report. The transport below is the real contract — a
 * non-2xx becomes an `HttpResponseError` the way `BudgetedHttpTransport` produces one, so the
 * classifier sees what it would see in production.
 */
function session(): SourceSession {
  return {
    sourceType: "google_calendar",
    connectionId: "connection-1",
    cursor: undefined,
    mode: "full",
    signal: new AbortController().signal,
    http: () => ({
      send: async (request: { readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; readonly url: string }) => {
        const answer = await fetch(request.url, { method: request.method, headers: { authorization: "Bearer an-access-token" } });
        const response = toHttpResponse(answer.status, answer.headers, new Uint8Array(await answer.arrayBuffer()));
        if (answer.status >= 400) throw new HttpResponseError({ method: request.method, url: request.url }, response);
        return response;
      },
    }),
  } as unknown as SourceSession;
}

const browse = (nodeId: string | null, pageToken?: string): ReturnType<typeof browseCalendars> =>
  browseCalendars(new CalendarApi(session(), calendar.endpoints), nodeId, pageToken);

/** Every offered id, across however many pages the fake decided to serve. */
async function everyOfferedId(): Promise<string[]> {
  const ids: string[] = [];
  let token: string | undefined;
  do {
    const page = await browse(null, token);
    ids.push(...page.nodes.map((node) => node.id));
    token = page.nextPageToken;
  } while (token !== undefined);
  return ids.sort();
}

describe("the roots — one call, one level, every node a root", () => {
  it("offers every calendar in the list, including the hidden one", async () => {
    const page = await browse(null);

    // ⚠ `hidden` and `selected` are display state and are **never** consulted.
    // Treating a sidebar tidy-up as a corpus decision turns a UI click into a deletion on disk, and
    // the picker has to agree with the corpus law about that or the two would disagree about which
    // calendars exist.
    expect(page.nodes.map((node) => node.id).sort()).toEqual([ACCOUNT, HOLIDAYS, TEAM].sort());
  });

  it("⚠⚠ does not offer a freeBusyReader calendar, because the read would refuse it", async () => {
    // Google's own closed enum says the role *"does not allow access to event details"*, so
    // `corpus.ts` drops it from every read. Offering it would put an id into `selection` that is then
    // dropped **silently for ever** — the screen-inviting-a-choice-we-do-not-honour failure.
    expect((await browse(null)).nodes.map((node) => node.id)).not.toContain(SHARED_FREE_BUSY);
    expect(await everyOfferedId()).not.toContain(SHARED_FREE_BUSY);
  });

  it("hands back calendar **ids** as node ids and the readable name separately", async () => {
    const node = (await browse(null)).nodes.find((candidate) => candidate.id === TEAM);

    // A calendar can be renamed at any time, and `calendarList`'s own incremental sync never reports a
    // rename at all  — so a selection keyed on names would break against a title the API
    // declines to tell us has changed. The name goes where a name belongs.
    expect(node).toEqual<BrowseNode>({ id: TEAM, name: "Team standups", kind: "root", hasChildren: false });
  });

  it("prefers the person's own rename of somebody else's calendar", async () => {
    calendar.addCalendar({ id: "shared@example.test", summary: "Ops rota", summaryOverride: "Rota (Dana)", accessRole: "reader" });

    const node = (await browse(null)).nodes.find((candidate) => candidate.id === "shared@example.test");

    // `summaryOverride ?? summary ?? id`  — the same precedence the file's `moat8_calendar`
    // uses, because they are one fact about a calendar and not two.
    expect(node?.name).toBe("Rota (Dana)");
  });

  it("falls back to the id for a calendar Google named neither way", async () => {
    calendar.addCalendar({ id: "nameless@example.test", accessRole: "reader" });

    const node = (await browse(null)).nodes.find((candidate) => candidate.id === "nameless@example.test");

    // A row a person cannot read is worse than an ugly one: the id is at least the thing they picked.
    expect(node?.name).toBe("nameless@example.test");
  });

  it("marks every node a childless root, so `selectedViaAncestor` has nothing to inherit from", async () => {
    const nodes = (await browse(null)).nodes;

    expect(nodes.length).toBeGreaterThan(0);
    for (const node of nodes) {
      expect(node.kind).toBe("root");
      expect(node.hasChildren).toBe(false);
    }
  });

  it("costs exactly one `calendarList.list` and sends no events call at all", async () => {
    const marker = calendar.requests.length;
    await browse(null);

    // A picker that drained the list would be a second drain of the same endpoint on a route a person
    // pages through; a picker that touched `events.list` would spend a corpus to render a menu.
    const during = calendar.requests.slice(marker);
    expect(during).toHaveLength(1);
    expect(during[0]).toContain("/users/me/calendarList");
    expect(during.some((path) => path.includes("/events"))).toBe(false);
  });
});

describe("pagination, which `calendarList.list` genuinely has", () => {
  it("returns no `nextPageToken` when the response carries none", async () => {
    expect((await browse(null)).nextPageToken).toBeUndefined();
  });

  it("pages the roots through the provider's own token and names the same calendars", async () => {
    const unpaged = await everyOfferedId();

    calendar.calendarPageSize = 2;
    const firstPage = await browse(null);

    expect(firstPage.nextPageToken).toBeDefined();
    expect(await everyOfferedId()).toEqual(unpaged);
  });
});

describe("browsing one calendar", () => {
  it("answers an empty page for a calendar that exists, because a calendar holds events", async () => {
    expect(await browse(TEAM)).toEqual({ nodes: [], nextPageToken: undefined });
  });

  it("answers an empty page for a calendar that exists but is not offered, rather than calling it gone", async () => {
    // A selection cannot legitimately hold a `freeBusyReader` calendar — the picker never offered it —
    // but a config that somehow does is naming a calendar that *exists*, and reporting it gone would
    // say a person's selection is broken when what is true is that we cannot read its events.
    expect(await browse(SHARED_FREE_BUSY)).toEqual({ nodes: [], nextPageToken: undefined });
  });

  it("handles a calendar id carrying `#` and `@` without truncating the request", async () => {
    // Unencoded, `#` starts a URL *fragment* and the path truncates to `/calendars/en.uk` — a request
    // for a calendar that does not exist [26 A9]. The fake refuses an unknown id, so this assertion
    // has teeth rather than being a claim about a string.
    expect(await browse(HOLIDAYS)).toEqual({ nodes: [], nextPageToken: undefined });
  });

  it("⚠⚠ reaches the classifier as `itemGone` for a calendar the person removed from their list", async () => {
    calendar.delist(TEAM);

    const failure = await browse(TEAM).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeDefined();
    const outcome = classifyCalendarError(failure);
    expect(outcome.kind).toBe("itemGone");
    // The route's own predicate: a skipping outcome becomes `{nodes: [], unresolvable: [nodeId]}`
    // rather than a `404`, because the id is still in the person's selection and the screen still has
    // to render it.
    expect(isSkipping(outcome)).toBe(true);
  });

  it("⚠⚠ raises that answer only from a listing that succeeded", async () => {
    // The rule over both `itemGone` classes: an `itemGone` may be raised only from a
    // call that **succeeded**, whose success is positive evidence of absence. A `403` met while
    // checking membership is not evidence that the calendar is gone, and answering `itemGone` for it
    // would let a browse report a person's calendar removed because a quota ran out.
    calendar.failNext({ status: 403, reason: "rateLimitExceeded", whenPathContains: "/calendarList" });

    const failure = await browse(TEAM).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(classifyCalendarError(failure).kind).not.toBe("itemGone");
  });

  it("finds a calendar that only appears on a later page before calling anything gone", async () => {
    calendar.calendarPageSize = 1;

    // ⚠ Membership is answered from the **drained** list, not from the page the roots call returned —
    // a short-circuit here would report a person's fourth calendar gone because it was on page two.
    expect(await browse(SHARED_FREE_BUSY)).toEqual({ nodes: [], nextPageToken: undefined });
    expect(await browse(HOLIDAYS)).toEqual({ nodes: [], nextPageToken: undefined });
  });
});
