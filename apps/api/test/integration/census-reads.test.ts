import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConnectService } from "../../src/modules/connections/connect.service.js";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import type { VaultFile } from "../../src/modules/export/vault-file.js";
import { sanitiseLeaf, stableIdToken } from "../../src/modules/export/path-rules.js";
import type { Entity } from "../../src/modules/ingestion/entity.js";
import { ObjectReadFailure } from "../../src/modules/ingestion/source-outcome.js";
import type { Converter, ConvertedArtifact } from "../../src/platform/converter/index.js";
import { ConverterRefused } from "../../src/platform/converter/index.js";
import { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import { DatabaseService } from "../../src/platform/db/database.module.js";
import { ManifestFilesRepository } from "../../src/modules/vault/manifest-files.repository.js";
import type { CensusEntry } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import { PreparationQueue } from "../../src/modules/vault/preparation-queue.js";
import { withPrepareQueue } from "../support/queue.js";
import { ManifestVersionRepository } from "../../src/modules/vault/manifest-version.repository.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount } from "../support/account-fixture.js";
import { readVault } from "../support/bounded-refresh.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { type TestRaw, aCensusPlugin, anEntity, classifyAsFatal, normalizeToOneFile } from "../support/source-plugin.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **The census read, against real Postgres**.
 *
 * `RefreshService` → `SourceRuntime.read` → the census → the version diff → `fetchObject` →
 * `ReconciliationService.reconcile` → `manifest_files.source_version` and `connections.cursor`.
 *
 * **It needs a database and cannot be a unit test**, which is the whole reason this file exists
 * beside `test/source-runtime.test.ts`'s census block: the diff's left-hand side is a column. With no
 * stored versions every entry is *new*, so a runtime with no database can prove what a census
 * **does** and can never prove what it **skips**. Every assertion below is about a **pair**: what the read fetched, and what the
 * row held afterwards.
 *
 * ## Why this file registers a plugin
 *
 * The same answer `incremental-reads.test.ts` gives, and for a sharper reason: the shipped census
 * Source is the Fixture, whose "provider" is a directory, and a directory cannot be made to *decline*
 * a census, to throw half way through one, or to move a version without moving the bytes. Those three
 * are what this file is for. `integration/fixture-source.test.ts` walks the census end to end through
 * the registered Source and is where the "no test-only `register`" claim lives.
 */

/** What the Extractor should do on the next read of one Connection. Rewritten between reads. */
interface Script {
  /**
   * What the census names: object id → version. **`undefined` is the decline** — *the provider says
   * nothing has changed and I did not enumerate* — and it is deliberately a different value from an
   * empty object, which is a complete census over an empty corpus.
   */
  census: Record<string, string> | undefined;
  /** The body `fetchObject` answers with, per id. Changing it is what a content change looks like. */
  bodies?: Record<string, string>;
  /** The listing dies after this many entries, which must produce **no census at all** [§3c rule 1]. */
  throwAfter?: number;
  /**
   * This object's **body** fails, wrapped as an `ObjectReadFailure` — *the failure was about the
   * object I was fetching*. A listing failure is `throwAfter` above and the two must
   * never behave alike: one is the Connection's, this one is one object's.
   */
  failBody?: string;
  refusedBody?: "forbidden" | "itemGone" | "unretrievable";
  /** This object's body fetch fails **read-wide** (`fatal`), which ends the read. */
  fatalBody?: string;
  /**
   * This object's file is **this many bytes** instead of its text body — the only way this file can
   * bring a body pass to `BODY_FETCH_BUDGET_BYTES`. See {@link sizedNormalizer}.
   */
  sizes?: Record<string, number>;
}

/**
 * **`BODY_FETCH_BUDGET_BYTES` as the spec states it** [§10.5], never a copy of the constant: the
 * byte-budget tests size their files from this.
 */
const BUDGET_BYTES = 512 * 1024 * 1024;

/**
 * **One zero-filled buffer that every sized file is a view of**, so the byte budget is reached with
 * the bytes the runtime counts and not with memory this process spends: a 16 MiB file is a
 * `subarray` of this, never a copy. Views of one length share a content hash, and the Delivery
 * Buffer is content-addressed, so a Vault stores each size once however many files have it. An
 * eighth of the budget, which is the one file size below.
 */
const ZEROS = new Uint8Array(BUDGET_BYTES / 8);
const EXPERIMENTAL_SOURCE_TYPE = "experimental-census-source";
const SIZED_BODY = /^zeros:(\d+)$/;

/**
 * The fake's Normalizer: a body `zeros:<n>` lands as `n` zero bytes, and every other body as its
 * text, exactly as `normalizeToOneFile` lands it.
 */
function sizedNormalizer(entity: Entity<TestRaw>): readonly VaultFile[] {
  const sized = SIZED_BODY.exec(entity.body ?? "");
  const files = normalizeToOneFile(entity);
  if (sized === null) return files;
  const size = Number(sized[1]);
  // `subarray` clamps, so a size past the buffer would land fewer bytes than the test counts.
  if (size > ZEROS.length) throw new Error(`a sized file of ${size} bytes does not fit the ${ZEROS.length}-byte buffer`);
  // Rebuilt rather than spread: `VaultFile` is a union on `unretrievable`, and a file with bytes is its one arm.
  return files.map((file) => ({ segments: file.segments, kind: file.kind, content: ZEROS.subarray(0, size) }));
}

describeIntegration("census reads: the version diff, the permit and the position", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let refresh: RefreshService;
  let pulses: PulseService;

  const scripts = new Map<string, Script>();
  const fetches = new Map<string, string[]>();
  const censuses = new Map<string, number>();

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    refresh = api.app.get(RefreshService);
    pulses = api.app.get(PulseService);

    // The same scripted provider, registered twice: once as the verified Source and once under a
    // real `experimental: true` flag — not a copy with the flag toggled in the middle of a test.
    const registerCensusSource = (identity: { sourceType?: string; experimental?: boolean }): void => api.app.get(SourceRegistry).register(
      aCensusPlugin({
        ...identity,
        // `fatal` for everything except the one transient the body-fetch script raises: a `retry` is
        // the only outcome that is neither skipping nor read-wide, and it is the whole subject of the
        // isolation test below.
        errorClassifier: (error) => {
          if (error === "forbidden" || error === "itemGone") return { kind: error, reason: error };
          if (error === "unretrievable") return { kind: error, reason: error, code: "too_large" };
          return String(error).includes("503") ? { kind: "retry", reason: String(error) } : classifyAsFatal(error);
        },
        extractor: {
          census: async (session, context) => {
            const connectionId = context.connectionId;
            censuses.set(connectionId, (censuses.get(connectionId) ?? 0) + 1);
            const script = scripts.get(connectionId) ?? { census: {} };
            if (script.census === undefined) return undefined;
            const named = Object.entries(script.census);
            const stopAt = script.throwAfter;

            // Captured **before** the walk and recorded once, which is where a quiescence token is
            // captured and why. Whether it may become durable is the runtime's.
            session.recordCursor(`census-${censuses.get(connectionId) ?? 0}`);

            return (async function* (): AsyncGenerator<CensusEntry, void> {
              let emitted = 0;
              for (const [sourceObjectId, version] of named) {
                if (stopAt !== undefined && emitted === stopAt) throw new Error("the listing died mid-walk");
                yield { sourceObjectId, kind: "note", version };
                emitted += 1;
              }
            })();
          },
          fetchObject: async (_session, context, ref) => {
            const log = fetches.get(context.connectionId) ?? [];
            log.push(ref.sourceObjectId);
            fetches.set(context.connectionId, log);
            const script = scripts.get(context.connectionId);
            if (script?.refusedBody) throw new ObjectReadFailure(script.refusedBody, ref.sourceObjectId);
            if (script?.fatalBody === ref.sourceObjectId) throw new Error("the provider said something nobody understands");
            if (script?.failBody === ref.sourceObjectId) {
              const failure = new Error("503 the provider had a bad moment");
              throw new ObjectReadFailure(failure, `the object ${ref.sourceObjectId}`);
            }
            const size = script?.sizes?.[ref.sourceObjectId];
            if (size !== undefined) return anEntity(ref.sourceObjectId, `zeros:${size}`);
            return anEntity(ref.sourceObjectId, script?.bodies?.[ref.sourceObjectId] ?? `body of ${ref.sourceObjectId}`);
          },
        },
        normalizer: sizedNormalizer,
      }),
    );
    registerCensusSource({});
    registerCensusSource({ sourceType: EXPERIMENTAL_SOURCE_TYPE, experimental: true });
  });

  afterAll(async () => {
    await api?.close();
    await google?.close();
  });

  interface Fixture {
    readonly scope: VaultScope;
    readonly connectionId: string;
  }

  const aConnectedVault = async (script: Script, sourceType = "test-source"): Promise<Fixture> => {
    api.resetRegistrationLimit();
    const account = await createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `census-${newUuidV7()}`, email: `census-${newUuidV7()}@example.com` },
    });
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const created = await lifecycle.beginConnect(account.scope, {
      sourceType,
      typedName: "a Source that lists cheaply and fetches dearly",
      config: {},
    });
    await lifecycle.completeConnect(account.scope, created.id, {
      providerAccountId: `person-${created.id}@example.test`,
      accountName: null,
      nameEntersPath: false,
      credentialOwnerId: null,
      credential: { kind: "apiKey", secret: JSON.stringify({ accessToken: "never-sent" }) },
    });
    scripts.set(created.id, script);
    return { scope: account.scope, connectionId: created.id };
  };

  const anExperimentalVault = (script: Script): Promise<Fixture> => aConnectedVault(script, EXPERIMENTAL_SOURCE_TYPE);

  const T0 = new Date("2026-08-07T09:00:00.000Z");
  const after = (ms: number): Date => new Date(T0.getTime() + ms);

  /** One refresh at a chosen clock. The pulse is the real demand signal. */
  const refreshAt = async (fixture: Fixture, at: Date, failedReads = 0): Promise<void> => {
    await pulses.pulse(fixture.scope, { manifestVersion: null }, at);
    const outcome = await readVault(refresh, fixture.scope, at);
    expect(outcome).toEqual({ kind: "refreshed", connections: 1, failedReads, skippedByInterval: 0 });
  };

  it("preserves a full entropy 2048-byte identity through Manifest facts and addressed Prepare", async () => {
    const identity = randomBytes(1536).toString("base64url");
    expect(Buffer.byteLength(identity, "utf8")).toBe(2048);
    const fixture = await aConnectedVault({ census: { [identity]: "canonical-v1" }, bodies: { [identity]: "original" } });
    await refreshAt(fixture, T0);
    const repository = new ManifestFilesRepository(api.app.get(DatabaseService).db);
    expect(await repository.factsByIdentity(fixture.scope, fixture.connectionId, "test-source", [{ sourceObjectId: identity, kind: "note" }])).toMatchObject([{ sourceObjectId: identity, sourceVersion: "canonical-v1" }]);
    fetches.set(fixture.connectionId, []);
    scripts.set(fixture.connectionId, { census: { [identity]: "canonical-v1" }, bodies: { [identity]: "repaired" } });
    await refresh.prepareUnit(fixture.scope, { connectionId: fixture.connectionId, sourceType: "test-source", sourceObjectId: identity, kind: "note" }, T0);
    expect(fetchesOf(fixture.connectionId)).toEqual([identity]);
    const [stored] = await repository.factsByIdentity(fixture.scope, fixture.connectionId, "test-source", [{ sourceObjectId: identity, kind: "note" }]);
    expect(stored).toMatchObject({ sourceObjectId: identity, sourceVersion: "canonical-v1" });
    const opened = await api.app.get(DeliveryBufferService).open(fixture.scope, stored!.contentHash!);
    expect(await new Response(opened!.body).text()).toBe("repaired");
  });

  it.each(["forbidden", "itemGone", "unretrievable"] as const)("delays only the next requested repair of a %s object without retiring it", async (refusedBody) => {
    const fixture = await aConnectedVault({ census: { locked: "v1", other: "v1" } });
    await refreshAt(fixture, new Date());
    const before = await rowsOf(fixture.scope);
    scripts.set(fixture.connectionId, { census: undefined, refusedBody });
    const queue = api.app.get(PreparationQueue);
    const unit = { connectionId: fixture.connectionId, sourceType: "test-source", sourceObjectId: "locked", kind: "note" };
    const enqueue = () => queue.enqueue(fixture.scope, unit, false);
    const { job } = await enqueue();
    await withPrepareQueue(api.queuePrefix, async (lane) => {
      const first = (await lane.getJob(job.id))!;
      expect(await api.app.get(RefreshConsumer).process(first)).toEqual({ kind: "failed", deferPreparation: true });
      await first.remove();
      expect(await rowsOf(fixture.scope)).toEqual(before);
      expect((await enqueue()).reused).toBe(false);
      expect((await enqueue()).reused).toBe(true);
      const retry = (await lane.getJob(job.id))!;
      expect(await retry.getState()).toBe("delayed");
      expect(retry.delay).toBeGreaterThan(540_000);
      expect(retry.delay).toBeLessThanOrEqual(600_000);
      const other = await queue.enqueue(fixture.scope, { ...unit, sourceObjectId: "other" }, false);
      expect(await (await lane.getJob(other.job.id))!.getState()).toBe("waiting");
    });
  });

  it("does not fetch or resurrect an addressed file retired before the job starts", async () => {
    const fixture = await aConnectedVault({ census: { retired: "v1" } });
    await refreshAt(fixture, T0);
    scripts.set(fixture.connectionId, { census: {} });
    await refreshAt(fixture, after(1_000));
    fetches.set(fixture.connectionId, []);
    await refresh.prepareUnit(fixture.scope, { connectionId: fixture.connectionId, sourceType: "test-source", sourceObjectId: "retired", kind: "note" }, after(2_000));
    expect(fetchesOf(fixture.connectionId)).toEqual([]);
    expect(await rowsOf(fixture.scope)).toEqual([]);
  });

  it("requires the requested kind even when another kind of the object still exists", async () => {
    const fixture = await aConnectedVault({ census: { existing: "v1" } });
    await refreshAt(fixture, T0);
    fetches.set(fixture.connectionId, []);
    await refresh.prepareUnit(fixture.scope, { connectionId: fixture.connectionId, sourceType: "test-source", sourceObjectId: "existing", kind: "absent-kind" }, after(1_000));
    expect(fetchesOf(fixture.connectionId)).toEqual([]);
    expect(await rowsOf(fixture.scope)).toHaveLength(1);
  });

  interface ManifestRow {
    readonly source_object_id: string;
    readonly source_version: string | null;
    readonly content_hash: string | null;
  }

  /** The Manifest as the **server** holds it, including the column no Device ever sees. */
  const rowsOf = async (scope: VaultScope): Promise<ManifestRow[]> => {
    const { rows } = await schema.query<ManifestRow>(
      "select source_object_id, source_version, content_hash from manifest_files where vault_id = $1 order by source_object_id",
      [scope.vaultId],
    );
    return rows;
  };

  interface PositionRow {
    readonly cursor: string | null;
    readonly last_full_read_at: Date | null;
  }

  const positionOf = async (connectionId: string): Promise<PositionRow> => {
    const { rows } = await schema.query<PositionRow>(
      "select cursor, last_full_read_at from connections where id = $1",
      [connectionId],
    );
    const row = rows[0];
    if (!row) throw new Error(`connection ${connectionId} vanished`);
    return row;
  };

  const versionOf = async (scope: VaultScope): Promise<bigint> => {
    const version = await new ManifestVersionRepository(schema.db).current(scope);
    if (version === undefined) throw new Error("the vault has no manifest version");
    return version;
  };

  const fetchesOf = (connectionId: string): string[] => fetches.get(connectionId) ?? [];

  describe("the diff", () => {
    it("fetches everything the first time, because a row with no version was never censused", async () => {
      const fixture = await aConnectedVault({ census: { a: "v1", b: "v1" } });

      await refreshAt(fixture, T0);

      expect(fetchesOf(fixture.connectionId).sort()).toEqual(["a", "b"]);
      // Without this
      // write there is no left-hand side to the next read's comparison, and a census finds every new
      // object and every absent one and **never a changed one**.
      expect(await rowsOf(fixture.scope)).toMatchObject([
        { source_object_id: "a", source_version: "v1" },
        { source_object_id: "b", source_version: "v1" },
      ]);
    });

    it("fetches nothing at all when no version moved, and does not re-page a Device", async () => {
      const fixture = await aConnectedVault({ census: { a: "v1", b: "v1" } });
      await refreshAt(fixture, T0);
      const before = await versionOf(fixture.scope);
      fetches.set(fixture.connectionId, []);

      await refreshAt(fixture, after(1_000));

      // The whole point of the design: the corpus is re-listed on every read and re-*read* on none.
      expect(fetchesOf(fixture.connectionId)).toEqual([]);
      // And nothing was written, so `manifest_version` did not move — a Device compares it for
      // equality, so a bump per pulse would re-page a Manifest that did not change.
      expect(await versionOf(fixture.scope)).toBe(before);
      expect(await rowsOf(fixture.scope)).toHaveLength(2);
    });

    it("fetches exactly the object whose version moved, and stores the new one", async () => {
      const fixture = await aConnectedVault({ census: { a: "v1", b: "v1" } });
      await refreshAt(fixture, T0);
      const hashBefore = (await rowsOf(fixture.scope))[1]?.content_hash;
      fetches.set(fixture.connectionId, []);

      scripts.set(fixture.connectionId, {
        census: { a: "v1", b: "v2" },
        bodies: { b: "b, edited at the provider" },
      });
      await refreshAt(fixture, after(1_000));

      expect(fetchesOf(fixture.connectionId)).toEqual(["b"]);
      const rows = await rowsOf(fixture.scope);
      expect(rows[0]).toMatchObject({ source_object_id: "a", source_version: "v1" });
      expect(rows[1]).toMatchObject({ source_object_id: "b", source_version: "v2" });
      expect(rows[1]?.content_hash).not.toBe(hashBefore);
    });
  });

  describe("the permit", () => {
    it("deletes what the census did not name, on a read whose coverage is `incremental`", async () => {
      // ⚠⚠  This is the sentence the whole wave is for: the
      // deletion permit is earned by a **completed census**, not by `full-connection` coverage — which
      // `SourceRuntime.#coverage` deliberately never answers for a census Source. `deletionCapable`
      // stays one boolean and one expression, computed in `ReconciliationService.#refusal`.
      const fixture = await aConnectedVault({ census: { a: "v1", b: "v1" } });
      await refreshAt(fixture, T0);
      expect(await rowsOf(fixture.scope)).toHaveLength(2);

      scripts.set(fixture.connectionId, { census: { a: "v1" } });
      await refreshAt(fixture, after(1_000));

      expect((await rowsOf(fixture.scope)).map((row) => row.source_object_id)).toEqual(["a"]);
      // And the stamp agrees with the delete, because it is the same boolean.
      expect((await positionOf(fixture.connectionId)).last_full_read_at).not.toBeNull();
    });

    it("⚠ an experimental census Source deletes nothing: an object its complete census did not name keeps its file, and last_full_read_at stays null", async () => {
      // The permit's second input is a census's presence, so the
      // runtime must not hand an experimental plugin's census to reconciliation at all.
      const fixture = await anExperimentalVault({ census: { a: "v1", b: "v1" } });
      await refreshAt(fixture, T0);
      expect(await rowsOf(fixture.scope)).toHaveLength(2);

      scripts.set(fixture.connectionId, { census: { a: "v1" } });
      await refreshAt(fixture, after(1_000));

      expect((await rowsOf(fixture.scope)).map((row) => row.source_object_id)).toEqual(["a", "b"]);
      expect((await positionOf(fixture.connectionId)).last_full_read_at).toBeNull();
    });

    it("deletes nothing when the walk threw, because a broken census is an absent one", async () => {
      // *Presence is completeness.* A census that is present
      // but truncated hands the permit to a **prefix** of the corpus, and reconciliation removes
      // every row the walk had not reached — the prototype's 780 destroyed artifacts, arriving
      // through the mechanism built to stop them.
      const fixture = await aConnectedVault({ census: { a: "v1", b: "v1" } });
      await refreshAt(fixture, T0);
      const before = await versionOf(fixture.scope);

      // The next read lists `a` and dies before `b`. A design that shortened the census instead of
      // killing it would delete `b`.
      scripts.set(fixture.connectionId, { census: { a: "v1", b: "v1" }, throwAfter: 1 });
      await refreshAt(fixture, after(1_000), 1);

      expect((await rowsOf(fixture.scope)).map((row) => row.source_object_id)).toEqual(["a", "b"]);
      expect(await versionOf(fixture.scope)).toBe(before);
    });

    it("⚠⚠ deletes nothing, and keeps the read, when one object's body could not be fetched", async () => {
      // **The regression the census introduced**.
      // The body pass isolated on `isSkipping` alone and `retry` is not in that set, so a `500` on one
      // object's body was read-wide: thrown to the ladder, the corpus re-listed twice more, and the
      // read failed. A permanent `500` on one document therefore failed **every** read of that
      // Connection, for ever — the whole Vault frozen by one file, which is precisely the defect §4.2
      // exists to prevent, arriving through the path that replaced the crawl.
      //
      // Three things have to be true at once here, and only a database can hold them together: the
      // read **completes** and `b`'s old row **survives** (a body we could not fetch is an object not
      // in the Manifest *yet*, never one that is gone), and the position is **not** stored — a census
      // Source's cursor is a quiescence token, so advancing it would make every later pulse decline
      // and `b` would never be asked for again [`#advanceableCursor` clause 2].
      const fixture = await aConnectedVault({ census: { a: "v1", b: "v1" } });
      await refreshAt(fixture, T0);
      const hashBefore = (await rowsOf(fixture.scope))[1]?.content_hash;

      // `b` changed at the provider, and its body is what will not come back.
      scripts.set(fixture.connectionId, {
        census: { a: "v1", b: "v2" },
        bodies: { b: "b, edited at the provider" },
        failBody: "b",
      });
      // `failedReads: 0` — the read **completed**. That number is the assertion, not decoration.
      await refreshAt(fixture, after(1_000));

      const rows = await rowsOf(fixture.scope);
      expect(rows.map((row) => row.source_object_id)).toEqual(["a", "b"]);
      // ⚠ The row keeps the **old** version and the **old** bytes: nothing was deleted, and nothing
      // claims to have read a body that never arrived. The stale version is also what makes the next
      // census name `b` as changed all over again.
      expect(rows[1]).toMatchObject({ source_object_id: "b", source_version: "v1" });
      expect(rows[1]?.content_hash).toBe(hashBefore);
      expect((await positionOf(fixture.connectionId)).cursor).toBe("census-1");

      // **The next pulse is the retry**, and it is one read — not a ladder,
      // and not a full re-export: only `b` is fetched, because only `b`'s version still disagrees.
      fetches.set(fixture.connectionId, []);
      scripts.set(fixture.connectionId, { census: { a: "v1", b: "v2" }, bodies: { b: "b, edited at the provider" } });
      await refreshAt(fixture, after(2_000));

      expect(fetchesOf(fixture.connectionId)).toEqual(["b"]);
      const repaired = await rowsOf(fixture.scope);
      expect(repaired[1]).toMatchObject({ source_object_id: "b", source_version: "v2" });
      expect(repaired[1]?.content_hash).not.toBe(hashBefore);
      expect((await positionOf(fixture.connectionId)).cursor).toBe("census-3");
    });

    it("deletes nothing when the read declined to census", async () => {
      // A decline is *"nothing has changed and I did not enumerate"*, which is evidence about
      // nothing. `#refusal` answers `read-was-not-a-full-enumeration`, and that is the correct
      // sentence for a read that made no claim about what exists.
      const fixture = await aConnectedVault({ census: { a: "v1", b: "v1" } });
      await refreshAt(fixture, T0);

      scripts.set(fixture.connectionId, { census: undefined });
      await refreshAt(fixture, after(1_000));

      expect((await rowsOf(fixture.scope)).map((row) => row.source_object_id)).toEqual(["a", "b"]);
    });
  });

  describe("a config save", () => {
    const forcedFull = async (connectionId: string): Promise<boolean> =>
      (await schema.query<{ force_full_next_read: boolean }>("select force_full_next_read from connections where id = $1", [connectionId])).rows[0]!.force_full_next_read;

    it("sets the forced-full flag on a verified census Connection", async () => {
      const fixture = await aConnectedVault({ census: { a: "v1" } });
      await api.app.get(ConnectService).updateConfig(fixture.scope, fixture.connectionId, {});
      expect(await forcedFull(fixture.connectionId)).toBe(true);
    });

    it("⚠ leaves it unset on an experimental census Connection, whose reads never reach full coverage to clear it", async () => {
      const fixture = await anExperimentalVault({ census: { a: "v1" } });
      await api.app.get(ConnectService).updateConfig(fixture.scope, fixture.connectionId, {});
      expect(await forcedFull(fixture.connectionId)).toBe(false);
    });
  });

  describe("the position", () => {
    it("is stored by a read whose census completed and whose changed set was fetched", async () => {
      const fixture = await aConnectedVault({ census: { a: "v1" } });

      await refreshAt(fixture, T0);

      expect((await positionOf(fixture.connectionId)).cursor).toBe("census-1");
    });

    it("is not stored by a read whose census did not complete, so the next read censuses again", async () => {
      // ⚠  The stored value is a **quiescence token**,
      // not a position: storing the one a truncated read *started* from would certify a corpus nobody
      // ever listed, and the next pulse would compare equal, decline, and leave the un-enumerated
      // tail unreconciled for as long as the provider stayed quiet.
      const fixture = await aConnectedVault({ census: { a: "v1", b: "v1" }, throwAfter: 1 });

      await refreshAt(fixture, T0, 1);

      expect((await positionOf(fixture.connectionId)).cursor).toBeNull();
      // Self-healing without new state: the column is still null, so `#initialMode` answers `full`
      // and the next read censuses.
      scripts.set(fixture.connectionId, { census: { a: "v1", b: "v1" } });
      await refreshAt(fixture, after(1_000));
      expect((await positionOf(fixture.connectionId)).cursor).toBe("census-2");
      expect(fetchesOf(fixture.connectionId).sort()).toEqual(["a", "b"]);
    });

    it("keeps the older token when a later read declines, rather than clearing it", async () => {
      // A declined read writes no cursor at all — `recordReadPosition` leaves the column as it is —
      // so the token that let this read decline is still there to let the next one decline. One
      // call, zero writes.
      const fixture = await aConnectedVault({ census: { a: "v1" } });
      await refreshAt(fixture, T0);
      expect((await positionOf(fixture.connectionId)).cursor).toBe("census-1");

      scripts.set(fixture.connectionId, { census: undefined });
      await refreshAt(fixture, after(1_000));

      expect((await positionOf(fixture.connectionId)).cursor).toBe("census-1");
    });
  });

  /**
   * **`BODY_FETCH_BUDGET_BYTES`: 512 MiB of files landed stops a body pass taking bodies**.
   *
   * The shape of Fathom's clock test — a first read that stops with a portion, a second that carries
   * on — with bytes where that test has minutes. The files are sized from the spec's 512 MiB, all
   * alike, so how many a pass takes does not depend on which lands first: the first four start at
   * once, each landing lets its worker take the next until the landed bytes reach the budget, and the
   * three still in flight then land too. A larger budget takes more, a smaller one fewer, and a check
   * that waits to be *past* the budget rather than at it takes one more.
   */
  describe("a body pass that fails", () => {
    it("lands the bodies it stored as its tail, with their versions, so the retry does not fetch them again", async () => {
      // `b` fails read-wide while
      // `a` is in flight; `a` finishes and is stored, and the failed read lands it upsert-only.
      const fixture = await aConnectedVault({ census: { a: "v1", b: "v1" }, fatalBody: "b" });

      await refreshAt(fixture, T0, 1);

      expect(await rowsOf(fixture.scope)).toMatchObject([{ source_object_id: "a", source_version: "v1" }]);
      expect((await positionOf(fixture.connectionId)).cursor).toBeNull();

      scripts.set(fixture.connectionId, { census: { a: "v1", b: "v1" } });
      fetches.set(fixture.connectionId, []);
      await refreshAt(fixture, after(1_000));
      expect(fetchesOf(fixture.connectionId)).toEqual(["b"]);
    });
  });

  describe("the byte budget", () => {
    const idsOf = (prefix: string, count: number): string[] => Array.from({ length: count }, (_, index) => `${prefix}${index + 10}`);
    const censusOf = (ids: readonly string[]): Record<string, string> =>
      Object.fromEntries(ids.map((id) => [id, "v1"]));

    it("⚠⚠ stops taking bodies once the budget has landed, lands what was in flight with its versions, and the next read fetches only the rest", async () => {
      // Twelve files of an eighth of the budget each. The eighth to land reaches the budget exactly;
      // the seven before it each freed a worker to take one more (4 + 7 = 11 taken), and the three
      // in flight at that moment land — so eleven land, the overshoot is three files, and the twelfth
      // is never asked for.
      const portion = idsOf("a", 11);
      const tail = idsOf("t", 1);
      const script: Script = {
        census: censusOf([...portion, ...tail]),
        sizes: Object.fromEntries([...portion, ...tail].map((id) => [id, BUDGET_BYTES / 8])),
      };
      const fixture = await aConnectedVault(script);

      // `refreshAt` asserts `failedReads: 0`: a pass the budget cut short is not a failed read — the
      // census answered what exists, so the permit stands and the card does not go red.
      await refreshAt(fixture, T0);

      expect(fetchesOf(fixture.connectionId).sort()).toEqual(portion);
      const landed = await rowsOf(fixture.scope);
      expect(landed.map((row) => row.source_object_id)).toEqual(portion);
      // ⚠⚠ **And what landed carries its version**, which is the column the next diff is made of.
      expect(landed.every((row) => row.source_version === "v1")).toBe(true);
      // Nor is it a finished one: the position is withheld, so the next pulse censuses again rather
      // than declining [`#advanceableCursor` clause 2].
      expect((await positionOf(fixture.connectionId)).cursor).toBeNull();

      fetches.set(fixture.connectionId, []);
      await refreshAt(fixture, after(1_000));

      // ⚠⚠ **Further progress, never a restart**: only what the first read did not land is fetched,
      // and the first portion's rows are exactly as they were.
      expect(fetchesOf(fixture.connectionId).sort()).toEqual(tail);
      const whole = await rowsOf(fixture.scope);
      expect(whole.map((row) => row.source_object_id)).toEqual([...portion, ...tail]);
      for (const row of landed) expect(whole.find((one) => one.source_object_id === row.source_object_id)).toEqual(row);
      expect((await positionOf(fixture.connectionId)).cursor).toBe("census-2");
    }, 60_000);
  });
});

