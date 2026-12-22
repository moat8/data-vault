import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import type { Entity } from "../../src/modules/ingestion/entity.js";
import { type Step, resumable } from "../../src/modules/ingestion/resumable.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { BufferStoreFailed } from "../../src/modules/ingestion/source-runtime.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { BufferObjectsRepository, bufferStorageKey } from "../../src/modules/vault/buffer-objects.repository.js";
import { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { readAllBytes } from "../../src/platform/storage/object-storage.js";
import type { S3ObjectStorage } from "../../src/platform/storage/s3-object-storage.js";
import { createTestAccount } from "../support/account-fixture.js";
import { readVault } from "../support/bounded-refresh.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { testObjectStorage } from "../support/object-storage.js";
import { type TestRaw, aTestPlugin, anEntity } from "../support/source-plugin.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **What a second pulse of an unchanged `alwaysFull` Source costs the object store**.
 *
 * An `alwaysFull` Source re-renders its whole corpus on every read, and every file it produces used
 * to be `put` into the Delivery Buffer again — bytes that are, by the content-addressed key's own
 * definition, identical to the bytes already under it. For a 5 000-object Calendar Connection at a
 * 45-second pulse that is **≈9.6 M object-store writes per day, per Connection**, against the
 * ~170 000/day this repository has already priced and refused in the sweep's own comment
 * [`delivery-buffer.service.ts`]. Nothing else in the system would ever notice: the writes are
 * correct, idempotent and invisible.
 *
 * **The proof has to be about the bucket, because that is where the cost is**, and no counter
 * anywhere in the product would move. So the test writes a **sentinel** over the stored object
 * between the two reads: if the second read re-`put` the file, the sentinel is gone and the read's
 * own bytes are back; if it re-*confirmed*, the sentinel survives and the retention window has moved
 * anyway. Both halves are asserted, because "wrote nothing" is only the right answer beside "and the
 * window still moved" — a Buffer whose window stopped moving would expire live content.
 *
 * It registers a plugin for the same reason `census-reads.test.ts` does: the shipped `alwaysFull`
 * Source is the Fixture, whose provider is a directory, and this file needs one whose bytes it can
 * hold still across two reads and then tamper with.
 */
describeIntegration("an alwaysFull read, pulsed twice", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let refresh: RefreshService;
  let pulses: PulseService;
  let storage: S3ObjectStorage;

  /** The body the Extractor renders. Identical on every read unless a test rewrites it. */
  const bodies = new Map<string, string>();
  /** Connections whose walk throws after it has yielded its one Entity. */
  const failingAfterExport = new Set<string>();

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    refresh = api.app.get(RefreshService);
    pulses = api.app.get(PulseService);
    storage = await testObjectStorage();

    api.app.get(SourceRegistry).register(
      aTestPlugin({
        extractor: {
          enumerate: (_session, context) =>
            resumable(
              (async function* (): AsyncGenerator<Step<Entity<TestRaw>>, void> {
                yield { kind: "entity", entity: anEntity("a", bodies.get(context.connectionId) ?? "the one body") };
                if (failingAfterExport.has(context.connectionId)) throw new Error("the provider fell over");
              })(),
            ),
        },
      }),
    );
  });

  afterAll(async () => {
    await api?.close();
    await google?.close();
  });

  interface Fixture {
    readonly scope: VaultScope;
    readonly connectionId: string;
  }

  const aConnectedVault = async (): Promise<Fixture> => {
    api.resetRegistrationLimit();
    const account = await createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `always-full-${newUuidV7()}`, email: `always-full-${newUuidV7()}@example.com` },
    });
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const created = await lifecycle.beginConnect(account.scope, {
      sourceType: "test-source",
      typedName: "a Source that walks its whole corpus every time",
      config: {},
    });
    await lifecycle.completeConnect(account.scope, created.id, {
      providerAccountId: `person-${created.id}@example.test`,
      accountName: null,
      nameEntersPath: false,
      credentialOwnerId: null,
      credential: { kind: "apiKey", secret: JSON.stringify({ accessToken: "never-sent" }) },
    });
    return { scope: account.scope, connectionId: created.id };
  };

  const T0 = new Date("2026-08-11T09:00:00.000Z");
  const after = (ms: number): Date => new Date(T0.getTime() + ms);

  /** One read, driven the way the product drives one: a pulse is the demand signal. */
  const readAt = async (fixture: Fixture, at: Date): Promise<void> => {
    await pulses.pulse(fixture.scope, { manifestVersion: null }, at);
    expect(await readVault(refresh, fixture.scope, at)).toEqual({
      kind: "refreshed",
      connections: 1,
      failedReads: 0,
      skippedByInterval: 0,
    });
  };

  interface BufferRow {
    readonly content_hash: string;
    readonly expires_at: Date;
  }

  const bufferRowsOf = async (scope: VaultScope): Promise<BufferRow[]> => {
    const { rows } = await schema.query<BufferRow>(
      "select content_hash, expires_at from buffer_objects where vault_id = $1 order by content_hash",
      [scope.vaultId],
    );
    return rows;
  };

  const bytesUnder = async (scope: VaultScope, contentHash: string): Promise<string> => {
    const object = await storage.open(bufferStorageKey(scope, contentHash));
    if (!object) throw new Error(`no object under ${contentHash}`);
    return new TextDecoder().decode(await readAllBytes(object.body));
  };

  describe("content the Buffer already holds", () => {
    it("is re-confirmed and not re-written, and the window moves anyway", async () => {
      const fixture = await aConnectedVault();
      await readAt(fixture, T0);
      const [stored] = await bufferRowsOf(fixture.scope);
      if (!stored) throw new Error("the first read stored nothing");

      // The sentinel: bytes only this test could have written, under the key the read produced. A
      // `put` from the second read would replace them; a `reconfirm` cannot touch them.
      await storage.put(
        bufferStorageKey(fixture.scope, stored.content_hash),
        new TextEncoder().encode("a sentinel the second read must not overwrite"),
        "application/octet-stream",
      );

      await readAt(fixture, after(45_000));

      expect(await bytesUnder(fixture.scope, stored.content_hash)).toBe(
        "a sentinel the second read must not overwrite",
      );
      // And the row is the same row with a later window: re-confirmation is what keeps content the
      // Source is still producing from being swept out from under a Device.
      const [afterSecond] = await bufferRowsOf(fixture.scope);
      expect(afterSecond?.content_hash).toBe(stored.content_hash);
      expect(afterSecond?.expires_at.getTime()).toBeGreaterThan(stored.expires_at.getTime());
    });

    it("is stored after all when the bytes are gone, so a swept object comes back", async () => {
      // The other arm of the same `if`, and the reason `available()` checks the bucket and not only
      // the row. A read that trusted the row would
      // leave a Manifest row whose content nothing can serve.
      const fixture = await aConnectedVault();
      await readAt(fixture, T0);
      const [stored] = await bufferRowsOf(fixture.scope);
      if (!stored) throw new Error("the first read stored nothing");
      await storage.delete(bufferStorageKey(fixture.scope, stored.content_hash));

      await readAt(fixture, after(45_000));

      expect(await bytesUnder(fixture.scope, stored.content_hash)).toBe("the one body");
    });
  });

  describe("content that changed", () => {
    it("is stored under its new hash, because a different body is a different key", async () => {
      // The fix is invisible to a Source whose bytes moved: a new hash is a miss in the Buffer, and
      // a miss is a store. Asserted so that "reconfirm when available" can never be read as
      // "stop storing".
      const fixture = await aConnectedVault();
      await readAt(fixture, T0);
      const [first] = await bufferRowsOf(fixture.scope);
      if (!first) throw new Error("the first read stored nothing");

      bodies.set(fixture.connectionId, "a body somebody edited");
      await readAt(fixture, after(45_000));

      const rows = await bufferRowsOf(fixture.scope);
      expect(rows).toHaveLength(2);
      const changed = rows.find((row) => row.content_hash !== first.content_hash);
      expect(await bytesUnder(fixture.scope, changed?.content_hash ?? "")).toBe("a body somebody edited");
      // The old object is not deleted here — the retention sweep is what collects it, on its own
      // clock and without consulting references [`delivery-buffer.service.ts`].
      const objects = new BufferObjectsRepository(schema.db);
      expect(await objects.findByContentHash(fixture.scope, first.content_hash)).toBeDefined();
    });
  });

  describe("a read that fails after it has stored", () => {
    it("lands what it stored as its tail, and stamps only the failure", async () => {
      // The runtime stores each file as
      // it exports it, so a walk that dies afterwards has already put bytes in the Buffer. Before it
      // returns the failure it lands them upsert-only: the row is in the Manifest, and nothing says
      // the read landed — no `last_read_at`, no cursor, no delete.
      const fixture = await aConnectedVault();
      failingAfterExport.add(fixture.connectionId);
      bodies.set(fixture.connectionId, "stored before the walk fell over");

      await pulses.pulse(fixture.scope, { manifestVersion: null }, T0);
      expect(await readVault(refresh, fixture.scope, T0)).toMatchObject({ kind: "refreshed", failedReads: 1 });

      const [stored] = await bufferRowsOf(fixture.scope);
      if (!stored) throw new Error("the read stored nothing before it failed");
      expect(await bytesUnder(fixture.scope, stored.content_hash)).toBe("stored before the walk fell over");
      const { rows } = await schema.query<{ content_hash: string }>("select content_hash from manifest_files where vault_id = $1", [
        fixture.scope.vaultId,
      ]);
      expect(rows).toEqual([{ content_hash: stored.content_hash }]);
      const { rows: stamps } = await schema.query<{ last_read_at: Date | null; last_read_failed_at: Date | null }>(
        "select last_read_at, last_read_failed_at from connections where id = $1",
        [fixture.connectionId],
      );
      expect(stamps[0]?.last_read_at).toBeNull();
      expect(stamps[0]?.last_read_failed_at).not.toBeNull();
    });
  });

  describe("a read whose store fails", () => {
    it("fails the job and stamps no Source failure and no Manifest", async () => {
      // Our Buffer failing is not the
      // Source failing: the job throws for the queue to retry, `last_read_failed_at` stays null, and
      // nothing lands.
      const fixture = await aConnectedVault();
      const store = vi
        .spyOn(api.app.get(DeliveryBufferService), "store")
        .mockRejectedValueOnce(new Error("minio is down"));
      try {
        await pulses.pulse(fixture.scope, { manifestVersion: null }, T0);
        await expect(refresh.readConnection(fixture.scope, fixture.connectionId, T0)).rejects.toBeInstanceOf(BufferStoreFailed);
      } finally {
        store.mockRestore();
      }

      const { rows: stamps } = await schema.query<{ last_read_failed_at: Date | null }>(
        "select last_read_failed_at from connections where id = $1",
        [fixture.connectionId],
      );
      expect(stamps[0]?.last_read_failed_at).toBeNull();
      const { rows } = await schema.query<{ count: string }>("select count(*) from manifest_files where vault_id = $1", [
        fixture.scope.vaultId,
      ]);
      expect(rows[0]?.count).toBe("0");
    });
  });
});
