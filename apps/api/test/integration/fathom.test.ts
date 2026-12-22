import { createHash } from "node:crypto";
import {
  createConnectionResponseSchema,
  dashboardConnectionsResponseSchema,
  disconnectResponseSchema,
} from "@moat8/contract";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CredentialStore } from "../../src/modules/connections/credential-store.js";
import type { Entity } from "../../src/modules/ingestion/entity.js";
import type { RequestBudgetDeclarations } from "../../src/modules/ingestion/request-budget.js";
import type { CensusExtractor, SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { SourceRuntime } from "../../src/modules/ingestion/source-runtime.js";
import { type FathomConfig } from "../../src/modules/ingestion/sources/fathom/config.js";
import { defineFathomSource } from "../../src/modules/ingestion/sources/fathom/fathom.js";
import { type FathomMeeting } from "../../src/modules/ingestion/sources/fathom/fathom-api.js";
import { renderFathomMeeting } from "../../src/modules/ingestion/sources/fathom/normalizer.js";
import { projectFathomMeeting } from "../../src/modules/ingestion/sources/fathom/projection.js";
import type { FathomMeetingRaw, FathomPart } from "../../src/modules/ingestion/sources/fathom/raw.js";
import { fathomAgeBand } from "../../src/modules/ingestion/sources/fathom/version.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { readsSettled } from "../support/queue.js";
import { type FakeFathom, type FakeFathomMeetingInput, startFakeFathom } from "../support/fake-fathom.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { GOLDEN_SUMMARY, GOLDEN_TRANSCRIPT, aFathomListedMeeting } from "../support/fathom-meeting.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **Fathom, end to end: connect through the real OAuth callback → read → export → Manifest →
 * Delivery Buffer → a Device's disk → deletion**.
 *
 * Everything in that sentence is the real component. The connect is the real
 * `POST /api/dashboard/connections` → the provider's consent page → the real `/api/oauth/callback`,
 * whose code exchange goes to the fake Fathom's Doorkeeper and whose `providerAccount` is the
 * shipped plugin's own — Fathom's `user_id`, read off the token response and nothing else. The read
 * is `RefreshConsumer` → `RefreshService` → `SourceRuntime` → the Fathom census → the version diff
 * against real `manifest_files` rows → `fetchObject`; the paths are the real `Exporter`'s; the bytes
 * a Device receives are the Delivery Buffer's; a deletion is `ReconciliationService` behind the
 * census's permit. Only *Fathom* is fake, and `support/fake-fathom.ts` says what that leaves
 * unproven — **read its header before reading a green run here as evidence about `fathom.ai`**.
 *
 * ## What this file holds that the others do not
 *
 * - `fathom-source.test.ts` drives the plugin through the runtime with no database, so every census
 *   entry compares unequal, and it cannot reach the OAuth callback at all.
 * - `fathom-read.test.ts` has the database and the version diff, but it seeds its Connections past
 *   the consent and asserts Manifest rows — never a Device's bytes. It owns the band's "and not
 *   before", the empty walk, the forgotten cursor, a meeting vanishing between census and fetch, and
 *   the heavy-401 races inside one process; nothing here repeats them.
 * - `connect-path.test.ts` proves the OAuth flow on test plugins; here the plugin is Fathom's.
 *
 * ## The six overrides this file makes, and why none of them is cheating
 *
 * 1. **The plugin is built against the fake Fathom's endpoints and a clock this file holds** — the
 *    two parameters `fathom.ts` has for exactly this. The clock stands still except where a test
 *    moves a meeting into its next age band.
 * 2. **It is registered under its own `sourceType`, and its Entities are stamped with it**, for the
 *    reason `slack.test.ts` gives: the real plugin is already registered under `fathom`, and the
 *    runtime looks stored versions up under `plugin.sourceType`, so an unstamped copy would re-fetch
 *    every meeting on every read and every "was not fetched again" below would prove nothing. Paths
 *    are the shipped ones — `FATHOM_CORPUS_SEGMENT` is its own constant.
 * 3. **Its two OAuth endpoints are the fake's**, spread over the real declaration — scopes, client
 *    key, the absent authorize extras and `permissionsUrl: null` are Fathom's own. The app boots with
 *    the fake's client pair as `FATHOM_SOURCE_*`, so the client registry's `fathom` row is what the
 *    callback and every renewal authenticate with. The real plugin's consent URL is asserted too,
 *    unfollowed, because `fathom.video` is not reachable from here.
 * 4. ⚠ **The pacing is lifted, on both sides**, as in `fathom-read.test.ts`: refills a hundred times
 *    Fathom's, and the fake's windows as wide. The heavy lane at eight a minute would make each
 *    scenario wait minutes; `fathom-source.test.ts` proves it at Fathom's real ten a window. The lane
 *    *keys* are the real ones.
 * 5. ⚠ **One test moves the process's `Date.now()`**, thirty-one minutes inside a body pass, because the
 *    runtime's thirty-minute body budget reads it and has no other seam. See that test for what else
 *    reads the spied clock and why none of it matters; this file's own polls time themselves on
 *    `performance.now()` for the same reason.
 * 6. **`api`'s copy can hold its `fetchObject`s** (`holdFetches`) until a test releases them — the
 *    window, between a census on one access token and the body pass that spends it, in which another
 *    process renews. The fetch itself is the plugin's, untouched; `credential-renewal.test.ts` parks
 *    its test plugin the same way.
 *
 * Between two reads of one Connection the attempt stamps are moved back two hours rather than
 * waited for — Fathom's fifteen-minute floor is real here, and `slack.test.ts`'s `ageTheLastAttempt`
 * argues why moving the stamps is the honest way past it.
 */

/** The key the copy under test registers under — see the header. */
const FATHOM_UNDER_TEST = "fathom_under_test";
/** The person every consent names. Its own number, so no other file's budget bucket is shared. */
const USER_ID = 4_025_000;
const ACCOUNT = String(USER_ID);
/** The plugin's clock at every read that does not move it. */
const T0 = Date.parse("2026-09-11T10:00:00Z");
/** The fake Fathom's OAuth client, which the app boots with as its `FATHOM_SOURCE_*` pair. */
const FATHOM_CLIENT = { id: "fathom-end-to-end-client", secret: "fathom-end-to-end-secret" };
/** What the person types into the connect screen's one field. */
const TYPED_NAME = "Fathom 1";

const NOT_FINISHED = "_Fathom has not finished the transcript yet._";
const NOT_SHARED = "_Fathom does not share the transcript with you._";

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

/** The heavy lane's arithmetic is `fathom-source.test.ts`'s; here only the keys matter. */
function unpaced(budget: RequestBudgetDeclarations): RequestBudgetDeclarations {
  return Object.fromEntries(
    Object.entries(budget).map(([key, declaration]) => [key, { ...declaration, refillPerMinute: declaration.refillPerMinute * 100 }]),
  );
}

/** A promise a test opens and closes: `arrived` settles when the first caller is being held. */
interface Gate {
  readonly arrived: Promise<void>;
  release(): void;
}

describeIntegration("Fathom, end to end", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let fake: FakeFathom;
  /** The process whose `RefreshConsumer` reads — the one a Device's pulse reaches. */
  let api: TestApi;
  /** A second process over the same database, consuming nothing: the one that renews mid-read. */
  let other: TestApi;
  /** The plugin's clock — the census's pass start and every fetch's band. */
  let clockMs = T0;
  /** While set, every `fetchObject` in `api`'s copy reports in, then waits for it to settle. */
  let fetchHold: { readonly reportArrival: () => void; readonly released: Promise<void> } | undefined;

  /**
   * Holds every `fetchObject` in `api`'s copy until `release()` — a read that has walked the census
   * on its Credential and is about to spend it in the body pass [override 6 in the header].
   */
  const holdFetches = (): Gate => {
    let reportArrival = (): void => {};
    const arrived = new Promise<void>((resolve) => {
      reportArrival = resolve;
    });
    let release = (): void => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    fetchHold = { reportArrival, released };
    return {
      arrived,
      release: () => {
        fetchHold = undefined;
        release();
      },
    };
  };

  /** The copy under test. `api` registers the one that `holdFetches` can hold; `other` does not. */
  const underTest = (holdable: boolean): SourcePlugin => {
    const real = defineFathomSource(fake.endpoints, () => clockMs);
    const extractor = real.extractor as CensusExtractor<FathomConfig, FathomMeetingRaw>;
    const stamped: CensusExtractor<FathomConfig, FathomMeetingRaw> = {
      ...extractor,
      fetchObject: async (session, context, ref): Promise<Entity<FathomMeetingRaw>> => {
        const hold = holdable ? fetchHold : undefined;
        if (hold) {
          hold.reportArrival();
          await hold.released;
        }
        return { ...(await extractor.fetchObject(session, context, ref)), sourceType: FATHOM_UNDER_TEST };
      },
    };
    return {
      ...real,
      sourceType: FATHOM_UNDER_TEST,
      instructions: undefined,
      authKind: { ...real.authKind, authorizationEndpoint: fake.authorizationEndpoint, tokenEndpoint: fake.tokenEndpoint },
      extractor: stamped,
      budget: unpaced(real.budget),
    } as SourcePlugin;
  };

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    fake = await startFakeFathom({
      userId: USER_ID,
      clientId: FATHOM_CLIENT.id,
      clientSecret: FATHOM_CLIENT.secret,
      limits: { light: 100_000, heavy: 100_000 },
    });
    const env = { FATHOM_SOURCE_CLIENT_ID: FATHOM_CLIENT.id, FATHOM_SOURCE_CLIENT_SECRET: FATHOM_CLIENT.secret };
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env });
    other = await bootApi({ schema: schema.name, googleUrl: google.url, env });

    api.app.get(SourceRegistry).register(underTest(true));
    other.app.get(SourceRegistry).register(underTest(false));

    expect(api.app.get(RefreshConsumer).start()).toBe(true);
  }, 60_000);

  beforeEach(() => {
    fake.reset();
    fake.doorkeeper.userId = USER_ID;
    clockMs = T0;
    fetchHold = undefined;
  });

  afterAll(async () => {
    // In reverse: each `close()` restores the environment its boot found.
    await other?.close();
    await api?.close();
    await fake?.close();
    await google?.close();
  });

  let seq = 0;
  const enrol = async (): Promise<TestAccountFixture> => {
    seq += 1;
    api.resetRegistrationLimit();
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `fathom-${seq}-${newUuidV7()}`, email: `fathom-${seq}@example.com` },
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

  /** The per-flow cookie `POST /connections` and `/reauthorize` set: a flow is bound to its browser. */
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

  /** The connect screen's Continue: the name typed, no config, a consent URL back. */
  const startConnect = async (fixture: TestAccountFixture, sourceType = FATHOM_UNDER_TEST): Promise<Flow> => {
    const response = await asBrowser(fixture, "POST", "/api/dashboard/connections", {
      source_type: sourceType,
      typed_name: TYPED_NAME,
      config: {},
    });
    expect(response.status).toBe(201);
    const body = createConnectionResponseSchema.parse(await response.json());
    return { connectionId: body.connection_id, authorizeUrl: body.authorize_url, cookie: flowCookieOf(response) };
  };

  /**
   * **The browser's two hops**: Fathom's consent page (clicked through at once), then the real
   * callback it redirects to, carrying the flow's cookie. Answers where the callback sent the browser.
   */
  const travel = async (flow: Flow): Promise<string | null> => {
    const consent = await fetch(flow.authorizeUrl, { redirect: "manual" });
    expect(consent.status).toBe(302);
    const landed = new URL(consent.headers.get("location") ?? "");
    expect(`${landed.origin}${landed.pathname}`).toBe(`${TEST_PUBLIC_ORIGIN}/api/oauth/callback`);
    const callback = await fetch(`${api.baseUrl}${landed.pathname}${landed.search}`, {
      redirect: "manual",
      headers: { cookie: flow.cookie },
    });
    expect(callback.status).toBe(302);
    return callback.headers.get("location");
  };

  const connect = async (fixture: TestAccountFixture): Promise<string> => {
    const flow = await startConnect(fixture);
    expect(await travel(flow)).toBe(`${TEST_PUBLIC_ORIGIN}/app/sources/${flow.connectionId}?connect=ok&vault=${fixture.scope.vaultId}`);
    return flow.connectionId;
  };

  const connectionRow = async (connectionId: string) =>
    (
      await schema.query<{
        state: string;
        provider_account_id: string | null;
        path_name: string | null;
        account_label: string | null;
      }>(
        "select state, provider_account_id, path_name, account_label from connections where id = $1",
        [connectionId],
      )
    ).rows[0];

  const connectionsIn = async (scope: VaultScope): Promise<number> =>
    (await schema.query("select 1 from connections where vault_id = $1", [scope.vaultId])).rows.length;

  const pulse = async (fixture: TestAccountFixture): Promise<void> => {
    const response = await fixture.client.post("/api/device/pulse", { manifest_version: null });
    expect(response.status).toBe(200);
  };

  const manifestNow = async (fixture: TestAccountFixture): Promise<ManifestPage> =>
    (await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage;

  /**
   * Polls the Manifest until `wanted` holds; a timeout names the Vault's last refresh error. The
   * polls time themselves on `performance.now()`, because one test moves `Date.now()`.
   */
  const manifestUntil = async (
    fixture: TestAccountFixture,
    wanted: (page: ManifestPage) => boolean,
    describeWanted: string,
  ): Promise<ManifestPage> => {
    const deadline = performance.now() + 40_000;
    for (;;) {
      const page = await manifestNow(fixture);
      if (page.manifest_version !== "0" && wanted(page)) return page;
      if (performance.now() > deadline) {
        throw new Error(
          `the Manifest never ${describeWanted}; it holds ${page.items.length} file(s): ` +
            `${page.items.map((item) => item.path).join(", ")}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };

  const manifestOnceItHas = (fixture: TestAccountFixture, files: number): Promise<ManifestPage> =>
    manifestUntil(fixture, (page) => page.items.length === files, `held ${files} file(s)`);

  /** A first read: pulsed, and waited for until the refresh job has landed. */
  const readOnce = async (fixture: TestAccountFixture): Promise<void> => {
    await pulse(fixture);
    await readsSettled(api.queuePrefix);
  };

  /** Fifteen minutes of wall clock without the wall clock — see the header. */
  const readAgain = async (fixture: TestAccountFixture, connectionId: string): Promise<void> => {
    await schema.query(
      `update connections
          set last_read_at = last_read_at - interval '2 hours',
              last_read_failed_at = last_read_failed_at - interval '2 hours'
        where id = $1`,
      [connectionId],
    );
    await readOnce(fixture);
  };

  /** The bytes a Device receives for one path — the Delivery Buffer's own answer. */
  const download = async (fixture: TestAccountFixture, path: string): Promise<Buffer> => {
    const response = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(path)}`);
    expect(response.status).toBe(200);
    return Buffer.from(await response.arrayBuffer());
  };

  const pathsOf = (page: ManifestPage): string[] => page.items.map((item) => item.path).sort();

  const rowsOf = async (connectionId: string) =>
    (
      await schema.query<{ source_object_id: string; path: string; source_version: string | null; content_hash: string | null; updated_at: Date }>(
        "select source_object_id, path, source_version, content_hash, updated_at from manifest_files where connection_id = $1 order by path",
        [connectionId],
      )
    ).rows;

  const readFailedAt = async (connectionId: string): Promise<Date | null | undefined> =>
    (
      await schema.query<{ last_read_failed_at: Date | null }>("select last_read_failed_at from connections where id = $1", [
        connectionId,
      ])
    ).rows[0]?.last_read_failed_at;

  function aMeeting(recordingId: number, createdAt: string, extra: Partial<FakeFathomMeetingInput> = {}): FakeFathomMeetingInput {
    return {
      ...aFathomListedMeeting({ recording_id: recordingId, created_at: createdAt, url: `https://fathom.video/calls/${recordingId}` }),
      transcriptSegments: GOLDEN_TRANSCRIPT,
      summaryMarkdown: GOLDEN_SUMMARY,
      ...extra,
    };
  }

  /** `fathom/<user_id>/<yyyy>/<mm>/<yyyy-mm-dd> <title>__<recording_id>-<created_at>.md`. */
  const pathOf = (meeting: FakeFathomMeetingInput): string => {
    const at = meeting.created_at;
    const id = `${meeting.recording_id}-${at.replaceAll("-", "").replaceAll(":", "")}`;
    return `fathom/${ACCOUNT}/${at.slice(0, 4)}/${at.slice(5, 7)}/${at.slice(0, 10)} ${meeting.title}__${id}.md`;
  };

  const PRESENT_TRANSCRIPT: FathomPart<typeof GOLDEN_TRANSCRIPT> = { state: "present", content: GOLDEN_TRANSCRIPT };
  const PRESENT_SUMMARY: FathomPart<string> = { state: "present", content: GOLDEN_SUMMARY };

  /** The Normalizer's bytes for a seeded meeting, fetched at `atMs` with the parts it found. */
  const normalizedAt = (
    meeting: FakeFathomMeetingInput,
    atMs: number,
    transcript: FathomMeetingRaw["transcript"] = PRESENT_TRANSCRIPT,
    summary: FathomMeetingRaw["summary"] = PRESENT_SUMMARY,
  ): Buffer =>
    Buffer.from(
      renderFathomMeeting({
        recordingId: meeting.recording_id,
        account: ACCOUNT,
        listing: projectFathomMeeting(meeting as FathomMeeting),
        transcript,
        summary,
        band: fathomAgeBand(meeting.created_at, atMs),
      }),
      "utf8",
    );

  const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

  // ── 1. Connecting through Fathom's own consent screen  ─────────────────────

  describe("connecting through Fathom's consent screen and the real callback", () => {
    it("connects on the token response's user_id, under the name the person typed, and shows no account", async () => {
      const fixture = await enrol();

      const connectionId = await connect(fixture);

      // ⚠ The account is Fathom's `user_id`, as a decimal string — read off the code exchange's
      // response by the shipped `providerAccount`, with no call to Fathom's API at all.
      expect(await connectionRow(connectionId)).toEqual({
        state: "active",
        provider_account_id: ACCOUNT,
        // ⚠ The typed name is the card's second line and **nothing else**: Fathom files its meetings
        // under the account id alone, so no folder of its carries a name and the frozen column stays
        // empty.
        path_name: null,
        account_label: TYPED_NAME,
      });
      expect(fake.requests.filter((request) => request.bucket !== "none")).toEqual([]);

      // ⚠ And the card says the name, never the number: Fathom's account is not readable, so the
      // typed name is the whole of its `account_label`.
      const cards = dashboardConnectionsResponseSchema.parse(
        await (await asBrowser(fixture, "GET", "/api/dashboard/connections")).json(),
      ).connections;
      expect(cards.find((card) => card.id === connectionId)).toMatchObject({ source_name: "Fathom", account_label: TYPED_NAME });
    }, 60_000);

    it("⚠ refuses a connect with no name 409 name_required, before the consent screen, and writes nothing", async () => {
      // Fathom's provider names no account, so the person's name is the only thing the card can say;
      // the form asks, and the redirect create now requires the answer rather than accepting silence.
      const fixture = await enrol();
      const before = fake.requests.length;

      const response = await asBrowser(fixture, "POST", "/api/dashboard/connections", {
        source_type: FATHOM_UNDER_TEST,
        config: {},
      });

      expect(response.status).toBe(409);
      expect(((await response.json()) as { details?: { reason?: unknown } }).details?.reason).toBe("name_required");
      // No flow cookie, no `state` record, no row — and nothing asked of Fathom.
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(fake.requests.length).toBe(before);
      expect(await connectionsIn(fixture.scope)).toBe(0);
      const { rows } = await schema.query("select 1 from oauth_states s join connections c on c.id = s.connection_id where c.vault_id = $1", [
        fixture.scope.vaultId,
      ]);
      expect(rows).toEqual([]);
    }, 60_000);

    it("⚠ fails closed on a token response with no positive integer user_id — provider_error, nothing stored", async () => {
      // An empty identity would match every other unidentified Connection in the guards, merge two
      // people's budget buckets and put two people's meetings under one path.
      const fixture = await enrol();

      for (const userId of [undefined, 0, 1.5, ACCOUNT]) {
        const flow = await startConnect(fixture);
        fake.doorkeeper.userId = userId;

        const landed = await travel(flow);

        expect(landed, JSON.stringify(userId)).toBe(`${TEST_PUBLIC_ORIGIN}/app/?connect=failed&reason=provider_error`);
        expect(await api.app.get(CredentialStore).open(fixture.scope, flow.connectionId)).toBeUndefined();
        expect(await connectionsIn(fixture.scope)).toBe(0);
      }
    }, 60_000);

  });

  // ── 2. The walk ────────────────────────────────────────────────────────────────────────────────

  describe("connect → read → export → Manifest → Buffer → the Device's disk", () => {
    it("lands every meeting as the Normalizer's bytes — finished, not yet finished, and one Fathom will not share", async () => {
      const finished = aMeeting(401, "2026-08-01T10:00:00Z");
      // One minute old at the read: Fathom has not produced its transcript yet.
      const fresh = aMeeting(402, "2026-09-11T09:59:00Z", { transcriptSegments: [] });
      // Its transcript answers `401` to a live access token — the same bytes as a dead one.
      const refusing = aMeeting(403, "2026-08-02T10:00:00Z");
      for (const meeting of [finished, fresh, refusing]) fake.add(meeting);
      fake.answerPart(403, "transcript", 401);

      const fixture = await enrol();
      const connectionId = await connect(fixture);
      await readOnce(fixture);
      const page = await manifestOnceItHas(fixture, 3);

      // ⚠ One file per meeting, under the account's own segment, dated by `created_at`.
      expect(pathsOf(page)).toEqual([pathOf(finished), pathOf(refusing), pathOf(fresh)]);
      // A Device is served four fields and no more.
      expect(Object.keys(page.items[0] ?? {}).sort()).toEqual(["content_hash", "kind", "path", "size_bytes"]);
      expect(page.items.map((item) => item.kind)).toEqual(["meeting", "meeting", "meeting"]);

      const expected: [FakeFathomMeetingInput, Buffer][] = [
        [finished, normalizedAt(finished, T0)],
        [fresh, normalizedAt(fresh, T0, { state: "notReady" })],
        [refusing, normalizedAt(refusing, T0, { state: "refused" })],
      ];
      for (const [meeting, bytes] of expected) {
        const line = page.items.find((item) => item.path === pathOf(meeting));
        const onDisk = await download(fixture, pathOf(meeting));
        // ⚠⚠ **Byte for byte the Normalizer's** — the Delivery Buffer's bytes are what it wrote, and
        // the Manifest's hash and size are of exactly these.
        expect(onDisk.equals(bytes), pathOf(meeting)).toBe(true);
        expect(line?.content_hash).toBe(sha256(onDisk));
        expect(line?.size_bytes).toBe(onDisk.byteLength);
      }
      expect((await download(fixture, pathOf(fresh))).toString("utf8")).toContain(NOT_FINISHED);
      expect((await download(fixture, pathOf(refusing))).toString("utf8")).toContain(NOT_SHARED);

      // ⚠ **And one Meeting Fathom will not share did not end the Connection**: its `401` was
      // re-checked against the listing, the access token read it, so the part is refused and nothing
      // was renewed.
      expect((await connectionRow(connectionId))?.state).toBe("active");
      expect(await readFailedAt(connectionId)).toBeNull();
      expect(fake.fetchCallsOf(403, refusing.created_at)).toEqual(["lookup 200", "transcript 401", "lookup 200", "summary 200"]);
      expect(fake.tokenCalls()).toBe(1); // the consent's code exchange, and no renewal
    }, 90_000);

  });

  // ── 3. What a second read does ─────────────────────────────────────────────────────────────────

  describe("the Vault mirrors what Fathom shows the person now", () => {
    it("⚠⚠ takes a meeting deleted in Fathom, or no longer shared, off the Device on the next read", async () => {
      const kept = aMeeting(601, "2026-08-01T10:00:00Z");
      const deleted = aMeeting(602, "2026-08-02T10:00:00Z");
      const unshared = aMeeting(603, "2026-08-03T10:00:00Z");
      for (const meeting of [kept, deleted, unshared]) fake.add(meeting);

      const fixture = await enrol();
      const connectionId = await connect(fixture);
      await readOnce(fixture);
      const before = await manifestOnceItHas(fixture, 3);
      const keptBefore = (await rowsOf(connectionId)).find((row) => row.path === pathOf(kept));

      // Two causes the Source does not tell apart: both leave the listing.
      fake.remove(602);
      fake.unshare(603);
      await readAgain(fixture, connectionId);

      const after = await manifestOnceItHas(fixture, 1);
      expect(pathsOf(after)).toEqual([pathOf(kept)]);
      // A deletion is a mutation, so the version moved — which is how a Device learns to unlink.
      expect(BigInt(after.manifest_version)).toBeGreaterThan(BigInt(before.manifest_version));
      // And the meeting that stayed was not fetched again: its version compared equal.
      expect((await rowsOf(connectionId)).find((row) => row.path === pathOf(kept))).toEqual(keptBefore);
      expect(fake.fetchCallsOf(601, kept.created_at)).toEqual(["lookup 200", "transcript 200", "summary 200"]);
    }, 90_000);

    it("⚠⚠ moves a renamed meeting's file, with nothing duplicated and nothing orphaned", async () => {
      const renamed = aMeeting(701, "2026-08-04T10:00:00Z");
      const untouched = aMeeting(702, "2026-08-05T10:00:00Z");
      fake.add(renamed);
      fake.add(untouched);

      const fixture = await enrol();
      const connectionId = await connect(fixture);
      await readOnce(fixture);
      await manifestOnceItHas(fixture, 2);
      const untouchedBefore = (await rowsOf(connectionId)).find((row) => row.path === pathOf(untouched));

      // A title is in the projection, so the rename moves the digest.
      fake.update(701, { title: "Quarterly review" });
      const moved = { ...renamed, title: "Quarterly review" };
      await readAgain(fixture, connectionId);

      const after = await manifestUntil(fixture, (page) => pathsOf(page).includes(pathOf(moved)), "moved the renamed meeting");
      // ⚠ The Manifest upserts by identity: the row moved to the new path, and the old path is gone.
      expect(pathsOf(after)).toEqual([pathOf(moved), pathOf(untouched)].sort());
      const rows = await rowsOf(connectionId);
      expect(rows.map((row) => row.source_object_id).sort()).toEqual(["701-20260804T100000Z", "702-20260805T100000Z"]);
      expect(new Set(rows.map((row) => row.path)).size).toBe(rows.length);
      expect((await download(fixture, pathOf(moved))).equals(normalizedAt(moved, T0))).toBe(true);
      // And the other meeting's row is byte for byte the one that was there.
      expect(rows.find((row) => row.path === pathOf(untouched))).toEqual(untouchedBefore);
    }, 90_000);
  });

});
