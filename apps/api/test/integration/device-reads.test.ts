import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import { MAX_DOWNLOADABLE_BYTES } from "../../src/modules/vault/file-delivery.service.js";
import { SLAB_SOURCE_TYPE } from "../../src/modules/ingestion/sources/slab/slab.js";
import { GOOGLE_DRIVE_SOURCE_TYPE } from "../../src/modules/ingestion/sources/google-drive/config.js";
import { teamsSource } from "../../src/modules/ingestion/sources/teams/native-source.js";
import { NOTION_SOURCE_TYPE } from "../../src/modules/ingestion/sources/notion/config.js";
import { PreparationQueue, unitKeyOf } from "../../src/modules/vault/preparation-queue.js";
import { preparationJobId } from "../../src/modules/vault/refresh-jobs.js";
import { ReconciliationService } from "../../src/modules/vault/reconciliation.service.js";
import { ManifestFilesRepository } from "../../src/modules/vault/manifest-files.repository.js";
import type { EnumeratedObject } from "../../src/modules/vault/enumeration.js";
import { ALL_CONNECTIONS } from "../../src/platform/db/scope/connection-scope.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { ensureConnection, reconcileLive } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { aCompletedFullEnumeration, anObject, anUnretrievableObject, contentHashOf } from "../support/enumeration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { prepareJobsFor, refreshExperimentalJobsFor } from "../support/queue.js";
import { airweaveBackendDir } from "../support/airweave-fork.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **The Device's three remaining reads** — `GET /api/device/manifest`, `GET /api/device/files/download` and
 * `POST /api/device/prepare`.
 *
 * Against the real api entrypoint, real Postgres and the real MinIO, driven by a Device that
 * enrolled the way a stranger's would [`account-fixture.ts`]. Rows arrive through
 * `ReconciliationService` — the same call L4's Fixture Source makes — and bytes through the real
 * Delivery Buffer, so nothing here reaches around the code under test.
 *
 * The assertions that matter most are about what is **not** in an answer: no fifth field on a
 * Manifest line, no offset and no total on a page, and no job in the queue after a download missed.
 */

