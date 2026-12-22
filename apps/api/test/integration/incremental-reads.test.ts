import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { ConnectionsRepository } from "../../src/modules/connections/connections.repository.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { ManifestFilesRepository } from "../../src/modules/vault/manifest-files.repository.js";
import { PrepareService } from "../../src/modules/vault/prepare.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import { ALL_CONNECTIONS } from "../../src/platform/db/scope/connection-scope.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount } from "../support/account-fixture.js";
import { readVault } from "../support/bounded-refresh.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { aTestPlugin, anEntity, classifyAsFatal } from "../support/source-plugin.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **The cursor round-trip through the whole read path — and the clock that used to be beside it**.
 *
 * `RefreshService` → `SourceRuntime.read` → `ReconciliationService.reconcile` → the `connections`
 * row, against real Postgres. Every assertion here is about a *pair*: what the Extractor was handed
 * on the way in, and what the row held on the way out. A test of either half alone would pass with
 * the two halves disagreeing, which is the failure a cursor exists to survive.
 *
 * ## Why this file registers a plugin, when `integration/fixture-source.test.ts` is emphatic that
 * nothing does
 *
 * That file's claim is about the **Fixture Source**: it ships in the production image behind a
 * config flag and is registered by the same `SourceCatalog` a production boot runs, so a test-only
 * `register` would have made its exit criterion a fiction. Nothing here is claiming to be a shipped
 * Source. The Fixture declares `enumeration: alwaysFull`, so nothing shipped exercises the
 * incremental path at all. So the plugin below is `test/support/source-plugin.ts`'s, the same object
 * the runtime's unit tests drive, put into the booted registry for the duration of this file.
 *
 * Delete it the day the Drive plugin can be pointed at a fake Google and asked the same questions.
 *
 * ## ⚠ There is no clock any more, and this file is where you can see it
 *
 * `enumeration.fullEveryMs` was the only thing that made a *later* read full without anybody asking,
 * and it is deleted rather than retuned: a periodic full re-download is insurance
 * against our own bugs rather than a mechanism, and the jobs it did belong to a census. So the
 * describe block below asserts the **absence** — a hundred periods of wall clock go by and the reads
 * stay incremental — and the two things that still make a read full are the two that were always
 * requests rather than schedules: `force_full_next_read`, and a repair's `forceFull`.
 */

/** An arbitrary gap between reads. Short enough that a read at `now + GAP_MS` is still warm. */
const GAP_MS = 60_000;

/** What the Extractor should do on the next read of one Connection. Rewritten between reads. */
interface Script {
  /** The object ids to yield. Shrinking it is how an object "disappears at the provider". */
  objects: string[];
  excluded?: string[];
  title?: string;
  body?: string;
  /** When set, the read calls `session.markIncomplete` with it. */
  incomplete?: string;
  /** An incremental pass refuses the stored position — the runtime's `cursorInvalid` arm. */
  rejectCursor?: boolean;
  /** The full pass fails too, which is what leaves a discarded cursor observable in the row. */
  failFull?: boolean;
}

/**
 * What a Source throws when it cannot read the position it was handed — Calendar's will be a `410`
 * with `reason: fullSyncRequired` against an expired `syncToken` [`ErrorClassifier`]. No shipped
 * Source throws one today: Drive lost its change feed and its cursor in wave 6, and Gmail never calls
 * `history.list`, so this class is the only live instance of the shape.
 */
class CursorRejected extends Error {
  constructor() {
    super("the stored position is not one this Source can read");
    this.name = "CursorRejected";
  }
}

/** What the Extractor was handed. The other half of every assertion in this file. */
interface Handed {
  readonly mode: string;
  readonly cursor: string | undefined;
}

