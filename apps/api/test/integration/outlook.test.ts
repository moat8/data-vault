import { createHash } from "node:crypto";
import { catalogResponseSchema, createConnectionResponseSchema } from "@moat8/contract";
import { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { CredentialStore } from "../../src/modules/connections/credential-store.js";
import { revealSourceSecret } from "../../src/modules/connections/source-credential.js";
import type { VaultFile } from "../../src/modules/export/vault-file.js";
import type { Entity } from "../../src/modules/ingestion/entity.js";
import { REQUEST_BUDGET, type RequestBudget, budgetKeyOf, connectionScopedBudgetAccount } from "../../src/modules/ingestion/request-budget.js";
import type { CensusExtractor, SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { GRAPH_API_HOST, OUTLOOK_BUDGET } from "../../src/modules/ingestion/sources/microsoft-graph/graph-auth.js";
import { OUTLOOK_CALENDAR_SOURCE_TYPE, type OutlookCalendarConfig } from "../../src/modules/ingestion/sources/outlook-calendar/config.js";
import { defineOutlookCalendarSource } from "../../src/modules/ingestion/sources/outlook-calendar/outlook-calendar.js";
import { outlookEventPath } from "../../src/modules/ingestion/sources/outlook-calendar/paths.js";
import type { OutlookSeriesRaw } from "../../src/modules/ingestion/sources/outlook-calendar/raw.js";
import { outlookEventId } from "../../src/modules/ingestion/sources/outlook-calendar/version.js";
import { OUTLOOK_MAIL_SOURCE_TYPE, type OutlookMailConfig } from "../../src/modules/ingestion/sources/outlook-mail/config.js";
import { defineOutlookMailSource } from "../../src/modules/ingestion/sources/outlook-mail/outlook-mail.js";
import { outlookMessagePath } from "../../src/modules/ingestion/sources/outlook-mail/paths.js";
import type { OutlookMessageRaw } from "../../src/modules/ingestion/sources/outlook-mail/raw.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeDoorkeeper, startFakeDoorkeeper } from "../support/fake-doorkeeper.js";
import { type FakeGraph, type FakeGraphAnswer, startFakeGraph } from "../support/fake-graph.js";
import { type FakeCalendar, type FakeEvent, fakeCalendar } from "../support/fake-graph-calendar.js";
import { type FakeMail, type FakeMessage, WELL_KNOWN_FOLDER, fakeMail } from "../support/fake-graph-mail.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { readsSettled, testRedisUrl } from "../support/queue.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";
import { underTest } from "../support/vendored-under-test.js";

/**
 * **Outlook, connected through the shared `microsoft` client**:
 * the real `POST /api/dashboard/connections` → the consent → the real `/api/oauth/callback`, whose code exchange goes
 * to the fake token endpoint with our client and whose `providerAccount` is the plugin's own `GET /me`; then the first
 * read the connect queued, on the platform's worker, and the bytes a Device downloads — for mail and for the calendar.
 * Also: one account's mail and calendar spending one request bucket, the catalog without the pair, a reconnect to
 * another account, and two Connections as the vendored Source left them, asserted as `credential-renewal.ts` behaves — not as a promise that they repair themselves.
 *
 * Only Microsoft is fake: Graph is `support/fake-graph.ts` with the mail and calendar halves, reached through the
 * transport (`toLoopback`); the identity platform is `support/fake-doorkeeper.ts` — its consent and its token endpoint,
 * which the code exchange and the renewal reach with global `fetch`, so each plugin is registered again under a test key
 * with those two endpoints (`underTest`), still `experimental: true` as shipped. The fake answers in the shape Microsoft documents —
 * Graph URLs, no `offline_access` — and what the identity platform really carries in `scope` is a live check.
 *
 * ⚠ Every successful connect queues a first read: `connect` waits for it, so
 * nothing after it races it. The vendored Connections are read the way they would be after the deploy: a pulse, the
 * fan-out, the worker.
 */

const graphTarget = vi.hoisted(() => ({ host: "" }));

vi.mock(import("../../src/modules/ingestion/transport.js"), async (importOriginal) => {
  const actual = await importOriginal();
  const { toLoopback } = await import("../support/vendored-under-test.js");
  return { ...actual, FetchHttpTransport: toLoopback(actual.FetchHttpTransport, "graph.microsoft.com", graphTarget) };
});

const OUTLOOK_UNDER_TEST = "outlook_mail_under_test";
const CALENDAR_UNDER_TEST = "outlook_calendar_under_test";
/** Microsoft's documented token response to the calendar's consent: the resource's scopes as URLs, no `offline_access`. */
const CALENDAR_SCOPE = "https://graph.microsoft.com/User.Read https://graph.microsoft.com/Calendars.Read";
/** Our client: `MICROSOFT_SOURCE_CLIENT_ID` / `_SECRET`. */
const CLIENT = { id: "outlook-end-to-end-client", secret: "outlook-end-to-end-secret" };
/** Its own Graph user id, so no other file's budget bucket is shared. */
const ACCOUNT = "outlook-e2e-user-0001";
const HOURS = 60 * 60 * 1000;
const { inbox: INBOX, sentitems: SENT } = WELL_KNOWN_FOLDER;
const CLIENTS = "fld-clients";
const LANDED = ["m-inbox", "m-clients", "m-sent"];
const FILED = ["ev-standup", "ev-review", "ev-dentist"];

/**
 * **What the vendored Source left in a Connection's document**: the person's own app beside the tokens it was issued
 * (`oauthClient.from: "connection"`), and an access token Graph no longer takes.
 */
const VENDORED = {
  accessToken: "vendored-access-token",
  refreshToken: "vendored-refresh-token",
  clientId: "person-own-azure-app",
  clientSecret: "person-own-azure-secret",
};
const VENDORED_NAME = "Outlook Mail 1";
const EXPIRED: FakeGraphAnswer = { status: 401, body: { error: { code: "InvalidAuthenticationToken", message: "Access token has expired or is not yet valid." } } };

interface ManifestPage {
  readonly items: { readonly path: string; readonly kind: string; readonly content_hash: string; readonly size_bytes: number }[];
  readonly manifest_version: string;
}

/** The real Source's Entities, stamped with the test key the Connection is registered under (a Manifest row is `(source_type, …)`). */
function stamped<TConfig, TRaw>(extractor: CensusExtractor<TConfig, TRaw>, sourceType: string): CensusExtractor<TConfig, TRaw> {
  return {
    ...extractor,
    fetchObject: async (session, context, ref): Promise<Entity<TRaw>> => ({
      ...(await extractor.fetchObject(session, context, ref)),
      sourceType,
    }),
  };
}

/** A nested folder and two well-known ones, one message each, across two years. */
function seed(mail: FakeMail): void {
  mail.addFolder({ id: CLIENTS, displayName: "Clients", parentFolderId: INBOX });
  mail.addMessage({ id: "m-inbox", folderId: INBOX, subject: "Q3 renewal", receivedDateTime: "2026-11-03T09:14:07Z" });
  mail.addMessage({ id: "m-clients", folderId: CLIENTS, subject: "Kickoff notes", receivedDateTime: "2026-10-28T16:00:00Z" });
  mail.addMessage({ id: "m-sent", folderId: SENT, subject: "Signed contract", receivedDateTime: "2025-12-31T23:30:00Z" });
}

/** Two calendars: a series with a changed and a cancelled occurrence and a single event in one, a single event in the other, across two years. */
function seedCalendar(calendar: FakeCalendar): void {
  calendar.addCalendar({ id: "cal-main", name: "Calendar" });
  calendar.addCalendar({ id: "cal-family", name: "Family" });
  calendar.addEvent({
    id: "ev-standup",
    calendarId: "cal-main",
    type: "seriesMaster",
    subject: "Weekly standup",
    start: "2026-11-03T09:00:00.0000000",
    end: "2026-11-03T09:15:00.0000000",
    exceptions: [{ id: "ev-standup-x1", changeKey: "ck-x1", subject: "Weekly standup, moved", originalStart: "2026-11-10T09:00:00Z" }],
    cancelled: ["2026-11-17"],
  });
  calendar.addEvent({ id: "ev-review", calendarId: "cal-main", subject: "Quarterly review", start: "2026-10-28T16:00:00.0000000", end: "2026-10-28T17:00:00.0000000" });
  calendar.addEvent({ id: "ev-dentist", calendarId: "cal-family", subject: "Dentist", start: "2025-12-31T23:30:00.0000000", end: "2026-01-01T00:15:00.0000000" });
}

const asBrowser = (api: TestApi, fixture: TestAccountFixture, method: string, path: string, body?: unknown): Promise<Response> => {
  const headers: Record<string, string> = {
    origin: TEST_PUBLIC_ORIGIN,
    cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
  };
  if (fixture.browser.vault) headers["x-moat8-vault"] = fixture.browser.vault;
  if (fixture.browser.csrf) headers[CSRF_HEADER] = fixture.browser.csrf;
  if (body !== undefined) headers["content-type"] = "application/json";
  return fetch(`${api.baseUrl}${path}`, { method, redirect: "manual", headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
};

describeIntegration("Outlook through the microsoft client", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  /** Microsoft's identity platform: the consent and the token endpoint. */
  let identity: FakeDoorkeeper;
  let api: TestApi;
  let graph: FakeGraph;
  let mail: FakeMail;
  let calendar: FakeCalendar;
  const normalized = new Map<string, VaultFile>();
  /** Over the token endpoint's own fields while set: the calendar's consent sets `scope`. Emptied before every test. */
  const tokenFields: Record<string, unknown> = {};

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    const real = defineOutlookMailSource();
    const realCalendar = defineOutlookCalendarSource();
    identity = await startFakeDoorkeeper({
      clientId: CLIENT.id,
      clientSecret: CLIENT.secret,
      expiresInSeconds: 3_600,
      // Microsoft's documented token response: the resource's scopes as URLs, no `offline_access`.
      scope: "https://graph.microsoft.com/User.Read https://graph.microsoft.com/Mail.Read",
      tokenResponseFields: tokenFields,
    });
    api = await bootApi({
      schema: schema.name,
      googleUrl: google.url,
      env: { MICROSOFT_SOURCE_CLIENT_ID: CLIENT.id, MICROSOFT_SOURCE_CLIENT_SECRET: CLIENT.secret },
    });
    const endpoints = { authorizationEndpoint: `${identity.url}/authorize`, tokenEndpoint: `${identity.url}/token` };
    const registered = underTest(real, { sourceType: OUTLOOK_UNDER_TEST, normalized, endpoints });
    api.app.get(SourceRegistry).register({ ...registered, extractor: stamped(real.extractor as CensusExtractor<OutlookMailConfig, OutlookMessageRaw>, OUTLOOK_UNDER_TEST) } as SourcePlugin);
    const calendarRegistered = underTest(realCalendar, { sourceType: CALENDAR_UNDER_TEST, normalized, endpoints });
    api.app.get(SourceRegistry).register({ ...calendarRegistered, extractor: stamped(realCalendar.extractor as CensusExtractor<OutlookCalendarConfig, OutlookSeriesRaw>, CALENDAR_UNDER_TEST) } as SourcePlugin);
    // The first read after connect is a queued job, and nothing consumes the queue until a worker is started.
    expect(api.app.get(RefreshConsumer).start()).toBe(true);
  }, 120_000);

  beforeEach(async () => {
    graph = await startFakeGraph();
    graph.me = { ...graph.me, id: ACCOUNT };
    graphTarget.host = graph.host;
    // Ahead of the mailbox: Graph refuses the access token the vendored Source left.
    graph.use((request) => (request.headers.authorization === `Bearer ${VENDORED.accessToken}` ? EXPIRED : undefined));
    mail = fakeMail(graph);
    calendar = fakeCalendar(graph);
    normalized.clear();
    delete tokenFields.scope;
    seed(mail);
    seedCalendar(calendar);
  });

  afterEach(async () => {
    graphTarget.host = "";
    await graph.close();
  });

  afterAll(async () => {
    await api?.close();
    await identity?.close();
    await google?.close();
  });

  // ── Harness: jira.test.ts's browser, trimmed ───────────────────────────────────────────────────

  const enrol = async (): Promise<TestAccountFixture> => {
    api.resetRegistrationLimit();
    const id = newUuidV7();
    return createTestAccount({ api, google, schema, identity: { sub: `outlook-e2e-${id}`, email: `outlook-e2e-${id}@example.com` } });
  };

  const flowCookieOf = (response: Response): string => {
    for (const header of response.headers.getSetCookie()) {
      const pair = header.split(";")[0] ?? "";
      if (pair.startsWith("session_connect=") && !pair.endsWith("=")) return pair;
    }
    throw new Error("the response set no session_connect cookie");
  };

  interface Flow {
    readonly connectionId: string;
    readonly authorizeUrl: string;
    readonly cookie: string;
  }

  const startConnect = async (fixture: TestAccountFixture, sourceType = OUTLOOK_UNDER_TEST): Promise<Flow> => {
    const response = await asBrowser(api, fixture, "POST", "/api/dashboard/connections", { source_type: sourceType, config: {} });
    expect(response.status).toBe(201);
    const body = createConnectionResponseSchema.parse(await response.json());
    return { connectionId: body.connection_id, authorizeUrl: body.authorize_url, cookie: flowCookieOf(response) };
  };

  const startReauthorize = async (fixture: TestAccountFixture, connectionId: string): Promise<Flow> => {
    const response = await asBrowser(api, fixture, "POST", `/api/dashboard/connections/${connectionId}/reauthorize`);
    expect(response.status).toBe(200);
    const { authorize_url: authorizeUrl } = (await response.json()) as { authorize_url: string };
    return { connectionId, authorizeUrl, cookie: flowCookieOf(response) };
  };

  /** The consent clicked through, then the real callback. Answers where the callback sent the browser. */
  const travel = async (flow: Flow): Promise<string | null> => {
    const consent = await fetch(flow.authorizeUrl, { redirect: "manual" });
    expect(consent.status).toBe(302);
    const landed = new URL(consent.headers.get("location") ?? "");
    expect(`${landed.origin}${landed.pathname}`).toBe(`${TEST_PUBLIC_ORIGIN}/api/oauth/callback`);
    const callback = await fetch(`${api.baseUrl}${landed.pathname}${landed.search}`, { redirect: "manual", headers: { cookie: flow.cookie } });
    expect(callback.status).toBe(302);
    return callback.headers.get("location");
  };

  const connect = async (fixture: TestAccountFixture, sourceType = OUTLOOK_UNDER_TEST): Promise<string> => {
    const flow = await startConnect(fixture, sourceType);
    expect(await travel(flow)).toBe(`${TEST_PUBLIC_ORIGIN}/app/sources/${flow.connectionId}?connect=ok&vault=${fixture.scope.vaultId}`);
    // The first read the connect queued, so nothing after this races it.
    await readsSettled(api.queuePrefix);
    return flow.connectionId;
  };

  /**
   * A Connection as the vendored Source left it: the person's own client and an access token Graph refuses in the
   * document, expired — a refused token that has not expired is not renewed at all (`credential-renewal.ts`, rule 3) —
   * and one file of its own kinds under the same account folder, without a `source_version`.
   */
  const aVendoredConnection = async (fixture: TestAccountFixture): Promise<string> => {
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const started = await lifecycle.beginConnect(fixture.scope, { sourceType: OUTLOOK_UNDER_TEST, typedName: VENDORED_NAME, config: {} });
    await lifecycle.completeConnect(fixture.scope, started.id, {
      providerAccountId: ACCOUNT,
      accountName: null,
      nameEntersPath: { orElse: "Outlook Mail" },
      credentialOwnerId: null,
      credential: { kind: "oauth2-refresh", secret: JSON.stringify(VENDORED), expiresAt: new Date(Date.now() - HOURS) },
    });
    await schema.query(
      `insert into manifest_files (id, vault_id, connection_id, path, content_hash, size_bytes, kind, source_type, source_object_id)
       values ($1, $2, $3, $4, 'sha256-vendored', 10, 'outlookmessage', $5, 'm-vendored')`,
      [newUuidV7(), fixture.scope.vaultId, started.id, `outlook_mail/${VENDORED_NAME}__${ACCOUNT}/outlookmessage/Message__provider_v1.b3V0bG9va21lc3NhZ2U.bSs.md`, OUTLOOK_UNDER_TEST],
    );
    return started.id;
  };

  /** A Device's pulse, and the read it fans out to on the platform's own worker. */
  const pulse = async (fixture: TestAccountFixture): Promise<void> => {
    await api.app.get(PulseService).pulse(fixture.scope, { manifestVersion: null }, new Date());
    await readsSettled(api.queuePrefix);
  };

  const connectionRow = async (connectionId: string) =>
    (
      await schema.query<{
        state: string;
        provider_account_id: string | null;
        path_name: string | null;
        account_label: string | null;
        last_read_failed_at: Date | null;
        last_read_outcome: string | null;
      }>("select state, provider_account_id, path_name, account_label, last_read_failed_at, last_read_outcome from connections where id = $1", [connectionId])
    ).rows[0];

  const manifestRowsOf = async (fixture: TestAccountFixture) =>
    (
      await schema.query("select id, path, kind, content_hash, source_version, source_object_id from manifest_files where vault_id = $1 order by path", [
        fixture.scope.vaultId,
      ])
    ).rows;

  const storedAccessToken = async (fixture: TestAccountFixture, connectionId: string): Promise<string | undefined> => {
    const stored = await api.app.get(CredentialStore).open(fixture.scope, connectionId);
    return stored && (JSON.parse(revealSourceSecret(stored)) as { accessToken: string }).accessToken;
  };

  const manifestOf = async (fixture: TestAccountFixture): Promise<ManifestPage> => (await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage;

  const pathsOf = (page: ManifestPage): string[] => page.items.map((item) => item.path).sort();

  const download = async (fixture: TestAccountFixture, path: string): Promise<Buffer> => {
    const response = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(path)}`);
    expect(response.status, path).toBe(200);
    return Buffer.from(await response.arrayBuffer());
  };

  const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

  /** Where the layout puts a message, from the fake's own fields — never a literal. */
  const pathOf = (message: FakeMessage, connectionName: string): string =>
    outlookMessagePath({
      id: message.id,
      subject: message.subject,
      receivedAt: message.receivedDateTime,
      sentAt: message.receivedDateTime,
      connectionName,
      account: ACCOUNT,
    } as OutlookMessageRaw).join("/");

  /** Where the layout puts an event, from the fake's own fields — never a literal. */
  const eventPathOf = (event: FakeEvent, connectionName: string): string =>
    outlookEventPath({
      connectionName,
      account: ACCOUNT,
      calendar: { id: event.calendarId, name: calendar.calendar(event.calendarId).name },
      id: outlookEventId(event.calendarId, event.id),
      event: { subject: event.subject, start: `${event.start.slice(0, 19)}Z` },
    } as OutlookSeriesRaw).join("/");

  // ── Connecting ─────────────────────────────────────────────────────────────────────────────────

  describe("connecting through the consent and the real callback", () => {
    it("connect → the first read → the Device's disk holds the mail layout", async () => {
      const fixture = await enrol();

      const connectionId = await connect(fixture);

      // `/me`'s id binds the Connection; its displayName names the card and the account folder.
      expect(await connectionRow(connectionId)).toMatchObject({
        state: "active",
        provider_account_id: ACCOUNT,
        path_name: graph.me.displayName,
        account_label: graph.me.displayName,
      });
      // The code went to the token endpoint with our `microsoft` client, in the form body.
      expect(identity.tokenRequests.at(-1)).toMatchObject({ grant_type: "authorization_code", client_id: CLIENT.id, client_secret: CLIENT.secret });

      const page = await manifestOf(fixture);
      expect(pathsOf(page)).toEqual(LANDED.map((id) => pathOf(mail.message(id), graph.me.displayName)).sort());
      // One path and one subject as literals, so the layout cannot drift along with the functions that build it.
      const renewal = `outlook_mail/Fake Graph User__${ACCOUNT}/2026/11/Q3 renewal__m-inbox.md`;
      expect(pathsOf(page)).toContain(renewal);
      const text = (await download(fixture, renewal)).toString("utf8");
      expect(text).toContain('moat8_title: "Q3 renewal"\n');
      expect(text).toContain("\n# Q3 renewal\n");
      expect(page.items.map((item) => item.kind)).toEqual(LANDED.map(() => "message"));
      for (const item of page.items) {
        const onDisk = await download(fixture, item.path);
        // Byte for byte the Normalizer's, and the Manifest's hash and size are of exactly these bytes.
        expect(onDisk.equals(Buffer.from(normalized.get(item.path)?.content ?? "")), item.path).toBe(true);
        expect(item.content_hash).toBe(sha256(onDisk));
        expect(item.size_bytes).toBe(onDisk.byteLength);
      }
    }, 120_000);

    it("connect → the first read → the Device's disk holds the calendar layout", async () => {
      const fixture = await enrol();
      tokenFields.scope = CALENDAR_SCOPE;

      const connectionId = await connect(fixture, CALENDAR_UNDER_TEST);

      expect(await connectionRow(connectionId)).toMatchObject({
        state: "active",
        provider_account_id: ACCOUNT,
        path_name: graph.me.displayName,
        account_label: graph.me.displayName,
      });
      expect(identity.tokenRequests.at(-1)).toMatchObject({ grant_type: "authorization_code", client_id: CLIENT.id, client_secret: CLIENT.secret });

      const page = await manifestOf(fixture);
      expect(pathsOf(page)).toEqual(FILED.map((id) => eventPathOf(calendar.event(id), graph.me.displayName)).sort());
      // One path and one subject as literals, so the layout cannot drift along with the functions that build it.
      const standup = `outlook_calendar/Fake Graph User__${ACCOUNT}/Calendar__cal-main/2026/11/Weekly standup__cal-main~ev-standup.md`;
      expect(pathsOf(page)).toContain(standup);
      const text = (await download(fixture, standup)).toString("utf8");
      expect(text).toContain('moat8_title: "Weekly standup"\n');
      expect(text).toContain("\n# Weekly standup\n");
      expect(page.items.map((item) => item.kind)).toEqual(FILED.map(() => "event"));
      for (const item of page.items) {
        const onDisk = await download(fixture, item.path);
        // Byte for byte the Normalizer's, and the Manifest's hash and size are of exactly these bytes.
        expect(onDisk.equals(Buffer.from(normalized.get(item.path)?.content ?? "")), item.path).toBe(true);
        expect(item.content_hash).toBe(sha256(onDisk));
        expect(item.size_bytes).toBe(onDisk.byteLength);
      }
    }, 120_000);

    it("reconnecting another Microsoft account is refused as different_account", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture);
      const before = await manifestOf(fixture);
      expect(before.items).toHaveLength(LANDED.length);
      const token = await storedAccessToken(fixture, connectionId);

      const flow = await startReauthorize(fixture, connectionId);
      graph.me = { ...graph.me, id: "outlook-e2e-user-0002" };

      expect(await travel(flow)).toBe(`${TEST_PUBLIC_ORIGIN}/app/sources/${connectionId}?connect=failed&reason=different_account&vault=${fixture.scope.vaultId}`);
      expect(await connectionRow(connectionId)).toMatchObject({ state: "active", provider_account_id: ACCOUNT });
      expect(await storedAccessToken(fixture, connectionId)).toBe(token);
      expect(await manifestOf(fixture)).toEqual(before);
    }, 120_000);
  });

  // ── One Microsoft account, both Sources  ──────────────────────────────────────────────

  describe("one Microsoft account, both Sources", () => {
    it("mail and calendar of one Microsoft account are two Connections that spend one bucket", async () => {
      // The one lane both declare.
      for (const plugin of [defineOutlookMailSource(), defineOutlookCalendarSource()]) expect(plugin.budget, plugin.sourceType).toEqual({ [GRAPH_API_HOST]: OUTLOOK_BUDGET });
      const fixture = await enrol();
      const shared = budgetKeyOf({ quota: OUTLOOK_BUDGET.quota, providerAccountId: ACCOUNT });
      const own = (connectionId: string): string => budgetKeyOf({ quota: OUTLOOK_BUDGET.quota, providerAccountId: connectionScopedBudgetAccount(connectionId) });
      // `RedisRequestBudget`'s key: this deploy's prefix, then `<quota>:<provider account>`.
      const bucket = `${api.queuePrefix}:budget:${shared}`;
      const redis = new Redis(testRedisUrl(), { maxRetriesPerRequest: null });
      const spend = vi.spyOn(api.app.get<RequestBudget>(REQUEST_BUDGET), "spend");
      const spentSince = (from: number): Set<string> => new Set(spend.mock.calls.slice(from).map(([key]) => budgetKeyOf(key)));
      try {
        const mailId = await connect(fixture);
        const mailSpent = spentSince(0);
        const mailAt = Number(await redis.hget(bucket, "at"));
        const from = spend.mock.calls.length;
        tokenFields.scope = CALENDAR_SCOPE;
        const calendarId = await connect(fixture, CALENDAR_UNDER_TEST);

        expect(calendarId).not.toBe(mailId);
        for (const id of [mailId, calendarId]) expect(await connectionRow(id), id).toMatchObject({ state: "active", provider_account_id: ACCOUNT });
        // Each first read spent the account's bucket. Only the consent's `GET /me`, before the account is known,
        // spends a bucket of the Connection's own.
        expect(mailSpent).toEqual(new Set([own(mailId), shared]));
        expect(spentSince(from)).toEqual(new Set([own(calendarId), shared]));
        // In Redis it is one hash, and the calendar's read spent from it after the mail's.
        expect(mailAt).toBeGreaterThan(0);
        expect(Number(await redis.hget(bucket, "at"))).toBeGreaterThan(mailAt);
      } finally {
        spend.mockRestore();
        redis.disconnect();
      }
    }, 120_000);
  });

  // ── What the vendored Source left  ─────────────────────────────────────────────────────

  describe("a Connection the vendored Source left, renewed with our client", () => {
    it("⚠ a Connection left by the vendored Source: the token endpoint answers invalid_grant to its refresh token → needs_reconnect, and the provider account stays", async () => {
      const fixture = await enrol();
      const connectionId = await aVendoredConnection(fixture);
      const before = await manifestRowsOf(fixture);
      const asked = identity.tokenRequests.length;

      // The token endpoint never issued this refresh token to our client: `invalid_grant`, as for a revoked grant.
      await pulse(fixture);

      const renewals = identity.tokenRequests.slice(asked);
      expect(renewals).toHaveLength(1);
      // Our client, not the one in the document, with the person's refresh token.
      expect(renewals[0]).toMatchObject({ grant_type: "refresh_token", refresh_token: VENDORED.refreshToken, client_id: CLIENT.id, client_secret: CLIENT.secret });
      expect(await connectionRow(connectionId)).toMatchObject({ state: "needs_reconnect", provider_account_id: ACCOUNT });
      expect(await manifestRowsOf(fixture)).toEqual(before);
    }, 120_000);

    it("⚠ a Connection left by the vendored Source: the token endpoint answers invalid_client → the Connection stays active, its read fails and nothing is deleted — the case the release closes by disconnecting such Connections first", async () => {
      const fixture = await enrol();
      const connectionId = await aVendoredConnection(fixture);
      const before = await manifestRowsOf(fixture);
      expect(before).toHaveLength(1);
      const asked = identity.tokenRequests.length;
      identity.answerNextToken({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ error: "invalid_client", error_description: "Client authentication failed." }),
      });

      await pulse(fixture);

      const renewals = identity.tokenRequests.slice(asked);
      expect(renewals).toHaveLength(1);
      expect(renewals[0]).toMatchObject({ grant_type: "refresh_token", refresh_token: VENDORED.refreshToken, client_id: CLIENT.id });
      const row = await connectionRow(connectionId);
      expect(row).toMatchObject({ state: "active", provider_account_id: ACCOUNT, last_read_outcome: "renewal" });
      expect(row?.last_read_failed_at).not.toBeNull();
      expect(await manifestRowsOf(fixture)).toEqual(before);
      // Nothing was renewed: the next read meets the same refused token.
      expect(await storedAccessToken(fixture, connectionId)).toBe(VENDORED.accessToken);
    }, 120_000);
  });
});

/** Its own boot, because the OAuth clients are read once, at boot. */
describeIntegration("Outlook on a server without the microsoft pair", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
  }, 60_000);

  afterAll(async () => {
    await api?.close();
    await google?.close();
  });

  it("without the microsoft pair both Sources are not_configured", async () => {
    const id = newUuidV7();
    const fixture = await createTestAccount({ api, google, schema, identity: { sub: `outlook-unconfigured-${id}`, email: `outlook-unconfigured-${id}@example.com` } });

    const catalog = catalogResponseSchema.parse(await (await asBrowser(api, fixture, "GET", "/api/dashboard/catalog")).json());

    for (const sourceType of [OUTLOOK_MAIL_SOURCE_TYPE, OUTLOOK_CALENDAR_SOURCE_TYPE]) {
      expect(catalog.sources.find((source) => source.source_type === sourceType), sourceType).toMatchObject({
        available: false,
        unavailable_reason: "not_configured",
      });
    }
  }, 60_000);
});
