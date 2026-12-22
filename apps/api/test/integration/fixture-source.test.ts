import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { stableIdToken } from "../../src/modules/export/path-rules.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { FIXTURE_SOURCE_TYPE } from "../../src/modules/ingestion/sources/fixture-source.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";
import { EXPERIMENTAL_SOURCES } from "../../src/modules/ingestion/vendored/experimental-source.js";

/**
 * **L4's exit criterion, as one test**.
 *
 * The Fixture Source walks **connect → `Entity` → Normalize → Export → Manifest → Buffer → a Device
 * downloads the file and it lands on disk**, and there is no stub anywhere in that path:
 *
 * | Step | What actually runs |
 * |---|---|
 * | connect | `ConnectionLifecycleService.beginConnect` + `completeConnect` — a real `connections` row, a real sealed credential |
 * | trigger | the Device's own `POST /api/device/pulse`, which enqueues on the real BullMQ `refresh` queue |
 * | read | `RefreshConsumer` → `RefreshService` → `SourceRuntime.read` → the plugin's Extractor |
 * | normalize + export | the plugin's Normalizer through the real `Exporter` and its path rules |
 * | manifest | `ReconciliationService.reconcile`, on the destructive `full-connection` branch |
 * | buffer | `DeliveryBufferService.store` against the real MinIO |
 * | download | `GET /api/device/files/download` over HTTP, as the enrolled Device, written to disk |
 *
 * The Account, the Vault and the Device come from `test/support/account-fixture.ts` **unchanged** —
 * criterion 6, and the reason L0b's factory was built the way it was.
 *
 * The Source is registered by the same `SourceCatalog` a production boot runs, behind
 * `FIXTURE_SOURCE_ENABLED`; this file passes the flag through `bootApi`'s `env` and there is no
 * test-only `register` call anywhere in the repository.
 */

const SAMPLES: ReadonlyArray<{ readonly relativePath: string; readonly body: string }> = [
  { relativePath: "roof.md", body: "the roof is fine" },
  { relativePath: "notes/kitchen.md", body: "the tap drips" },
  { relativePath: "notes/garden.md", body: "the hedge needs cutting" },
];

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

