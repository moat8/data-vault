import { ConnectionsRepository } from "../../src/modules/connections/connections.repository.js";
import { ReconciliationService } from "../../src/modules/vault/reconciliation.service.js";
import { type Converter, type ConvertedArtifact, ConverterUnavailable } from "../../src/platform/converter/index.js";
import { createHash } from "node:crypto";
import { browseResponseSchema, catalogResponseSchema, createConnectionResponseSchema } from "@moat8/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { GOOGLE_DRIVE_SOURCE_TYPE } from "../../src/modules/ingestion/sources/google-drive/config.js";
import { driveExtractor, driveObjectVersion } from "../../src/modules/ingestion/sources/google-drive/extractor.js";
import { defineGoogleDriveSource } from "../../src/modules/ingestion/sources/google-drive/google-drive.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { readsSettled, withPrepareQueue } from "../support/queue.js";
import { FAKE_MY_DRIVE_ROOT_ID, type FakeDrive, type FakeDriveFile, startFakeDrive } from "../support/fake-drive.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { type FakeSourceProvider, startFakeSourceProvider } from "../support/fake-source-provider.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **Google Drive, end to end: connect → read → export → Manifest → Buffer → a Device's disk → a
 * narrowed selection removing a file.**
 *
 * Everything in that sentence is the real component. The OAuth hop is the real `/api/oauth/callback`
 * against a provider that genuinely enforces PKCE S256; the read is `RefreshConsumer` →
 * `RefreshService` → `SourceRuntime` → this plugin's Extractor; the paths are the real `Exporter`'s;
 * the deletion is `ReconciliationService` behind its coverage gate. Only *Google* is fake, and
 * `support/fake-drive.ts` says exactly what that leaves unproven.
 *
 * ## The two overrides this file makes, and why neither is cheating
 *
 * 1. **The plugin is built against the fake Drive's endpoints.** That parameter exists in
 *    `google-drive.ts` for this reason and it says so: an Extractor nailed to `www.googleapis.com`
 *    would ship with its pagination, its change feed and its ancestry walk never once executed.
 * 2. **It is registered under its own `sourceType`, with the fake provider's OAuth endpoints.**
 *    `SourceCatalog` already registered the *real* Drive plugin. and a second registration under
 *    the same key is a `DuplicateSourceType`, correctly. So the copy under test takes a key of its
 *    own, and ⚠ its fetched Entities are re-stamped with that key. The runtime keys the census's
 *    version diff by the *plugin's* `sourceType`, so rows stored as `google_drive` never matched an
 *    entry named by `google_drive_under_test`: every read here re-fetched every object, and an
 *    unchanged pulse proved only that the upsert is idempotent. In
 *    production the two keys are one and the same.
 */

const SOURCE_CLIENT_ID = "test-source-client";
const SOURCE_CLIENT_SECRET = "test-source-secret";
/** The key the copy under test registers under — see the header. */
const DRIVE_UNDER_TEST = "google_drive_under_test";

const WORK_FOLDER = "0Bwork";
const PERSONAL_FOLDER = "0Bpersonal";

const BUDGET: FakeDriveFile = {
  id: "sheet-budget",
  name: "Budget",
  mimeType: "application/vnd.google-apps.spreadsheet",
  parents: [WORK_FOLDER],
  tabs: [{ sheetId: 0, title: "Overview", rows: [["item", "cost"], ["hosting", "40"]] }],
};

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