/** Ordinary parent streams use only scoped durable facts to resume; no provider-specific codec. */
describeIntegration("bounded parent results through the production refresh", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let refresh: RefreshService;
  let pulses: PulseService;
  const sourceType = "parent-results-test";
  const parents = new Map<string, string[]>();
  const filenames = new Map<string, string>();
  const leafOverrides = new Map<string, string>();
  const leafFor = (id: string): string => leafOverrides.get(id) ?? sanitiseLeaf(`${filenames.get(id) ?? id}__${stableIdToken(id)}.csv`, id);
  const processed: string[] = [];
  let unknown = false;
  let contentRetry = false;
  let refused = false;
  let omitParent = false;
  const parentRef = (id: string) => ({ sourceObjectId: id, kind: "note" });
  const childRef = (id: string) => ({ sourceObjectId: id, kind: "csv" });
  const entity = (id: string, kind: string, body: string): Entity<TestRaw> => ({ ...anEntity(id, body), sourceType, kind });
  const normalize = (value: Entity<TestRaw>): readonly VaultFile[] => [{ segments: [sourceType, value.kind === "csv" ? "attachments" : "messages", value.kind === "csv" ? leafFor(value.stableId) : `${value.stableId}.md`], kind: value.kind, ...(value.raw.note === "refused" ? { unretrievable: { code: "too_large" as const, detail: "known document refused" } } : { content: new TextEncoder().encode(value.body ?? "") }) }];
  beforeEach(() => {
    parents.clear();
    filenames.clear();
    leafOverrides.clear();
    processed.length = 0;
    unknown = false;
    contentRetry = false;
    refused = false;
    omitParent = false;
  });
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    const { refreshWith } = await import("../support/bounded-refresh.js");
    refresh = refreshWith(api.app, { bounds: { bodyFetchBudgetBytes: 600, firstPortionMs: 0, portionEveryMs: 0 } });
    pulses = api.app.get(PulseService);
    api.app.get(SourceRegistry).register(aCensusPlugin({ sourceType, normalizer: normalize, extractor: {
      census: async (session) => { session.recordCursor("quiet-parent-set"); return (async function* () { for (const id of parents.keys()) yield { ...parentRef(id), version: "parent-v1" }; })(); },
      fetchObject: async (_session, _context, ref) => entity(ref.sourceObjectId, ref.kind, "addressed"),
      fetchParent: async function* (session, context, parent) {
        const children = parents.get(parent.sourceObjectId) ?? [];
        const facts = await context.storedFiles!([parentRef(parent.sourceObjectId), ...children.map(childRef)]);
        // Bounded child progress requires this stream's parent render, as Slack and Gmail already provide.
        if (!omitParent) yield { kind: "entity", entity: entity(parent.sourceObjectId, "note", children.map(leafFor).join("\n")), version: null };
        for (const id of children) {
          yield { kind: "membership", parent, child: childRef(id) };
          const fact = facts.find((row) => row.sourceObjectId === id && row.kind === "csv");
          if (fact?.sourceVersion === "child-v1" && fact.unretrievableCode === null && !refused) continue;
          processed.push(id);
          yield { kind: "entity", entity: entity(id, "csv", refused ? "refused" : id.padEnd(300, ".")), version: "child-v1" };
        }
        if (!omitParent) yield { kind: "entity", entity: entity(parent.sourceObjectId, "note", children.map(leafFor).join("\n")), version: null };
        if (unknown) { session.markIncomplete("late body cannot prove the child set"); yield { kind: "awaiting", discoveryUnknown: true }; return; }
        yield { kind: "complete", parent, settlement: contentRetry ? null : { version: "parent-v1" } };
      },
    } }));
  });
  afterAll(async () => { await api?.close(); await google?.close(); });
  const connected = async () => {
    api.resetRegistrationLimit();
    const account = await createTestAccount({ api, google, schema, identity: { sub: `parents-${newUuidV7()}`, email: `parents-${newUuidV7()}@example.com` } });
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const row = await lifecycle.beginConnect(account.scope, { sourceType, typedName: "ordinary parent stream", config: {} });
    await lifecycle.completeConnect(account.scope, row.id, { providerAccountId: `person-${row.id}`, accountName: null, nameEntersPath: false, credentialOwnerId: null, credential: { kind: "apiKey", secret: JSON.stringify({ accessToken: "not-sent" }) } });
    return { scope: account.scope, connectionId: row.id };
  };
  const readParents = async (fixture: { scope: VaultScope }, tick: number) => {
    const at = new Date(Date.UTC(2026, 9, 6, 10, 0, tick));
    await pulses.pulse(fixture.scope, { manifestVersion: null }, at);
    expect(await readVault(refresh, fixture.scope, at)).toMatchObject({ kind: "refreshed", failedReads: 0 });
  };
  const factsFor = async (fixture: { scope: VaultScope; connectionId: string }, refs: { sourceObjectId: string; kind: string }[]) => {
    const { DatabaseService } = await import("../../src/platform/db/database.module.js");
    const { ManifestFilesRepository } = await import("../../src/modules/vault/manifest-files.repository.js");
    return new ManifestFilesRepository(api.app.get(DatabaseService).db).factsByIdentity(fixture.scope, fixture.connectionId, sourceType, refs);
  };
  it("reaches a large parent's end over bounded reads, skips saved children, and retains them over unchanged reads", async () => {
    parents.set("parent", ["c1", "c2", "c3", "c4", "c5"]);
    const fixture = await connected();
    await readParents(fixture, 0);
    expect(processed).toEqual(["c1", "c2"]);
    await readParents(fixture, 1);
    expect(processed).toEqual(["c1", "c2", "c3", "c4"]);
    await readParents(fixture, 2);
    const [parent] = await factsFor(fixture, [parentRef("parent")]);
    expect(parent).toMatchObject({ sourceVersion: "parent-v1" });
    expect(parent?.children.map((child) => child.sourceObjectId).sort()).toEqual(["c1", "c2", "c3", "c4", "c5"]);
    await readParents(fixture, 3); await readParents(fixture, 4);
    expect(processed).toEqual(["c1", "c2", "c3", "c4", "c5"]);
    expect((await factsFor(fixture, [parentRef("parent")]))[0]?.children).toHaveLength(5);
  });
  it("retains a shared child until the last confirmed owner disappears", async () => {
    parents.set("owner-a", ["shared"]); parents.set("owner-b", ["shared"]);
    const fixture = await connected();
    await readParents(fixture, 10); await readParents(fixture, 11);
    expect((await factsFor(fixture, [childRef("shared")]))[0]?.parents).toHaveLength(2);
    parents.delete("owner-a"); await readParents(fixture, 12);
    expect((await factsFor(fixture, [childRef("shared")]))[0]?.parents.map((row) => row.sourceObjectId)).toEqual(["owner-b"]);
    parents.clear(); await readParents(fixture, 13);
    expect(await factsFor(fixture, [childRef("shared")])).toEqual([]);
  });
  it("preserves old bytes and memberships through nullable reset and unknown refusal, then recovers the exact set", async () => {
    parents.set("parent", ["old"]);
    const fixture = await connected(); await readParents(fixture, 20);
    const [before] = await factsFor(fixture, [childRef("old")]);
    await schema.query("update manifest_files set source_version = null where vault_id = $1", [fixture.scope.vaultId]);
    unknown = true; refused = true;
    await readParents(fixture, 21);
    const [pending] = await factsFor(fixture, [parentRef("parent")]);
    expect(pending).toMatchObject({ sourceVersion: null });
    expect(pending?.children).toMatchObject([{ sourceObjectId: "old", contentHash: before?.contentHash, unretrievableCode: "too_large" }]);
    unknown = false; refused = false; parents.set("parent", ["new"]);
    await readParents(fixture, 22);
    expect((await factsFor(fixture, [parentRef("parent")]))[0]?.children.map((row) => row.sourceObjectId)).toEqual(["new"]);
    expect(await factsFor(fixture, [childRef("old")])).toEqual([]);
  });

  it("lists actual Exporter leaves for hostile long filenames and colliding sheet labels", async () => {
    const hostile = "../<payroll>:" + "界".repeat(70) + ".xlsx";
    filenames.set("sheet-a", hostile); filenames.set("sheet-b", hostile);
    parents.set("book-parent", ["sheet-a", "sheet-b"]);
    const fixture = await connected(); await readParents(fixture, 30); await readParents(fixture, 31);
    const [parent] = await factsFor(fixture, [parentRef("book-parent")]);
    const { DeliveryBufferService } = await import("../../src/modules/vault/delivery-buffer.service.js");
    const stored = await api.app.get(DeliveryBufferService).open(fixture.scope, parent!.contentHash!);
    expect(stored).toBeDefined();
    const listed = (await new Response(stored!.body).text()).split("\n").sort();
    const leaves = parent!.children.map((child) => child.path.split("/").at(-1)!).sort();
    expect(listed).toEqual(leaves);
    expect(new Set(leaves).size).toBe(2);
    expect(leaves.every((leaf) => Buffer.byteLength(leaf) <= 120)).toBe(true);
  });

  it("allows independent deletions on known content retry without replacing the pending parent's old set", async () => {
    parents.set("parent", ["old"]); parents.set("retired", []);
    const fixture = await connected(); await readParents(fixture, 40);
    await schema.query("update manifest_files set source_version = null where vault_id = $1 and source_object_id = 'parent'", [fixture.scope.vaultId]);
    const beforeCursor = (await api.app.get(ConnectionLifecycleService).find(fixture.scope, fixture.connectionId))?.cursor;
    parents.delete("retired"); parents.set("parent", ["new"]); contentRetry = true;
    await readParents(fixture, 41);
    const [pending] = await factsFor(fixture, [parentRef("parent")]);
    expect(pending?.sourceVersion).toBeNull();
    expect(pending?.children.map((row) => row.sourceObjectId).sort()).toEqual(["new", "old"]);
    expect(await factsFor(fixture, [parentRef("retired")])).toEqual([]);
    expect((await api.app.get(ConnectionLifecycleService).find(fixture.scope, fixture.connectionId))?.cursor).toBe(beforeCursor);
    contentRetry = false; await readParents(fixture, 42);
    expect((await factsFor(fixture, [parentRef("parent")]))[0]?.children.map((row) => row.sourceObjectId)).toEqual(["new"]);
    expect(await factsFor(fixture, [childRef("old")])).toEqual([]);
  });
  it("does not settle on an older row when a streamed child move conflicts with a live path", async () => {
    leafOverrides.set("occupant", "occupant__old.csv");
    parents.set("parent", ["old", "occupant"]);
    const fixture = await connected(); await readParents(fixture, 50); await readParents(fixture, 51);
    const oldPath = (await factsFor(fixture, [childRef("old")]))[0]?.path;
    await schema.query("update manifest_files set source_version = null where vault_id = $1 and source_object_id in ('parent', 'old')", [fixture.scope.vaultId]);
    leafOverrides.set("old", "occupant__old.csv");
    const at = new Date(Date.UTC(2026, 9, 6, 10, 0, 52));
    await pulses.pulse(fixture.scope, { manifestVersion: null }, at);
    await expect(readVault(refresh, fixture.scope, at)).rejects.toThrow();
    expect((await factsFor(fixture, [childRef("old")]))[0]).toMatchObject({ path: oldPath, sourceVersion: null });
    expect((await factsFor(fixture, [parentRef("parent")]))[0]?.sourceVersion).toBeNull();
    leafOverrides.clear();
  });

  it("cannot settle from an old nullable parent row without a current-stream render", async () => {
    parents.set("parent", ["known"]);
    const fixture = await connected(); await readParents(fixture, 55);
    await schema.query("update manifest_files set source_version = null where vault_id = $1 and source_object_id = 'parent'", [fixture.scope.vaultId]);
    omitParent = true;
    const at = new Date(Date.UTC(2026, 9, 6, 10, 0, 56));
    await pulses.pulse(fixture.scope, { manifestVersion: null }, at);
    expect(await readVault(refresh, fixture.scope, at)).toMatchObject({ kind: "refreshed", failedReads: 1 });
    const [pending] = await factsFor(fixture, [parentRef("parent")]);
    expect(pending?.sourceVersion).toBeNull();
    expect(pending?.children.map((child) => child.sourceObjectId)).toEqual(["known"]);
    omitParent = false;
  });

});

