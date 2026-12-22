import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Clock,
  type ClientInfo,
  type LocalVault,
  type VaultBackend,
  createMoat8V1Backend,
  runPulseLoop,
  type SyncResult,
  loadState,
  saveState,
  SyncSupervisor,
} from "@moat8/client-core";
import { enrollTestVault } from "../support/client-enrollment.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { stableIdToken } from "../../src/modules/export/path-rules.js";
import { FIXTURE_SOURCE_TYPE } from "../../src/modules/ingestion/sources/fixture-source.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi, postAsBrowser, putAsBrowser, getAsBrowser } from "../support/sign-in.js";

/**
 * **The shipped client, against this server, end to end**.
 *
 * `test/integration/fixture-source.test.ts` proves the *server's* path — connect, read, normalize,
 * export, Manifest, Buffer, download — by driving the routes with `fetch`. This file proves the
 * half that had no proof at all until the client cutover: that **`packages/client-core`'s own sync
 * engine**, unmodified and with nothing injected between it and the socket, fills a folder from
 * this server and repairs itself when the Delivery Buffer loses a file.
 *
 * Nothing is stood in for on either side:
 *
 * | Step | What actually runs |
 * |---|---|
 * | sign in | `GET /api/auth/google/start` → `/api/auth/google/callback` against the fake issuer |
 * | connect | `ConnectionLifecycleService` — a real `connections` row and a real sealed credential |
 * | Setup code | `POST /api/dashboard/setup-codes`, from that browser session, through CSRF |
 * | enroll | `SyncSupervisor.enroll` → `Moat8V1Backend.enroll` → `POST /api/device/redeem`, which claims the folder |
 * | trigger | the client's own `backend.pulse(…)`, which enqueues on the real BullMQ queue |
 * | sync | `SyncSupervisor.syncNow` → ordinary Pulse/update cycle → `GET /api/device/manifest`, `GET /api/device/files/download` |
 * | repair | `POST /api/device/prepare` with the paths the pass missed, and an addressed read behind it |
 *
 * The one seam is the **clock**, and it is a seam the engine already has: a `queued` answer names
 * an interval in tens of seconds, and this waits a fraction of it. The requests, their order, and
 * every decision between them are the shipped code's.
 */

vi.mock("../../src/modules/identity/scope-edit-builds.js", () => ({VERIFIED_SCOPE_EDIT_BUILDS: {
  cli: {production: "9.9.9", dev: null}, desktop: {production: null, dev: null},
}}));

const SAMPLES: ReadonlyArray<{ readonly relativePath: string; readonly body: string }> = [
  { relativePath: "roof.md", body: "the roof is fine" },
  { relativePath: "notes/kitchen.md", body: "the tap drips" },
  { relativePath: "notes/garden.md", body: "the hedge needs cutting" },
];

/** What a real install sends. The version is above any floor this boot configures. */
const CLIENT: ClientInfo = {
  id: newUuidV7(),
  name: "the engine under test",
  version: "9.9.9",
  platform: "test",
  kind: "cli",
};

/**
 * A clock that answers every wait in a fraction of the time and records what was asked for.
 *
 * The engine defers a whole pass on the interval `prepare` names, and this
 * server names 30 seconds for an addressed read. Honouring it literally would make the test a
 * two-minute wait on a job that finishes in one. What is *not* faked is that a wait happened at
 * all, or how many passes it took.
 */
function impatientClock(): { clock: Clock; sleeps: number[] } {
  const sleeps: number[] = [];
  return {
    sleeps,
    clock: {
      now: () => Date.now(),
      sleep: async (ms: number) => {
        sleeps.push(ms);
        await new Promise((resolve) => setTimeout(resolve, ms === 0 ? 0 : 200));
      },
    },
  };
}