describeIntegration("incremental reads: the cursor round-trip and the clock", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let refresh: RefreshService;
  let pulses: PulseService;

  const scripts = new Map<string, Script>();
  const handed = new Map<string, Handed[]>();

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    refresh = api.app.get(RefreshService);
    pulses = api.app.get(PulseService);

    api.app.get(SourceRegistry).register(
      aTestPlugin({
        enumeration: { kind: "incremental" },
        errorClassifier: (error) =>
          error instanceof CursorRejected ? { kind: "cursorInvalid", reason: error.message } : classifyAsFatal(error),
        extractor: {
          verifyFileExclusion: observation => observation.artifacts.every(ref =>
            ref.sourceObjectId === observation.file.sourceObjectId && ref.kind === "note"),
          enumerate: async function* (session, context) {
            const log = handed.get(context.connectionId) ?? [];
            log.push({ mode: session.mode, cursor: session.cursor });
            handed.set(context.connectionId, log);

            const script = scripts.get(context.connectionId) ?? { objects: ["a"] };
            if (script.rejectCursor === true && session.mode === "incremental") throw new CursorRejected();
            if (script.failFull === true && session.mode === "full") throw new Error("and then the provider fell over");
            for (const id of script.objects) {
              if (script.excluded?.includes(id)) {
                await context.observeFileExclusion?.({ file: { sourceObjectId: id, name: "page.HTM", mime: "application/pdf" },
                  artifacts: [{ sourceObjectId: id, kind: "note" }] });
                continue;
              }
              yield { ...anEntity(id, script.body), ...(script.title === undefined ? {} : { title: script.title }) };
            }
            if (script.incomplete !== undefined) session.markIncomplete(script.incomplete);
            // Recorded per read rather than per page — this Extractor has one page — and the value
            // is deliberately a plain counter, because the runtime never parses it.
            session.recordCursor(`page-${log.length}`);
          },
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

  /** An Account, a Vault and one `active` Connection on the plugin above, through the real flow. */
  const aConnectedVault = async (objects: string[] = ["a"]): Promise<Fixture> => {
    api.resetRegistrationLimit();
    const account = await createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `incremental-${newUuidV7()}`, email: `incremental-${newUuidV7()}@example.com` },
    });
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const created = await lifecycle.beginConnect(account.scope, {
      sourceType: "test-source",
      typedName: "a Source with a change feed",
      config: {},
    });
    await lifecycle.completeConnect(account.scope, created.id, {
      providerAccountId: `person-${created.id}@example.test`,
      accountName: null,
      nameEntersPath: false,
      credentialOwnerId: null,
      credential: { kind: "apiKey", secret: JSON.stringify({ accessToken: "never-sent" }) },
    });
    scripts.set(created.id, { objects });
    return { scope: account.scope, connectionId: created.id };
  };

  /**
   * One refresh at a chosen clock. The pulse is the real demand signal and stamps the same instant,
   * so moving the clock forward moves the schedule without ever letting the Vault go cold —
   * `refreshVault` touches no Source for a cold Vault.
   */
  const refreshAt = async (fixture: Fixture, at: Date): Promise<void> => {
    await pulses.pulse(fixture.scope, { manifestVersion: null }, at);
    const outcome = await readVault(refresh, fixture.scope, at);
    expect(outcome).toEqual({ kind: "refreshed", connections: 1, failedReads: 0, skippedByInterval: 0 });
  };

  interface PositionRow {
    readonly cursor: string | null;
    readonly last_full_read_at: Date | null;
    readonly force_full_next_read: boolean;
    readonly cursor_reset: { readonly at: string; readonly reason: string } | null;
  }

  const positionOf = async (connectionId: string): Promise<PositionRow> => {
    const { rows } = await schema.query<PositionRow>(
      "select cursor, last_full_read_at, force_full_next_read, cursor_reset from connections where id = $1",
      [connectionId],
    );
    const row = rows[0];
    if (!row) throw new Error(`connection ${connectionId} vanished`);
    return row;
  };

  /**
   * The production write that asks for a complete read — a narrowed selection, config bag and all. With `enumeration.fullEveryMs` deleted  this and a repair's
   * `forceFull` are the only two things left that make a later read full, so a test that needs one
   * asks for it the way a person does rather than waiting for a clock that no longer ticks.
   */
  const askForAFullRead = async (fixture: Fixture, at: Date): Promise<void> => {
    await new ConnectionsRepository(schema.db).updateConfig(
      fixture.scope,
      fixture.connectionId,
      { folder: "fixture" },
      { forceFullNextRead: true, invalidateCursor: false, at },
    );
  };

  const readsOf = (connectionId: string): Handed[] => handed.get(connectionId) ?? [];

  const pathsIn = async (scope: VaultScope): Promise<string[]> => {
    const page = await new ManifestFilesRepository(schema.db).page(scope, ALL_CONNECTIONS, { limit: 100 });
    return page.map((line) => line.path);
  };

  const T0 = new Date("2026-08-06T09:00:00.000Z");
  const after = (ms: number): Date => new Date(T0.getTime() + ms);

  describe("the cursor a read leaves is the cursor the next read starts from", () => {
    it("is full with no position the first time, and hands back what it stored the second", async () => {
      // The gap `backend-core` named the largest it was handing over: `SourceRuntime.read` returned
      // a cursor and nothing stored it, so every `incremental` Source was a full crawl per pulse.
      const fixture = await aConnectedVault();

      await refreshAt(fixture, T0);
      expect(readsOf(fixture.connectionId)).toEqual([{ mode: "full", cursor: undefined }]);
      expect(await positionOf(fixture.connectionId)).toMatchObject({ cursor: "page-1" });

      await refreshAt(fixture, after(1_000));

      expect(readsOf(fixture.connectionId)[1]).toEqual({ mode: "incremental", cursor: "page-1" });
      expect((await positionOf(fixture.connectionId)).cursor).toBe("page-2");
    });
  });

  describe("the clock there no longer is", () => {
    it("⚠ never becomes full again on its own, however long a Connection is left alone", async () => {
      // **The deletion of `enumeration.fullEveryMs`, asserted as the absence it is**. This used to be *"is full again once fullEveryMs has passed"*, and it was
      // the only reader of the field. The ruling that removed the field is that a periodic full
      // re-download is insurance against our own bugs rather than a mechanism; what took over the
      // three jobs it was doing is a census, which re-lists on **every** read and therefore needs no
      // interval to be chosen. So `RefreshService` holds no clock: a hundred periods go by and the
      // reads stay incremental.
      //
      // ⚠ The honest cost of the interim, visible here: this Source declares no census yet, so a
      // deletion it did not see waits for something to *ask* for a full read.
      const fixture = await aConnectedVault();

      await refreshAt(fixture, T0);
      expect(readsOf(fixture.connectionId)[0]).toEqual({ mode: "full", cursor: undefined });
      const stamped = (await positionOf(fixture.connectionId)).last_full_read_at;
      expect(stamped).toEqual(T0);

      await refreshAt(fixture, after(GAP_MS));
      await refreshAt(fixture, after(100 * GAP_MS));

      expect(readsOf(fixture.connectionId).slice(1)).toEqual([
        { mode: "incremental", cursor: "page-1" },
        { mode: "incremental", cursor: "page-2" },
      ]);
      // And `last_full_read_at` is untouched, because no read since the first covered the Connection.
      expect((await positionOf(fixture.connectionId)).last_full_read_at).toEqual(stamped);
    });

    it("⚠ does not restart last_full_read_at when the read could not see everything — the field that refused the delete", async () => {
      // End to end.** `last_full_read_at` is stamped on
      // `full-connection` *coverage* and not on "the mode was full". so a read downgraded by
      // `session.markIncomplete`  neither deletes nor restarts the clock. Stamping
      // on mode would leave a Connection with one permanently unreadable folder never performing a
      // deletion-capable read again, quietly accumulating files the user deleted at the provider.
      const fixture = await aConnectedVault(["a", "b"]);

      await refreshAt(fixture, T0);
      expect(await pathsIn(fixture.scope)).toHaveLength(2);
      const stamped = (await positionOf(fixture.connectionId)).last_full_read_at;

      // `b` is absent from the next read *and* the read says it did not see everything. Absence is
      // therefore not evidence, and the row stays.
      //
      // ⚠ The full read is *asked for* rather than waited for: with `fullEveryMs` deleted, the
      // production write that says "cover the whole Connection next time" is a narrowed selection
      // setting `force_full_next_read`. It stays set through the incomplete read
      // below — the flag clears on `full-connection` coverage, which this read does not earn — so
      // the third read is full for the same reason, which is exactly the behaviour under test.
      await askForAFullRead(fixture, after(1_000));
      scripts.set(fixture.connectionId, { objects: ["a"], incomplete: "files.list answered incompleteSearch: true" });
      await refreshAt(fixture, after(GAP_MS));

      expect(readsOf(fixture.connectionId)[1]?.mode).toBe("full");
      expect(await pathsIn(fixture.scope)).toHaveLength(2);
      const position = await positionOf(fixture.connectionId);
      expect(position.last_full_read_at).toEqual(stamped);
      // The position still advances — the objects it did see are in the Manifest, and re-reading
      // them would spend quota writing rows that are already right.
      expect(position.cursor).toBe("page-2");

      // And the very next read, seeing everything, both deletes and restarts the clock.
      scripts.set(fixture.connectionId, { objects: ["a"] });
      await refreshAt(fixture, after(2 * GAP_MS));

      expect(await pathsIn(fixture.scope)).toHaveLength(1);
      expect((await positionOf(fixture.connectionId)).last_full_read_at).toEqual(after(2 * GAP_MS));
    });
  });

  describe("a repair, which is the other caller of a whole-Connection read", () => {
    it("refuses observed HTML at its saved Markdown path during whole-Connection Prepare without deleting or advancing progress", async () => {
      const fixture = await aConnectedVault(["a", "b"]);
      await refreshAt(fixture, T0);
      const files = new ManifestFilesRepository(schema.db);
      const before = await files.factsByIdentity(fixture.scope, fixture.connectionId, "test-source", [{ sourceObjectId: "a", kind: "note" }]);
      const path = before[0]!.path;
      const position = await positionOf(fixture.connectionId);
      await schema.query("delete from buffer_objects where vault_id = $1", [fixture.scope.vaultId]);
      scripts.set(fixture.connectionId, { objects: ["a", "b"], excluded: ["a"] });
      const now = new Date();
      await pulses.pulse(fixture.scope, { manifestVersion: null }, now);
      expect(await refresh.prepareUnit(fixture.scope, { connectionId: fixture.connectionId, sourceType: "test-source" }, now)).toEqual({ kind: "read" });
      expect((await api.app.get(PrepareService).prepare(fixture.scope, ALL_CONNECTIONS, {}, [path])).results).toEqual([
        { path, outcome: "unretrievable", unretrievableReason: "refused_by_source" },
      ]);
      expect((await files.factsByIdentity(fixture.scope, fixture.connectionId, "test-source", [{ sourceObjectId: "a", kind: "note" }]))[0]).toMatchObject({
        path, contentHash: before[0]!.contentHash, sourceVersion: before[0]!.sourceVersion,
      });
      expect(await positionOf(fixture.connectionId)).toEqual(position);
      await refresh.readConnection(fixture.scope, fixture.connectionId, now);
      expect((await api.app.get(PrepareService).prepare(fixture.scope, ALL_CONNECTIONS, {}, [path])).results).toEqual([{ path, outcome: "gone" }]);
    });

    it("repairs saved identities at saved paths without discovering or retiring files", async () => {
      const fixture = await aConnectedVault(["a", "b"]);
      await refreshAt(fixture, T0);
      const rows = () => schema.query<{ source_object_id: string; path: string; content_hash: string }>(
        "select source_object_id, path, content_hash from manifest_files where connection_id = $1 order by source_object_id",
        [fixture.connectionId],
      );
      const before = (await rows()).rows;
      const position = await positionOf(fixture.connectionId);
      scripts.set(fixture.connectionId, { objects: ["a", "c"], title: "Renamed", body: "repaired content" });
      await pulses.pulse(fixture.scope, { manifestVersion: null }, after(1_000));
      expect(await refresh.prepareUnit(fixture.scope, { connectionId: fixture.connectionId, sourceType: "test-source" }, after(1_000))).toEqual({ kind: "read" });
      const afterRepair = (await rows()).rows;
      expect(afterRepair.map(row => [row.source_object_id, row.path])).toEqual(before.map(row => [row.source_object_id, row.path]));
      expect(afterRepair[0]!.content_hash).not.toBe(before[0]!.content_hash);
      expect(afterRepair[1]).toEqual(before[1]);
      expect(await positionOf(fixture.connectionId)).toEqual(position);
    });

    it("⚠ forces a full read, because the object it must produce is the one that has not changed", async () => {
      // A `wholeConnection` Source has no addressed read to make, so re-enumerating is
      // the only way to produce a missed object's bytes — and an incremental read is precisely the
      // read that would not return it. Letting the clock decide here would make the Device report
      // the same miss forever, on a Source whose Buffer misses are exactly the objects that are
      // stable. `SourceReadRequest.forceFull` was built for a schedule and a repair both; the
      // schedule is deleted  and the repair is what is left.
      const fixture = await aConnectedVault();
      await refreshAt(fixture, T0);
      expect(readsOf(fixture.connectionId)).toHaveLength(1);

      await pulses.pulse(fixture.scope, { manifestVersion: null }, after(1_000));
      const outcome = await refresh.prepareUnit(
        fixture.scope,
        { connectionId: fixture.connectionId, sourceType: "test-source", sourceObjectId: "a", kind: "note" },
        after(1_000),
      );

      expect(outcome).toEqual({ kind: "read" });
      expect(readsOf(fixture.connectionId)[1]).toEqual({ mode: "full", cursor: undefined });
    });
  });

  describe("cursor_reset, written by the thing that discards a cursor", () => {
    it("⚠ records why the position was lost, and nulls the column it lost", async () => {
      // `connections.table.ts` describes this column as *"written by the runtime
      // at the moment it discards a cursor"*, and the runtime wrote it nowhere: its `cursorInvalid`
      // arm discarded in memory and left no trace, so the only writers were the **connect** path's
      // two widening cases — and a position lost mid-read produced no user-visible fact at all,
      // which is the failure that file warns about in one line: *"a fact nobody can observe is a
      // fact nobody will fix."*
      //
      // Held on this file's own Source rather than on a shipped one, because after wave 6 no shipped
      // Source can reach the arm: Drive has no change feed and no cursor, and Gmail never calls
      // `history.list`. **Calendar is the exemplar** — a `410 fullSyncRequired` against an expired
      // `syncToken` — and until it exists, `CursorRejected` below stands in for it exactly.
      const fixture = await aConnectedVault();
      await refreshAt(fixture, T0);
      expect(await positionOf(fixture.connectionId)).toMatchObject({ cursor: "page-1", cursor_reset: null });

      // The read is handed `page-1`, refuses it, and the runtime re-invokes in full mode — where the
      // provider then falls over. The failure is what makes the discard observable: a re-invocation
      // that *succeeds* stores a new cursor and clears this column in the same transaction, which is
      // the second half asserted below.
      scripts.set(fixture.connectionId, { objects: ["a"], rejectCursor: true, failFull: true });
      await pulses.pulse(fixture.scope, { manifestVersion: null }, after(1_000));
      // The job **completes**: a Source that could not be read is one Connection's outcome, not the
      // Vault's job failing, and `failedReads` is where it is counted.
      expect(await readVault(refresh, fixture.scope, after(1_000))).toEqual({
        kind: "refreshed",
        connections: 1,
        failedReads: 1,
        skippedByInterval: 0,
      });

      const position = await positionOf(fixture.connectionId);
      expect(position.cursor_reset?.reason).toContain("not one this Source can read");
      // An ISO-8601 instant inside a `jsonb` document, exactly as `CursorReset` declares — never a
      // `timestamptz`, because this pair is never a predicate and never joined on.
      expect(position.cursor_reset?.at).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
      // ⚠ And the column is **null**, not still holding the position the runtime threw away. A
      // `cursor_reset` beside a live cursor would be a display fact contradicting its own row, and
      // the next read would hand the same unusable position back for ever.
      expect(position.cursor).toBeNull();
      expect(readsOf(fixture.connectionId).slice(1)).toEqual([
        { mode: "incremental", cursor: "page-1" },
        { mode: "full", cursor: undefined },
      ]);
    });

    it("stops being true the moment there is a position again", async () => {
      // The clearing half was built  and had nothing to
      // clear. `GET /connections/:id` derives `sync_mode_reason: "cursor_lost"` from this column, so
      // a reset that outlived its own repair would tell a user their sync is degraded for ever.
      const fixture = await aConnectedVault();
      await refreshAt(fixture, T0);
      scripts.set(fixture.connectionId, { objects: ["a"], rejectCursor: true, failFull: true });
      await pulses.pulse(fixture.scope, { manifestVersion: null }, after(1_000));
      expect((await readVault(refresh, fixture.scope, after(1_000))) as { failedReads: number }).toMatchObject({
        failedReads: 1,
      });
      expect((await positionOf(fixture.connectionId)).cursor_reset).not.toBeNull();

      scripts.set(fixture.connectionId, { objects: ["a"] });
      await refreshAt(fixture, after(2_000));

      const position = await positionOf(fixture.connectionId);
      expect(position.cursor_reset).toBeNull();
      // The fourth invocation of the Extractor: one good read, the incremental pass that refused
      // the position, the full re-invocation that fell over, and this one.
      expect(position.cursor).toBe("page-4");
    });
  });

  describe("force_full_next_read", () => {
    it("makes the next read full despite a live cursor, and is cleared by the read that honours it", async () => {
      // *"The write deletes nothing"* — a narrowed selection sets the flag, the
      // next read enumerates the narrowed selection, and reconciliation removes what did not come
      // back. Removing a user's files never gains a second code path. Cleared on the same
      // `full-connection` coverage that stamps the clock, and for the same reason: what the write
      // needed was a **complete** read, and this was one.
      const fixture = await aConnectedVault(["a", "b"]);
      await refreshAt(fixture, T0);
      expect(await pathsIn(fixture.scope)).toHaveLength(2);

      // The production write, config bag and all. Narrowing does **not** invalidate the cursor —
      // it is still a valid position in the change log for the subtree that remains.
      await new ConnectionsRepository(schema.db).updateConfig(
        fixture.scope,
        fixture.connectionId,
        { folder: "fixture" },
        { forceFullNextRead: true, invalidateCursor: false, at: after(1_000) },
      );
      expect(await positionOf(fixture.connectionId)).toMatchObject({ cursor: "page-1", force_full_next_read: true });

      scripts.set(fixture.connectionId, { objects: ["a"] });
      await refreshAt(fixture, after(2_000));

      // Full despite a live cursor: the flag is the whole of `#mustReadInFull` now, and it wins over
      // the stored cursor, which the runtime drops on the way into full mode even though the row
      // still holds it.
      expect(readsOf(fixture.connectionId)[1]).toEqual({ mode: "full", cursor: undefined });
      expect(await pathsIn(fixture.scope)).toHaveLength(1);
      expect(await positionOf(fixture.connectionId)).toMatchObject({
        cursor: "page-2",
        force_full_next_read: false,
      });
    });
  });
});
