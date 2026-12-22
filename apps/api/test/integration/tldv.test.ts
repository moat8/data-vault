import { createHash } from "node:crypto";
import {
  type PrepareResponseWire,
  catalogResponseSchema,
  connectWithTokenResponseSchema,
  dashboardConnectionsResponseSchema,
  disconnectResponseSchema,
  prepareResponseSchema,
} from "@moat8/contract";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sanitiseLeaf } from "../../src/modules/export/path-rules.js";
import type { Entity } from "../../src/modules/ingestion/entity.js";
import type { RequestBudgetDeclarations } from "../../src/modules/ingestion/request-budget.js";
import type { CensusExtractor, SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { TLDV_SOURCE_TYPE, type TldvConfig } from "../../src/modules/ingestion/sources/tldv/config.js";
import { renderTldvMeeting } from "../../src/modules/ingestion/sources/tldv/normalizer.js";
import { TLDV_CORPUS_SEGMENT } from "../../src/modules/ingestion/sources/tldv/paths.js";
import { projectTldvMeeting } from "../../src/modules/ingestion/sources/tldv/projection.js";
import type { TldvMeetingRaw } from "../../src/modules/ingestion/sources/tldv/raw.js";
import { defineTldvSource } from "../../src/modules/ingestion/sources/tldv/tldv.js";
import type { TldvMeeting } from "../../src/modules/ingestion/sources/tldv/tldv-api.js";
import { tldvAgeBand } from "../../src/modules/ingestion/sources/tldv/version.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { FAKE_TLDV_API_KEY, type FakeTldv, type FakeTldvMeetingInput, startFakeTldv } from "../support/fake-tldv.js";
import { prepareJobsFor, readsSettled } from "../support/queue.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";
import { GOLDEN_DURATION_SECONDS, GOLDEN_NOTES_MARKDOWN, GOLDEN_TRANSCRIPT } from "../support/tldv-meeting.js";

/**
 * **tl;dv, end to end: paste a key → read → export → Manifest → Delivery Buffer → a Device's disk →
 * deletion → a swept file rebuilt on demand**.
 *
 * Everything in that sentence is the real component. The connect is the real
 * `POST /api/dashboard/connections/token` — the paste form's own route, carrying the name the person
 * typed — whose probe is the shipped plugin's `GET /meetings?limit=1` and whose `providerAccount` is
 * the sha-256 of the pasted key. The read is a Device's pulse → `RefreshConsumer` → `RefreshService`
 * → `SourceRuntime` → the tl;dv census → the version diff against real `manifest_files` rows →
 * `fetchObject`; the paths are the real `Exporter`'s; the bytes a Device receives are the Delivery
 * Buffer's; a deletion is `ReconciliationService` behind the census's permit. Only *tl;dv* is fake,
 * and `support/fake-tldv.ts` says what that leaves unproven — **read its header before reading a
 * green run here as evidence about `pasta.tldv.io`**.
 *
 * ## ⚠⚠ The last section is the reason this Source exists
 *
 * The prototype emptied a file's bytes 24 hours after export and re-wrote them only when the meeting
 * happened to be re-read: on 2026-09-03, 2 429 of 2 512 tl;dv files on stage were empty and one
 * Device drew ~176 000 *content purged* answers in 21 hours. tl;dv serves one meeting by id, so a
 * file can always be rebuilt — the prototype never wired it. *Restore* below is that wiring, driven
 * the way a Device drives it: the Buffer's real sweep takes the bytes, the Device's download misses,
 * `POST /api/device/prepare` queues the repair, and three calls to tl;dv put the same bytes back.
 *
 * ## What this file holds that the others do not
 *
 * - `tldv-source.test.ts` drives the plugin through the runtime with no database, so every census
 *   entry compares unequal, and it never reaches a connect route or a Device.
 * - `tldv-read.test.ts` has the database and the version diff, but it seeds its Connections past the
 *   paste and asserts Manifest rows — never a Device's bytes, and never a prepare. It owns the band's
 *   "and not before", the empty walk, the `distinct < total` guard, a meeting vanishing between
 *   census and fetch, and the dead-key re-check; nothing here repeats them.
 * - `connect-path.test.ts` proves `not_repairable` and the paste route on test plugins; here the
 *   plugin is tl;dv's own.
 *
 * ## The four overrides this file makes, and why none of them is cheating
 *
 * 1. **The plugin is built against the fake tl;dv's endpoints and a clock this file holds** — the two
 *    parameters `tldv.ts` has for exactly this. The clock stands still except where a test moves a
 *    meeting into its next age band.
 * 2. **It is registered under its own `sourceType`, and its Entities are stamped with it**, for the
 *    reason `tldv-read.test.ts` gives: the real plugin is already registered under `tldv`, and the
 *    runtime looks stored versions up under `plugin.sourceType`, so an unstamped copy would re-fetch
 *    every meeting on every read and every *"was not fetched again"* below would prove nothing. Paths
 *    are the shipped ones — `TLDV_CORPUS_SEGMENT` is its own constant.
 * 3. ⚠ **The pacing is lifted**: the lane's refill is a hundred times tl;dv's. 120 a minute on the
 *    shared Redis bucket would make each scenario wait minutes, and pacing is not what this file is
 *    about — `tldv-source.test.ts` proves the lane's arithmetic against the real declaration. The
 *    lane *key* is the real one, and so is the bucket it is keyed on: the key's own sha-256.
 * 4. ⚠ **One test moves the process's `Date.now()`**, thirty-one minutes inside a body pass, because the
 *    runtime's thirty-minute body budget reads it and has no other seam. See that test for what else
 *    reads the spied clock and why none of it matters; this file's own polls use `performance.now()`.
 *
 * Between two reads of one Connection the attempt stamps are moved back two hours rather than waited
 * for — tl;dv's fifteen-minute floor is real here, and `slack.test.ts`'s `ageTheLastAttempt` argues
 * why moving the stamps is the honest way past it.
 */

/** The key the copy under test registers under — see the header. */
const TLDV_UNDER_TEST = "tldv_under_test";
/** What the person types into the paste form's one name field. */
const TYPED_NAME = "tl;dv 1";
/** A colleague's key in the same Vault, and what they called their own Connection. */
const OTHER_KEY = "tldv-test-key-of-a-colleague";
const OTHER_NAME = "tl;dv 2";

const fingerprintOf = (key: string): string => createHash("sha256").update(key, "utf8").digest("hex");
const ACCOUNT = fingerprintOf(FAKE_TLDV_API_KEY);

/** `<the Connection's name>__<the fingerprint's first 12 hex>`. */
const segmentFor = (name: string, key: string): string => `${name}__${fingerprintOf(key).slice(0, 12)}`;
const ACCOUNT_SEGMENT = segmentFor(TYPED_NAME, FAKE_TLDV_API_KEY);

/** The plugin's clock at every read that does not move it. */
const T0 = Date.parse("2026-01-12T10:00:00Z");

const NOT_FINISHED = "_tl;dv has not finished the transcript yet._";
const TRANSCRIPT_NOT_SHARED = "_tl;dv does not share the transcript with you._";
const NOTES_NOT_SHARED = "_tl;dv does not share the notes with you._";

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

/** The lane's arithmetic is `tldv-source.test.ts`'s; here only the key matters. */
function unpaced(budget: RequestBudgetDeclarations): RequestBudgetDeclarations {
  return Object.fromEntries(
    Object.entries(budget).map(([key, declaration]) => [key, { ...declaration, refillPerMinute: declaration.refillPerMinute * 100 }]),
  );
}

/** Override 2: every Entity carries the copy's own `sourceType`, so the version diff is real. */
function stamped(extractor: CensusExtractor<TldvConfig, TldvMeetingRaw>): CensusExtractor<TldvConfig, TldvMeetingRaw> {
  return {
    ...extractor,
    fetchObject: async (session, context, ref): Promise<Entity<TldvMeetingRaw>> => ({
      ...(await extractor.fetchObject(session, context, ref)),
      sourceType: TLDV_UNDER_TEST,
    }),
  };
}

describeIntegration("tl;dv, end to end", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let fake: FakeTldv;
  let api: TestApi;
  /** The plugin's clock — the census's pass start and every fetch's band. */
  let clockMs = T0;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    fake = await startFakeTldv();
    api = await bootApi({ schema: schema.name, googleUrl: google.url });

    const real = defineTldvSource(fake.endpoints, () => clockMs);
    api.app.get(SourceRegistry).register({
      ...real,
      sourceType: TLDV_UNDER_TEST,
      instructions: undefined,
      extractor: stamped(real.extractor as CensusExtractor<TldvConfig, TldvMeetingRaw>),
      budget: unpaced(real.budget),
    } as SourcePlugin);

    // The worker's consumer, in process: it runs both the pulse's refresh job and the preparation job.
    expect(api.app.get(RefreshConsumer).start()).toBe(true);
  }, 60_000);

  beforeEach(() => {
    fake.reset();
    clockMs = T0;
  });

  afterAll(async () => {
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
      identity: { sub: `tldv-${seq}-${newUuidV7()}`, email: `tldv-${seq}@example.com` },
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

  /** The paste form's Connect: the name first, the key last, and `config: {}` between them. */
  const paste = (fixture: TestAccountFixture, body: Record<string, unknown>): Promise<Response> =>
    asBrowser(fixture, "POST", "/api/dashboard/connections/token", {
      source_type: TLDV_UNDER_TEST,
      config: {},
      ...body,
    });

  const connect = async (
    fixture: TestAccountFixture,
    key: string = FAKE_TLDV_API_KEY,
    displayName: string = TYPED_NAME,
  ): Promise<string> => {
    const response = await paste(fixture, { token: key, typed_name: displayName });
    expect(response.status).toBe(201);
    return connectWithTokenResponseSchema.parse(await response.json()).connection_id;
  };

  const refusalOf = async (response: Response): Promise<string> => {
    const body = (await response.json()) as { details?: { reason?: unknown } };
    return String(body.details?.reason);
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

  const cursorOf = async (connectionId: string): Promise<string | null> =>
    (await schema.query<{ cursor: string | null }>("select cursor from connections where id = $1", [connectionId])).rows[0]
      ?.cursor ?? null;

  const readFailedAt = async (connectionId: string): Promise<Date | null | undefined> =>
    (
      await schema.query<{ last_read_failed_at: Date | null }>("select last_read_failed_at from connections where id = $1", [
        connectionId,
      ])
    ).rows[0]?.last_read_failed_at;

  const rowsIn = async (scope: VaultScope) =>
    (
      await schema.query<{
        source_object_id: string;
        path: string;
        source_version: string | null;
        content_hash: string | null;
        updated_at: Date;
      }>(
        "select source_object_id, path, source_version, content_hash, updated_at from manifest_files where vault_id = $1 order by path",
        [scope.vaultId],
      )
    ).rows;

  const connectionsIn = async (scope: VaultScope): Promise<number> =>
    (await schema.query("select 1 from connections where vault_id = $1", [scope.vaultId])).rows.length;

  /** Credentials are keyed by Connection, so this is the Vault's through its Connections. */
  const credentialsIn = async (scope: VaultScope): Promise<number> =>
    (
      await schema.query(
        "select 1 from credentials c join connections k on k.id = c.connection_id where k.vault_id = $1",
        [scope.vaultId],
      )
    ).rows.length;

  const pulse = async (fixture: TestAccountFixture): Promise<void> => {
    const response = await fixture.client.post("/api/device/pulse", { manifest_version: null });
    expect(response.status).toBe(200);
  };

  const manifestNow = async (fixture: TestAccountFixture): Promise<ManifestPage> =>
    (await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage;

  /**
   * Polls the Manifest until `wanted` holds; a timeout names the Vault's last refresh error. The polls
   * time themselves on `performance.now()`, because one test moves `Date.now()`.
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
  const readAgain = async (fixture: TestAccountFixture, ...connectionIds: string[]): Promise<void> => {
    await schema.query(
      `update connections
          set last_read_at = last_read_at - interval '2 hours',
              last_read_failed_at = last_read_failed_at - interval '2 hours'
        where id = any($1::uuid[])`,
      [connectionIds],
    );
    await readOnce(fixture);
  };

  /** What a Device's download of one path answers: the status, and the bytes on a `200`. */
  const downloadAttempt = async (fixture: TestAccountFixture, path: string): Promise<{ status: number; bytes: Buffer }> => {
    const response = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(path)}`);
    return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()) };
  };

  /** The bytes a Device receives for one path — the Delivery Buffer's own answer. */
  const download = async (fixture: TestAccountFixture, path: string): Promise<Buffer> => {
    const { status, bytes } = await downloadAttempt(fixture, path);
    expect(status).toBe(200);
    return bytes;
  };

  const pathsOf = (page: ManifestPage): string[] => page.items.map((item) => item.path).sort();

  const lineOf = (page: ManifestPage, path: string): ManifestLine | undefined =>
    page.items.find((item) => item.path === path);

  const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

  // ── The corpus every scenario seeds ────────────────────────────────────────────────────────────

  const idOf = (n: number): string => `65a1b2c3d4e5f6a7b8c9${n.toString(16).padStart(4, "0")}`;

  /** A meeting both stores agree on, with tl;dv's notes and a transcript already finished. */
  function aMeeting(id: string, happenedAt: string, extra: Partial<FakeTldvMeetingInput> = {}): FakeTldvMeetingInput {
    return {
      id,
      happenedAt,
      name: "Weekly sync",
      duration: GOLDEN_DURATION_SECONDS,
      organizer: { name: "Anna Petrova", email: "anna@acme.com" },
      invitees: [
        { name: "Anna Petrova", email: "anna@acme.com" },
        { name: "", email: "bob@client.com" },
      ],
      url: `https://tldv.io/app/meetings/${id}`,
      transcriptSegments: GOLDEN_TRANSCRIPT,
      notes: { markdownContent: GOLDEN_NOTES_MARKDOWN, structuredNotes: [], topics: [] },
      ...extra,
    };
  }

  /**
   * **Whose Connection a file belongs to** — the name the person typed and the key they pasted. Both
   * halves of the account segment are derived from this one pair, so no test can name one Connection
   * and hash another's key.
   */
  interface Whose {
    readonly name: string;
    readonly key: string;
  }
  const MINE: Whose = { name: TYPED_NAME, key: FAKE_TLDV_API_KEY };
  const THEIRS: Whose = { name: OTHER_NAME, key: OTHER_KEY };

  /**
   * `tldv/<name>__<12 hex>/<yyyy>/<mm>/<yyyy-mm-dd> <title>__<24-hex id>.md`.
   *
   * ⚠ Written out by hand rather than asked of `tldvVaultPath`, so that a change to the Normalizer's
   * own path function fails here instead of moving the expectation with it. `sanitiseLeaf` **is** the
   * Exporter's, because the sanitiser is the Exporter's rule and not this Source's.
   */
  const pathOf = (meeting: FakeTldvMeetingInput, whose: Whose = MINE): string => {
    const at = meeting.happenedAt;
    const segment = segmentFor(whose.name, whose.key);
    const leaf = sanitiseLeaf(`${at.slice(0, 10)} ${meeting.name}__${meeting.id}.md`, meeting.id);
    return `${TLDV_CORPUS_SEGMENT}/${segment}/${at.slice(0, 4)}/${at.slice(5, 7)}/${leaf}`;
  };

  /**
   * The Normalizer's bytes for a seeded meeting, fetched at `atMs` with the parts it found — the
   * shipped renderer, handed exactly what `fetchObject` hands it.
   */
  const normalizedAt = (
    meeting: FakeTldvMeetingInput,
    atMs: number,
    parts: {
      readonly transcript?: TldvMeetingRaw["transcript"];
      readonly notes?: TldvMeetingRaw["notes"];
    } = {},
    whose: Whose = MINE,
  ): Buffer => {
    const projection = projectTldvMeeting(meeting as TldvMeeting);
    return Buffer.from(
      renderTldvMeeting({
        meetingId: meeting.id,
        account: fingerprintOf(whose.key),
        connectionName: whose.name,
        meeting: projection,
        transcript: parts.transcript ?? { state: "present", content: meeting.transcriptSegments ?? [] },
        notes: parts.notes ?? { state: "present", content: meeting.notes ?? { markdownContent: null, structuredNotes: [], topics: [] } },
        band: tldvAgeBand(projection, atMs),
      }),
      "utf8",
    );
  };

  // ── 1. Pasting a key  ─────────────────────────────────────────────────────

  describe("connecting by pasting a key, through the real token route", () => {
    it("stores the key's sha-256 as the account, the typed name on the Connection, and shows no account", async () => {
      const fixture = await enrol();

      const connectionId = await connect(fixture);

      // ⚠⚠ The account is the **fingerprint of the key**, not an identity tl;dv gave us: it has no
      // `/me`, nothing in any header or body, and `/health` answers `200` to any key or none.
      expect(await connectionRow(connectionId)).toEqual({
        state: "active",
        provider_account_id: ACCOUNT,
        // ⚠ Both columns, and they must agree here: tl;dv can name no account, so the typed name is
        // the card's second line *and* the folder half of every path this Connection writes.
        path_name: TYPED_NAME,
        account_label: TYPED_NAME,
      });
      // One probe call and nothing else, and it is the listing — never `/health`, which proves nothing.
      expect(fake.listingCalls()).toEqual(["page=1 limit=1"]);

      // ⚠ And the card says the name the person typed, never the hash: `accountReadable: false`, so
      // the typed name is the whole of its `account_label`.
      const cards = dashboardConnectionsResponseSchema.parse(
        await (await asBrowser(fixture, "GET", "/api/dashboard/connections")).json(),
      ).connections;
      expect(cards.find((card) => card.id === connectionId)).toMatchObject({
        source_name: "tl;dv",
        account_label: TYPED_NAME,
      });

      // ⚠ And the shipped catalog row — the real `tldv`, not this file's copy — offers no repair. The card draws no *Reconnect* from it, and the route below refuses one.
      const { sources } = catalogResponseSchema.parse(
        await (await asBrowser(fixture, "GET", "/api/dashboard/catalog")).json(),
      );
      expect(sources.find((row) => row.source_type === TLDV_SOURCE_TYPE)?.repairable).toBe(false);
    }, 60_000);

    it("⚠ refuses a key tl;dv rejects, and every other way the probe can fail, writing nothing either way", async () => {
      // Tl;dv's own JSON `401` is `credentialStale` →
      // `token_rejected`; a `403`. the shape a lapsed plan is expected to take. is `fatal`, and a
      // `503` is `retry`, and the route reports both as *the provider could not be reached*.
      const fixture = await enrol();

      const rejected = await paste(fixture, { token: "a-key-tldv-never-issued", typed_name: TYPED_NAME });

      expect(rejected.status).toBe(409);
      expect(await refusalOf(rejected)).toBe("token_rejected");
      expect(await connectionsIn(fixture.scope)).toBe(0);
      expect(await credentialsIn(fixture.scope)).toBe(0);

      // ⚠ One forced answer each: the probe is `providerAccount` called once, with no retry ladder
      // behind it — the ladder belongs to a read. A second queued answer would leak into the arm
      // after it and quietly test the same status twice.
      for (const status of [403, 503] as const) {
        fake.answerOnce((request) => request.pathname.endsWith("/meetings"), {
          status,
          contentType: "application/json",
          body: JSON.stringify({ name: status === 403 ? "ForbiddenError" : "InternalError", message: "no" }),
        });
        const calls = fake.requests.length;

        const unwell = await paste(fixture, { token: FAKE_TLDV_API_KEY, typed_name: TYPED_NAME });

        expect(unwell.status, String(status)).toBe(503);
        expect(((await unwell.json()) as { error: string }).error).toBe("request_failed");
        expect(fake.requests.slice(calls).map((request) => request.status), String(status)).toEqual([status]);
        expect(await connectionsIn(fixture.scope)).toBe(0);
        expect(await credentialsIn(fixture.scope)).toBe(0);
      }

      // ⚠ **`/health` was never called, on any of these paths** — it answers `200` to any key at all,
      // and validating a key with it is exactly the prototype's defect.
      expect(fake.requests.filter((request) => request.pathname.endsWith("/health"))).toEqual([]);
    }, 60_000);

    it("⚠⚠ keeps two keys' files apart in one Vault, though tl;dv lists the same meetings to both", async () => {
      // Stage: 655 meetings shared between two Owners' keys. Without the account segment both
      // Connections would claim one path and the second read would fail on `(vault_id, path)`.
      fake.acceptKey(OTHER_KEY);
      const shared = aMeeting(idOf(1), "2026-01-05T10:00:00.000Z");
      fake.add(shared);
      const fixture = await enrol();

      const mine = await connect(fixture);
      const theirs = await connect(fixture, OTHER_KEY, OTHER_NAME);
      await readOnce(fixture);

      expect(await connectionsIn(fixture.scope)).toBe(2);
      expect(await connectionRow(theirs)).toMatchObject({
        provider_account_id: fingerprintOf(OTHER_KEY),
        path_name: OTHER_NAME,
        account_label: OTHER_NAME,
      });
      const page = await manifestOnceItHas(fixture, 2);
      // Two segments, two paths, one meeting: the readable half is each person's own name and the
      // twelve hex are their own key's, so neither overwrites the other.
      expect(pathsOf(page)).toEqual([pathOf(shared), pathOf(shared, THEIRS)].sort());
      expect(new Set(pathsOf(page)).size).toBe(2);
      expect((await rowsIn(fixture.scope)).map((row) => row.source_object_id)).toEqual([idOf(1), idOf(1)]);
      // And each file names no account at all — the fingerprint is opaque and is never written.
      expect((await download(fixture, pathOf(shared))).equals(normalizedAt(shared, T0))).toBe(true);
      expect((await download(fixture, pathOf(shared, THEIRS))).equals(normalizedAt(shared, T0, {}, THEIRS))).toBe(true);
      expect(await connectionRow(mine)).toMatchObject({ provider_account_id: ACCOUNT, path_name: TYPED_NAME });
    }, 120_000);

    it("⚠ refuses the token reconnect not_repairable, before tl;dv is asked anything", async () => {
      // With a fingerprint for an account, a repair could only ever succeed with the very key that
      // died: a fresh one would be refused `different_account` a moment later — a trap for the person
      // who has just made it. The screen offers no *Reconnect*; this is what stops the API being the
      // way around that screen.
      const fixture = await enrol();
      const connectionId = await connect(fixture);
      await readsSettled(api.queuePrefix);
      fake.requests.length = 0;

      const response = await asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/token`, {
        token: "a-brand-new-key",
      });

      expect(response.status).toBe(409);
      expect(await refusalOf(response)).toBe("not_repairable");
      expect(fake.requests).toEqual([]);
      expect(await connectionRow(connectionId)).toMatchObject({ state: "active", provider_account_id: ACCOUNT });
    }, 60_000);
  });

  // ── 2. The read  ──────────────────────────────────────────────────────

  describe("paste → read → export → Manifest → Buffer → the Device's disk", () => {
    it("lands every meeting as the Normalizer's bytes — finished, not yet finished, and one tl;dv will not share", async () => {
      // ⚠ Its title carries a `/`, which the Exporter's sanitiser rewrites to `_`: a Normalizer may
      // not smuggle a directory — or a `..` — through a meeting's name [`export/path-rules.ts`]. The
      // Normalizer returns the raw segment and this is where it is proved the Exporter's to cap and
      // rewrite.
      const finished = aMeeting(idOf(10), "2026-01-05T10:00:00.000Z", { name: "Ops / infra sync" });
      // One minute old at the read: tl;dv has not produced its transcript yet, and the `204` says so.
      const fresh = aMeeting(idOf(11), "2026-01-12T09:59:00.000Z", { transcriptSegments: null });
      // Its organizer is on a Free plan, so both parts answer `403` while the meeting itself is `200`.
      const freeOrganizer = aMeeting(idOf(12), "2026-01-06T10:00:00.000Z");
      for (const meeting of [finished, fresh, freeOrganizer]) fake.add(meeting);
      fake.answerPart(idOf(12), "transcript", 403);
      fake.answerPart(idOf(12), "notes", 403);

      const fixture = await enrol();
      const connectionId = await connect(fixture);
      await readOnce(fixture);
      const page = await manifestOnceItHas(fixture, 3);

      // ⚠ One file per meeting, under the Connection's own segment, dated by `GET`'s ISO
      // `happenedAt` — never the listing's `Date.toString()`.
      expect(pathsOf(page)).toEqual([pathOf(finished), pathOf(fresh), pathOf(freeOrganizer)].sort());
      // ⚠ The segment the person named, `;` and space and all — the sanitiser keeps both.
      expect(pathsOf(page).every((path) => path.startsWith(`${TLDV_CORPUS_SEGMENT}/${TYPED_NAME}__`))).toBe(true);
      // ⚠⚠ And the `/` in a title became `_` in the leaf: one file, under the meeting's own month,
      // with nothing the title could have added to the tree.
      expect(pathOf(finished)).toBe(`${TLDV_CORPUS_SEGMENT}/${ACCOUNT_SEGMENT}/2026/01/2026-01-05 Ops _ infra sync__${idOf(10)}.md`);
      // A Device is served four fields and no more.
      expect(Object.keys(page.items[0] ?? {}).sort()).toEqual(["content_hash", "kind", "path", "size_bytes"]);
      expect(page.items.map((item) => item.kind)).toEqual(["meeting", "meeting", "meeting"]);

      const expected: [FakeTldvMeetingInput, Buffer][] = [
        [finished, normalizedAt(finished, T0)],
        [fresh, normalizedAt(fresh, T0, { transcript: { state: "notReady" } })],
        [freeOrganizer, normalizedAt(freeOrganizer, T0, { transcript: { state: "refused" }, notes: { state: "refused" } })],
      ];
      for (const [meeting, bytes] of expected) {
        const line = lineOf(page, pathOf(meeting));
        const onDisk = await download(fixture, pathOf(meeting));
        // ⚠⚠ **Byte for byte the Normalizer's** — the Delivery Buffer's bytes are what it wrote, and
        // the Manifest's hash and size are of exactly these.
        expect(onDisk.equals(bytes), pathOf(meeting)).toBe(true);
        expect(line?.content_hash).toBe(sha256(onDisk));
        expect(line?.size_bytes).toBe(onDisk.byteLength);
      }
      expect((await download(fixture, pathOf(fresh))).toString("utf8")).toContain(NOT_FINISHED);
      const refusedFile = (await download(fixture, pathOf(freeOrganizer))).toString("utf8");
      expect(refusedFile).toContain(TRANSCRIPT_NOT_SHARED);
      expect(refusedFile).toContain(NOTES_NOT_SHARED);
      // ⚠⚠ **And one meeting tl;dv will not share did not break the Connection**: a `403` on a part is
      // a part *state*, never a classifier outcome, and the file lands marked.
      expect((await connectionRow(connectionId))?.state).toBe("active");
      expect(await readFailedAt(connectionId)).toBeNull();
      expect(fake.fetchCallsOf(idOf(12))).toEqual(["meeting 200", "transcript 403", "notes 403"]);
      // A complete pass, so the count it earned its permit on is remembered.
      expect(await cursorOf(connectionId)).toBe(JSON.stringify({ listed: 3 }));
    }, 120_000);

    it("⚠⚠ takes a meeting deleted in tl;dv off the Device, while the listing's flap takes nothing", async () => {
      const kept = aMeeting(idOf(20), "2026-01-05T10:00:00.000Z");
      const flapping = aMeeting(idOf(21), "2026-01-06T10:00:00.000Z");
      const deleted = aMeeting(idOf(22), "2026-01-07T10:00:00.000Z");
      for (const meeting of [kept, flapping, deleted]) fake.add(meeting);

      const fixture = await enrol();
      const connectionId = await connect(fixture);
      await readOnce(fixture);
      const before = await manifestOnceItHas(fixture, 3);
      const rowsBefore = await rowsIn(fixture.scope);

      // One really goes; the other drops out of the search index and `total` drops with it — stage saw
      // that in ~4 % of runs on the largest account — and it is back before the second walk asks. The
      // flap is why a shrinking walk is walked twice in the same pass.
      fake.remove(idOf(22));
      fake.hide(idOf(21));
      let walks = 0;
      fake.before(
        (request) => request.pathname.endsWith("/meetings") && request.query.page === "1" && (walks += 1) === 2,
        () => fake.show(idOf(21)),
      );
      await readAgain(fixture, connectionId);

      const after = await manifestOnceItHas(fixture, 2);
      expect(pathsOf(after)).toEqual([pathOf(kept), pathOf(flapping)].sort());
      // A deletion is a mutation, so the version moved — which is how a Device learns to unlink.
      expect(BigInt(after.manifest_version)).toBeGreaterThan(BigInt(before.manifest_version));
      // ⚠⚠ And **the meeting that only flapped is the row it always was** — the same version, the same
      // bytes, the same `updated_at`: not deleted, not re-created, not even re-written, which is the
      // churn a Device would otherwise see several times a day. The one beside it, which never left
      // the index, is compared too, so a pass that rewrote every row would fail here rather than pass.
      const rowsAfter = await rowsIn(fixture.scope);
      for (const meeting of [flapping, kept]) {
        const path = pathOf(meeting);
        expect(rowsAfter.find((row) => row.path === path), path).toEqual(rowsBefore.find((row) => row.path === path));
      }
      // Three calls in all: its first fetch, and none on the pass that lost sight of it.
      expect(fake.fetchCallsOf(idOf(21))).toEqual(["meeting 200", "transcript 200", "notes 200"]);
      expect(await cursorOf(connectionId)).toBe(JSON.stringify({ listed: 2 }));
    }, 120_000);

    it("⚠⚠ moves a renamed meeting's file, with nothing duplicated and nothing orphaned", async () => {
      const renamed = aMeeting(idOf(30), "2026-01-05T10:00:00.000Z");
      const untouched = aMeeting(idOf(31), "2026-01-06T10:00:00.000Z");
      fake.add(renamed);
      fake.add(untouched);

      const fixture = await enrol();
      const connectionId = await connect(fixture);
      await readOnce(fixture);
      await manifestOnceItHas(fixture, 2);
      const untouchedBefore = (await rowsIn(fixture.scope)).find((row) => row.path === pathOf(untouched));

      // `name` is in the projection, so the rename moves the digest — one light call catches it.
      fake.update(idOf(30), { name: "Quarterly review" });
      const moved = { ...renamed, name: "Quarterly review" };
      await readAgain(fixture, connectionId);

      const after = await manifestUntil(fixture, (page) => pathsOf(page).includes(pathOf(moved)), "moved the renamed meeting");
      // ⚠ The Manifest upserts by identity: the row moved to the new path, and the old path is gone.
      expect(pathsOf(after)).toEqual([pathOf(moved), pathOf(untouched)].sort());
      const rows = await rowsIn(fixture.scope);
      expect(rows.map((row) => row.source_object_id).sort()).toEqual([idOf(30), idOf(31)]);
      expect(new Set(rows.map((row) => row.path)).size).toBe(rows.length);
      expect((await download(fixture, pathOf(moved))).equals(normalizedAt(moved, T0))).toBe(true);
      // And the other meeting's row is byte for byte the one that was there.
      expect(rows.find((row) => row.path === pathOf(untouched))).toEqual(untouchedBefore);
    }, 120_000);

  });

  // ── 4. Restore — the reason this Source exists [spec, Problem Statement; §5.2] ──────────────────

  describe("a file swept from the Delivery Buffer is rebuilt from tl;dv on demand", () => {
    const buffered = (fixture: TestAccountFixture, contentHash: string): Promise<boolean> =>
      api.app.get(DeliveryBufferService).available(fixture.scope, contentHash);

    /**
     * **The Buffer's retention takes one object**, through the real sweep: its window closed in the
     * past, then the sweep deletes the bytes and the row. The count is not asserted — the sweep is
     * server-wide and another file's expired objects may go in the same run — only that this is gone.
     */
    const sweep = async (fixture: TestAccountFixture, contentHash: string): Promise<void> => {
      await schema.query(
        "update buffer_objects set expires_at = now() - interval '1 day' where vault_id = $1 and content_hash = $2",
        [fixture.scope.vaultId, contentHash],
      );
      await api.app.get(DeliveryBufferService).sweep(new Date());
      expect(await buffered(fixture, contentHash)).toBe(false);
    };

    /** `POST /api/device/prepare` — the Device reporting what its downloads missed. */
    const prepare = async (fixture: TestAccountFixture, ...paths: string[]): Promise<PrepareResponseWire> => {
      const response = await fixture.client.post("/api/device/prepare", { paths });
      expect(response.status).toBe(200);
      return prepareResponseSchema.parse(await response.json());
    };

    /**
     * **Waits until the Vault's preparation jobs have finished** — a completed job leaves the queue. A
     * job that threw (rather than landing a failed read, which `prepareUnit` catches) fails the test
     * at once, with its own reason, instead of waiting out the deadline.
     */
    const preparationsDone = async (fixture: TestAccountFixture): Promise<void> => {
      const deadline = performance.now() + 40_000;
      for (;;) {
        const jobs = (await prepareJobsFor(api.queuePrefix, fixture.scope.vaultId)).filter(
          (job) => job.data?.kind === "preparation",
        );
        const thrown = jobs.find((job) => job.failedReason);
        if (thrown) throw new Error(`the preparation job threw: ${thrown.failedReason}`);
        if (jobs.length === 0) return;
        if (performance.now() > deadline) throw new Error("the preparation job never finished");
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    };

    /**
     * **The Device, retrying its download until the bytes are back** — then until the job has
     * finished. The job stores the bytes *before* its reconcile, so a `200` can come before the
     * Manifest is final; without the second wait, a bump at the job's end would slip past the caller.
     */
    const downloadOncePrepared = async (fixture: TestAccountFixture, path: string): Promise<Buffer> => {
      const deadline = performance.now() + 40_000;
      let last = await downloadAttempt(fixture, path);
      while (last.status !== 200) {
        if (performance.now() > deadline) throw new Error(`no 200 for ${path} (last status ${last.status})`);
        await new Promise((resolve) => setTimeout(resolve, 200));
        last = await downloadAttempt(fixture, path);
      }
      await preparationsDone(fixture);
      return last.bytes;
    };

    it("⚠⚠ rebuilds a swept file byte for byte from three calls, and the Manifest row does not move", async () => {
      // The prototype's P0, pinned: every file's bytes gone from the Buffer, and a pass will not bring
      // them back — the meetings did not change, so the version diff fetches nothing for them.
      const kept = aMeeting(idOf(70), "2026-01-05T10:00:00.000Z");
      const other = aMeeting(idOf(71), "2026-01-06T10:00:00.000Z");
      fake.add(kept);
      fake.add(other);
      const fixture = await enrol();
      const connectionId = await connect(fixture);
      await readOnce(fixture);
      const rendered = await manifestOnceItHas(fixture, 2);
      const originals = new Map<string, Buffer>();
      for (const meeting of [kept, other]) originals.set(pathOf(meeting), await download(fixture, pathOf(meeting)));

      for (const line of rendered.items) await sweep(fixture, line.content_hash);
      const path = pathOf(kept);
      // The Device's download misses: a retry-later, never a permanent refusal.
      expect((await downloadAttempt(fixture, path)).status).toBe(503);

      // ⚠⚠ **A pass does not repair it.** Nothing about these meetings moved, so the census names them
      // and the body pass fetches neither — which is exactly the state the prototype could never leave.
      const callsBeforePass = fake.requests.length;
      await readAgain(fixture, connectionId);
      expect(fake.fetchCallsOf(idOf(70)).length).toBe(3);
      expect(fake.requests.slice(callsBeforePass).filter((request) => /\/meetings\/[0-9a-f]{24}/.test(request.pathname))).toEqual([]);
      expect((await downloadAttempt(fixture, path)).status).toBe(503);
      const afterPass = await manifestNow(fixture);
      expect(lineOf(afterPass, path)).toEqual(lineOf(rendered, path));

      fake.requests.length = 0;
      const rowsBeforePrepare = await rowsIn(fixture.scope);
      const report = await prepare(fixture, path);
      expect(report.results).toEqual([expect.objectContaining({ path, outcome: "queued" })]);

      const repaired = await downloadOncePrepared(fixture, path);
      // ⚠⚠ **The same bytes, years later if need be**: `GET /meetings/{id}` is the address, and the
      // file is a function of those three answers.
      expect(repaired.equals(originals.get(path) ?? Buffer.alloc(0))).toBe(true);
      // ⚠ **Exactly three calls, for that meeting and no other** — the meeting, its transcript, its
      // notes. The other swept file was not touched, because a Device did not ask for it.
      expect(fake.fetchCallsOf(idOf(70))).toEqual(["meeting 200", "transcript 200", "notes 200"]);
      expect(fake.fetchCallsOf(idOf(71))).toEqual([]);
      expect(fake.listingCalls()).toEqual([]);

      // The unchanged row stays intact; restored availability records one bounded Device wake. This is
      // the whole stored row and not only the four fields a Device is served — a repair that rewrote
      // `source_version` or `updated_at` without moving a byte would pass the wire line and fail here.
      const afterPrepare = await manifestNow(fixture);
      expect(BigInt(afterPrepare.manifest_version)).toBe(BigInt(afterPass.manifest_version) + 1n);
      expect(lineOf(afterPrepare, path)).toEqual(lineOf(rendered, path));
      expect(await rowsIn(fixture.scope)).toEqual(rowsBeforePrepare);
      expect((await prepare(fixture, path)).results).toEqual([expect.objectContaining({ path, outcome: "available" })]);
      expect((await manifestNow(fixture)).manifest_version).toBe(afterPrepare.manifest_version);
      expect((await connectionRow(connectionId))?.state).toBe("active");
    }, 150_000);

    it("⚠ answers a swept file whose meeting tl;dv has since deleted without ever rebuilding it, and the next pass retires the row", async () => {
      // `GET /meetings/{id}` answers `404` → `itemGone`: one skip, and an addressed read may delete no
      // Manifest row — fetching one object says nothing about the other 1 797 [`SourceRuntime.readObjects`].
      // So the repair produces nothing and it is the **census** that retires the row, after which the
      // Device is told `gone` and deletes its local copy.
      const going = aMeeting(idOf(80), "2026-01-05T10:00:00.000Z");
      const staying = aMeeting(idOf(81), "2026-01-06T10:00:00.000Z");
      fake.add(going);
      fake.add(staying);
      const fixture = await enrol();
      const connectionId = await connect(fixture);
      await readOnce(fixture);
      const rendered = await manifestOnceItHas(fixture, 2);
      const path = pathOf(going);
      const line = lineOf(rendered, path);
      if (!line) throw new Error("the meeting was never rendered");
      await sweep(fixture, line.content_hash);

      fake.remove(idOf(80));
      fake.requests.length = 0;
      const rowsBeforePrepare = await rowsIn(fixture.scope);
      expect((await prepare(fixture, path)).results).toEqual([expect.objectContaining({ path, outcome: "queued" })]);
      await preparationsDone(fixture);

      // The repair asked tl;dv once and was told the meeting is gone; no bytes, and the row still
      // stands, because an addressed read is not entitled to delete one.
      expect(fake.fetchCallsOf(idOf(80))).toEqual(["meeting 404"]);
      expect(await buffered(fixture, line.content_hash)).toBe(false);
      expect(lineOf(await manifestNow(fixture), path)).toEqual(line);
      expect(await rowsIn(fixture.scope)).toEqual(rowsBeforePrepare);
      // ⚠ And the Connection is whole: `itemGone` costs this meeting only.
      expect((await connectionRow(connectionId))?.state).toBe("active");
      expect(await readFailedAt(connectionId)).toBeNull();

      // The next pass is what retires it — the listing stopped naming it, and a complete walk is the
      // deletion permit.
      await readAgain(fixture, connectionId);
      const after = await manifestOnceItHas(fixture, 1);
      expect(pathsOf(after)).toEqual([pathOf(staying)]);
      // And now the Device is told, in the one word that makes it delete its local copy.
      expect((await prepare(fixture, path)).results).toEqual([{ path, outcome: "gone" }]);
    }, 150_000);

    it("⚠ rebuilds a swept file whose part tl;dv now refuses, with the refused mark in it", async () => {
      // A share narrowed since the file was written — the organizer moved to a Free plan, say. The
      // repair is a fetch like any other, so the file comes back as the part is *now*: marked, not
      // missing, and not a permanent `503` for the Device.
      const meeting = aMeeting(idOf(90), "2026-01-05T10:00:00.000Z");
      fake.add(meeting);
      const fixture = await enrol();
      const connectionId = await connect(fixture);
      await readOnce(fixture);
      const rendered = await manifestOnceItHas(fixture, 1);
      const path = pathOf(meeting);
      const line = lineOf(rendered, path);
      if (!line) throw new Error("the meeting was never rendered");
      expect((await download(fixture, path)).toString("utf8")).toContain("[00:00:00] **Anna Petrova:**");
      await sweep(fixture, line.content_hash);

      fake.answerPart(idOf(90), "transcript", 403);
      fake.requests.length = 0;
      expect((await prepare(fixture, path)).results).toEqual([expect.objectContaining({ path, outcome: "queued" })]);

      const repaired = await downloadOncePrepared(fixture, path);
      expect(repaired.equals(normalizedAt(meeting, T0, { transcript: { state: "refused" } }))).toBe(true);
      expect(repaired.toString("utf8")).toContain(TRANSCRIPT_NOT_SHARED);
      expect(fake.fetchCallsOf(idOf(90))).toEqual(["meeting 200", "transcript 403", "notes 200"]);
      // The bytes changed, so the row and the Manifest version move — once.
      const afterPrepare = await manifestNow(fixture);
      expect(lineOf(afterPrepare, path)?.content_hash).toBe(sha256(repaired));
      expect(BigInt(afterPrepare.manifest_version)).toBe(BigInt(rendered.manifest_version) + 1n);
      expect((await connectionRow(connectionId))?.state).toBe("active");
    }, 150_000);
  });
});