describeIntegration("the sync engine against apps/api", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let sampleDirectory: string;

  beforeAll(async () => {
    sampleDirectory = await mkdtemp(join(tmpdir(), "moat8-device-sync-samples-"));
    for (const sample of SAMPLES) {
      const absolute = join(sampleDirectory, ...sample.relativePath.split("/"));
      await mkdir(join(absolute, ".."), { recursive: true });
      await writeFile(absolute, sample.body, "utf8");
    }

    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { FIXTURE_SOURCE_ENABLED: "true" } });
    expect(api.app.get(RefreshConsumer).start()).toBe(true);
  }, 60_000);

  afterAll(async () => {
    await api.close();
    await google.close();
    await rm(sampleDirectory, { recursive: true, force: true });
  });

  const enrol = async (): Promise<TestAccountFixture> => {
    api.resetRegistrationLimit();
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `device-sync-${newUuidV7()}`, email: `device-sync-${newUuidV7()}@example.com` },
    });
  };

  /** The connect flow minus the OAuth callback the Fixture deliberately does not have. */
  const connect = async (fixture: TestAccountFixture, directory = sampleDirectory): Promise<string> => {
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
      credential: { kind: "apiKey", secret: JSON.stringify({ accessToken: "the-fixture-never-sends-this" }) },
    });
    return created.id;
  };

  /**
   * Pulse until the Manifest this Device can see holds `files` lines — the Device's own way of
   * asking, and the Device's own way of finding out, with no queue or database read in between.
   */
  const pulseUntilListed = async (backend: VaultBackend, files: number): Promise<void> => {
    const deadline = Date.now() + 40_000;
    for (;;) {
      await backend.pulse({ manifestVersion: null });
      const page = await backend.fetchManifest({});
      if (page.items.length === files && page.manifestVersion !== "0") return;
      if (Date.now() > deadline) {
        throw new Error(`the Manifest still holds ${page.items.length} line(s) at ${page.manifestVersion}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };

  it("enrolls with a real Setup code, fills a folder, and repairs a file the Buffer lost", async () => {
    const fixture = await enrol();
    await connect(fixture);

    // ── The Setup code, minted the way a person mints one ──────────────────────────────────────
    const minted = await postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, { device_name: "Test device", sources: "all" });
    expect(minted.status).toBe(201);
    const { code } = (await minted.json()) as { code: string };

    // ── Enrollment, through the client's own code path ─────────────────────────────────────────
    const folder = await mkdtemp(join(tmpdir(), "moat8-device-sync-vault-"));
    const factory = createMoat8V1Backend({ baseUrl: api.baseUrl });
    const enrolled = await enrollTestVault(factory, { setupCode: code, client: CLIENT, localPath: folder, baseUrl: api.baseUrl });

    // The Vault the token is bound to is the one this Account owns — the id came back on the wire,
    // not from a database read.
    expect(enrolled.vaultId).toBe(fixture.scope.vaultId);
    expect(enrolled.claim.vaultId).toBe(fixture.scope.vaultId);

    const vault: LocalVault = { vaultId: enrolled.vaultId, label: "personal", path: folder };
    const raw = factory.connect({
      baseUrl: api.baseUrl,
      token: enrolled.deviceToken,
      vaultId: enrolled.vaultId,
      client: CLIENT,
    });
    // Watched, not replaced: every call still lands on `raw`, and this only records what the
    // engine decided to ask for.
    const prepared: string[][] = [];
    const downloaded: string[] = [];
    const backend: VaultBackend = {
      ...raw,
      prepare: async (input, options) => {
        prepared.push([...input.paths]);
        return raw.prepare(input, options);
      },
      downloadFile: async (path, options) => {
        downloaded.push(path);
        return raw.downloadFile(path, options);
      },
    };

    const repairing = impatientClock();
    const supervisor = new SyncSupervisor({ clock: repairing.clock, sync: { attempts: 30 } });
    supervisor.add({ vault, backend });
    try {
      // ── The first sync ───────────────────────────────────────────────────────────────────────
      await pulseUntilListed(backend, SAMPLES.length);
      const listing = await backend.fetchManifest({});
      const [firstCycle] = await supervisor.syncNow();
      expect(firstCycle).toMatchObject({ error: null, skipped: false });
      const first = firstCycle!.result!;

      expect(first.downloaded).toBe(SAMPLES.length);
      expect(first.missing).toEqual([]);
      expect(first.failed).toBe(0);
      // Nothing was deleted and nothing was held back: this Vault has a real version and nothing
      // stale in it, so the floor had no opinion to have.
      expect(first.cleanupSkipped).toBe(false);
      expect(first.deleted).toBe(0);

      for (const line of listing.items) {
        const onDisk = await readFile(join(folder, ...line.path.split("/")));
        // The server's own hash of the bytes now on this disk. End to end, in one line.
        expect(createHash("sha256").update(onDisk).digest("hex")).toBe(line.contentHash);
      }

      // ── The repair round trip ────────────────────────────────────────────────────────────────
      const target = listing.items.find((line) => line.path.includes(stableIdToken("notes/kitchen.md")));
      if (!target) throw new Error("the kitchen note is not in the Manifest");

      // **One** object leaves the Buffer, through the real sweep: `expires_at` in the past, then
      // bytes out of MinIO and its row out of `buffer_objects`. That is how a miss actually
      // arrives — the Manifest still lists the file, and there is nothing to serve for it.
      await schema.query(
        "update buffer_objects set expires_at = now() - interval '1 day' where vault_id = $1 and content_hash = $2",
        [fixture.scope.vaultId, target.contentHash],
      );
      expect((await api.app.get(DeliveryBufferService).sweep(new Date())).collected).toBe(1);

      // A Local
      // Vault is disposable, so a file the user deleted is a file the next pass must fetch again.
      await rm(join(folder, ...target.path.split("/")));
      const state = await loadState(folder);
      delete state.files[target.path];
      state.manifestVersion = null;
      await saveState(folder, state);

      prepared.length = 0;
      downloaded.length = 0;
      repairing.sleeps.length = 0;
      const [secondCycle] = await supervisor.syncNow();
      expect(secondCycle).toMatchObject({ error: null, skipped: false });
      const second = secondCycle!.result!;

      // The pass asked for exactly the file it was missing — not the Vault, not the Connection.
      expect(downloaded[0]).toBe(target.path);
      // And it reported exactly that path, as facts rather than a policy flag.
      expect(prepared[0]).toEqual([target.path]);
      // It waited, because the server said `queued` — a client that did not would spin.
      expect(repairing.sleeps.some((ms) => ms > 0)).toBe(true);

      // Then it got the file, byte for byte, without anything else in the Vault being re-fetched.
      expect(second.missing).toEqual([]);
      expect(second.downloaded).toBe(1);
      expect(second.skipped).toBe(SAMPLES.length - 1);
      const repaired = await readFile(join(folder, ...target.path.split("/")));
      expect(createHash("sha256").update(repaired).digest("hex")).toBe(target.contentHash);
      expect(repaired.toString("utf8")).toContain("the tap drips");
      expect((await loadState(folder)).missing).toEqual([]);
    } finally {
      await supervisor.stop();
      await rm(folder, { recursive: true, force: true });
    }
  }, 120_000);

  it("destroys its own Device token on the way out, with that token", async () => {
    // The disconnect path both frontends take. After it, the credential is not
    // merely forgotten locally — it does not work.
    const fixture = await enrol();
    const minted = await postAsBrowser(api, "/api/dashboard/setup-codes", fixture.browser, { device_name: "Test device", sources: "all" });
    const { code } = (await minted.json()) as { code: string };
    const folder = await mkdtemp(join(tmpdir(), "moat8-device-revoke-"));
    const factory = createMoat8V1Backend({ baseUrl: api.baseUrl });

    try {
      const enrolled = await enrollTestVault(factory, { setupCode: code, client: CLIENT, localPath: folder, baseUrl: api.baseUrl });
      const backend = factory.connect({
        baseUrl: api.baseUrl,
        token: enrolled.deviceToken,
        vaultId: enrolled.vaultId,
        client: CLIENT,
      });
      expect((await backend.fetchManifest({})).items).toEqual([]);

      const supervisor = new SyncSupervisor();
      supervisor.add({ vault: { label: "personal", vaultId: enrolled.vaultId, path: folder }, backend });
      try { await supervisor.disconnect("personal", () => backend.revokeSelf()); }
      finally { await supervisor.stop(); }

      // The same token, the same route, one call later. `401` is the only answer this wire gives
      // for revoked, wrong and unknown alike, and the client turns it into "enroll again".
      const after = await fetch(`${api.baseUrl}/api/device/manifest`, {
        headers: { authorization: `Bearer ${enrolled.deviceToken}` },
      });
      expect(after.status).toBe(401);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }, 60_000);
  it("applies scope narrowing, expansion, mass and empty cleanup through the ordinary loop after offline edits", async () => {
    const f = await enrol();
    const directory = await mkdtemp(join(tmpdir(), "moat8-scope-loop-source-"));
    const folder = await mkdtemp(join(tmpdir(), "moat8-scope-loop-vault-"));
    try {
      for (let i = 0; i < 61; i++) await writeFile(join(directory, `${i === 0 ? "keep" : "drop"}-${i}.md`), `body ${i}`);
      const connectionId = await connect(f, directory);
      const minted = await postAsBrowser(api, "/api/dashboard/setup-codes", f.browser, {device_name: "scope loop", sources: "all"});
      const {code} = await minted.json() as {code: string};
      const factory = createMoat8V1Backend({baseUrl: api.baseUrl});
      const enrolled = await enrollTestVault(factory, {setupCode: code, client: CLIENT, localPath: folder, baseUrl: api.baseUrl});
      const backend = factory.connect({baseUrl: api.baseUrl, token: enrolled.deviceToken, vaultId: enrolled.vaultId, client: CLIENT});
      const vault: LocalVault = {vaultId: enrolled.vaultId, label: "scope", path: folder};
      await pulseUntilListed(backend, 61);
      const screen = await (await getAsBrowser(api, "/api/dashboard/devices", f.browser)).json() as {devices: {id: string; name: string}[]};
      const deviceId = screen.devices.find(d => d.name === "scope loop")!.id;
      const edit = async (include?: string) => {
        const response = await putAsBrowser(api, `/api/dashboard/devices/${deviceId}/scope`, f.browser, include === undefined ? {sources: "all"} : {sources: [connectionId], file_filters: {[connectionId]: {include: [include]}}});
        expect(response.status).toBe(200);
      };
      // One run of the shipped loop; its own cleanupDeferred branch schedules confirmation.
      const runUntil = async (listed: number, activeBackend = backend) => {
        const controller = new AbortController();
        const passes: SyncResult[] = [];
        const errors: string[] = [];
        const timeout = setTimeout(() => controller.abort(), 30_000);
        try {
          await runPulseLoop(activeBackend, vault, {signal: controller.signal, clock: impatientClock().clock,
            sync: {attempts: 30}, onEvent: event => {if (event.type === "error") errors.push(event.message);},
            onSynced: result => {passes.push(result); if (result.listed === listed && !result.cleanupSkipped && result.failed === 0) controller.abort();},
          });
        } finally {clearTimeout(timeout);}
        expect(errors).toEqual([]);
        expect(passes.at(-1)).toMatchObject({listed, cleanupSkipped: false, failed: 0});
        return passes;
      };
      await runUntil(61);
      const listing = await backend.fetchManifest({});
      const removed = listing.items.find(line => line.path.includes("drop-1_")) ?? listing.items.find(line => line.path.includes("drop-"))!;
      const retained = listing.items.find(line => line.path.includes("keep-0"))!;
      const absolute = (path: string) => join(folder, ...path.split("/"));
      await writeFile(absolute(removed.path), "locally changed tracked file");
      await writeFile(join(folder, "my-untracked.txt"), "leave me alone");
      const allowedBytes = await readFile(absolute(retained.path), "utf8");
      // No loop is running while the owner edits; Save alone must not claim or perform disk cleanup.
      await edit("keep-");
      expect(await readFile(absolute(removed.path), "utf8")).toBe("locally changed tracked file");
      const mass = await runUntil(1);
      expect(mass[0]).toMatchObject({cleanupSkipped: true, deleted: 0});
      expect(mass.length).toBeGreaterThanOrEqual(2);
      await expect(readFile(absolute(removed.path))).rejects.toMatchObject({code: "ENOENT"});
      expect(await readFile(absolute(retained.path), "utf8")).toBe(allowedBytes);
      expect(await readFile(join(folder, "my-untracked.txt"), "utf8")).toBe("leave me alone");
      await edit();
      await runUntil(61);
      expect(await readFile(absolute(removed.path), "utf8")).not.toBe("locally changed tracked file");
      await edit("nothing-matches-this-name");
      const empty = await runUntil(0);
      expect(empty[0]).toMatchObject({cleanupSkipped: true, deleted: 0});
      expect(empty.length).toBeGreaterThanOrEqual(2);
      await expect(readFile(absolute(retained.path))).rejects.toMatchObject({code: "ENOENT"});
      expect(await readFile(join(folder, "my-untracked.txt"), "utf8")).toBe("leave me alone");
      await edit();
      await runUntil(61);
      expect(Object.keys((await loadState(folder)).files)).toHaveLength(61);
      // Change scope between real HTTP pages. The first page's version must survive the pass,
      // so the next ordinary Pulse detects and converges the mixed selection.
      await edit(".md");
      let changeDuringPage = true;
      let firstPageVersion: string | undefined;
      const pagedFactory = createMoat8V1Backend({baseUrl: api.baseUrl, fetch: async (input, init) => {
        const url = new URL(input);
        if (url.pathname !== "/api/device/manifest") return fetch(input, init);
        url.searchParams.set("limit", "30");
        const response = await fetch(url, init);
        if (changeDuringPage) {
          changeDuringPage = false;
          firstPageVersion = (await response.clone().json() as {manifest_version: string}).manifest_version;
          await edit("keep-");
        }
        return response;
      }});
      const paged = pagedFactory.connect({baseUrl: api.baseUrl, token: enrolled.deviceToken, vaultId: enrolled.vaultId, client: CLIENT});
      const pagination = await runUntil(1, paged);
      expect(pagination.length).toBeGreaterThanOrEqual(2);
      expect(pagination[0]!.manifestVersion).toBe(firstPageVersion);
      expect(pagination.at(-1)!.manifestVersion).not.toBe(firstPageVersion);
      expect(Object.keys((await loadState(folder)).files)).toHaveLength(1);
      expect(await readFile(join(folder, "my-untracked.txt"), "utf8")).toBe("leave me alone");
    } finally {await rm(directory, {recursive: true, force: true}); await rm(folder, {recursive: true, force: true});}
  }, 120_000);

});
