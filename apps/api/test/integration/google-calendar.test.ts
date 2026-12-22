import { createHash } from "node:crypto";
import { catalogResponseSchema, createConnectionResponseSchema } from "@moat8/contract";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { GOOGLE_CALENDAR_SOURCE_TYPE } from "../../src/modules/ingestion/sources/google-calendar/config.js";
import { defineGoogleCalendarSource } from "../../src/modules/ingestion/sources/google-calendar/google-calendar.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { readsSettled, withPrepareQueue } from "../support/queue.js";
import { type FakeCalendar, startFakeGoogleCalendar } from "../support/fake-google-calendar.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { type FakeSourceProvider, startFakeSourceProvider } from "../support/fake-source-provider.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **Google Calendar, end to end: connect → walk → export → Manifest → Buffer → a Device's disk → a
 * pulse that re-reads everything and changes nothing → a cancelled event that leaves the Vault.**
 *
 * Everything in that sentence is the real component. The OAuth hop is the real `/api/oauth/callback`
 * against a provider that genuinely enforces PKCE S256; the read is `RefreshConsumer` →
 * `RefreshService` → `SourceRuntime` → this plugin's Extractor; the paths are the real `Exporter`'s;
 * the deletion is `ReconciliationService` behind its coverage gate. Only *Google* is fake, and
 * `support/fake-google-calendar.ts` says exactly what that leaves unproven.
 *
 * ## The half `google-calendar-source.test.ts` cannot reach, and it is the reason this file exists
 *
 * That harness has no database, so three claims that are only *arguments* there become **observable**
 * here — and all three are about columns:
 *
 * 1. ⚠⚠ **`connections.cursor` is `NULL` after a completed read**, which is the whole of what
 *    `alwaysFull` promises. The fake serves a `nextSyncToken` on the final page of every
 *    listing precisely so that a plugin which quietly started recording one would fail here.
 * 2. ⚠⚠ **`manifest_files.source_version` is `NULL` for every row**, so change detection is
 *    `path ∨ content_hash` and nothing else — which is why the renderer's purity law has no backstop
 *    and why a second pulse producing identical bytes is a *test* rather than a hope.
 * 3. ⚠⚠ **A cancelled event leaves the Vault on the first walk the floor allows**, because an `alwaysFull` read earns the deletion permit every time. Calendar is the
 *    first registered Source whose reads answer `full-connection` coverage, so this is the first
 *    time `deleteAbsentFromConnection` is driven by a walk rather than by a census's presence.
 *
 * ## The two overrides this file makes, and why neither is cheating
 *
 * 1. **The plugin is built against the fake account's endpoints.** That parameter exists in
 *    `google-calendar.ts` for this reason and it says so: an Extractor nailed to `www.googleapis.com`
 *    would ship with its walk, its buffer-then-emit grouping and its addressed read never once
 *    executed.
 * 2. **It is registered under its own `sourceType`, with the fake provider's OAuth endpoints.**
 *    `SourceCatalog` already registered the *real* Calendar plugin. and a second registration under the
 *    same key is a `DuplicateSourceType`, correctly. So the copy under test takes a key of its own.
 *    Its Entities still carry `google_calendar` as their `sourceType` and land under
 *    `google_calendar/`, which is the honest answer: they are somebody's calendar.
 */

const SOURCE_CLIENT_ID = "test-source-client";
const SOURCE_CLIENT_SECRET = "test-source-secret";
/** The key the copy under test registers under — see the header. */
const CALENDAR_UNDER_TEST = "google_calendar_under_test";

/** The primary calendar's id, which at Google **is** the account address. */
const ACCOUNT = "person@example.test";
const TEAM = "team@example.test";
const SHARED_FREE_BUSY = "busy@example.test";

const STANDUP = `google_calendar/${ACCOUNT}/${ACCOUNT}/2026/03/Standup__${ACCOUNT}~standup.md`;
const COFFEE = `google_calendar/${ACCOUNT}/${ACCOUNT}/2026/04/Coffee with Dana__${ACCOUNT}~one-off.md`;
const RETRO = `google_calendar/${ACCOUNT}/${TEAM}/2026/03/Retro__${TEAM}~retro.md`;