describeIntegration("the Device's reads", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let reconciliation: ReconciliationService;
  let buffer: DeliveryBufferService;
  let queue: PreparationQueue;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    // The fork, when here: without one every experimental Source boots switched off.
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { AIRWEAVE_BACKEND_DIR: airweaveBackendDir() } });
    reconciliation = api.app.get(ReconciliationService);
    buffer = api.app.get(DeliveryBufferService);
    queue = api.app.get(PreparationQueue);
  });

  afterEach(() => {
    api.resetRegistrationLimit();
  });

  afterAll(async () => {
    await api.close();
    await google.close();
  });

  let seq = 0;
  const enrol = async (sources?: "all" | string[]): Promise<TestAccountFixture> => {
    seq += 1;
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `device-reads-${seq}-${newUuidV7()}`, email: `person-${seq}@example.com` },
      ...(sources === undefined ? {} : { sources }),
    });
  };

  /** Puts rows in the Manifest the only way anything ever will: a completed full enumeration. */
  const reconcile = async (
    scope: VaultScope,
    connectionId: string,
    objects: readonly EnumeratedObject[],
  ): Promise<void> => {
    // So
    // the Connection has to exist before its rows do. The ids here are minted by the tests (several
    // of them also go into a Device's `sources` list, which is written first), so this is the
    // ensure-by-id door rather than the repository one [`test/support/connection-fixture.ts`].
    await ensureConnection(schema, scope, connectionId);
    const enumeration = aCompletedFullEnumeration(connectionId, objects);
    const outcome = await reconcileLive(reconciliation, schema, scope, enumeration);
    if (!outcome.reconciled) throw new Error(`the fixture's enumeration was refused: ${outcome.refusal}`);
  };

  const store = async (scope: VaultScope, body: string): Promise<void> => {
    await buffer.store(scope, contentHashOf(body), new TextEncoder().encode(body));
  };

  interface ManifestPageBody {
    readonly items: Record<string, unknown>[];
    readonly next_cursor: string | null;
    readonly manifest_version: string;
  }

  const manifestPage = async (fixture: TestAccountFixture, query = ""): Promise<ManifestPageBody> => {
    const response = await fixture.client.get(`/api/device/manifest${query}`);
    expect(response.status).toBe(200);
    return (await response.json()) as ManifestPageBody;
  };

  // ── GET /api/device/manifest ───────────────────────────────────────────────────────────────────────────

  describe("GET /api/device/manifest", () => {
    it("serves exactly four fields per line and not a fifth — asserted on the response body", async () => {
      const fixture = await enrol();
      const connectionId = newUuidV7();
      await reconcile(fixture.scope, connectionId, [
        anObject({
          sourceObjectId: "the-provider-side-id",
          sourceType: "the-plugin-that-produced-it",
          path: "fixture/2026/06/a.md",
          body: "a",
        }),
      ]);

      const page = await manifestPage(fixture);

      expect(page.items).toHaveLength(1);
      // The whole claim, made against the bytes the Device receives rather than against the
      // repository's projection: `source_type`, `source_object_id` and `connection_id` are the
      // server's, and a Device cannot see them because they are not here.
      expect(Object.keys(page.items[0] ?? {}).sort()).toEqual(["content_hash", "kind", "path", "size_bytes"]);
      expect(page.items[0]).toEqual({
        path: "fixture/2026/06/a.md",
        content_hash: contentHashOf("a"),
        size_bytes: 1,
        kind: "note",
      });
      // And the server's three fields are nowhere in the bytes, under any spelling.
      const wire = JSON.stringify(page);
      expect(wire).not.toContain("the-provider-side-id");
      expect(wire).not.toContain("the-plugin-that-produced-it");
      expect(wire).not.toContain(connectionId);
    });

    it("carries the version on the page, as a string, and distinguishes empty-at-0 from empty-at-1", async () => {
      const fixture = await enrol();

      // Version 0 means never reconciled.
      const before = await manifestPage(fixture);
      expect(before).toEqual({ items: [], next_cursor: null, manifest_version: "0" });

      await reconcile(fixture.scope, newUuidV7(), []);

      const after = await manifestPage(fixture);
      expect(after.items).toEqual([]);
      expect(after.manifest_version).toBe("1");
    });

    it("paginates by cursor to the end, and returns no offset and no total", async () => {
      const fixture = await enrol();
      const paths = ["fixture/a.md", "fixture/b.md", "fixture/c.md", "fixture/d.md", "fixture/e.md"];
      await reconcile(
        fixture.scope,
        newUuidV7(),
        paths.map((path, index) => anObject({ sourceObjectId: `object-${index}`, path, body: path })),
      );

      const seen: string[] = [];
      const pageKeys: string[][] = [];
      let cursor: string | null = null;
      let requests = 0;
      do {
        const page: ManifestPageBody = await manifestPage(
          fixture,
          `?limit=2${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`,
        );
        pageKeys.push(Object.keys(page).sort());
        seen.push(...page.items.map((item) => String(item.path)));
        cursor = page.next_cursor;
        requests += 1;
        if (requests > 10) throw new Error("the cursor never reached the end");
      } while (cursor !== null);

      expect(seen).toEqual(paths);
      // Three requests for five rows at two a page: the last full page carries `next_cursor: null`
      // rather than costing a fourth, empty one.
      expect(requests).toBe(3);
      // No `offset`, no `page`, no `total`, no `count` — on any page, not just the first.
      for (const keys of pageKeys) expect(keys).toEqual(["items", "manifest_version", "next_cursor"]);
    });

    it("refuses a cursor it did not issue, and a limit past the ceiling", async () => {
      const fixture = await enrol();

      const forged = await fixture.client.get("/api/device/manifest?cursor=not-a-cursor%21%21");
      const tooMany = await fixture.client.get("/api/device/manifest?limit=100000");

      expect(forged.status).toBe(400);
      expect((await forged.json()) as { error: string }).toMatchObject({ error: "validation_failed" });
      expect(tooMany.status).toBe(400);
    });

    it("shows a Device only the Connections its token names", async () => {
      const granted = newUuidV7();
      const withheld = newUuidV7();
      const fixture = await enrol([granted]);
      await reconcile(fixture.scope, granted, [anObject({ sourceObjectId: "granted", path: "fixture/mine.md" })]);
      await reconcile(fixture.scope, withheld, [anObject({ sourceObjectId: "withheld", path: "fixture/theirs.md" })]);

      const page = await manifestPage(fixture);

      expect(page.items.map((item) => item.path)).toEqual(["fixture/mine.md"]);
    });

    it("⚠⚠ counts the same rows it serves — the denominator of delivery is this server's [T6]", async () => {
      // The Device sends its own `listed`, which is only how much of the manifest it managed to
      // paginate through, not how much exists: a paginator that stopped at 900 of 1000 and wrote
      // all 900 would report 100%. The only count that can refute this comes from the same query
      // that serves the manifest. This test keeps them aligned.
      const granted = newUuidV7();
      const withheld = newUuidV7();
      const fixture = await enrol([granted]);
      await reconcile(fixture.scope, granted, [
        anObject({ sourceObjectId: "one", path: "fixture/one.md" }),
        anObject({ sourceObjectId: "two", path: "fixture/two.md" }),
        // A row the Source refused to export: it exists in the manifest, is hidden from the Device,
        // and does not belong in the delivery denominator either.
        anUnretrievableObject({ sourceObjectId: "huge", path: "fixture/huge.md" }),
      ]);
      // Another connection: its rows must appear in neither the response nor the count.
      await reconcile(fixture.scope, withheld, [anObject({ sourceObjectId: "other", path: "fixture/other.md" })]);

      const page = await manifestPage(fixture);
      const counted = await new ManifestFilesRepository(schema.db).countVisibleForDevice(fixture.scope, [granted]);

      expect(page.items).toHaveLength(2);
      expect(counted).toBe(page.items.length);
    });

    it("⚠ counts refusals in the corpus total and not in the fetched count — the two shares differ by exactly that", async () => {
      // "Delivered" is measured against what the server could fetch; "on disk out of found" is
      // measured against what it found. A file the Source refused to export enters the second
      // count and not the first, so the second share stays below 100% while the Source refuses it.
      // That is the honest answer: a document Drive will not export is not on the user's disk.
      const connection = newUuidV7();
      const fixture = await enrol([connection]);
      await reconcile(fixture.scope, connection, [
        anObject({ sourceObjectId: "ok-1", path: "fixture/ok-1.md" }),
        anObject({ sourceObjectId: "ok-2", path: "fixture/ok-2.md" }),
        anUnretrievableObject({ sourceObjectId: "huge", path: "fixture/huge.md" }),
      ]);

      const repository = new ManifestFilesRepository(schema.db);
      const fetched = await repository.countVisibleForDevice(fixture.scope, [connection]);
      const found = await repository.countAllForDevice(fixture.scope, [connection]);

      expect(fetched).toBe(2);
      expect(found).toBe(3);
      expect(found - fetched).toBe(1);
    });

    it("counts the whole Vault for a Device subscribed to everything, and its own share for one scoped to a Connection", async () => {
      const mine = newUuidV7();
      const theirs = newUuidV7();
      const scoped = await enrol([mine]);
      await reconcile(scoped.scope, mine, [anObject({ sourceObjectId: "a", path: "fixture/a.md" })]);
      await reconcile(scoped.scope, theirs, [
        anObject({ sourceObjectId: "b", path: "fixture/b.md" }),
        anObject({ sourceObjectId: "c", path: "fixture/c.md" }),
      ]);

      const repository = new ManifestFilesRepository(schema.db);

      expect(await repository.countVisibleForDevice(scoped.scope, [mine])).toBe(1);
      expect(await repository.countVisibleForDevice(scoped.scope, ALL_CONNECTIONS)).toBe(3);
    });

    it("is a Device's to read and nobody else's — a session is refused", async () => {
      const fixture = await enrol();

      const asBrowser = await fetch(`${api.baseUrl}/api/device/manifest`, {
        headers: { cookie: `session=${fixture.browser.session}` },
      });

      expect(asBrowser.status).toBe(403);
      expect(await asBrowser.json()).toEqual({
        error: "forbidden",
        message: "Only a Device reads a Vault's contents",
      });
    });
  });

  // ── GET /api/device/files/download ─────────────────────────────────────────────────────────────────────

  describe("GET /api/device/files/download", () => {
    it("streams the bytes with all four headers, and no content-length to buffer them behind", async () => {
      const fixture = await enrol();
      // Big enough that a single TCP segment cannot carry it, so "arrived in pieces" is a fact
      // about the response rather than about the size of the file.
      const body = "x".repeat(3 * 1024 * 1024);
      await reconcile(fixture.scope, newUuidV7(), [
        anObject({ sourceObjectId: "big", path: "fixture/big.md", body }),
      ]);
      await store(fixture.scope, body);

      const response = await fixture.client.get("/api/device/files/download?path=fixture%2Fbig.md");

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/octet-stream");
      expect(response.headers.get("content-disposition")).toBe(
        "attachment; filename=\"big.md\"; filename*=UTF-8''big.md",
      );
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("cache-control")).toBe("no-store");
      // Not buffered: a body handed over whole arrives with a length. This one is piped.
      expect(response.headers.get("content-length")).toBeNull();

      const reader = (response.body as ReadableStream<Uint8Array>).getReader();
      let received = 0;
      let chunks = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        chunks += 1;
      }
      expect(received).toBe(body.length);
      expect(chunks).toBeGreaterThan(1);
    });

    it("answers 503 with Retry-After when the Buffer has no object — never 410", async () => {
      const fixture = await enrol();
      await reconcile(fixture.scope, newUuidV7(), [
        anObject({ sourceObjectId: "absent", path: "fixture/absent.md", body: "never stored" }),
      ]);

      const response = await fixture.client.get("/api/device/files/download?path=fixture%2Fabsent.md");

      expect(response.status).toBe(503);
      expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
      expect((await response.json()) as { error: string }).toMatchObject({ error: "content_unavailable" });
    });

    it("answers 404 and not 503 for an object with no content identity, and lists it nowhere", async () => {
      // A `503` is *come back later*, and there is no later: no
      // `buffer_objects` row can ever key a file we hold no hash for. So the download is a `404` and
      // the client's word for it is `gone`, which ends the retry loop rather than restarting it.
      //
      // A Device does not normally get here — `GET /api/device/manifest` does not carry a line with no
      // `content_hash`, which the first assertion pins — so reaching this route means a Device is
      // asking after a path it remembers from before the object stopped being deliverable.
      const fixture = await enrol();
      await reconcile(fixture.scope, newUuidV7(), [
        anObject({ sourceObjectId: "ordinary", path: "fixture/ordinary.md", body: "ordinary" }),
        anUnretrievableObject({ sourceObjectId: "big", path: "fixture/too-big-to-export.md" }),
      ]);

      const page = await manifestPage(fixture);
      const response = await fixture.client.get("/api/device/files/download?path=fixture%2Ftoo-big-to-export.md");

      expect(page.items.map((item) => item.path)).toEqual(["fixture/ordinary.md"]);
      expect(response.status).toBe(404);
      expect((await response.json()) as { error: string }).toMatchObject({ error: "not_found" });
      expect(await queue.pending(fixture.scope)).toEqual([]);
    });

    it("enqueues nothing on a miss — the rule this route exists to keep", async () => {
      const fixture = await enrol();
      await reconcile(fixture.scope, newUuidV7(), [
        anObject({ sourceObjectId: "absent", path: "fixture/absent.md", body: "never stored" }),
      ]);

      for (let attempt = 0; attempt < 3; attempt += 1) {
        expect((await fixture.client.get("/api/device/files/download?path=fixture%2Fabsent.md")).status).toBe(503);
      }

      // A GET that queued a third-party read would be a GET with a side effect, and enforcing that
      // rule in the control plane while breaking it here is what makes it unenforceable as a rule.
      expect(await queue.pending(fixture.scope)).toEqual([]);
    });

    it("refuses a file over the limit with file_too_large, and still lists it with its size", async () => {
      const fixture = await enrol();
      const oversized = MAX_DOWNLOADABLE_BYTES + 1;
      await reconcile(fixture.scope, newUuidV7(), [
        anObject({ sourceObjectId: "huge", path: "fixture/huge.zip", body: "huge", sizeBytes: oversized }),
      ]);

      const page = await manifestPage(fixture);
      const response = await fixture.client.get("/api/device/files/download?path=fixture%2Fhuge.zip");

      // Listed, with its size: silently omitting it would leave a person unable to tell an
      // oversized file from one we never saw.
      expect(page.items).toEqual([
        { path: "fixture/huge.zip", content_hash: contentHashOf("huge"), size_bytes: oversized, kind: "note" },
      ]);
      expect(response.status).toBe(413);
      expect((await response.json()) as { error: string }).toMatchObject({ error: "file_too_large" });
      // And it is refused permanently rather than deferred: no `Retry-After`, no job.
      expect(response.headers.get("retry-after")).toBeNull();
      expect(await queue.pending(fixture.scope)).toEqual([]);
    });

    it("answers another Vault's path the way it answers one that was never there", async () => {
      const victim = await enrol();
      const attacker = await enrol();
      await reconcile(victim.scope, newUuidV7(), [
        anObject({ sourceObjectId: "secret", path: "fixture/secret.md", body: "secret" }),
      ]);
      await store(victim.scope, "secret");

      const crossTenant = await attacker.client.get("/api/device/files/download?path=fixture%2Fsecret.md");
      const invented = await attacker.client.get("/api/device/files/download?path=fixture%2Fnothing.md");

      expect(crossTenant.status).toBe(404);
      expect(await crossTenant.json()).toEqual(await invented.json());
    });

    it("requires a path, and says so as a validation failure rather than a 500", async () => {
      const fixture = await enrol();

      const response = await fixture.client.get("/api/device/files/download");

      expect(response.status).toBe(400);
      expect((await response.json()) as { error: string }).toMatchObject({ error: "validation_failed" });
    });
  });

  // ── POST /api/device/prepare ───────────────────────────────────────────────────────────────────────────

  describe("POST /api/device/prepare", () => {
    interface PrepareBody {
      readonly results: { path: string; outcome: string; retry_after_seconds?: number; unretrievable_reason?: string }[];
      readonly retry_after_seconds: number | null;
    }

    it("answers per path — queued, available and gone in one call", async () => {
      const fixture = await enrol();
      await reconcile(fixture.scope, newUuidV7(), [
        anObject({ sourceObjectId: "present", path: "fixture/present.md", body: "present" }),
        anObject({ sourceObjectId: "absent", path: "fixture/absent.md", body: "absent" }),
      ]);
      await store(fixture.scope, "present");

      const response = await fixture.client.post("/api/device/prepare", {
        paths: ["fixture/present.md", "fixture/absent.md", "fixture/never-existed.md"],
      });
      const body = (await response.json()) as PrepareBody;

      expect(response.status).toBe(200);
      expect(body.results.map(({ path, outcome }) => ({ path, outcome }))).toEqual([
        { path: "fixture/present.md", outcome: "available" },
        { path: "fixture/absent.md", outcome: "queued" },
        { path: "fixture/never-existed.md", outcome: "gone" },
      ]);
      // The interval is the pass's, from the job that was enqueued — the Device defers the whole
      // sync rather than each file.
      expect(body.retry_after_seconds).toBeGreaterThan(0);
      expect(body.results[1]?.retry_after_seconds).toBe(body.retry_after_seconds);
    });

    it("⚠⚠ answers unretrievable — never gone — for an object that exists and cannot be fetched", async () => {
      // **This is where the outcome becomes something a person can
      // see, and where it stopped being a lie.** The row is in the Manifest with its path and its
      // kind — the file exists, and the Vault does not pretend otherwise — and the answer to *"may
      // I have it?"* is a permanent no. `queued` would promise work nobody can do and would re-run
      // a failing export on every pulse until the account is closed; `available` would send the
      // Device back to a download that has nothing to serve.
      //
      // ⚠⚠ And `gone` — which this answered until 2026-08-07 — means *this path is not in your
      // Manifest*, which a Device acts on by **deleting the local copy**. So a document sitting
      // safely in somebody's Drive was erased from their disk. The verdict beside the outcome is
      // the closed set the wire carries; Google's own sentence stays on the row, for an operator.
      const fixture = await enrol();
      await reconcile(fixture.scope, newUuidV7(), [
        anUnretrievableObject({ sourceObjectId: "big", path: "fixture/too-big-to-export.md" }),
      ]);

      const response = await fixture.client.post("/api/device/prepare", { paths: ["fixture/too-big-to-export.md"] });
      const body = (await response.json()) as PrepareBody;

      expect(body.results).toEqual([
        { path: "fixture/too-big-to-export.md", outcome: "unretrievable", unretrievable_reason: "too_large" },
      ]);
      expect(body.retry_after_seconds).toBeNull();
      // The whole point: no job, so no read of a third-party system, so no failure to repeat.
      expect(await queue.pending(fixture.scope)).toEqual([]);
    });

    it("coalesces: calling it twice for one path produces one job", async () => {
      const fixture = await enrol();
      await reconcile(fixture.scope, newUuidV7(), [
        anObject({ sourceObjectId: "absent", path: "fixture/absent.md", body: "absent" }),
      ]);

      const first = await fixture.client.post("/api/device/prepare", { paths: ["fixture/absent.md"] });
      // Twice in one body as well as twice in two calls — neither is allowed to queue two.
      const second = await fixture.client.post("/api/device/prepare", {
        paths: ["fixture/absent.md", "fixture/absent.md"],
      });

      expect(first.status).toBe(200);
      expect(((await second.json()) as PrepareBody).results).toHaveLength(1);

      const jobs = await queue.pending(fixture.scope);
      expect(jobs).toHaveLength(1);
      // The key is the *unit of preparation* — the object — and not the missed file.
      expect(jobs[0]?.unitKey).toContain("absent");
    });

    /**
     * ⚠⚠ **An object id with a colon in it** — every Slack day and thread (`<channel>:<date>`) and every
     * Telegram day (`<key>:<date>`) has one. BullMQ refuses a custom job id holding a `:` (unless it
     * happens to split into exactly three parts), so the unit key cannot reach the job id as written:
     * this answered `500` for every such miss, and the swept file never came back.
     */
    it("queues and coalesces a miss whose object id holds colons", async () => {
      const fixture = await enrol();
      await reconcile(fixture.scope, newUuidV7(), [
        anObject({ sourceObjectId: "C0123:2026-03-04", path: "fixture/one-colon.md", body: "one" }),
        anObject({ sourceObjectId: "a:b:c:d", path: "fixture/three-colons.md", body: "three" }),
      ]);

      const paths = ["fixture/one-colon.md", "fixture/three-colons.md"];
      const first = await fixture.client.post("/api/device/prepare", { paths });
      const second = await fixture.client.post("/api/device/prepare", { paths });

      expect(first.status).toBe(200);
      expect(((await first.json()) as PrepareBody).results.map((result) => result.outcome)).toEqual(["queued", "queued"]);
      expect(second.status).toBe(200);
      const jobs = await queue.pending(fixture.scope);
      expect(jobs.map((job) => job.unitKey.split(" ").at(-1)).sort()).toEqual(["C0123:2026-03-04", "a:b:c:d"]);
    });

    /**
     * ⚠⚠ **A `wholeConnection` Source's misses are one preparation of the Connection**. Its only way to produce a missed file is a full pass, so a
     * job per missed object was a full pass per missed object: 1 800 files lost with a Delivery
     * Buffer were 1 800 corpus reads. Asserted by the ids actually on Redis, read through the
     * harness's own handle rather than the port under test.
     */
    it("collapses every miss on a wholeConnection Source into one job for the Connection", async () => {
      const fixture = await enrol();
      const connectionId = newUuidV7();
      const objects = Array.from({ length: 40 }, (_, i) =>
        anObject({ sourceType: teamsSource.sourceType, sourceObjectId: `message-${i}`, kind: "message", path: `teams/message-${i}.md` }),
      );
      await reconcile(fixture.scope, connectionId, objects);

      const paths = objects.map((object) => object.path);
      const first = await fixture.client.post("/api/device/prepare", { paths: paths.slice(0, 25) });
      const second = await fixture.client.post("/api/device/prepare", { paths: paths.slice(20) });

      expect(((await first.json()) as PrepareBody).results.every((result) => result.outcome === "queued")).toBe(true);
      expect(((await second.json()) as PrepareBody).results.every((result) => result.outcome === "queued")).toBe(true);
      const jobs = await prepareJobsFor(api.queuePrefix, fixture.scope.vaultId);
      // The key names the Connection and nothing below it.
      expect(jobs.map((job) => String(job.id))).toEqual([
        preparationJobId(fixture.scope.vaultId, unitKeyOf({ connectionId, sourceType: teamsSource.sourceType })),
      ]);
      expect(String(jobs[0]?.id)).not.toContain("message-");
    });

    it.skipIf(airweaveBackendDir() === undefined)("⚠ prepares an experimental Source's files on refresh-experimental, never on prepare", async () => {
      // A preparation of a `wholeConnection` Source is a full read, and an unverified one must not
      // hold a slot a Device's verified files are waiting on.
      const fixture = await enrol();
      const connectionId = newUuidV7();
      await reconcile(fixture.scope, connectionId, [
        anObject({ sourceType: SLAB_SOURCE_TYPE, sourceObjectId: "t1", path: "slab/t1.md" }),
      ]);

      const response = await fixture.client.post("/api/device/prepare", { paths: ["slab/t1.md"] });

      expect(((await response.json()) as PrepareBody).results.map((result) => result.outcome)).toEqual(["queued"]);
      const vaultId = fixture.scope.vaultId;
      expect((await refreshExperimentalJobsFor(api.queuePrefix, vaultId)).map((job) => String(job.id))).toEqual([
        preparationJobId(vaultId, unitKeyOf({ connectionId, sourceType: SLAB_SOURCE_TYPE })),
      ]);
      expect(await prepareJobsFor(api.queuePrefix, vaultId)).toEqual([]);
      // Still the Vault's outstanding work, wherever it waits.
      expect((await queue.pending(fixture.scope)).map((job) => job.unitKey)).toEqual([
        unitKeyOf({ connectionId, sourceType: SLAB_SOURCE_TYPE }),
      ]);
    });

    it("in a mixed call, queues one job per wholeConnection Connection and one per missed object elsewhere", async () => {
      const fixture = await enrol();
      const teamsA = newUuidV7();
      const teamsB = newUuidV7();
      const drive = newUuidV7();
      const notion = newUuidV7();
      const teams = (connection: string, id: string): EnumeratedObject =>
        anObject({ sourceType: teamsSource.sourceType, sourceObjectId: id, kind: "message", path: `teams/${connection}/${id}.md` });
      await reconcile(fixture.scope, teamsA, [teams(teamsA, "a1"), teams(teamsA, "a2"), teams(teamsA, "a3")]);
      await reconcile(fixture.scope, teamsB, [teams(teamsB, "b1"), teams(teamsB, "b2")]);
      await reconcile(fixture.scope, drive, [
        anObject({ sourceType: GOOGLE_DRIVE_SOURCE_TYPE, sourceObjectId: "d1", kind: "doc", path: "drive/d1.md" }),
        anObject({ sourceType: GOOGLE_DRIVE_SOURCE_TYPE, sourceObjectId: "d2", kind: "doc", path: "drive/d2.md" }),
      ]);
      await reconcile(fixture.scope, notion, [
        anObject({ sourceType: NOTION_SOURCE_TYPE, sourceObjectId: "p1", kind: "page", path: "notion/p1.md" }),
        anObject({ sourceType: NOTION_SOURCE_TYPE, sourceObjectId: "p2", kind: "page", path: "notion/p2.md" }),
      ]);

      const response = await fixture.client.post("/api/device/prepare", {
        paths: [
          `teams/${teamsA}/a1.md`,
          "drive/d1.md",
          "notion/p1.md",
          `teams/${teamsB}/b1.md`,
          `teams/${teamsA}/a2.md`,
          "drive/d2.md",
          "notion/p2.md",
          `teams/${teamsB}/b2.md`,
          `teams/${teamsA}/a3.md`,
        ],
      });

      expect(response.status).toBe(200);
      const repeat = await fixture.client.post("/api/device/prepare", { paths: ["notion/p1.md"] });
      expect(repeat.status).toBe(200);
      expect(((await repeat.json()) as PrepareBody).results).toMatchObject([{ path: "notion/p1.md", outcome: "queued" }]);
      const vaultId = fixture.scope.vaultId;
      const ids = (await prepareJobsFor(api.queuePrefix, vaultId)).map((job) => String(job.id)).sort();
      expect(ids).toEqual(
        [
          preparationJobId(vaultId, unitKeyOf({ connectionId: teamsA, sourceType: teamsSource.sourceType })),
          preparationJobId(vaultId, unitKeyOf({ connectionId: teamsB, sourceType: teamsSource.sourceType })),
          preparationJobId(
            vaultId,
            unitKeyOf({ connectionId: drive, sourceType: GOOGLE_DRIVE_SOURCE_TYPE, kind: "doc", sourceObjectId: "d1" }),
          ),
          preparationJobId(
            vaultId,
            unitKeyOf({ connectionId: drive, sourceType: GOOGLE_DRIVE_SOURCE_TYPE, kind: "doc", sourceObjectId: "d2" }),
          ),
          preparationJobId(
            vaultId,
            unitKeyOf({ connectionId: notion, sourceType: NOTION_SOURCE_TYPE, kind: "page", sourceObjectId: "p1" }),
          ),
          preparationJobId(
            vaultId,
            unitKeyOf({ connectionId: notion, sourceType: NOTION_SOURCE_TYPE, kind: "page", sourceObjectId: "p2" }),
          ),
        ].sort(),
      );
    });

    it("re-confirms the Buffer window for a path that turned out to be present", async () => {
      // The
      // download that noticed the miss cannot write, so this is where "a read re-confirms the
      // content" lives [see delivery-buffer.service.ts, `reconfirm`].
      const fixture = await enrol();
      await reconcile(fixture.scope, newUuidV7(), [
        anObject({ sourceObjectId: "present", path: "fixture/present.md", body: "present" }),
      ]);
      await store(fixture.scope, "present");
      await schema.query("update buffer_objects set expires_at = now() + interval '1 minute'");

      await fixture.client.post("/api/device/prepare", { paths: ["fixture/present.md"] });

      const { rows } = await schema.query<{ seconds: string }>(
        "select extract(epoch from (expires_at - now()))::text as seconds from buffer_objects",
      );
      expect(Number(rows[0]?.seconds)).toBeGreaterThan(60);
    });

    it("takes facts and not policy — force_full_sync is not a body this endpoint knows", async () => {
      const fixture = await enrol();

      const inverted = await fixture.client.post("/api/device/prepare", { force_full_sync: true });
      const empty = await fixture.client.post("/api/device/prepare", { paths: [] });

      expect(inverted.status).toBe(400);
      expect(empty.status).toBe(400);
      expect(await queue.pending(fixture.scope)).toEqual([]);
    });

    it("prepares nothing outside the Device's own Connections", async () => {
      const granted = newUuidV7();
      const withheld = newUuidV7();
      const fixture = await enrol([granted]);
      await reconcile(fixture.scope, withheld, [
        anObject({ sourceObjectId: "withheld", path: "fixture/theirs.md", body: "theirs" }),
      ]);

      const response = await fixture.client.post("/api/device/prepare", { paths: ["fixture/theirs.md"] });

      // Not "forbidden": for this Device the path is not in the Manifest, which is what `gone`
      // means — and the answer is the same one an invented path gets, so it is no oracle.
      expect(((await response.json()) as PrepareBody).results).toEqual([{ path: "fixture/theirs.md", outcome: "gone" }]);
      expect(await queue.pending(fixture.scope)).toEqual([]);
    });
  });
});