/** The external Converter is a fixture; runtime, Exporter, Buffer and addressed landing are real. */
describeIntegration("cold addressed repairs of converted attachments", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let refresh: RefreshService;
  const sourceType = "cold-attachments-test";
  const parent = { sourceObjectId: "parent", kind: "note" };
  const document = { sourceObjectId: "document", kind: "uploaded_file" };
  const sheets = [
    { ref: { sourceObjectId: "book:first", kind: "spreadsheet_tab" }, key: "first", title: "Equal title", ext: "csv" as const, text: "value\nfirst\n" },
    { ref: { sourceObjectId: "book:selected", kind: "spreadsheet_tab" }, key: "選択:/exact-key", title: "Equal title", ext: "csv" as const, text: "value\nselected\n" },
  ];
  const documentArtifact: ConvertedArtifact = { key: "", title: "", ext: "md", text: "# Restored document\n" };
  const conversions: string[] = [];
  let refusal: "explained" | "thrown" | undefined;
  const converter: Converter = { convert: async ({ name }) => {
    conversions.push(name);
    if (refusal === "explained") return { kind: "refused", reason: "encrypted" };
    if (refusal === "thrown") throw new ConverterRefused("encrypted");
    return { kind: "converted", artifacts: name === "document.pdf" ? [documentArtifact] : sheets };
  } };
  const leaf = (ref: { sourceObjectId: string }, title: string, ext: string) => sanitiseLeaf(`${title}__${stableIdToken(ref.sourceObjectId)}.${ext}`, ref.sourceObjectId);
  const entity = (ref: { sourceObjectId: string; kind: string }, title: string, text: string, explained = false): Entity<TestRaw> => ({
    ...anEntity(ref.sourceObjectId, text), sourceType, kind: ref.kind, title, raw: { note: explained ? "refused" : text },
  });
  const convert = async (name: string) => converter.convert({ bytes: new TextEncoder().encode(name), name });
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    refresh = api.app.get(RefreshService);
    api.app.get(SourceRegistry).register(aCensusPlugin({ sourceType,
      errorClassifier: (error) => error instanceof ConverterRefused ? { kind: "unretrievable", code: "refused_by_source", reason: error.message } : classifyAsFatal(error),
      normalizer: (value) => [{ kind: value.kind, segments: [sourceType, value.kind === "note" ? "messages" : "attachments", leaf({ sourceObjectId: value.stableId }, value.title, value.kind === "spreadsheet_tab" ? "csv" : "md")],
        ...(value.raw.note === "refused" ? { unretrievable: { code: "refused_by_source" as const, detail: "converter: encrypted" } } : { content: new TextEncoder().encode(value.body ?? "") }) }],
      extractor: {
        census: async () => (async function* () { yield { ...parent, version: "parent-v1" }; })(),
        fetchParent: async function* (_session, _context, ref) {
          const names: string[] = [];
          const doc = await convert("document.pdf");
          if (doc.kind !== "converted") throw new Error("ordinary fixture document must convert");
          yield { kind: "entity", entity: entity(document, "Document", doc.artifacts[0]!.text), version: "document-v1" };
          yield { kind: "membership", parent: ref, child: document };
          names.push(leaf(document, "Document", "md"));
          const book = await convert("book.xlsx");
          if (book.kind !== "converted") throw new Error("ordinary fixture book must convert");
          for (const artifact of book.artifacts) {
            const sheet = sheets.find((entry) => entry.key === artifact.key)!;
            yield { kind: "entity", entity: entity(sheet.ref, artifact.title, artifact.text), version: `sheet:${artifact.key}` };
            yield { kind: "membership", parent: ref, child: sheet.ref };
            names.push(leaf(sheet.ref, artifact.title, artifact.ext));
          }
          yield { kind: "entity", entity: entity(ref, "Parent", names.join("\n")), version: null };
          yield { kind: "complete", parent: ref, settlement: { version: "parent-v1" } };
        },
        fetchObject: async (_session, context, ref) => {
          if (ref.sourceObjectId === parent.sourceObjectId) {
            const [known] = await context.storedFiles!([parent]);
            return entity(ref, "Parent", known!.children.map((child) => child.path.split("/").at(-1)!).sort().join("\n"));
          }
          const selected = sheets.find((sheet) => sheet.ref.sourceObjectId === ref.sourceObjectId);
          const converted = await convert(selected ? "book.xlsx" : "document.pdf");
          if (converted.kind === "refused") return entity(ref, selected?.title ?? "Document", "", true);
          const artifact = converted.artifacts.find((entry) => entry.key === (selected?.key ?? ""));
          if (!artifact) throw new Error("requested exact Converter key is absent");
          return entity(ref, selected?.title ?? "Document", artifact.text);
        },
      },
    }));
  });
  afterAll(async () => { await api?.close(); await google?.close(); });
  const connected = async () => {
    conversions.length = 0; refusal = undefined;
    api.resetRegistrationLimit();
    const account = await createTestAccount({ api, google, schema, identity: { sub: `cold-${newUuidV7()}`, email: `cold-${newUuidV7()}@example.com` } });
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const row = await lifecycle.beginConnect(account.scope, { sourceType, typedName: "cold conversion", config: {} });
    await lifecycle.completeConnect(account.scope, row.id, { providerAccountId: row.id, accountName: null, nameEntersPath: false, credentialOwnerId: null, credential: { kind: "apiKey", secret: JSON.stringify({ accessToken: "not-sent" }) } });
    const at = new Date();
    await api.app.get(PulseService).pulse(account.scope, { manifestVersion: null }, at);
    expect(await refresh.readConnection(account.scope, row.id, at)).toEqual({ kind: "read" });
    return { scope: account.scope, connectionId: row.id, at };
  };
  const facts = (fixture: { scope: VaultScope; connectionId: string }) => new ManifestFilesRepository(api.app.get(DatabaseService).db).factsByIdentity(fixture.scope, fixture.connectionId, sourceType, [parent, document, ...sheets.map((sheet) => sheet.ref)]);
  const prepare = (fixture: { scope: VaultScope; connectionId: string; at: Date }, ref: { sourceObjectId: string; kind: string }) => refresh.prepareUnit(fixture.scope, { ...ref, sourceType, connectionId: fixture.connectionId }, fixture.at);
  const body = async (scope: VaultScope, hash: string) => {
    const stored = await api.app.get(DeliveryBufferService).open(scope, hash);
    return stored ? new Response(stored.body).text() : undefined;
  };
  it("reuses each ordinary conversion for children and literal filenames, then repairs cold nullable parent/document/selected CSV", async () => {
    const fixture = await connected();
    expect(conversions).toEqual(["document.pdf", "book.xlsx"]);
    const initial = await facts(fixture);
    const owner = initial.find((row) => row.sourceObjectId === parent.sourceObjectId)!;
    expect((await body(fixture.scope, owner.contentHash!))!.split("\n").sort()).toEqual(owner.children.map((child) => child.path.split("/").at(-1)!).sort());
    await schema.query("update manifest_files set source_version = null where vault_id = $1", [fixture.scope.vaultId]);
    const before = await facts(fixture);
    const buffer = api.app.get(DeliveryBufferService);
    expect((await buffer.sweep(new Date("2100-01-01"))).failed).toBe(0);
    for (const row of before) expect(await buffer.available(fixture.scope, row.contentHash!)).toBe(false);
    conversions.length = 0;
    await prepare(fixture, parent);
    expect(conversions).toEqual([]);
    const repairedParent = (await facts(fixture)).find((row) => row.sourceObjectId === parent.sourceObjectId)!;
    expect((await body(fixture.scope, repairedParent.contentHash!))!.split("\n")).toEqual(owner.children.map((child) => child.path.split("/").at(-1)!).sort());
    await prepare(fixture, document);
    await prepare(fixture, sheets[1]!.ref);
    expect(conversions).toEqual(["document.pdf", "book.xlsx"]);
    const after = await facts(fixture);
    expect(await body(fixture.scope, after.find((row) => row.sourceObjectId === document.sourceObjectId)!.contentHash!)).toBe("# Restored document\n");
    expect(await body(fixture.scope, after.find((row) => row.sourceObjectId === "book:selected")!.contentHash!)).toBe("value\nselected\n");
    expect(await buffer.available(fixture.scope, after.find((row) => row.sourceObjectId === "book:first")!.contentHash!)).toBe(false);
    expect(after.map((row) => ({ id: row.sourceObjectId, version: row.sourceVersion, children: row.children.map((child) => child.sourceObjectId).sort() }))).toEqual(before.map((row) => ({ id: row.sourceObjectId, version: row.sourceVersion, children: row.children.map((child) => child.sourceObjectId).sort() })));
  });
  it("preserves delivered bytes on explained refusal and does not invent an explained row from a thrown refusal", async () => {
    const fixture = await connected();
    const before = (await facts(fixture)).find((row) => row.sourceObjectId === document.sourceObjectId)!;
    refusal = "thrown";
    await prepare(fixture, document);
    expect((await facts(fixture)).find((row) => row.sourceObjectId === document.sourceObjectId)).toEqual(before);
    refusal = "explained";
    await prepare(fixture, document);
    const explained = (await facts(fixture)).find((row) => row.sourceObjectId === document.sourceObjectId)!;
    expect(explained).toMatchObject({ contentHash: before.contentHash, sourceVersion: before.sourceVersion, unretrievableCode: "refused_by_source", parents: before.parents });
    expect(await body(fixture.scope, explained.contentHash!)).toBe("# Restored document\n");
  });
});