interface ManifestLine {
  readonly path: string;
  readonly content_hash: string;
  readonly size_bytes: number;
  readonly kind: string;
}

interface ManifestPage {
  readonly items: ManifestLine[];
  readonly next_cursor: string | null;
  readonly manifest_version: string;
}

describeIntegration("Google Calendar, end to end", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let provider: FakeSourceProvider;
  let calendar: FakeCalendar;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    provider = await startFakeSourceProvider({ clientId: SOURCE_CLIENT_ID, clientSecret: SOURCE_CLIENT_SECRET });
    calendar = await startFakeGoogleCalendar();
    // A whole calendar in one page: the page boundaries — and the buffer-then-emit grouping that needs
    // them — are `google-calendar-read.test.ts`'s.
    calendar.pageSize = 100;

    api = await bootApi({
      schema: schema.name,
      googleUrl: google.url,
      env: { GOOGLE_SOURCE_CLIENT_ID: SOURCE_CLIENT_ID, GOOGLE_SOURCE_CLIENT_SECRET: SOURCE_CLIENT_SECRET },
    });

    const real = defineGoogleCalendarSource(calendar.endpoints);
    api.app.get(SourceRegistry).register({
      ...real,
      sourceType: CALENDAR_UNDER_TEST,
      instructions: undefined,
      // The OAuth endpoints are the only thing pointed away from Google that `google-calendar.ts` does
      // not parameterise, because nothing but a test would ever want them elsewhere. `apiHosts` is
      // untouched: the token exchange goes through `oauth-token-endpoint.ts`'s own `fetch` rather than
      // through the budgeted transport, so the issuer is deliberately not a host this Source may
      // otherwise reach.
      authKind: {
        ...real.authKind,
        authorizationEndpoint: `${provider.url}/authorize`,
        tokenEndpoint: `${provider.url}/token`,
      },
    } as SourcePlugin);

    expect(api.app.get(RefreshConsumer).start()).toBe(true);

    seedCalendars();
  }, 60_000);

  afterEach(async () => {
    if (!api) return;
    // Finish automatic writes before the schema hook truncates their FK parents.
    await readsSettled(api.queuePrefix);
    await withPrepareQueue(api.queuePrefix, async queue => {
      await expect.poll(async () => {
        const counts = await queue.getJobCounts("waiting", "active", "delayed", "prioritized");
        return Object.values(counts).reduce((sum, count) => sum + count, 0);
      }, {timeout: 40_000}).toBe(0);
    });
  }, 90_000);

  afterAll(async () => {
    await api?.close();
    await calendar?.close();
    await provider?.close();
    await google?.close();
  });

  /**
   * The account every test starts from: the person's own calendar carrying a weekly series with one
   * moved occurrence and a one-off, a shared calendar with a single meeting, and a `freeBusyReader`
   * share that must never be read at all.
   */
  function seedCalendars(): void {
    calendar.addCalendar({ id: ACCOUNT, summary: ACCOUNT, primary: true, accessRole: "owner" });
    calendar.addCalendar({ id: TEAM, summary: "Team standups", accessRole: "reader" });
    calendar.addCalendar({ id: SHARED_FREE_BUSY, summary: "Someone else", accessRole: "freeBusyReader" });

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
    calendar.schedule(TEAM, { id: "retro", summary: "Retro", start: { dateTime: "2026-03-05T15:00:00Z" } });
    calendar.schedule(SHARED_FREE_BUSY, { id: "not-ours", summary: "Busy", start: { dateTime: "2026-03-02T10:00:00Z" } });
  }

  let seq = 0;
  const enrol = async (): Promise<TestAccountFixture> => {
    seq += 1;
    api.resetRegistrationLimit();
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `calendar-${seq}-${newUuidV7()}`, email: `calendar-${seq}@example.com` },
    });
  };

  const asBrowser = (fixture: TestAccountFixture, method: string, path: string, body?: unknown): Promise<Response> => {
    const headers: Record<string, string> = {
      origin: TEST_PUBLIC_ORIGIN,
      cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
    };
    if (fixture.browser.vault) headers["x-moat8-vault"] = fixture.browser.vault;
    if (fixture.browser.csrf) headers[CSRF_HEADER] = fixture.browser.csrf;
    if (body !== undefined) headers["content-type"] = "application/json";
    return fetch(`${api.baseUrl}${path}`, {
      method,
      redirect: "manual",
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  };

  /** The browser's two hops, played by hand: the provider's `/authorize`, then the callback. */
  const connect = async (fixture: TestAccountFixture, selection: string[]): Promise<string> => {
    const created = await asBrowser(fixture, "POST", "/api/dashboard/connections", {
      source_type: CALENDAR_UNDER_TEST,
      config: { selection },
    });
    expect(created.status).toBe(201);
    const body = createConnectionResponseSchema.parse(await created.json());

    // The per-flow cookie `POST /connections` sets: a flow is bound to the browser that started it.
    const flowCookie = created.headers.getSetCookie().find((one) => one.startsWith("session_connect="));
    expect(flowCookie).toBeDefined();

    const authorized = await fetch(body.authorize_url, { redirect: "manual" });
    expect(authorized.status).toBe(302);
    const landed = new URL(authorized.headers.get("location") ?? "");
    const callback = await fetch(`${api.baseUrl}${landed.pathname}${landed.search}`, {
      redirect: "manual",
      headers: { cookie: (flowCookie as string).split(";")[0] as string },
    });
    expect(callback.headers.get("location")).toBe(`${TEST_PUBLIC_ORIGIN}/app/sources/${body.connection_id}?connect=ok&vault=${fixture.scope.vaultId}`);

    return body.connection_id;
  };

  const pulse = async (fixture: TestAccountFixture): Promise<void> => {
    const response = await fixture.client.post("/api/device/pulse", { manifest_version: null });
    expect(response.status).toBe(200);
  };

  const manifestOnceItHas = async (fixture: TestAccountFixture, files: number): Promise<ManifestPage> => {
    const deadline = Date.now() + 40_000;
    for (;;) {
      const response = await fixture.client.get("/api/device/manifest");
      expect(response.status).toBe(200);
      const page = (await response.json()) as ManifestPage;
      if (page.items.length === files && page.manifest_version !== "0") return page;
      if (Date.now() > deadline) {
        throw new Error(
          `the Manifest holds ${page.items.length} file(s), wanted ${files}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };

  /** Pulses and waits for the refresh to land, for the reads that produce no Manifest change at all. */
  const pulseAndWait = async (fixture: TestAccountFixture): Promise<void> => {
    await pulse(fixture);
    await readsSettled(api.queuePrefix);
  };

  const rowsOf = async (connectionId: string): Promise<{ path: string; content_hash: string | null; source_version: string | null; updated_at: Date }[]> =>
    (
      await schema.query<{ path: string; content_hash: string | null; source_version: string | null; updated_at: Date }>(
        "select path, content_hash, source_version, updated_at from manifest_files where connection_id = $1 order by path",
        [connectionId],
      )
    ).rows;

  /**
   * **Fifteen minutes of wall clock, without the wall clock**.
   * Calendar now declares `{floorMs: 900_000, passMultiple: 2}`, and `RefreshService` compares it
   * against the *later* of `last_read_at` and `last_read_failed_at` — so a second pulse inside the
   * floor is skipped and reads nothing at all. Moving the stamps back, rather than waiting or forcing
   * a full read, is the honest way past it [`slack.test.ts`'s `ageTheLastAttempt` argues why].
   */
  const ageTheLastAttempt = async (connectionId: string): Promise<void> => {
    await schema.query(
      `update connections
          set last_read_at = last_read_at - interval '2 hours',
              last_read_failed_at = last_read_failed_at - interval '2 hours'
        where id = $1`,
      [connectionId],
    );
  };

  // ── The walk ─────────────────────────────────────────────────────────────────────────────────

  describe("connect → walk → export → Manifest → Buffer → the Device's disk", () => {
    it("is one path with no stub in it but Google itself", async () => {
      const fixture = await enrol();
      await connect(fixture, []);

      await pulse(fixture);
      const page = await manifestOnceItHas(fixture, 3);

      // ⚠ `google_calendar/<account>/<calendarId>/<yyyy>/<mm>/<summary>__<calendarId>~<masterEventId>.md`. The account segment exists because two Calendar Connections in one Vault are
      // structurally permitted, while a calendar shared into two accounts' lists produces
      // byte-identical files under both. The `freeBusyReader` share is absent: **out of the corpus rather than skipped**,
      // which is what keeps this read's deletion permit.
      expect(page.items.map((item) => item.path).sort()).toEqual([COFFEE, RETRO, STANDUP].sort());
      // A Device is served four fields and no more.
      expect(Object.keys(page.items[0] ?? {}).sort()).toEqual(["content_hash", "kind", "path", "size_bytes"]);
      expect(page.items.every((item) => item.kind === "event_series")).toBe(true);

      const standup = page.items.find((item) => item.path === STANDUP);
      if (!standup) throw new Error("the standup series is not in the Manifest");

      const download = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(standup.path)}`);
      expect(download.status).toBe(200);
      const bytes = Buffer.from(await download.arrayBuffer());
      const text = bytes.toString("utf8");

      // ⚠⚠ **One file for the whole repeating event**, with the rule as raw RFC 5545 and the moved
      // occurrence as a section inside it. This is the sentence the connect card
      // promises before anybody connects.
      expect(text).toContain("moat8_kind: event_series");
      expect(text).toContain(`moat8_account: "${ACCOUNT}"`);
      expect(text).toContain("# Standup");
      expect(text).toContain("RRULE:FREQ=WEEKLY;WKST=MO;COUNT=6;BYDAY=MO");
      expect(text).toContain("Standup (moved)");
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(standup.content_hash);
      expect(bytes.byteLength).toBe(standup.size_bytes);
    }, 90_000);

    /**
     * ⚠⚠ **The two columns `alwaysFull` promises to leave alone, with the real table underneath.**
     *
     * `connections.cursor` and `manifest_files.source_version` are both `NULL` and stay that way, and
     * neither claim can be made anywhere but here. The fake serves a `nextSyncToken` on the final page
     * of every listing so that a plugin which started recording one would fail this test; and the
     * absent version is what makes the purity law load-bearing rather than tidy — with no version, a
     * non-deterministic renderer re-pages every Device for ever and **nothing in the system can
     * notice**, because the compared column is a hash of bytes we produced.
     */
    it("⚠⚠ stores no cursor and no version, and re-renders byte-identical files on the next pulse", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture, []);

      await pulse(fixture);
      const first = await manifestOnceItHas(fixture, 3);

      const { rows: stored } = await schema.query<{ cursor: string | null }>("select cursor from connections where id = $1", [
        connectionId,
      ]);
      expect(stored[0]?.cursor).toBeNull();

      const before = await rowsOf(connectionId);
      // **No version, for any row.** A Calendar read has nothing to compare but the bytes.
      expect(before.every((row) => row.source_version === null)).toBe(true);
      expect(before.every((row) => row.content_hash !== null)).toBe(true);

      // Past the floor, or the pulse enqueues no read at all — and only
      // once the first read's last stamp is down, or aging would age nothing.
      await readsSettled(api.queuePrefix);
      await ageTheLastAttempt(connectionId);
      await pulseAndWait(fixture);
      const after = await rowsOf(connectionId);

      // ⚠ The read did the whole corpus again — there is no quiescence token to decline with, and that
      // is the accepted cost of `alwaysFull`. What must **not** have happened is a byte
      // moving: `upsertByIdentity`'s change test is `path ∨ unretrievable_code ∨ content_hash`, so an
      // identical render leaves every row exactly as it was, `updated_at` included.
      expect(after).toEqual(before);
      const unchanged = (await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage;
      expect(unchanged.manifest_version).toBe(first.manifest_version);
    }, 120_000);

    /**
     * ⚠⚠ **Deletion latency is bounded by the floor, and for this Source the mechanism is the
     * *walk***.
     *
     * Drive and Gmail earn the permit by producing a census; Calendar earns it by walking the corpus
     * and ending on its own terms — `full-connection` coverage, which no other registered Source's
     * read produces. Nothing narrows a selection here and nothing sets `force_full_next_read`: the
     * deletion leaves the Manifest on the first walk the fourteenth slot's floor allows, fifteen
     * minutes stood in for by ageing the attempt stamps.
     */
    it("⚠⚠ removes a cancelled event on the first pulse the floor allows, through the one gated deletion path", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture, []);

      await pulse(fixture);
      const before = await manifestOnceItHas(fixture, 3);

      // A top-level event cancelled at Google simply stops arriving under `showDeleted=false` — no
      // error, no tombstone, no hint. Absence from a **completed walk** is the whole of the evidence.
      calendar.cancelEvent(ACCOUNT, "one-off");

      await ageTheLastAttempt(connectionId);
      await pulse(fixture);
      const after = await manifestOnceItHas(fixture, 2);

      expect(after.items.map((item) => item.path).sort()).toEqual([RETRO, STANDUP].sort());
      // A deletion is a mutation, so the version moved — which is how a Device learns to remove its
      // local copy.
      expect(BigInt(after.manifest_version)).toBeGreaterThan(BigInt(before.manifest_version));

      // Put the account back: this fake is shared by every test in the file.
      calendar.schedule(ACCOUNT, {
        id: "one-off",
        summary: "Coffee with Dana",
        start: { dateTime: "2026-04-01T14:00:00+02:00", timeZone: "Europe/Berlin" },
        end: { dateTime: "2026-04-01T15:00:00+02:00", timeZone: "Europe/Berlin" },
      });
    }, 120_000);

    /**
     * ⚠⚠ **And it removes it when Google leaves a *tombstone* rather than removing the resource**.
     *
     * The test above is the easy shape: the resource stops arriving. This is the shape that ended
     * every read of a live Connection for ten minutes — the resource **arrives**, cancelled and
     * stripped to its `id`, carrying no `start` this plugin can date it by. Google's own instruction
     * for it is *"clients should remove their locally synced copies"*, and this Source removes by
     * **absence from a completed walk**, so the only reaction that performs it is *not enumerated at
     * all*.
     *
     * ⚠⚠ **Which is why a per-object skip was refused, and this is the assertion that shows the
     * difference.** A skip is `unretrievable`, `unretrievable` is not a `PERMISSIVE_SKIP`, and a
     * tombstone is **permanent** — so the read would give up its deletion permit on every pulse for as
     * long as the tombstone sat there, the row below would survive, and the Connection would never
     * delete anything again. That is `exportSizeLimitExceeded` in the other coat, arriving in a third
     * plugin, and it would refuse the one deletion the tombstone was sent to ask for.
     */
    it("⚠⚠ removes it when the resource arrives as a cancelled tombstone, and keeps deleting after", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture, []);

      await pulse(fixture);
      const before = await manifestOnceItHas(fixture, 3);

      // In place, keeping its position in the listing: the event is replaced by its own grave.
      calendar.reschedule(ACCOUNT, { id: "one-off", shape: "deleted-minimal" });

      // Past the floor  — see `ageTheLastAttempt`.
      await ageTheLastAttempt(connectionId);
      await pulse(fixture);
      const after = await manifestOnceItHas(fixture, 2);

      expect(after.items.map((item) => item.path).sort()).toEqual([RETRO, STANDUP].sort());
      expect(BigInt(after.manifest_version)).toBeGreaterThan(BigInt(before.manifest_version));

      calendar.schedule(ACCOUNT, {
        id: "one-off",
        summary: "Coffee with Dana",
        start: { dateTime: "2026-04-01T14:00:00+02:00", timeZone: "Europe/Berlin" },
        end: { dateTime: "2026-04-01T15:00:00+02:00", timeZone: "Europe/Berlin" },
      });
    }, 120_000);

    /**
     * Asserted at the Manifest instead of argued at the ticket** [31 F10].
     *
     * A series that stops recurring keeps its master's id, so identity — `<calendarId>~<masterEventId>`
     * — does not move, and identity alone decides the row: `upsertByIdentity` finds it and **updates
     * it in place**. The file's contents change (the `RRULE` line goes) and `content_hash` moves; the
     * path does not, so a Device sees **one file modified** rather than a delete and a create.
     *
     * ⚠ And it is the case that forbids releasing the buffer early: **an event with no `recurrence`
     * may still own fragments**, so the moved occurrence must survive the edit and still render.
     */
    it("⚠⚠ updates one row in place when a series stops recurring and keeps its fragments [25 §5a]", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture, []);

      await pulse(fixture);
      await manifestOnceItHas(fixture, 3);
      const before = await rowsOf(connectionId);

      // The master, re-served with no rule at all and its place in the listing kept. Its exception is
      // untouched and still names it.
      calendar.reschedule(ACCOUNT, {
        id: "standup",
        summary: "Standup",
        start: { dateTime: "2026-03-02T09:00:00+00:00", timeZone: "Europe/London" },
        end: { dateTime: "2026-03-02T09:15:00+00:00", timeZone: "Europe/London" },
      });

      try {
        // Past the floor  — see `ageTheLastAttempt`.
        await ageTheLastAttempt(connectionId);
        await pulseAndWait(fixture);
        const after = await rowsOf(connectionId);

        // **No row created and none removed** — the same three paths, in the same buckets.
        expect(after.map((row) => row.path)).toEqual(before.map((row) => row.path));
        const changed = after.find((row) => row.path === STANDUP);
        expect(changed?.content_hash).not.toBe(before.find((row) => row.path === STANDUP)?.content_hash);
        // The two files nothing happened to are untouched to the `updated_at`, which is what makes
        // *"one file modified"* a measurement rather than a count.
        expect(after.filter((row) => row.path !== STANDUP)).toEqual(before.filter((row) => row.path !== STANDUP));

        const text = Buffer.from(
          await (await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(STANDUP)}`)).arrayBuffer(),
        ).toString("utf8");
        expect(text).not.toContain("RRULE");
        expect(text).toContain("moat8_recurring: false");
        // ⚠ The fragment outlived the rule that named it and is still rendered inside the same file.
        expect(text).toContain("Standup (moved)");
      } finally {
        // This fake is shared by every test in the file.
        calendar.reschedule(ACCOUNT, {
          id: "standup",
          summary: "Standup",
          start: { dateTime: "2026-03-02T09:00:00+00:00", timeZone: "Europe/London" },
          end: { dateTime: "2026-03-02T09:15:00+00:00", timeZone: "Europe/London" },
          recurrence: ["RRULE:FREQ=WEEKLY;WKST=MO;COUNT=6;BYDAY=MO"],
        });
      }
    }, 120_000);

    /**
     * *"this and all following"* is one file modified, one created, and no
     * deletion** [31 F10].
     *
     * At Google the edit bounds the original series' rule and creates a **new event with a new id**
     * carrying the remainder; exceptions past the split point belong to the new master, and because
     * `recurringEventId` is immutable they are destroyed and recreated there. Under the per-series
     * ruling that is two objects and **no Manifest row is removed** — the whole answer to *"a
     * deletion-shaped event that is not a deletion"*. Under a per-occurrence corpus it would have
     * been up to 156 real deletions and 156 real creations for one edit.
     */
    it("⚠⚠ creates one row and modifies one, deleting nothing, on a *this-and-all-following* split [25 §5b]", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture, []);

      await pulse(fixture);
      await manifestOnceItHas(fixture, 3);
      const before = await rowsOf(connectionId);

      const SPLIT = `google_calendar/${ACCOUNT}/${ACCOUNT}/2026/03/Standup__${ACCOUNT}~standup-part2.md`;

      // The original's rule gains an `UNTIL`…
      calendar.reschedule(ACCOUNT, {
        id: "standup",
        summary: "Standup",
        start: { dateTime: "2026-03-02T09:00:00+00:00", timeZone: "Europe/London" },
        end: { dateTime: "2026-03-02T09:15:00+00:00", timeZone: "Europe/London" },
        recurrence: ["RRULE:FREQ=WEEKLY;WKST=MO;UNTIL=20260315T235959Z;BYDAY=MO"],
      });
      // …a new master takes the remainder, under an id of its own…
      calendar.schedule(ACCOUNT, {
        id: "standup-part2",
        summary: "Standup",
        start: { dateTime: "2026-03-16T09:00:00+00:00", timeZone: "Europe/London" },
        end: { dateTime: "2026-03-16T09:15:00+00:00", timeZone: "Europe/London" },
        recurrence: ["RRULE:FREQ=WEEKLY;WKST=MO;COUNT=3;BYDAY=MO"],
      });
      // …and an occurrence past the split moves to it, which at Google means a new fragment, because
      // `recurringEventId` is documented immutable.
      calendar.schedule(ACCOUNT, {
        id: "standup-part2_20260323T090000Z",
        summary: "Standup (moved again)",
        recurringEventId: "standup-part2",
        originalStartTime: { dateTime: "2026-03-23T09:00:00+00:00", timeZone: "Europe/London" },
        start: { dateTime: "2026-03-23T11:00:00+00:00", timeZone: "Europe/London" },
        end: { dateTime: "2026-03-23T11:15:00+00:00", timeZone: "Europe/London" },
      });

      try {
        // Past the floor  — see `ageTheLastAttempt`.
        await ageTheLastAttempt(connectionId);
        await pulse(fixture);
        const page = await manifestOnceItHas(fixture, 4);
        const after = await rowsOf(connectionId);

        // ⚠⚠ **Every path that was there is still there** — the first series kept its bucket, because
        // 26 buckets on the series' *own* start and its first occurrence did not move. Bucketing by
        // the last or the next occurrence would have moved this file for somebody else's edit.
        expect(after.map((row) => row.path)).toEqual([...before.map((row) => row.path), SPLIT].sort());
        expect(page.items.some((item) => item.path === SPLIT)).toBe(true);
        // One modified: the truncated rule is different bytes at the same path.
        expect(after.find((row) => row.path === STANDUP)?.content_hash).not.toBe(
          before.find((row) => row.path === STANDUP)?.content_hash,
        );
        // …and one created, carrying the occurrence that moved with it.
        const split = Buffer.from(
          await (await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(SPLIT)}`)).arrayBuffer(),
        ).toString("utf8");
        expect(split).toContain("Standup (moved again)");
        expect(split).toContain("RRULE:FREQ=WEEKLY;WKST=MO;COUNT=3;BYDAY=MO");
      } finally {
        calendar.cancelEvent(ACCOUNT, "standup-part2");
        calendar.cancelEvent(ACCOUNT, "standup-part2_20260323T090000Z");
        calendar.reschedule(ACCOUNT, {
          id: "standup",
          summary: "Standup",
          start: { dateTime: "2026-03-02T09:00:00+00:00", timeZone: "Europe/London" },
          end: { dateTime: "2026-03-02T09:15:00+00:00", timeZone: "Europe/London" },
          recurrence: ["RRULE:FREQ=WEEKLY;WKST=MO;COUNT=6;BYDAY=MO"],
        });
      }
    }, 120_000);
  });

  // ── The declarations, on the live registry ───────────────────────────────────────────────────

  describe("what a production boot holds", () => {
    it("⚠⚠ permits a second Calendar Connection over a second Google account", async () => {
      const fixture = await enrol();
      await connect(fixture, []);

      const second = await asBrowser(fixture, "POST", "/api/dashboard/connections", {
        source_type: CALENDAR_UNDER_TEST,
        config: { selection: [] },
      });

      expect(second.status).toBe(201);
      const catalog = catalogResponseSchema.parse(await (await asBrowser(fixture, "GET", "/api/dashboard/catalog")).json());
      const entry = catalog.sources.find((one) => one.source_type === GOOGLE_CALENDAR_SOURCE_TYPE);
      expect(entry?.available).toBe(true);
      expect(entry?.unavailable_reason).toBeNull();
    }, 60_000);

    it("browses the account's calendars over the Dashboard API", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture, []);

      const response = await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}/browse`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { nodes: { id: string; name: string; kind: string; has_children: boolean }[] };

      // The route is generic — it resolves the plugin, refuses when `selection` is `null`, and knows
      // nothing about Calendar. What it hands back is the plugin's own flat picker.
      expect(body.nodes.every((node) => node.kind === "root" && node.has_children === false)).toBe(true);
      expect(body.nodes.map((node) => node.id)).toContain(ACCOUNT);
      expect(body.nodes.map((node) => node.id)).toContain(TEAM);
      // ⚠⚠ **A calendar the read would refuse is not offered**: offering it would
      // put an id into `selection` that `corpus.ts` then drops silently for ever.
      expect(body.nodes.map((node) => node.id)).not.toContain(SHARED_FREE_BUSY);
    }, 60_000);
  });
});