describeIntegration("the Fixture Source, end to end", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let sampleDirectory: string;
  /** Where the Device puts what it downloaded. The "lands on disk" half of criterion 1. */
  let deviceFolder: string;

  beforeAll(async () => {
    sampleDirectory = await mkdtemp(join(tmpdir(), "moat8-fixture-samples-"));
    deviceFolder = await mkdtemp(join(tmpdir(), "moat8-fixture-device-"));
    for (const sample of SAMPLES) {
      const absolute = join(sampleDirectory, ...sample.relativePath.split("/"));
      await mkdir(join(absolute, ".."), { recursive: true });
      await writeFile(absolute, sample.body, "utf8");
    }

    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    // The flag a production image would refuse outside development, and the only thing that puts
    // the Fixture in the registry [`platform/config/config.schema.ts`, `source-catalog.ts`].
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { FIXTURE_SOURCE_ENABLED: "true", SHOPIFY_SOURCE_ENABLED: "true", IBKR_SOURCE_ENABLED: "true" } });
    // One worker, started once, consuming this file's own queue prefix for the whole suite.
    expect(api.app.get(RefreshConsumer).start()).toBe(true);
  }, 60_000);

  afterAll(async () => {
    await api.close();
    await google.close();
    await rm(sampleDirectory, { recursive: true, force: true });
    await rm(deviceFolder, { recursive: true, force: true });
  });

  /** `account-fixture.ts`, called the way every other integration file calls it — unchanged. */
  const enrol = async (): Promise<TestAccountFixture> => {
    api.resetRegistrationLimit();
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `fixture-source-${newUuidV7()}`, email: `fixture-${newUuidV7()}@example.com` },
    });
  };

  /**
   * The connect flow, minus the OAuth callback that this build deliberately does not have. Everything downstream of the callback is real: a `connecting` row, a bound
   * provider account, a sealed credential, and an `active` Connection.
   */
  const connect = async (fixture: TestAccountFixture, directory: string): Promise<string> => {
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const created = await lifecycle.beginConnect(fixture.scope, {
      sourceType: FIXTURE_SOURCE_TYPE,
      typedName: "local samples",
      config: { directory },
    });
    await lifecycle.completeConnect(fixture.scope, created.id, {
      providerAccountId: directory,
      accountName: null,
      nameEntersPath: false,
      credentialOwnerId: null,
      // A credential the Extractor never obtains and the transport never sends — see
      // `fixture-source.ts` for why the Fixture holds one at all.
      credential: { kind: "apiKey", secret: JSON.stringify({ accessToken: "the-fixture-never-sends-this" }) },
    });
    return created.id;
  };

  const pulse = async (fixture: TestAccountFixture): Promise<void> => {
    const response = await fixture.client.post("/api/device/pulse", { manifest_version: null });
    expect(response.status).toBe(200);
  };

  const manifestPage = async (fixture: TestAccountFixture): Promise<ManifestPage> => {
    const response = await fixture.client.get("/api/device/manifest");
    expect(response.status).toBe(200);
    return (await response.json()) as ManifestPage;
  };

  /** Polls the Manifest the way a Device would, until the refresh this pulse asked for has landed. */
  const manifestOnceItHas = async (fixture: TestAccountFixture, files: number): Promise<ManifestPage> => {
    const deadline = Date.now() + 40_000;
    for (;;) {
      const page = await manifestPage(fixture);
      if (page.items.length === files && page.manifest_version !== "0") return page;
      if (Date.now() > deadline) {
        throw new Error(`the Manifest still holds ${page.items.length} file(s) at version ${page.manifest_version}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };

  const download = async (fixture: TestAccountFixture, path: string): Promise<Response> =>
    fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(path)}`);

  // ── Criterion 1 ────────────────────────────────────────────────────────────────────────────────

  describe("connect → Entity → Normalize → Export → Manifest → Buffer → the Device's disk", () => {
    it("is one path with no stub in it, and the file lands on disk with the bytes we exported", async () => {
      const fixture = await enrol();
      await connect(fixture, sampleDirectory);

      // The **real** trigger: the Device pulses, the pulse enqueues, the worker consumes.
      await pulse(fixture);
      const page = await manifestOnceItHas(fixture, SAMPLES.length);

      // The Manifest is what a Source produced, and it still shows a Device exactly four fields.
      expect(Object.keys(page.items[0] ?? {}).sort()).toEqual(["content_hash", "kind", "path", "size_bytes"]);
      expect(BigInt(page.manifest_version)).toBeGreaterThan(0n);

      // **Criterion 4, on the live path**: every leaf carries the stable object id, which is the
      // file's path at the "provider". The Exporter validated this; here it is on the wire.
      for (const sample of SAMPLES) {
        const token = stableIdToken(sample.relativePath);
        const line = page.items.find((item) => item.path.includes(token));
        expect(line, `no Manifest line carries the id token ${token}`).toBeDefined();
        expect(line?.kind).toBe("note");
        // The path rules ran: `fixture-files/<year>/<month>/<title>-<id>.md`, and the `/` inside
        // the object id became `_` because a Normalizer cannot smuggle a directory through a name.
        expect(line?.path).toMatch(new RegExp(`^${FIXTURE_SOURCE_TYPE}/\\d{4}/\\d{2}/[^/]+\\.md$`));
      }

      const target = page.items.find((item) => item.path.includes(stableIdToken("notes/kitchen.md")));
      if (!target) throw new Error("the kitchen note is not in the Manifest");

      const response = await download(fixture, target.path);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/octet-stream");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");

      // And it lands on disk. The bytes are written exactly as they arrived, then read back.
      const landed = join(deviceFolder, ...target.path.split("/"));
      await mkdir(join(landed, ".."), { recursive: true });
      const body = Buffer.from(await response.arrayBuffer());
      await writeFile(landed, body);

      const onDisk = await readFile(landed);
      expect(onDisk.byteLength).toBe(target.size_bytes);
      // The Manifest's hash is the hash of what the Device now holds — end to end, in one line.
      expect(createHash("sha256").update(onDisk).digest("hex")).toBe(target.content_hash);
      // And it is the rendered file, not the raw sample: the Normalizer's header plus the body.
      expect(onDisk.toString("utf8")).toContain("the tap drips");
      expect(onDisk.toString("utf8")).toContain("- object: notes/kitchen.md");
    }, 90_000);
  });

  // ── Criterion 5 ────────────────────────────────────────────────────────────────────────────────

  describe("the two declarations have live consumers", () => {
    it("reconciles destructively because the Fixture declares enumeration: census", async () => {
      const fixture = await enrol();
      const directory = await mkdtemp(join(tmpdir(), "moat8-fixture-shrink-"));
      await writeFile(join(directory, "kept.md"), "kept", "utf8");
      await writeFile(join(directory, "removed.md"), "removed", "utf8");
      await connect(fixture, directory);

      await pulse(fixture);
      const before = await manifestOnceItHas(fixture, 2);

      // The object disappears at the "provider". ⚠ The next read's **coverage is `incremental`** and
      // it deletes anyway, which is the whole: a completed census is the second
      // sufficient input to the deletion permit, so the kept set is a list of addresses nobody
      // fetched.
      await rm(join(directory, "removed.md"));
      await pulse(fixture);
      const after = await manifestOnceItHas(fixture, 1);

      expect(after.items[0]?.path).toContain(stableIdToken("kept.md"));
      // Deleting is a Manifest mutation, so the version moved — which is how the Device knows.
      expect(BigInt(after.manifest_version)).toBeGreaterThan(BigInt(before.manifest_version));

      await rm(directory, { recursive: true, force: true });
    }, 90_000);

    it("repairs one missed file through an addressed read because it declares prepare: byObject", async () => {
      const fixture = await enrol();
      const directory = await mkdtemp(join(tmpdir(), "moat8-fixture-prepare-"));
      await writeFile(join(directory, "missed.md"), "the content a Device could not download", "utf8");
      await writeFile(join(directory, "present.md"), "still here", "utf8");
      await connect(fixture, directory);

      await pulse(fixture);
      const page = await manifestOnceItHas(fixture, 2);
      const missed = page.items.find((item) => item.path.includes(stableIdToken("missed.md")));
      if (!missed) throw new Error("the missed note is not in the Manifest");

      // The Buffer's retention window closes on everything this Vault holds, and the **real** sweep
      // collects it: bytes out of MinIO, rows out of `buffer_objects`. That is the miss a Device
      // reports, arrived at the way it actually arrives rather than by deleting a row.
      await schema.query("update buffer_objects set expires_at = now() - interval '1 day' where vault_id = $1", [
        fixture.scope.vaultId,
      ]);
      const swept = await api.app.get(DeliveryBufferService).sweep(new Date());
      expect(swept.collected).toBeGreaterThan(0);

      expect((await download(fixture, missed.path)).status).toBe(503);

      // The Device reports the miss; the server prices it. `byObject` is what makes the job an
      // addressed read of one object rather than a re-listing of the whole directory.
      const prepared = await fixture.client.post("/api/device/prepare", { paths: [missed.path] });
      expect(prepared.status).toBe(200);
      const report = (await prepared.json()) as { results: { path: string; outcome: string }[] };
      expect(report.results).toEqual([{ path: missed.path, outcome: "queued", retry_after_seconds: 30 }]);

      const deadline = Date.now() + 40_000;
      for (;;) {
        const response = await download(fixture, missed.path);
        if (response.status === 200) {
          expect(Buffer.from(await response.arrayBuffer()).toString("utf8")).toContain(
            "the content a Device could not download",
          );
          break;
        }
        await response.body?.cancel();
        if (Date.now() > deadline) throw new Error(`the prepared file never became downloadable (${response.status})`);
        await new Promise((resolve) => setTimeout(resolve, 250));
      }

      // **The addressed read did not reconcile.** Its coverage is `addressed-object`, so the other
      // file is still listed — fetching one object says nothing about the rest.
      const afterPrepare = await manifestPage(fixture);
      expect(afterPrepare.items).toHaveLength(2);

      await rm(directory, { recursive: true, force: true });
    }, 90_000);
  });

  // ── Criterion 2, on the live registry ──────────────────────────────────────────────────────────

  describe("the registry a production boot builds", () => {
    it("holds the Fixture, registered by the same call every later Source will use", () => {
      // "Every later Source" is no longer hypothetical. Drive registers through the same call, and
      // **unconditionally**. false` rather
      // than hiding it, so a flag that kept it out of the registry would keep it out of the catalog
      // too. ⚠ **Gmail is the second, and it arrived here as a red test, which is the point**. the
      // exact list is asserted rather than loosened to `toContain`, because a Source arriving in a
      // production boot without anyone noticing is what this criterion exists to catch. Both Google
      // Sources share one OAuth client, so the *unconfigured* boot marks two rows and hides neither.
      // ⚠ **Google Calendar is the third, and it arrived here as a red test too**.
      // Of the hand-written lists a third Source touches, this is the **only** one that goes red on
      // its own — `source-registry.test.ts`'s `shipped` fails *silently* by simply not checking the
      // new Source. That asymmetry is why registration and those lists land together.
      const registry = api.app.get(SourceRegistry);
      expect(registry.has(FIXTURE_SOURCE_TYPE)).toBe(true);
      expect(registry.list().map((plugin) => plugin.sourceType)).toEqual([
        "google_drive",
        "gmail",
        "google_calendar",
        // ⚠ **Slack is the fourth, and its position in this array is the assertion**. It registers **before** the Fixture's environment-gated early return, and a
        // `register` written below that `if` would never run in production — the Source would simply
        // not exist there, with no catalog row and no read path, and every development boot would look
        // correct. This list is exactly what catches that, and it caught it by being ordered.
        "slack",
        // ⚠ **Fathom is the fifth, above the same early return and for the same reason**: a `register` below it would never run in production.
        "fathom",
        // Telegram is the sixth, on the same terms and for the same reason: before the Fixture's early
        // return, or it would not exist in production.
        "telegram",
        // tl;dv is the seventh, above the same early return and for the same reason. It is the first Source with nothing to configure at all, so it is the first
        // row `describe()` can never mark `not_configured`.
        "tldv",
        // PostgreSQL is the eighth, on the same terms: above the Fixture's early return, or it would
        // not exist in production.
        "postgres",
        // Metabase registers right after PostgreSQL, above the same early return [metabase-connector].
        "metabase",
        // Airtable is native now, registered right after Metabase.
        "airtable",
        // Zoom is native too, right after Airtable and on its experimental terms [zoom-native spec].
        "zoom",
        // Teams right after Zoom, native on the same experimental terms.
        "teams",
        // Fireflies is the eleventh here, promoted out of the experimental list below and registered
        // above the same early return.
        "fireflies",
        "jira",
        // Confluence right after it, Jira's shape on its own Atlassian app, experimental.
        "confluence",
        // Outlook Mail and Outlook Calendar right after Confluence, natively and above the same early return; they replaced the vendored rows.
        "outlook_mail",
        "outlook_calendar",
        // Shopify right after it, above the same early return.
        "shopify",
        // IBKR right after it, above the same early return.
        "ibkr",
        // Notion, the vendored Source above the same early return.
        "notion",
        // Every experimental Source, in its list's order, above the same early return.
        ...EXPERIMENTAL_SOURCES.map((row) => row.sourceType),
        FIXTURE_SOURCE_TYPE,
      ]);
      // The declarations the reconciler and Prepare read, as data on the plugin. ⚠ `census` since
      // wave 4: this Source is the live consumer of the listing-only
      // read.
      // ⚠ **`fixtureAlwaysFullSource` is no longer the walking path's only cover**. It was written because `alwaysFull` had a registered *declaration* and no
      // registered *producer*; Google Calendar is that producer now — a real corpus, a real
      // provider, a `WalkingEnumeration` with `prepare: "byObject"`, exercised end to end by
      // `google-calendar.test.ts`. The Fixture variant stays and its job changes: it is the arm's
      // cover **without a provider in the way**, which is what lets a runtime-level test drive a
      // walking read's endings and skips directly, and it remains deliberately unregistered so it
      // never reaches the list above.
      const plugin = registry.require(FIXTURE_SOURCE_TYPE);
      expect(plugin.enumeration).toEqual({ kind: "census" });
      expect(plugin.prepare).toBe("byObject");
    });
  });
});
