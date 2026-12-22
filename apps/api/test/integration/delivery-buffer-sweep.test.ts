import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { ObjectStorageService } from "../../src/platform/storage/storage.module.js";
import { ManifestVersionRepository } from "../../src/modules/vault/manifest-version.repository.js";
import { episodeOf } from "../support/connection-fixture.js";
import { anUnretrievableObject, aCompletedPartialEnumeration } from "../support/enumeration.js";
import { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import { BufferObjectsRepository, bufferStorageKey } from "../../src/modules/vault/buffer-objects.repository.js";
import { ManifestFilesRepository } from "../../src/modules/vault/manifest-files.repository.js";
import { ReconciliationService } from "../../src/modules/vault/reconciliation.service.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { ALL_CONNECTIONS } from "../../src/platform/db/scope/connection-scope.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import type { ObjectStorage, StoredObject } from "../../src/platform/storage/object-storage.js";
import { readAllBytes } from "../../src/platform/storage/object-storage.js";
import type { S3ObjectStorage } from "../../src/platform/storage/s3-object-storage.js";
import { createTestAccount } from "../support/account-fixture.js";
import { aConnection, reconcileLive } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { aCompletedFullEnumeration, anObject, contentHashOf } from "../support/enumeration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { testObjectStorage } from "../support/object-storage.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **The Delivery Buffer's invariant, against a real bucket**.
 *
 * The store here is the MinIO from `docker-compose.dev.yml` — not a fake, not an in-memory map. The
 * invariant under test is an *ordering between two systems*, so a stand-in that agreed with
 * whatever the sweep did would prove the suite ran rather than that the invariant holds:
 *
 * > **`buffer_objects` is always a superset of the bucket, never a subset.**
 *
 * The one thing simulated is a storage delete that **fails**, because a real bucket will not do
 * that on request. `AFailingStorage` below wraps the real client and throws for exactly one key,
 * forwarding everything else.
 */
describeIntegration("the Delivery Buffer and its retention sweep", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let buffer: DeliveryBufferService;
  let reconciliation: ReconciliationService;
  let storage: S3ObjectStorage;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    buffer = api.app.get(DeliveryBufferService);
    reconciliation = api.app.get(ReconciliationService);
    storage = await testObjectStorage();
  });

  afterEach(() => api.resetRegistrationLimit());

  afterAll(async () => {
    await api?.close();
    await google?.close();
  });

  let seq = 0;
  const aVault = async (): Promise<VaultScope> => {
    seq += 1;
    const fixture = await createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `buffer-${seq}-${newUuidV7()}`, email: `person-${seq}@example.com` },
    });
    return fixture.scope;
  };

  /** Advances the clock past the retention window. The window itself is config, and is not short. */
  const ageEverythingPastItsWindow = async (): Promise<void> => {
    await schema.query("update buffer_objects set expires_at = now() - interval '1 hour'");
  };

  const rowsFor = async (scope: VaultScope): Promise<string[]> => {
    const rows = await new BufferObjectsRepository(schema.db).list(scope);
    return rows.map((row) => row.contentHash).sort();
  };

  it("retries a failed wake commit after PUT and wakes again only after another real loss of bytes", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const object = anObject({sourceObjectId: "retry", path: "fixture/retry.md", body: "same bytes"});
    const enumeration = aCompletedFullEnumeration(connectionId, [object]);
    const first = await reconcileLive(reconciliation, schema, scope, enumeration);
    await buffer.store(scope, object.contentHash!, new TextEncoder().encode("same bytes"));
    await schema.query(`create function reject_recovery_wake() returns trigger language plpgsql as $$
      begin if new.id::text = TG_ARGV[0] and new.manifest_version <> old.manifest_version then
        raise exception 'synthetic wake commit failure'; end if; return new; end $$`);
    await schema.query(`create trigger reject_recovery_wake before update on vaults for each row execute function reject_recovery_wake('${scope.vaultId}')`);
    try {
      await expect(reconcileLive(reconciliation, schema, scope, enumeration)).rejects.toThrow();
      expect(await buffer.available(scope, object.contentHash!)).toBe(true);
      expect(await new ManifestVersionRepository(schema.db).current(scope)).toBe(first.manifestVersion);
    } finally {
      await schema.query("drop trigger reject_recovery_wake on vaults");
      await schema.query("drop function reject_recovery_wake()");
    }
    // Reconfirmation must keep the durable flag left by the rolled-back transaction.
    await buffer.store(scope, object.contentHash!, new TextEncoder().encode("same bytes"));
    const retry = await reconcileLive(reconciliation, schema, scope, enumeration);
    expect(retry.manifestVersion).toBe(first.manifestVersion + 1n);
    expect((await reconcileLive(reconciliation, schema, scope, enumeration)).versionBumped).toBe(false);
    await storage.delete(bufferStorageKey(scope, object.contentHash!));
    await buffer.store(scope, object.contentHash!, new TextEncoder().encode("same bytes"));
    const recoveredAgain = await reconcileLive(reconciliation, schema, scope, enumeration);
    expect(recoveredAgain.manifestVersion).toBe(retry.manifestVersion + 1n);
    expect((await reconcileLive(reconciliation, schema, scope, enumeration)).versionBumped).toBe(false);
  });

  it("keeps missing PUT retryable and consumes it on a valid zero-object ordinary final landing", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const object = anObject({sourceObjectId: "put", path: "fixture/put.md", body: "bytes after retry"});
    const first = await reconcileLive(reconciliation, schema, scope, aCompletedFullEnumeration(connectionId, [object]));
    const put = vi.spyOn(api.app.get(ObjectStorageService).storage, "put").mockRejectedValueOnce(new Error("synthetic PUT failure"));
    try {await expect(buffer.store(scope, object.contentHash!, new TextEncoder().encode("bytes after retry"))).rejects.toThrow("synthetic PUT failure");}
    finally {put.mockRestore();}
    const quiet = aCompletedPartialEnumeration(connectionId, "incremental", []);
    expect((await reconcileLive(reconciliation, schema, scope, quiet)).versionBumped).toBe(false);
    expect(await buffer.available(scope, object.contentHash!)).toBe(false);
    await buffer.store(scope, object.contentHash!, new TextEncoder().encode("bytes after retry"));
    expect((await reconcileLive(reconciliation, schema, scope, quiet)).manifestVersion).toBe(first.manifestVersion + 1n);
    expect((await reconcileLive(reconciliation, schema, scope, quiet)).versionBumped).toBe(false);
  });

  it("never acknowledges stale addressed/attachment landings or unreferenced bytes; a current shared reference can recover", async () => {
    const scope = await aVault();
    const firstConnection = await aConnection(schema, scope), secondConnection = await aConnection(schema, scope);
    const old = anObject({sourceObjectId: "shared", path: "fixture/old.md", body: "shared"});
    const other = anObject({sourceObjectId: "other", path: "fixture/other.md", body: "shared"});
    await reconcileLive(reconciliation, schema, scope, aCompletedFullEnumeration(firstConnection, [old]));
    await reconcileLive(reconciliation, schema, scope, aCompletedFullEnumeration(secondConnection, [other]));
    const found = await reconciliation.rowsAsFound(scope, firstConnection, old);
    const replacement = anObject({sourceObjectId: "shared", path: "fixture/old.md", body: "new"});
    await reconcileLive(reconciliation, schema, scope, aCompletedFullEnumeration(firstConnection, [replacement]));
    await buffer.store(scope, old.contentHash!, new TextEncoder().encode("shared"));
    const addressed = aCompletedPartialEnumeration(firstConnection, "addressed-object", [old]);
    const episode = await episodeOf(schema, firstConnection);
    expect((await reconciliation.reconcile(scope, addressed, episode, undefined, found))).toMatchObject({superseded: 1, versionBumped: false});
    expect((await reconciliation.reconcile(scope, addressed, new Date(0), undefined, found))).toMatchObject({refusal: "connection-is-no-longer-live", versionBumped: false});
    const recovered = await reconcileLive(reconciliation, schema, scope, aCompletedFullEnumeration(secondConnection, [other]));
    expect(recovered.versionBumped).toBe(true);
    await reconciliation.purgeConnection(scope, secondConnection);
    await storage.delete(bufferStorageKey(scope, old.contentHash!));
    await buffer.store(scope, old.contentHash!, new TextEncoder().encode("shared"));
    expect((await reconcileLive(reconciliation, schema, scope, aCompletedPartialEnumeration(firstConnection, "incremental", []))).versionBumped).toBe(false);
  });

  it("bounds recovery HEADs to 128 per landing and drains durable remainder on normal demand, with no initial-ingestion wake loop", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const objects = Array.from({length: 129}, (_,index) => anObject({sourceObjectId: `bounded-${index}`, path: `fixture/bounded-${index}.md`, body: `bounded ${index}`}));
    const enumeration = aCompletedFullEnumeration(connectionId, objects);
    await reconcileLive(reconciliation, schema, scope, enumeration);
    for (const [index, object] of objects.entries()) await buffer.store(scope, object.contentHash!, new TextEncoder().encode(`bounded ${index}`));
    const head = vi.spyOn(api.app.get(ObjectStorageService).storage, "exists");
    try {
      const first = await reconcileLive(reconciliation, schema, scope, enumeration);
      expect(first.manifestVersion).toBe(2n);
      expect(head).toHaveBeenCalledTimes(128);
      head.mockClear();
      const quiet = aCompletedPartialEnumeration(connectionId, "incremental", []);
      expect((await reconcileLive(reconciliation, schema, scope, quiet)).manifestVersion).toBe(3n);
      expect(head).toHaveBeenCalledTimes(1);
      head.mockClear();
      expect((await reconcileLive(reconciliation, schema, scope, quiet)).versionBumped).toBe(false);
      expect(head).not.toHaveBeenCalled();
      const fresh = anObject({sourceObjectId: "fresh", path: "fixture/fresh.md", body: "first arrival"});
      await buffer.store(scope, fresh.contentHash!, new TextEncoder().encode("first arrival"));
      head.mockClear();
      expect((await reconcileLive(reconciliation, schema, scope, aCompletedFullEnumeration(connectionId, [...objects, fresh]))).manifestVersion).toBe(4n);
      expect((await reconcileLive(reconciliation, schema, scope, quiet)).versionBumped).toBe(false);
      expect(head).not.toHaveBeenCalled();
    } finally {head.mockRestore();}
  });

  it("coalesces unchanged-hash portion recovery with a row mutation and leaves final landing quiet", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const same = anObject({sourceObjectId: "portion-same", path: "fixture/portion-same.md", body: "same portion bytes"});
    const added = anObject({sourceObjectId: "portion-added", path: "fixture/portion-added.md", body: "added bytes"});
    await reconcileLive(reconciliation, schema, scope, aCompletedFullEnumeration(connectionId, [same]));
    await buffer.store(scope, same.contentHash!, new TextEncoder().encode("same portion bytes"));
    await buffer.store(scope, added.contentHash!, new TextEncoder().encode("added bytes"));
    const portion = await reconciliation.reconcilePortion(scope, connectionId, [same, added], await episodeOf(schema, connectionId));
    expect(portion.manifestVersion).toBe(2n);
    expect((await reconcileLive(reconciliation, schema, scope, aCompletedFullEnumeration(connectionId, [same, added]))).versionBumped).toBe(false);
  });

  it("holds a newly published shared-hash landing behind its durable PUT intent even when the original attachment goes stale", async () => {
    const scope = await aVault();
    const original = await aConnection(schema, scope), publisher = await aConnection(schema, scope);
    const shared = anObject({sourceObjectId: "new-shared", path: "fixture/new-shared.md", body: "held shared bytes"});
    const originalEpisode = await episodeOf(schema, original);
    const real = api.app.get(ObjectStorageService).storage;
    const upload = real.put.bind(real);
    let entered!: () => void, release!: () => void;
    const uploading = new Promise<void>((resolve) => {entered = resolve;});
    const gate = new Promise<void>((resolve) => {release = resolve;});
    const put = vi.spyOn(real, "put").mockImplementationOnce(async (...args) => {entered(); await gate; await upload(...args);});
    const storing = buffer.store(scope, shared.contentHash!, new TextEncoder().encode("held shared bytes"));
    await uploading;
    const publishing = reconcileLive(reconciliation, schema, scope, aCompletedFullEnumeration(publisher, [shared]));
    try {
      expect(await Promise.race([publishing.then(() => "published"), new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 50))])).toBe("waiting");
      expect(await new ManifestVersionRepository(schema.db).current(scope)).toBe(0n);
      await schema.query("update connections set connected_at=now()+interval '1 second' where id=$1", [original]);
    } finally {release(); await storing; put.mockRestore();}
    expect((await publishing).manifestVersion).toBe(1n);
    expect((await reconciliation.reconcile(scope, aCompletedFullEnumeration(original, [shared]), originalEpisode))).toMatchObject({refusal: "connection-is-no-longer-live", versionBumped: false});
    expect(await buffer.available(scope, shared.contentHash!)).toBe(true);
    expect((await reconcileLive(reconciliation, schema, scope, aCompletedPartialEnumeration(publisher, "incremental", []))).versionBumped).toBe(false);
  });

  it("failed PUTs cannot starve a later available recovery beyond the bounded batch", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const objects = Array.from({length: 129}, (_,index) => anObject({sourceObjectId: `fair-${index}`, path: `fixture/fair-${index}.md`, body: `fair ${index}`}));
    await reconcileLive(reconciliation, schema, scope, aCompletedFullEnumeration(connectionId, objects));
    const rows = new BufferObjectsRepository(schema.db);
    for (const object of objects) await rows.record(scope, {
      contentHash: object.contentHash!, storageKey: bufferStorageKey(scope, object.contentHash!), sizeBytes: object.sizeBytes!,
      expiresAt: new Date(Date.now() + 60_000), recoveryPending: true,
    });
    // Every earlier PUT failed; the last durable row alone has its real bytes.
    await storage.put(bufferStorageKey(scope, objects[128]!.contentHash!), new TextEncoder().encode("fair 128"), "application/octet-stream");
    const quiet = aCompletedPartialEnumeration(connectionId, "incremental", []);
    expect((await reconcileLive(reconciliation, schema, scope, quiet)).versionBumped).toBe(false);
    expect((await reconcileLive(reconciliation, schema, scope, quiet)).manifestVersion).toBe(2n);
    expect(await buffer.available(scope, objects[128]!.contentHash!)).toBe(true);
    expect((await reconcileLive(reconciliation, schema, scope, quiet)).versionBumped).toBe(false);
  });

  it("serializes a restoring PUT after an in-flight sweep so the new row still covers real bytes", async () => {
    const scope = await aVault();
    const hash = contentHashOf("sweep race");
    const original = await buffer.store(scope, hash, new TextEncoder().encode("sweep race"));
    await schema.query("update buffer_objects set expires_at=now()-interval '1 hour' where id=$1", [original.id]);
    const real = api.app.get(ObjectStorageService).storage;
    const remove = real.delete.bind(real);
    let entered!: () => void, release!: () => void;
    const deleting = new Promise<void>((resolve) => {entered = resolve;});
    const gate = new Promise<void>((resolve) => {release = resolve;});
    const deletion = vi.spyOn(real, "delete").mockImplementationOnce(async (key) => {entered(); await gate; await remove(key);});
    const sweeping = buffer.sweep(new Date());
    await deleting;
    const storing = buffer.store(scope, hash, new TextEncoder().encode("sweep race"));
    try {
      expect(await Promise.race([storing.then(() => "stored"), new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 50))])).toBe("waiting");
    } finally {release(); await sweeping; deletion.mockRestore();}
    const restored = await storing;
    expect(restored.id).not.toBe(original.id);
    expect(await buffer.available(scope, hash)).toBe(true);
    expect(await rowsFor(scope)).toContain(hash);
  });

  it("keeps authoritative last-Connection deletion for a Manifest row without content", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    await reconcileLive(reconciliation, schema, scope, aCompletedFullEnumeration(connectionId, [
      anUnretrievableObject({sourceObjectId: "undeliverable", path: "fixture/undeliverable.md"}),
    ]));
    const deleted = await reconciliation.purgeConnection(scope, connectionId);
    expect(deleted).toMatchObject({deleted: 1, manifestVersion: 2n, versionBumped: true});
    expect((await reconciliation.purgeConnection(scope, connectionId)).versionBumped).toBe(false);
  });

  it("does not turn unknown-empty version zero into an authoritative Manifest for Buffer bytes or disconnect", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const hash = contentHashOf("unreferenced");
    await buffer.store(scope, hash, new TextEncoder().encode("unreferenced"));
    expect((await reconcileLive(reconciliation, schema, scope, aCompletedPartialEnumeration(connectionId, "incremental", []))).manifestVersion).toBe(0n);
    expect((await reconciliation.purgeConnection(scope, connectionId)).manifestVersion).toBe(0n);
  });

  it("writes the row before the bytes, and reads them back through the real bucket", async () => {
    // A crash between the two leaves a row pointing at
    // nothing, which the sweep deletes as a no-op. The other order leaves the leak.
    const scope = await aVault();
    const bytes = new TextEncoder().encode("prepared artifact bytes");
    const hash = contentHashOf("prepared artifact bytes");

    const row = await buffer.store(scope, hash, bytes);

    expect(row.storageKey).toBe(bufferStorageKey(scope, hash));
    expect(await storage.exists(row.storageKey)).toBe(true);
    const opened = await buffer.open(scope, hash);
    expect(new TextDecoder().decode(await readAllBytes((opened as StoredObject).body))).toBe(
      "prepared artifact bytes",
    );
  });

  it("stores identical bytes once and pushes the window out rather than making a second row", async () => {
    // Content-addressed keys mean several Manifest files may share one object, so liveness is a
    // query and never a counter — there is no integer here to drift.
    const scope = await aVault();
    const bytes = new TextEncoder().encode("shared body");
    const hash = contentHashOf("shared body");

    const first = await buffer.store(scope, hash, bytes);
    const second = await buffer.store(scope, hash, bytes);

    expect(second.id).toBe(first.id);
    expect(await rowsFor(scope)).toEqual([hash]);
  });

  it("never shortens a window: a refresh takes the greater of the two", async () => {
    // Two concurrent reads may not shrink a window between them, and a re-store may not either.
    const scope = await aVault();
    const hash = contentHashOf("clock");
    const stored = await buffer.store(scope, hash, new TextEncoder().encode("clock"));

    const objects = new BufferObjectsRepository(schema.db);
    await objects.refreshExpiry(scope, hash, new Date(Date.now() - 60_000));

    const after = await objects.findByContentHash(scope, hash);
    expect(after?.expiresAt.getTime()).toBe(stored.expiresAt.getTime());
  });

  it("deletes the bucket object before the row, and touches no Manifest row", async () => {
    // Both halves of the sweep's contract in one run. The ordering is proven from *inside* the
    // storage delete: at the moment the bytes go, the row is still there.
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const body = "a file that is in the manifest";
    const hash = contentHashOf(body);
    await reconcileLive(
      reconciliation,
      schema,
      scope,
      aCompletedFullEnumeration(connectionId, [anObject({ sourceObjectId: "a", path: "fixture/a.md", body })]),
    );
    await buffer.store(scope, hash, new TextEncoder().encode(body));
    const manifestBefore = await schema.query<{ id: string; path: string; content_hash: string; updated_at: string }>(
      "select id, path, content_hash, updated_at from manifest_files order by path",
    );
    await ageEverythingPastItsWindow();

    const rowStillPresentAtDeleteTime: boolean[] = [];
    const observing: ObjectStorage = {
      put: (key, bytes, contentType) => storage.put(key, bytes, contentType),
      open: (key) => storage.open(key),
      exists: (key) => storage.exists(key),
      delete: async (key) => {
        const { rows } = await schema.query<{ id: string }>("select id from buffer_objects where storage_key = $1", [
          key,
        ]);
        rowStillPresentAtDeleteTime.push(rows.length === 1);
        await storage.delete(key);
      },
    };

    const report = await buffer.sweep(new Date(), { storage: observing });

    expect(report).toEqual({ claimed: 1, collected: 1, failed: 0 });
    expect(rowStillPresentAtDeleteTime).toEqual([true]);
    expect(await rowsFor(scope)).toEqual([]);
    expect(await storage.exists(bufferStorageKey(scope, hash))).toBe(false);
    // **The sweep never writes to the Manifest**  — that separation is the whole
    // reason the Buffer became its own table. Byte-for-byte, including `updated_at`.
    const manifestAfter = await schema.query<{ id: string; path: string; content_hash: string; updated_at: string }>(
      "select id, path, content_hash, updated_at from manifest_files order by path",
    );
    expect(manifestAfter.rows).toEqual(manifestBefore.rows);
    // And the Manifest row still names the hash it always did — the file is simply a miss now,
    // which is `503` + Retry-After and not `410`.
    const file = await new ManifestFilesRepository(schema.db).findByPath(scope, ALL_CONNECTIONS, "fixture/a.md");
    expect(file?.contentHash).toBe(hash);
  });

  it("leaves the superset invariant intact when a storage delete fails", async () => {
    // The property the whole shape exists for. A surplus **row** is harmless — deleting a key that
    // is not there is a no-op, and the row is findable by a query. A surplus **object** is the leak
    // that put 1 425 of 2 844 objects beyond reach in the prototype.
    const scope = await aVault();
    const kept = contentHashOf("the one whose delete fails");
    const collected = contentHashOf("the one that goes");
    await buffer.store(scope, kept, new TextEncoder().encode("the one whose delete fails"));
    await buffer.store(scope, collected, new TextEncoder().encode("the one that goes"));
    await ageEverythingPastItsWindow();
    const doomedKey = bufferStorageKey(scope, kept);

    const report = await buffer.sweep(new Date(), { storage: new AFailingStorage(storage, doomedKey) });

    expect(report).toEqual({ claimed: 2, collected: 1, failed: 1 });
    // The failed one: **object still there, row still there.** Table ⊇ bucket.
    expect(await storage.exists(doomedKey)).toBe(true);
    expect(await rowsFor(scope)).toEqual([kept]);
    // The succeeded one: object gone, row gone. Still a superset.
    expect(await storage.exists(bufferStorageKey(scope, collected))).toBe(false);

    // And the state it was left in is a *known* one: the row is still expired, so the next sweep
    // retries it. That is what a status column would have bought, and why there is not one.
    const retry = await buffer.sweep(new Date());

    expect(retry).toEqual({ claimed: 1, collected: 1, failed: 0 });
    expect(await storage.exists(doomedKey)).toBe(false);
    expect(await rowsFor(scope)).toEqual([]);
  });

  it("collects a row whose object was already gone, without erroring", async () => {
    // The harmless side of the invariant: a crash between `record` and the bucket write leaves a
    // row pointing at nothing. Deleting a key that is not there is a no-op by contract.
    const scope = await aVault();
    const hash = contentHashOf("bytes that never landed");
    await new BufferObjectsRepository(schema.db).record(scope, {
      contentHash: hash,
      storageKey: bufferStorageKey(scope, hash),
      sizeBytes: 12,
      expiresAt: new Date(Date.now() - 60_000),
    });

    const report = await buffer.sweep(new Date());

    expect(report).toEqual({ claimed: 1, collected: 1, failed: 0 });
    expect(await rowsFor(scope)).toEqual([]);
  });

  it("leaves an unexpired object alone", async () => {
    const scope = await aVault();
    const hash = contentHashOf("still warm");
    await buffer.store(scope, hash, new TextEncoder().encode("still warm"));

    const report = await buffer.sweep(new Date());

    expect(report).toEqual({ claimed: 0, collected: 0, failed: 0 });
    expect(await rowsFor(scope)).toEqual([hash]);
  });

  it("expires only the objects the disconnect purge orphaned, never one another file still names", async () => {
    // Disconnection hard-deletes the Connection's Manifest rows *and* its Buffer
    // objects. "Its" is a `NOT EXISTS`, not a count: two Connections may legitimately share one
    // content-addressed object, and purging one may not collect the other's bytes.
    const scope = await aVault();
    const shared = "a body both connections produced";
    const only = "a body only the disconnected one produced";
    const sharedHash = contentHashOf(shared);
    const onlyHash = contentHashOf(only);
    const kept = await aConnection(schema, scope);
    const disconnected = await aConnection(schema, scope);
    await reconcileLive(
      reconciliation,
      schema,
      scope,
      aCompletedFullEnumeration(kept, [anObject({ sourceObjectId: "a", path: "kept/a.md", body: shared })]),
    );
    await reconcileLive(
      reconciliation,
      schema,
      scope,
      aCompletedFullEnumeration(disconnected, [
        anObject({ sourceObjectId: "a", path: "gone/a.md", body: shared }),
        anObject({ sourceObjectId: "b", path: "gone/b.md", body: only }),
      ]),
    );
    await buffer.store(scope, sharedHash, new TextEncoder().encode(shared));
    await buffer.store(scope, onlyHash, new TextEncoder().encode(only));

    await reconciliation.purgeConnection(scope, disconnected);
    const report = await buffer.sweep(new Date());

    expect(report).toEqual({ claimed: 1, collected: 1, failed: 0 });
    expect(await rowsFor(scope)).toEqual([sharedHash]);
    expect(await storage.exists(bufferStorageKey(scope, sharedHash))).toBe(true);
    expect(await storage.exists(bufferStorageKey(scope, onlyHash))).toBe(false);
  });

  it("⚠ leaves alone what another Connection's read has stored and not yet landed", async () => {
    // A read stores each file's bytes as it exports them and writes the
    // Manifest only at the end, so for the whole read those objects have a Buffer row and no
    // Manifest row. A Vault-wide "expire what nothing references" purge would take them all.
    const scope = await aVault();
    const disconnected = await aConnection(schema, scope);
    const gone = "a body only the disconnected one landed";
    const inFlight = "a body another Connection's read stored a moment ago";
    await reconcileLive(
      reconciliation,
      schema,
      scope,
      aCompletedFullEnumeration(disconnected, [anObject({ sourceObjectId: "a", path: "gone/a.md", body: gone })]),
    );
    await buffer.store(scope, contentHashOf(gone), new TextEncoder().encode(gone));
    await buffer.store(scope, contentHashOf(inFlight), new TextEncoder().encode(inFlight));

    await reconciliation.purgeConnection(scope, disconnected);
    const report = await buffer.sweep(new Date());

    expect(report).toEqual({ claimed: 1, collected: 1, failed: 0 });
    expect(await rowsFor(scope)).toEqual([contentHashOf(inFlight)]);
    expect(await storage.exists(bufferStorageKey(scope, contentHashOf(inFlight)))).toBe(true);
  });
});

/**
 * The real client, with one key's delete broken. **Only the failure is simulated** — every other
 * call, including this key's `exists`, goes to the real bucket, so the assertions afterwards are
 * about what MinIO actually holds.
 */
class AFailingStorage implements ObjectStorage {
  readonly #real: ObjectStorage;
  readonly #doomedKey: string;

  constructor(real: ObjectStorage, doomedKey: string) {
    this.#real = real;
    this.#doomedKey = doomedKey;
  }

  put(key: string, body: Uint8Array, contentType?: string): Promise<void> {
    return this.#real.put(key, body, contentType);
  }

  open(key: string): Promise<StoredObject | undefined> {
    return this.#real.open(key);
  }

  exists(key: string): Promise<boolean> {
    return this.#real.exists(key);
  }

  async delete(key: string): Promise<void> {
    if (key === this.#doomedKey) {
      throw new Error("the bucket refused this delete");
    }
    await this.#real.delete(key);
  }
}