describeIntegration("Google Drive, end to end", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let provider: FakeSourceProvider;
  let drive: FakeDrive;
  let api: TestApi;
  let bookResult: readonly ConvertedArtifact[] | "refused" | "unavailable" = [];
  let conversions = 0;
  const converter: Converter = { convert: async () => {
    conversions++;
    if (bookResult === "unavailable") throw new ConverterUnavailable("no_socket");
    if (bookResult === "refused") return { kind: "refused", reason: "no_text" };
    return { kind: "converted", artifacts: bookResult };
  } };

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    provider = await startFakeSourceProvider({ clientId: SOURCE_CLIENT_ID, clientSecret: SOURCE_CLIENT_SECRET });
    drive = await startFakeDrive();
    // A whole Drive, in one page each: the pagination edges are `google-drive-read.test.ts`'s.
    drive.pageSize = 100;

    api = await bootApi({
      schema: schema.name,
      googleUrl: google.url,
      env: { GOOGLE_SOURCE_CLIENT_ID: SOURCE_CLIENT_ID, GOOGLE_SOURCE_CLIENT_SECRET: SOURCE_CLIENT_SECRET },
    });

    const real = defineGoogleDriveSource(drive.endpoints, converter);
    const extractor = driveExtractor(drive.endpoints, converter);
    api.app.get(SourceRegistry).register({
      ...real,
      sourceType: DRIVE_UNDER_TEST,
      instructions: undefined,
      // The OAuth endpoints are the only thing pointed away from Google that `google-drive.ts` does
      // not parameterise, because nothing but a test would ever want them elsewhere. `apiHosts` is
      // untouched: the token exchange goes through `oauth-token-endpoint.ts`'s own `fetch`, not
      // through the budgeted transport, so the issuer is deliberately not a host this Source may
      // otherwise reach.
      authKind: {
        ...real.authKind,
        authorizationEndpoint: `${provider.url}/authorize`,
        tokenEndpoint: `${provider.url}/token`,
      },
      // See the header, item 2.
      extractor: {
        ...extractor,
        fetchObject: async (...args: Parameters<typeof extractor.fetchObject>) => ({
          ...(await extractor.fetchObject(...args)),
          sourceType: DRIVE_UNDER_TEST,
        }),
      },
    } as SourcePlugin);

    expect(api.app.get(RefreshConsumer).start()).toBe(true);

    drive.put({ id: WORK_FOLDER, name: "Work", mimeType: "application/vnd.google-apps.folder", parents: [FAKE_MY_DRIVE_ROOT_ID] });
    drive.put({ id: PERSONAL_FOLDER, name: "Personal", mimeType: "application/vnd.google-apps.folder", parents: [FAKE_MY_DRIVE_ROOT_ID] });
    drive.put({
      id: "doc-q3",
      name: "Q3 plan",
      mimeType: "application/vnd.google-apps.document",
      parents: [WORK_FOLDER],
      content: "# Q3\n\nship the thing\n",
    });
    drive.put({
      id: "doc-recipes",
      name: "Recipes",
      mimeType: "application/vnd.google-apps.document",
      parents: [PERSONAL_FOLDER],
      content: "# Recipes\n\nsourdough\n",
    });
    drive.put(BUDGET);
    // Invisible rather than skipped  — if this produced a `forbidden` skip, the read
    // below would come back `incremental` and the deletion at the end could never happen.
    drive.put({ id: "img-holiday", name: "holiday.jpg", mimeType: "image/jpeg", parents: [PERSONAL_FOLDER] });
  }, 60_000);

  afterAll(async () => {
    // Every connect enqueues its first read at once, so the tests that never pulse still leave reads running: let them land before
    // the worker is closed under them.
    if (api) await readsSettled(api.queuePrefix);
    await api?.close();
    await drive?.close();
    await provider?.close();
    await google?.close();
  }, 60_000);

  let seq = 0;
  const enrol = async (): Promise<TestAccountFixture> => {
    seq += 1;
    api.resetRegistrationLimit();
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `drive-${seq}-${newUuidV7()}`, email: `drive-${seq}@example.com` },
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
      source_type: DRIVE_UNDER_TEST,
      config: { selection },
    });
    expect(created.status).toBe(201);
    const body = createConnectionResponseSchema.parse(await created.json());

    // ⚠ **The per-flow cookie `POST /connections` sets**: a flow is bound
    // to the browser that started it, so the browser hands it back on the callback hop. A test that
    // dropped it here would be playing a *different* browser, which is the case
    // `integration/connect-path.test.ts` proves is refused.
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

  /** Whether the Connection's next read is forced to be full — a promise about storage, so the row. */
  const forcedFullNextRead = async (connectionId: string): Promise<boolean | undefined> => {
    const { rows } = await schema.query<{ force_full_next_read: boolean }>(
      "select force_full_next_read from connections where id = $1",
      [connectionId],
    );
    return rows[0]?.force_full_next_read;
  };

  const connectionState = async (connectionId: string): Promise<string | undefined> => {
    const { rows } = await schema.query<{ state: string }>("select state from connections where id = $1", [
      connectionId,
    ]);
    return rows[0]?.state;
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

  /**
   * **Fifteen minutes of wall clock, without the wall clock**.
   * Drive now declares `{floorMs: 900_000, passMultiple: 0}`, and `RefreshService` compares it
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

  /** One more read past the floor, and every request it made of the fake Drive and Sheets. */
  const readAgain = async (fixture: TestAccountFixture, connectionId: string): Promise<string[]> => {
    await readsSettled(api.queuePrefix);
    await ageTheLastAttempt(connectionId);
    const from = drive.requests.length;
    await pulse(fixture);
    await readsSettled(api.queuePrefix);
    return drive.requests.slice(from);
  };

  const preparationsSettled = async (): Promise<void> => {
    await withPrepareQueue(api.queuePrefix, async (queue) => {
      await expect.poll(async () => Object.values(await queue.getJobCounts("waiting", "active", "delayed", "prioritized")).reduce((sum, count) => sum + count, 0), { timeout: 40_000 }).toBe(0);
    });
  };

  /** The `spreadsheets.get` calls among `requests` — the tab list, and not `values:batchGet`. */
  const tabListCalls = (requests: readonly string[], fileId?: string): string[] =>
    requests.filter((request) => /^\/v4\/spreadsheets\/[^/?]+\?/.test(request) && (fileId === undefined || request.startsWith(`/v4/spreadsheets/${fileId}?`)));

  // ── The walk ─────────────────────────────────────────────────────────────────────────────────

  describe("connect → read → export → Manifest → Buffer → the Device's disk", () => {
    it("is one path with no stub in it but Google itself", async () => {
      const fixture = await enrol();
      await connect(fixture, []);

      await pulse(fixture);
      const page = await manifestOnceItHas(fixture, 3);

      // Drive's own sidebar is the tree, and the top segment names the **corpus** rather than the
      // connector, which is what makes a document sit at one path whichever of Drive, Docs or
      // Sheets produced it.
      expect(page.items.map((item) => item.path).sort()).toEqual([
        "google_drive/person@example.test/My Drive/Personal/Recipes__doc-recipes.md",
        "google_drive/person@example.test/My Drive/Work/Budget/Overview__sheet-budget~0.csv",
        "google_drive/person@example.test/My Drive/Work/Q3 plan__doc-q3.md",
      ]);
      // A Device is served four fields and no more — no title, no permalink, no source timestamps. The path carries the subject, and that is the point of it.
      expect(Object.keys(page.items[0] ?? {}).sort()).toEqual(["content_hash", "kind", "path", "size_bytes"]);
      expect(page.items.map((item) => item.kind).sort()).toEqual(["document", "document", "spreadsheet_tab"]);

      const doc = page.items.find((item) => item.path.endsWith("Q3 plan__doc-q3.md"));
      if (!doc) throw new Error("the Q3 plan is not in the Manifest");

      const download = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(doc.path)}`);
      expect(download.status).toBe(200);
      const bytes = Buffer.from(await download.arrayBuffer());

      // Exactly what `files.export` answered, with nothing of ours in front of it — the prototype's
      // behaviour reproduced exactly [the map's *What lands in the Vault*].
      expect(bytes.toString("utf8")).toBe("# Q3\n\nship the thing\n");
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(doc.content_hash);
      expect(bytes.byteLength).toBe(doc.size_bytes);
    }, 90_000);

    it("⚠⚠ reads a whole Drive containing one object it can never fetch, on every pulse", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture, []);
      // A file a stranger could plant, and one nothing will ever shrink: Drive reports its size, the
      // Source refuses it before a socket opens, and it refuses it again on the next read.
      drive.put({
        id: "txt-enormous",
        name: "never fetchable.txt",
        mimeType: "text/plain",
        parents: [WORK_FOLDER],
        content: "the bytes never travel",
        sizeBytes: 40 * 1024 * 1024,
      });

      await pulse(fixture);
      const page = await manifestOnceItHas(fixture, 3);

      // **The Connection was read.** Under the eight outcomes this assertion was the whole failure:
      // there was no Manifest at all, because one object ended every read of the Connection.
      expect(page.items.map((item) => item.path).sort()).toEqual([
        "google_drive/person@example.test/My Drive/Personal/Recipes__doc-recipes.md",
        "google_drive/person@example.test/My Drive/Work/Budget/Overview__sheet-budget~0.csv",
        "google_drive/person@example.test/My Drive/Work/Q3 plan__doc-q3.md",
      ]);

      // The undeliverable object **is** in the Manifest — visible to the server, absent from the
      // Device's delivery list because it has no content identity to diff against.
      const { rows } = await schema.query<{ path: string; unretrievable_reason: string | null }>(
        "select path, unretrievable_reason from manifest_files where connection_id = $1 order by path",
        [connectionId],
      );
      expect(rows.map((row) => row.path)).toContain("google_drive/person@example.test/My Drive/Work/never fetchable__txt-enormous.txt");
      expect(rows.find((row) => row.path.includes("never fetchable"))?.unretrievable_reason).toMatch(
        /over the \d+-byte ceiling/,
      );

      // And the answer a Device gets for it is `unretrievable` — a permanent no, no job, and
      // **not** an instruction to delete anything.
      const prepared = await fixture.client.post("/api/device/prepare", {
        paths: ["google_drive/person@example.test/My Drive/Work/never fetchable__txt-enormous.txt"],
      });
      expect(
        ((await prepared.json()) as { results: { path: string; outcome: string; unretrievable_reason?: string }[] }).results,
      ).toEqual([
        {
          path: "google_drive/person@example.test/My Drive/Work/never fetchable__txt-enormous.txt",
          outcome: "unretrievable",
          unretrievable_reason: "too_large",
        },
      ]);

      // ⚠ **And deletion still works for everything else**, which is what tickets 06 and 11 were
      // owed: the read kept `full-connection` coverage, so `last_full_read_at` is stamped and the
      // Connection is still capable of removing a file the person deletes at Google. Under
      // `forbidden` this column stayed null for the life of the Connection.
      const { rows: stamps } = await schema.query<{ last_full_read_at: Date | null }>(
        "select last_full_read_at from connections where id = $1",
        [connectionId],
      );
      expect(stamps[0]?.last_full_read_at).not.toBeNull();
    }, 90_000);

    /**
     * ⚠⚠ **The census, end to end: what a second pulse costs, and how long a deletion takes**.
     *
     * This is the half `google-drive-read.test.ts` cannot reach. That harness has no database, so
     * `SourceRuntime.#storedVersions` answers an empty map, every version compares unequal and every
     * object is fetched — the *"expensive rather than wrong"* degradation it declares. Here the
     * column is real, so the diff is real, and both halves of the wave's claim are observable:
     * **an unchanged pulse writes nothing**, and **a file deleted at Google leaves the Vault on the
     * first pulse after the floor**  — fifteen minutes, stood in for by
     * ageing the attempt stamps rather than waited out.
     */
    it("⚠⚠ writes nothing on an unchanged pulse, and deletes on the next one", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture, []);

      await pulse(fixture);
      const first = await manifestOnceItHas(fixture, 3);

      const rowsNow = async (): Promise<{ path: string; source_version: string | null; updated_at: Date }[]> =>
        (
          await schema.query<{ path: string; source_version: string | null; updated_at: Date }>(
            "select path, source_version, updated_at from manifest_files where connection_id = $1 order by path",
            [connectionId],
          )
        ).rows;

      const before = await rowsNow();
      // **The column the diff reads**, populated by the census entry that caused each fetch — Drive's
      // is `modifiedTime` beside a digest of the path the object landed at [`extractor.ts`,
      // `driveObjectVersion`]. A null here would make every census call every object changed, for ever.
      expect(before.every((row) => row.source_version !== null)).toBe(true);
      expect(before[0]?.source_version).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z~\S+$/);

      // A second pulse over a Drive nobody touched. The census still lists the whole corpus — that is
      // what keeps the deletion permit alive — and the version diff finds nothing, so no object is
      // fetched, no row is written, and `manifest_version` does **not** move. An unconditional one would make every Device re-page a Manifest
      // that did not change, on every pulse, now that every pulse earns a permit.
      const lastReadAt = async (): Promise<Date | null> =>
        (await schema.query<{ last_read_at: Date | null }>("select last_read_at from connections where id = $1", [
          connectionId,
        ])).rows[0]?.last_read_at ?? null;

      // Past the floor, or the pulse enqueues no read and this checks nothing [sync-scheduling tickets
      // 14, 16] — and only once the first read's last stamp is down, or aging would age nothing.
      await readsSettled(api.queuePrefix);
      await ageTheLastAttempt(connectionId);
      const aged = await lastReadAt();
      const from = drive.requests.length;
      await pulse(fixture);
      await readsSettled(api.queuePrefix);
      // A second read really ran: its own stamp moved past the aged one.
      expect((await lastReadAt())?.getTime()).toBeGreaterThan(aged?.getTime() ?? 0);
      // ⚠ **And it asked Sheets for no tab list**: the stored tab row
      // carries the spreadsheet's `modifiedTime` and every sheetId, so an unchanged spreadsheet is
      // named from the Manifest rather than from the 60-a-minute Sheets bucket.
      expect(tabListCalls(drive.requests.slice(from))).toEqual([]);

      const unchanged = (await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage;
      expect(unchanged.manifest_version).toBe(first.manifest_version);
      // Row for row, byte for byte: nothing was re-fetched and nothing was re-written.
      expect(await rowsNow()).toEqual(before);

      // ⚠ **And now the number this wave exists to move.** The file leaves Google; nothing narrows a
      // selection, nothing sets `force_full_next_read`. It is absent from the next census, and
      // absence from a completed census **is** the evidence — so it leaves the Manifest on the first
      // pulse the floor allows: fifteen minutes, not a clock the read
      // path consults, which is why the stamps are aged rather than the wait taken. Under
      // `fullEveryMs` this took up to 24 hours, and between that field's deletion and this wave it
      // took *until somebody asked for a full read*.
      await ageTheLastAttempt(connectionId);
      drive.remove("doc-recipes");
      await pulse(fixture);
      const after = await manifestOnceItHas(fixture, 2);

      expect(after.items.map((item) => item.path).sort()).toEqual([
        "google_drive/person@example.test/My Drive/Work/Budget/Overview__sheet-budget~0.csv",
        "google_drive/person@example.test/My Drive/Work/Q3 plan__doc-q3.md",
      ]);
      // A deletion is a mutation, so this one *does* bump — which is how a Device learns to remove
      // its local copy.
      expect(BigInt(after.manifest_version)).toBeGreaterThan(BigInt(first.manifest_version));

      // Put the corpus back, because the fixture Drive is shared by every test in this file.
      drive.put({
        id: "doc-recipes",
        name: "Recipes",
        mimeType: "application/vnd.google-apps.document",
        parents: [PERSONAL_FOLDER],
        content: "# Recipes\n\nsourdough\n",
      });
    }, 120_000);
  });

  // ── The tab list rides in the version ─────────────────────────

  describe("HTML policy transition", () => {
    it("removes a saved terminal HTML path without any fake-provider request", async () => {
      const folder = "no-provider-html-folder", id = "no-provider-html-file";
      drive.put({ id: folder, name: "No requests", mimeType: "application/vnd.google-apps.folder", parents: [FAKE_MY_DRIVE_ROOT_ID] });
      drive.put({ id, name: "page.txt", mimeType: "text/plain", parents: [folder], content: "previous" });
      const fixture = await enrol();
      try {
        const connectionId = await connect(fixture, [folder]);
        const first = await manifestOnceItHas(fixture, 1);
        await readsSettled(api.queuePrefix);
        const htmlPath = first.items[0]!.path.replace(/\.txt$/, ".html");
        await schema.query("update manifest_files set path = $2 where connection_id = $1 and source_object_id = $3", [connectionId, htmlPath, id]);
        const connection = (await new ConnectionsRepository(schema.db).findById(fixture.scope, connectionId))!;
        const requests = drive.requests.length;
        expect(await api.app.get(ReconciliationService).excludeSavedHtml(fixture.scope, connection)).toBe(1);
        expect(drive.requests.length).toBe(requests);
        expect((await manifestOnceItHas(fixture, 0)).items).toEqual([]);
      } finally {
        await readsSettled(api.queuePrefix);
        for (const key of [id, folder]) drive.remove(key);
      }
    }, 60_000);

    it("commits the local .html step before a later provider failure and refuses hot Prepare first", async () => {
      const folder = "local-html-folder", id = "local-html-file", keep = "local-html-keep";
      drive.put({ id: folder, name: "Local policy", mimeType: "application/vnd.google-apps.folder", parents: [FAKE_MY_DRIVE_ROOT_ID] });
      drive.put({ id, name: "page.txt", mimeType: "text/plain", parents: [folder], content: "old HTML" });
      drive.put({ id: keep, name: "keep.txt", mimeType: "text/plain", parents: [folder], content: "keep" });
      const fixture = await enrol();
      try {
        const connectionId = await connect(fixture, [folder]);
        const first = await manifestOnceItHas(fixture, 2);
        await readsSettled(api.queuePrefix);
        const old = first.items.find(item => item.path.includes(id))!;
        const htmlPath = old.path.replace(/\.txt$/, ".HTML");
        await schema.query("update manifest_files set path = $2 where connection_id = $1 and source_object_id = $3", [connectionId, htmlPath, id]);
        const beforePrepare = drive.requests.length;
        const prepare = await fixture.client.post("/api/device/prepare", { paths: [htmlPath] });
        expect((await prepare.json() as { results: unknown[] }).results).toEqual([{ path: htmlPath, outcome: "unretrievable", unretrievable_reason: "refused_by_source" }]);
        expect(drive.requests.length).toBe(beforePrepare);
        drive.failNext({ status: 400, reason: "invalidParameter", whenPathContains: "/drives" });
        const requests = await readAgain(fixture, connectionId);
        expect(requests.some(path => path.includes("/drives"))).toBe(true);
        const after = await manifestOnceItHas(fixture, 1);
        expect(after.items).toEqual(first.items.filter(item => item !== old));
        expect(BigInt(after.manifest_version)).toBeGreaterThan(BigInt(first.manifest_version));
        expect((await (await fixture.client.post("/api/device/prepare", { paths: [htmlPath] })).json() as { results: unknown[] }).results).toEqual([{ path: htmlPath, outcome: "gone" }]);
      } finally {
        await readsSettled(api.queuePrefix);
        for (const key of [id, keep, folder]) drive.remove(key);
      }
    }, 60_000);

    it.each([["PDF", "application/pdf"], ["native Doc", "application/vnd.google-apps.document"]] as const)("retains a supported %s and its bytes when only the response is HTML, then refuses cold repair", async (shape, mimeType) => {
      const suffix = shape === "PDF" ? "pdf" : "doc";
      const folder = `html-response-${suffix}-folder`, id = `html-response-${suffix}`;
      const name = shape === "PDF" ? "report.pdf" : "Report", previous = shape === "PDF" ? "previous PDF" : "previous native Doc";
      drive.put({ id: folder, name: "Response", mimeType: "application/vnd.google-apps.folder", parents: [FAKE_MY_DRIVE_ROOT_ID] });
      drive.put({ id, name, mimeType, parents: [folder], content: shape === "PDF" ? "pdf" : previous });
      bookResult = [{ key: "", title: "", ext: "md", text: "previous PDF" }];
      const fixture = await enrol();
      try {
        const connectionId = await connect(fixture, [folder]);
        const first = await manifestOnceItHas(fixture, 1);
        await readsSettled(api.queuePrefix);
        const beforeConversions = conversions;
        drive.put({ id, name, mimeType, responseMime: shape === "PDF" ? "text/html; charset=utf-8" : "Application/XHTML+XML; charset=utf-8", parents: [folder], content: "login page" });
        await readAgain(fixture, connectionId);
        expect((await manifestOnceItHas(fixture, 1)).items).toEqual(first.items);
        expect(conversions).toBe(beforeConversions);
        const path = first.items[0]!.path;
        expect(await (await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(path)}`)).text()).toBe(previous);
        await schema.query("delete from buffer_objects where vault_id = $1", [fixture.scope.vaultId]);
        expect((await (await fixture.client.post("/api/device/prepare", { paths: [path] })).json() as { results: unknown[] }).results).toEqual([{ path, outcome: "unretrievable", unretrievable_reason: "refused_by_source" }]);
        expect((await manifestOnceItHas(fixture, 1)).items).toEqual(first.items);
      } finally {
        await readsSettled(api.queuePrefix);
        for (const key of [id, folder]) drive.remove(key);
      }
    }, 60_000);

    it("retires only codec-proven historical derivatives and preserves an unknown workbook inventory", async () => {
      const folder = "html-derivatives-folder", id = "html-derivatives-book";
      drive.put({ id: folder, name: "Derivatives", mimeType: "application/vnd.google-apps.folder", parents: [FAKE_MY_DRIVE_ROOT_ID] });
      drive.put({ id, name: "book.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", parents: [folder], content: "book" });
      bookResult = [{ key: "known", title: "Known", ext: "csv", text: "known" }, { key: "unknown", title: "Unknown", ext: "csv", text: "unknown" }];
      const fixture = await enrol();
      try {
        const connectionId = await connect(fixture, [folder]);
        const first = await manifestOnceItHas(fixture, 2);
        await readsSettled(api.queuePrefix);
        await schema.query("update manifest_files set source_version = 'unknown historical codec' where connection_id = $1 and source_object_id = $2", [connectionId, `${id}~unknown`]);
        drive.put({ id, name: "page.xhtml", mimeType: "application/pdf", parents: [folder], content: "excluded" });
        const beforeConversions = conversions;
        const requests = await readAgain(fixture, connectionId);
        const after = await manifestOnceItHas(fixture, 1);
        expect(after.items).toEqual(first.items.filter(item => item.path.includes("~unknown")));
        expect(conversions).toBe(beforeConversions);
        expect(requests.some(path => path.includes("alt=media"))).toBe(false);
        await readAgain(fixture, connectionId);
        expect((await manifestOnceItHas(fixture, 1)).items).toEqual(after.items);
      } finally {
        await readsSettled(api.queuePrefix);
        for (const key of [id, folder]) drive.remove(key);
      }
    }, 60_000);

    it("excludes observed historical Markdown only after a complete read and preserves JSON", async () => {
      const folder = "html-policy-folder", id = "html-policy-file", json = "html-policy-json";
      drive.put({ id: folder, name: "Policy", mimeType: "application/vnd.google-apps.folder", parents: [FAKE_MY_DRIVE_ROOT_ID] });
      drive.put({ id, name: "notes.txt", mimeType: "text/plain", parents: [folder], content: "previous" });
      drive.put({ id: json, name: "data.json", mimeType: "application/json", parents: [folder], content: '{ "kept": true }\n' });
      const fixture = await enrol();
      try {
        const connectionId = await connect(fixture, [folder]);
        const first = await manifestOnceItHas(fixture, 2);
        const old = first.items.find(item => item.path.includes(id))!;
        const historical = old.path.replace(/\.txt$/, ".md");
        await pulse(fixture);
        await readsSettled(api.queuePrefix);
        await schema.query("update manifest_files set path = $2 where connection_id = $1 and source_object_id = $3", [connectionId, historical, id]);
        drive.put({ id, name: "page.HTM", mimeType: "application/pdf", parents: [folder], content: "excluded" });
        await schema.query("delete from buffer_objects where vault_id = $1 and content_hash = $2", [fixture.scope.vaultId, old.content_hash]);
        expect((await fixture.client.post("/api/device/prepare", { paths: [historical] })).status).toBe(200);
        await preparationsSettled();
        expect((await (await fixture.client.post("/api/device/prepare", { paths: [historical] })).json() as { results: unknown[] }).results).toEqual([{ path: historical, outcome: "unretrievable", unretrievable_reason: "refused_by_source" }]);
        drive.incompleteSearchNext = true;
        await readAgain(fixture, connectionId);
        expect((await (await fixture.client.get("/api/device/manifest")).json() as ManifestPage).items.map(item => item.path)).toContain(historical);
        const requests = await readAgain(fixture, connectionId);
        expect(requests.some(request => request.includes(id) && request.includes("alt=media"))).toBe(false);
        const after = await manifestOnceItHas(fixture, 1);
        expect(after.items).toEqual(first.items.filter(item => item !== old));
        expect((await (await fixture.client.post("/api/device/prepare", { paths: [historical] })).json() as { results: unknown[] }).results).toEqual([{ path: historical, outcome: "gone" }]);
        await readAgain(fixture, connectionId);
        expect((await manifestOnceItHas(fixture, 1)).items).toEqual(after.items);
      } finally {
        await readsSettled(api.queuePrefix);
        for (const key of [id, json, folder]) drive.remove(key);
      }
    }, 60_000);
  });

  describe("common uploaded text history and Prepare", () => {
    it("adopts uploaded processing once without resetting native resources with HTML-like titles", async () => {
      const folder = "common-adoption-folder", id = "common-adoption-text", doc = "common-adoption-doc", book = "common-adoption-sheet";
      const modifiedTime = "2026-10-01T00:00:00.000Z";
      drive.put({ id: folder, name: "Adoption", mimeType: "application/vnd.google-apps.folder", parents: [FAKE_MY_DRIVE_ROOT_ID] });
      drive.put({ id, name: "notes.txt", mimeType: "text/plain", parents: [folder], content: "same bytes", modifiedTime });
      drive.put({ id: doc, name: "Native.html", mimeType: "application/vnd.google-apps.document", parents: [folder], content: "native", modifiedTime });
      drive.put({ id: book, name: "Native book.xhtml", mimeType: "application/vnd.google-apps.spreadsheet", parents: [folder], tabs: [{ sheetId: 0, title: "Data", rows: [["42"]] }], modifiedTime });
      const fixture = await enrol();
      try {
        const connectionId = await connect(fixture, [folder]);
        const first = await manifestOnceItHas(fixture, 3);
        const path = first.items.find((item) => item.kind === "uploaded_file")!.path;
        await schema.query("update manifest_files set source_version = $2 where connection_id = $1 and source_object_id = $3", [connectionId, driveObjectVersion(modifiedTime, path.split("/")), id]);
        const adopted = await readAgain(fixture, connectionId);
        expect(adopted.some((request) => request.includes(id) && request.includes("alt=media"))).toBe(true);
        expect(adopted.some((request) => request.includes(`${doc}/export`))).toBe(false);
        expect(tabListCalls(adopted)).toEqual([]);
        expect(adopted.some((request) => request.includes("values:batchGet"))).toBe(false);
        const quiet = await readAgain(fixture, connectionId);
        expect(quiet.some((request) => request.includes("alt=media") || request.includes("/export"))).toBe(false);
        expect(((await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage).items).toEqual(first.items);
      } finally {
        await readsSettled(api.queuePrefix);
        for (const key of [id, doc, book, folder]) drive.remove(key);
      }
    }, 60_000);

    it("retains delivered text through rename, refusal and unknown MIME then repairs the saved identity", async () => {
      const folder = "common-history-folder", id = "common-history-text";
      drive.put({ id: folder, name: "Common", mimeType: "application/vnd.google-apps.folder", parents: [FAKE_MY_DRIVE_ROOT_ID] });
      drive.put({ id, name: "notes.txt", mimeType: "text/plain", parents: [folder], content: "before" });
      const fixture = await enrol();
      try {
        const connectionId = await connect(fixture, [folder]);
        const first = await manifestOnceItHas(fixture, 1);
        const path = first.items[0]!.path;
        drive.put({ id, name: "renamed.txt", mimeType: "text/plain", parents: [folder], content: Buffer.from([0xff]) });
        await readAgain(fixture, connectionId);
        expect(((await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage).items).toEqual(first.items);
        const refused = await fixture.client.post("/api/device/prepare", { paths: [path] });
        expect((await refused.json() as { results: unknown[] }).results).toEqual([{ path, outcome: "unretrievable", unretrievable_reason: "refused_by_source" }]);
        drive.put({ id, name: "renamed.txt", mimeType: "application/x-unknown", parents: [folder], content: "refused" });
        await readAgain(fixture, connectionId);
        expect(((await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage).items).toEqual(first.items);
        drive.put({ id, name: "renamed.yaml", mimeType: "application/yaml; charset=windows-1252", parents: [folder], content: Buffer.from([0x63, 0x61, 0x66, 0xe9]) });
        await readAgain(fixture, connectionId);
        const recovered = await manifestOnceItHas(fixture, 1);
        const savedPath = recovered.items[0]!.path;
        expect(savedPath).toBe("google_drive/person@example.test/My Drive/Common/renamed__common-history-text.yaml");
        await schema.query("delete from buffer_objects where vault_id = $1", [fixture.scope.vaultId]);
        drive.put({ id, name: "again.yaml", mimeType: "application/yaml; charset=windows-1252", parents: [folder], content: Buffer.from([0x63, 0x61, 0x66, 0xe9]) });
        const prepared = await fixture.client.post("/api/device/prepare", { paths: [savedPath] });
        expect(prepared.status).toBe(200);
        await preparationsSettled();
        const repaired = ((await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage).items;
        expect(repaired).toEqual(recovered.items);
        expect(await (await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(savedPath)}`)).text()).toBe("café");
        await readAgain(fixture, connectionId);
        expect((await manifestOnceItHas(fixture, 1)).items[0]?.path).toBe("google_drive/person@example.test/My Drive/Common/again__common-history-text.yaml");
      } finally {
        await readsSettled(api.queuePrefix);
        drive.remove(id); drive.remove(folder);
      }
    }, 60_000);
  });

  describe("converted books through the stored census and Manifest", () => {
    it("retains saved workbook identity when a response selects text, then repairs without discovery", async () => {
      const folder = "response-book-folder", id = "response-book", sibling = "response-sibling";
      drive.put({ id: folder, name: "Books", mimeType: "application/vnd.google-apps.folder", parents: [FAKE_MY_DRIVE_ROOT_ID] });
      drive.put({ id, name: "book.xls", mimeType: "application/octet-stream", parents: [folder], content: "book-v1" });
      drive.put({ id: sibling, name: "Notes", mimeType: "application/vnd.google-apps.document", parents: [folder], content: "notes" });
      bookResult = [{ key: "7", title: "Data", ext: "csv", text: "42\r\n" }];
      const fixture = await enrol();
      try {
        const connectionId = await connect(fixture, [folder]);
        const first = await manifestOnceItHas(fixture, 2);
        const sheets = first.items.filter((item) => item.kind === "spreadsheet_tab");
        const path = sheets[0]!.path;
        const identity = async () => (await schema.query("select id, connection_id, source_type, source_object_id, kind, path, content_hash from manifest_files where connection_id = $1 and kind = 'spreadsheet_tab'", [connectionId])).rows;
        const saved = await identity();
        const stamps = async () => (await schema.query("select cursor, last_read_at, last_read_failed_at from connections where id = $1", [connectionId])).rows;
        drive.put({ id, name: "renamed.xls", mimeType: "application/octet-stream", responseMime: "text/plain", parents: [folder], content: "not a workbook" });
        drive.remove(sibling);
        const beforeRefusal = conversions;
        await readAgain(fixture, connectionId);
        expect(((await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage).items).toEqual(sheets);
        expect(await identity()).toEqual(saved);
        expect(conversions).toBe(beforeRefusal);
        expect(await (await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(path)}`)).text()).toBe("42\r\n");

        await schema.query("delete from buffer_objects where vault_id = $1", [fixture.scope.vaultId]);
        const beforePrepare = await stamps();
        const addresses = async () => (await schema.query("select id, connection_id, source_type, source_object_id, kind, path from manifest_files where connection_id = $1 order by source_object_id, kind", [connectionId])).rows;
        const savedAddresses = await addresses();
        const from = drive.requests.length;
        expect((await fixture.client.post("/api/device/prepare", { paths: [path] })).status).toBe(200);
        await preparationsSettled();
        expect(await identity()).toEqual(saved);
        expect(await addresses()).toEqual(savedAddresses);
        expect(await stamps()).toEqual(beforePrepare);
        expect(((await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage).items).toEqual(sheets);

        drive.put({ id, name: "recovered.xls", mimeType: "application/octet-stream", parents: [folder], content: "book-v3" });
        bookResult = [{ key: "7", title: "Renamed", ext: "csv", text: "44\r\n" }, { key: "99", title: "New", ext: "csv", text: "new" }];
        expect((await fixture.client.post("/api/device/prepare", { paths: [path] })).status).toBe(200);
        await preparationsSettled();
        const repaired = ((await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage).items;
        expect(repaired.map((item) => item.path)).toEqual([path]);
        expect(repaired[0]?.content_hash).not.toBe(sheets[0]?.content_hash);
        expect(await (await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(path)}`)).text()).toBe("44\r\n");
        expect((await identity())[0]).toMatchObject({ id: saved[0]!.id, connection_id: connectionId, source_object_id: `${id}~7`, kind: "spreadsheet_tab", path });
        expect(await addresses()).toEqual(savedAddresses);
        expect(await stamps()).toEqual(beforePrepare);
        expect(drive.requests.slice(from).some((request) => request.startsWith("/drive/v3/files?"))).toBe(false);
      } finally {
        await readsSettled(api.queuePrefix);
        drive.remove(id); drive.remove(sibling); drive.remove(folder);
      }
    }, 60_000);

    it("repairs one saved workbook sheet without discovering new keys or moving its path", async () => {
      const folder = "prepare-book-folder", id = "prepare-book";
      drive.put({ id: folder, name: "Prepare book", mimeType: "application/vnd.google-apps.folder", parents: [FAKE_MY_DRIVE_ROOT_ID] });
      drive.put({ id, name: "Budget.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", parents: [folder], content: "book-v1" });
      bookResult = [{ key: "7", title: "Overview", ext: "csv", text: "42\r\n" }, { key: "12", title: "Detail", ext: "csv", text: "43\r\n" }];
      const fixture = await enrol();
      try {
        const connectionId = await connect(fixture, [folder]);
        const first = await manifestOnceItHas(fixture, 2);
        const path = first.items.find((item) => item.path.includes("Overview"))!.path;
        await pulse(fixture);
        await readsSettled(api.queuePrefix);
        const stamps = async () => (await schema.query("select cursor, last_read_at, last_read_failed_at from connections where id = $1", [connectionId])).rows;
        const before = await stamps();
        await schema.query("delete from buffer_objects where vault_id = $1", [fixture.scope.vaultId]);
        bookResult = [{ key: "7", title: "Renamed", ext: "csv", text: "44\r\n" }, { key: "12", title: "Detail", ext: "csv", text: "43\r\n" }, { key: "99", title: "New", ext: "csv", text: "new" }];
        drive.put({ id, name: "Renamed.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", parents: [folder], content: "book-v2" });
        const from = drive.requests.length;
        expect((await fixture.client.post("/api/device/prepare", { paths: [path] })).status).toBe(200);
        await preparationsSettled();
        const repaired = ((await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage).items;
        expect(repaired.map((item) => item.path).sort()).toEqual(first.items.map((item) => item.path).sort());
        expect(await (await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(path)}`)).text()).toBe("44\r\n");
        expect(await stamps()).toEqual(before);
        expect(drive.requests.slice(from).some((request) => request.startsWith("/drive/v3/files?"))).toBe(false);
        bookResult = "refused";
        drive.put({ id, name: "Again.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", parents: [folder], content: "book-v3" });
        await readAgain(fixture, connectionId);
        expect(((await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage).items).toEqual(repaired);
      } finally {
        await readsSettled(api.queuePrefix);
        drive.remove(id); drive.remove(folder);
      }
    }, 60_000);

    it("keeps previous sheets and bytes on a census refusal while deleting an unrelated missing file", async () => {
      const folder = "refusal-test-folder", id = "refusal-book", sibling = "refusal-sibling";
      drive.put({ id: folder, name: "Books", mimeType: "application/vnd.google-apps.folder", parents: [FAKE_MY_DRIVE_ROOT_ID] });
      drive.put({ id, name: "Budget.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", parents: [folder], content: "book-v1" });
      drive.put({ id: sibling, name: "Notes", mimeType: "application/vnd.google-apps.document", parents: [folder], content: "notes" });
      bookResult = [{ key: "7", title: "Overview", ext: "csv", text: "42\r\n" }, { key: "12", title: "Detail", ext: "csv", text: "43\r\n" }];
      const fixture = await enrol();
      try {
        const connectionId = await connect(fixture, [folder]);
        const first = await manifestOnceItHas(fixture, 3);
        const sheets = first.items.filter((item) => item.kind === "spreadsheet_tab");
        bookResult = "refused";
        drive.put({ id, name: "Budget.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", parents: [folder], content: "book-v2" });
        drive.remove(sibling);
        await readAgain(fixture, connectionId);
        const retained = (await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage;
        expect(retained.items).toEqual(sheets);
        for (const sheet of sheets) {
          const response = await fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(sheet.path)}`);
          expect(response.status).toBe(200);
          expect(await response.text()).toBe(sheet.path.includes("Overview") ? "42\r\n" : "43\r\n");
        }
        const path = "google_drive/person@example.test/My Drive/Books/Budget.xlsx__refusal-book.csv";
        const prepared = await fixture.client.post("/api/device/prepare", { paths: [path] });
        expect((await prepared.json() as { results: unknown[] }).results).toEqual([{ path, outcome: "unretrievable", unretrievable_reason: "refused_by_source" }]);
        bookResult = [{ key: "99", title: "Recovered", ext: "csv", text: "44\r\n" }];
        await readAgain(fixture, connectionId);
        const recovered = await manifestOnceItHas(fixture, 1);
        expect(recovered.items[0]?.path).toBe("google_drive/person@example.test/My Drive/Books/Budget.xlsx__refusal-book/Recovered__refusal-book~99.csv");
      } finally {
        await readsSettled(api.queuePrefix);
        drive.remove(id); drive.remove(sibling); drive.remove(folder);
      }
    }, 60_000);

    it("does not download an unchanged book, and moves xlsx sheets by stable key", async () => {
      const folder = "book-test-folder", id = "converted-xlsx";
      drive.put({ id: folder, name: "Books", mimeType: "application/vnd.google-apps.folder", parents: [FAKE_MY_DRIVE_ROOT_ID] });
      drive.put({ id, name: "Budget.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", parents: [folder], content: "book-v1" });
      bookResult = [{ key: "7", title: "Overview", ext: "csv", text: "42\r\n" }, { key: "12", title: "Hidden", ext: "csv", text: "" }];
      conversions = 0;
      const fixture = await enrol();
      try {
        const connectionId = await connect(fixture, [folder]);
        const first = await manifestOnceItHas(fixture, 2);
        await readsSettled(api.queuePrefix);
        expect(conversions).toBe(3);
        expect(first.items.map((item) => item.path).sort()).toEqual([
          "google_drive/person@example.test/My Drive/Books/Budget.xlsx__converted-xlsx/Hidden__converted-xlsx~12.csv",
          "google_drive/person@example.test/My Drive/Books/Budget.xlsx__converted-xlsx/Overview__converted-xlsx~7.csv",
        ]);
        const unchangedRequests = await readAgain(fixture, connectionId);
        expect(unchangedRequests.some((request) => request.includes(id) && request.includes("alt=media"))).toBe(false);
        expect(conversions).toBe(3);
        bookResult = [{ key: "7", title: "Renamed", ext: "csv", text: "43\r\n" }, { key: "12", title: "Hidden", ext: "csv", text: "" }];
        drive.put({ id, name: "Budget.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", parents: [folder], content: "book-v2" });
        await readAgain(fixture, connectionId);
        const moved = await manifestOnceItHas(fixture, 2);
        expect(conversions).toBe(6);
        expect(moved.items.map((item) => item.path)).toContain("google_drive/person@example.test/My Drive/Books/Budget.xlsx__converted-xlsx/Renamed__converted-xlsx~7.csv");
        expect(moved.items.map((item) => item.path).some((path) => path.includes("Overview"))).toBe(false);
        const beforeFailure = moved;
        bookResult = "unavailable";
        drive.put({ id, name: "Budget.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", parents: [folder], content: "book-v3" });
        await readAgain(fixture, connectionId);
        const kept = (await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage;
        expect(kept).toEqual(beforeFailure);
        expect(await connectionState(connectionId)).toBe("active");
      } finally {
        await readsSettled(api.queuePrefix);
        drive.remove(id); drive.remove(folder);
      }
    }, 60_000);

    it("preserves arbitrary ods keys in stored versions and replaces renamed sheets and refusal placeholders", async () => {
      const folder = "ods-test-folder", id = "converted-ods", key = "a~b,c/Бюджет";
      drive.put({ id: folder, name: "Books", mimeType: "application/vnd.google-apps.folder", parents: [FAKE_MY_DRIVE_ROOT_ID] });
      drive.put({ id, name: "Budget.ods", mimeType: "application/vnd.oasis.opendocument.spreadsheet", parents: [folder], content: "book-v1" });
      bookResult = [{ key, title: "Data", ext: "csv", text: "42\r\n" }];
      conversions = 0;
      const fixture = await enrol();
      try {
        const connectionId = await connect(fixture, [folder]);
        const first = await manifestOnceItHas(fixture, 1);
        await readsSettled(api.queuePrefix);
        expect(first.items[0]?.path).toContain("Budget.ods__converted-ods/Data__converted-ods~a~b,c_Бюджет.csv");
        expect(conversions).toBe(2);
        const unchangedRequests = await readAgain(fixture, connectionId);
        expect(unchangedRequests.some((request) => request.includes(id) && request.includes("alt=media"))).toBe(false);
        expect(conversions).toBe(2);
        bookResult = [{ key: "Renamed", title: "Renamed", ext: "csv", text: "43\r\n" }];
        drive.put({ id, name: "Budget.ods", mimeType: "application/vnd.oasis.opendocument.spreadsheet", parents: [folder], content: "book-v2" });
        await readAgain(fixture, connectionId);
        const renamed = await manifestOnceItHas(fixture, 1);
        expect(renamed.items[0]?.path).toBe("google_drive/person@example.test/My Drive/Books/Budget.ods__converted-ods/Renamed__converted-ods~Renamed.csv");
        bookResult = "refused";
        drive.put({ id, name: "Budget.ods", mimeType: "application/vnd.oasis.opendocument.spreadsheet", parents: [folder], content: "book-v3" });
        await readAgain(fixture, connectionId);
        const retained = await manifestOnceItHas(fixture, 1);
        expect(retained.items).toEqual(renamed.items);
        const path = "google_drive/person@example.test/My Drive/Books/Budget.ods__converted-ods.csv";
        const prepared = await fixture.client.post("/api/device/prepare", { paths: [path] });
        expect((await prepared.json() as { results: unknown[] }).results).toEqual([{ path, outcome: "unretrievable", unretrievable_reason: "refused_by_source" }]);
        bookResult = [{ key: "Data", title: "Data", ext: "csv", text: "44\r\n" }];
        await readAgain(fixture, connectionId);
        const recovered = await manifestOnceItHas(fixture, 1);
        expect(recovered.items[0]?.path).toBe("google_drive/person@example.test/My Drive/Books/Budget.ods__converted-ods/Data__converted-ods~Data.csv");
      } finally {
        await readsSettled(api.queuePrefix);
        drive.remove(id); drive.remove(folder);
      }
    }, 60_000);
  });

  describe("a spreadsheet's tab list, reused from its stored version", () => {
    const tabRows = async (connectionId: string): Promise<{ source_object_id: string; source_version: string | null }[]> =>
      (
        await schema.query<{ source_object_id: string; source_version: string | null }>(
          "select source_object_id, source_version from manifest_files where connection_id = $1 and kind = 'spreadsheet_tab' order by source_object_id",
          [connectionId],
        )
      ).rows;

    it("asks Sheets again once the spreadsheet's modifiedTime moves", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture, []);
      await pulse(fixture);
      await manifestOnceItHas(fixture, 3);
      const before = await tabRows(connectionId);

      // A write to the spreadsheet: same tabs, a fresh `modifiedTime`.
      drive.put(BUDGET);
      const requests = await readAgain(fixture, connectionId);

      expect(tabListCalls(requests, "sheet-budget")).toHaveLength(1);
      const after = await tabRows(connectionId);
      expect(after[0]?.source_version).not.toBe(before[0]?.source_version);
      // `<modifiedTime>~<path digest up to the spreadsheet>~<sorted sheetIds>`.
      expect(after[0]?.source_version).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z~[\w-]{16}~0$/);
    }, 120_000);

    it("⚠ names and fetches a tab the last read never landed, without asking the census for a tab list", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture, []);
      drive.put({
        id: "sheet-plan",
        name: "Plan",
        mimeType: "application/vnd.google-apps.spreadsheet",
        parents: [PERSONAL_FOLDER],
        tabs: [
          { sheetId: 7, title: "Q2", rows: [["b"]] },
          { sheetId: 0, title: "Q1", rows: [["a"]] },
        ],
      });
      try {
        // One tab's bytes are refused on the first read, so only the other tab lands.
        drive.failNext({ status: 404, reason: "notFound", whenPathContains: "/spreadsheets/sheet-plan/values" });
        await pulse(fixture);
        await manifestOnceItHas(fixture, 4);
        const landed = (await tabRows(connectionId)).filter((row) => row.source_object_id.startsWith("sheet-plan~"));
        expect(landed).toHaveLength(1);
        expect(landed[0]?.source_version).toMatch(/~0,7$/);

        const requests = await readAgain(fixture, connectionId);
        const page = await manifestOnceItHas(fixture, 5);
        expect(page.items.filter((item) => item.path.includes("/Plan/")).map((item) => item.path).sort()).toEqual([
          "google_drive/person@example.test/My Drive/Personal/Plan/Q1__sheet-plan~0.csv",
          "google_drive/person@example.test/My Drive/Personal/Plan/Q2__sheet-plan~7.csv",
        ]);
        // The census named the missing tab off the landed tab's version. The one tab-list call is
        // the fetch's, for the missing tab's title, and it comes after that fetch's `files.get`.
        expect(tabListCalls(requests, "sheet-plan")).toHaveLength(1);
        const fetched = requests.findIndex((request) => request.startsWith("/drive/v3/files/sheet-plan?"));
        expect(fetched).toBeGreaterThanOrEqual(0);
        expect(requests.findIndex((request) => request.startsWith("/v4/spreadsheets/sheet-plan?"))).toBeGreaterThan(fetched);
      } finally {
        drive.remove("sheet-plan");
      }
    }, 120_000);

    it("falls back to the tab-list call when the stored version does not parse", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture, []);
      await pulse(fixture);
      await manifestOnceItHas(fixture, 3);
      const before = await tabRows(connectionId);
      await schema.query(
        "update manifest_files set source_version = 'not a tab version' where connection_id = $1 and kind = 'spreadsheet_tab'",
        [connectionId],
      );

      const requests = await readAgain(fixture, connectionId);

      expect(tabListCalls(requests, "sheet-budget")).toHaveLength(1);
      // The miss re-fetched the tab and wrote its real version back.
      expect(await tabRows(connectionId)).toEqual(before);
    }, 120_000);
  });

  // ── The Google account in the path  ──────────────────

  describe("the Google account as the second path segment", () => {
    const rowsOf = async (connectionId: string) =>
      (
        await schema.query<{ id: string; path: string; source_version: string | null; content_hash: string | null }>(
          "select id, path, source_version, content_hash from manifest_files where connection_id = $1 order by source_object_id, kind",
          [connectionId],
        )
      ).rows;

    it("⚠⚠ moves delivered legacy paths under the account while refusals keep their saved paths", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture, []);
      await pulse(fixture);
      await manifestOnceItHas(fixture, 3);

      // Put every row back where the build before this change left it: no account segment, and the
      // version that path produced. The version is the census's own function over the old segments,
      // so the diff sees exactly what a pre-change row holds. (The stored path stands in for the raw
      // segments only because no fixture name here needs sanitising.)
      const current = await rowsOf(connectionId);
      for (const row of current) {
        const oldPath = row.path.replace("google_drive/person@example.test/", "google_drive/");
        const modifiedTime = (row.source_version ?? "").slice(0, (row.source_version ?? "").indexOf("~"));
        await schema.query("update manifest_files set path = $2, source_version = $3 where id = $1", [
          row.id,
          oldPath,
          driveObjectVersion(modifiedTime, oldPath.split("/")),
        ]);
      }
      const seeded = await rowsOf(connectionId);
      expect(seeded.every((row) => !row.path.includes("person@example.test"))).toBe(true);

      // Past the floor  — the move is a property of the next real census,
      // not of `force_full_next_read`, which the assertion below still checks stayed untouched.
      await ageTheLastAttempt(connectionId);
      await pulse(fixture);
      const deadline = Date.now() + 40_000;
      while ((await rowsOf(connectionId)).some((row) => row.content_hash !== null && !row.path.startsWith("google_drive/person@example.test/"))) {
        if (Date.now() > deadline) throw new Error("the rows never moved under the account segment");
        await new Promise((resolve) => setTimeout(resolve, 250));
      }

      const moved = await rowsOf(connectionId);
      // Same rows — matched by identity, updated in place, nothing deleted and re-inserted.
      expect(moved.map((row) => row.id)).toEqual(seeded.map((row) => row.id));
      expect(moved.filter((row) => row.content_hash === null).map((row) => row.path)).toEqual(seeded.filter((row) => row.content_hash === null).map((row) => row.path));
      // (The fixture Drive is shared by the file, so an earlier test's undeliverable file may be a
      // row here too; the Device's view below is what a person sees.)
      const page = (await (await fixture.client.get("/api/device/manifest")).json()) as ManifestPage;
      expect(page.items.map((item) => item.path).sort()).toEqual([
        "google_drive/person@example.test/My Drive/Personal/Recipes__doc-recipes.md",
        "google_drive/person@example.test/My Drive/Work/Budget/Overview__sheet-budget~0.csv",
        "google_drive/person@example.test/My Drive/Work/Q3 plan__doc-q3.md",
      ]);
      // The version is back to the new path's, so the next census writes nothing.
      expect(moved.map((row) => row.source_version)).toEqual(current.map((row) => row.source_version));
      // The move needed no forced full read: the path digest in the version did it on its own.
      expect(await forcedFullNextRead(connectionId)).toBe(false);
    }, 120_000);

    it("⚠⚠ lands one file shared into two Drive Connections at two paths, with no path collision", async () => {
      const fixture = await enrol();
      let first: string;
      let second: string;
      try {
        drive.account = "first@example.test";
        first = await connect(fixture, []);
        drive.account = "second@example.test";
        second = await connect(fixture, []);
      } finally {
        drive.account = "person@example.test";
      }

      // The fixture Drive answers both Connections with the same files — every file is in both
      // accounts. Before the account segment, the second Connection's rows hit
      // `manifest_files_vault_id_path_key` and failed its read.
      await pulse(fixture);
      const page = await manifestOnceItHas(fixture, 6);

      expect(page.items.map((item) => item.path).sort()).toEqual([
        "google_drive/first@example.test/My Drive/Personal/Recipes__doc-recipes.md",
        "google_drive/first@example.test/My Drive/Work/Budget/Overview__sheet-budget~0.csv",
        "google_drive/first@example.test/My Drive/Work/Q3 plan__doc-q3.md",
        "google_drive/second@example.test/My Drive/Personal/Recipes__doc-recipes.md",
        "google_drive/second@example.test/My Drive/Work/Budget/Overview__sheet-budget~0.csv",
        "google_drive/second@example.test/My Drive/Work/Q3 plan__doc-q3.md",
      ]);
      expect((await rowsOf(first)).every((row) => row.path.startsWith("google_drive/first@example.test/"))).toBe(true);
      expect((await rowsOf(second)).every((row) => row.path.startsWith("google_drive/second@example.test/"))).toBe(true);
    }, 120_000);
  });

  // ── The declarations, on the live registry ───────────────────────────────────────────────────

  describe("what a production boot holds", () => {
    it("completes two Drive Connections over two different Google accounts in one Vault [spec §1]", async () => {
      // The corpus exclusion is gone: Google Drive behaves like every other Source, and a Vault may
      // hold one Drive Connection per Google account, exactly as it already may for Gmail and
      // Calendar.
      const fixture = await enrol();
      const originalAccount = drive.account;
      try {
        const first = await connect(fixture, []);
        drive.account = "drive-second@example.com";
        const second = await connect(fixture, []);

        expect(second).not.toBe(first);
        expect(await connectionState(first)).toBe("active");
        expect(await connectionState(second)).toBe("active");
      } finally {
        drive.account = originalAccount;
      }
    }, 60_000);

    it("still refuses the same Google account a second time with already_connected [spec §1]", async () => {
      const fixture = await enrol();
      await connect(fixture, []);

      // The same account twice is a different law from the deleted corpus one.
      const created = await asBrowser(fixture, "POST", "/api/dashboard/connections", {
        source_type: DRIVE_UNDER_TEST,
        config: { selection: [] },
      });
      expect(created.status).toBe(201);
      const body = createConnectionResponseSchema.parse(await created.json());
      const flowCookie = created.headers.getSetCookie().find((one) => one.startsWith("session_connect="));
      expect(flowCookie).toBeDefined();

      const authorized = await fetch(body.authorize_url, { redirect: "manual" });
      expect(authorized.status).toBe(302);
      const landed = new URL(authorized.headers.get("location") ?? "");
      const callback = await fetch(`${api.baseUrl}${landed.pathname}${landed.search}`, {
        redirect: "manual",
        headers: { cookie: (flowCookie as string).split(";")[0] as string },
      });

      expect(callback.headers.get("location")).toBe(`${TEST_PUBLIC_ORIGIN}/app/?connect=failed&reason=already_connected`);
    }, 60_000);

    it("keeps the Drive catalog entry available once a Drive Connection exists [spec §1]", async () => {
      const fixture = await enrol();
      await connect(fixture, []);

      const catalog = catalogResponseSchema.parse(await (await asBrowser(fixture, "GET", "/api/dashboard/catalog")).json());
      const entry = catalog.sources.find((one) => one.source_type === GOOGLE_DRIVE_SOURCE_TYPE);
      expect(entry?.available).toBe(true);
      expect(entry?.unavailable_reason).toBeNull();
      await readsSettled(api.queuePrefix);
    }, 60_000);

    it("browses Drive's own roots over the Dashboard API", async () => {
      const fixture = await enrol();
      const connectionId = await connect(fixture, []);

      const response = await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}/browse`);
      expect(response.status).toBe(200);
      const body = browseResponseSchema.parse(await response.json());

      // The route is generic — it resolves the plugin, refuses when `selection` is `null`, and knows
      // nothing about Drive. What it hands back is the plugin's own tree.
      expect(body.nodes.map((node) => node.name)).toEqual(["My Drive", "Shared with me"]);
      expect(body.nodes.every((node) => node.kind === "root")).toBe(true);
      // Drive serves no per-node settings, and the field is still there, empty, on every node.
      expect(body.nodes.map((node) => node.settings)).toEqual([[], []]);
    }, 60_000);
  });
});
