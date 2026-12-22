import { afterAll, beforeAll, expect, it } from "vitest";
import { ReceivedContentStore } from "../../src/modules/connections/received-content.store.js";
import { ConnectionsRepository } from "../../src/modules/connections/connections.repository.js";
import { Exporter } from "../../src/modules/export/exporter.js";
import { stableIdToken } from "../../src/modules/export/path-rules.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { SourceRuntime } from "../../src/modules/ingestion/source-runtime.js";
import type { ReceivedProof, OccurrenceProof } from "../../src/modules/ingestion/source-plugin.js";
import { ReconciliationService, type ReadPosition } from "../../src/modules/vault/reconciliation.service.js";
import { ManifestFilesRepository, objectIdentityKey } from "../../src/modules/vault/manifest-files.repository.js";
import { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import type { EnumeratedObject, FileExpectation, GuardedFileAlias, ParentCompletion } from "../../src/modules/vault/enumeration.js";
import { createTestAccount } from "../support/account-fixture.js";
import { aConnection, episodeOf } from "../support/connection-fixture.js";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import { refreshWith, runtimeFrom } from "../support/bounded-refresh.js";
import { anEntity } from "../support/source-plugin.js";
import { sql } from "drizzle-orm";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { anObject } from "../support/enumeration.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { bootApi, TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi } from "../support/sign-in.js";
import { aTestPlugin, A_PUSH_SOURCE } from "../support/source-plugin.js";

const sourceType = "shared-push-test";
const chatId = -123456789;
const family = "f".repeat(64);
const dayRef = { fileKey: chatId, topicId: null, day: "2026-10-16" };
const occurrence: OccurrenceProof = { chatId, messageId: 1, familyKey: family };
const object = (id: string, kind = "note", version: string | null = "file-v1"): EnumeratedObject => ({
  ...anObject({ sourceObjectId: id, sourceType, kind, path: `shared/${stableIdToken(id)}.${kind === "csv" ? "csv" : "md"}`, body: "shared bytes" }), version,
});
const expected = (file: EnumeratedObject): FileExpectation => ({ sourceType: file.sourceType, sourceObjectId: file.sourceObjectId,
  kind: file.kind, path: file.path, contentHash: file.contentHash ?? null, sourceVersion: file.version ?? null,
  unretrievableCode: file.unretrievable?.code ?? null });

describeIntegration("shared push debt, guarded aliases and occurrence retirement", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let reconciliation: ReconciliationService;
  let receiving: ReceivedContentStore;
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    receiving = api.app.get(ReceivedContentStore);
    reconciliation = api.app.get(ReconciliationService);
    api.app.get(SourceRegistry).register(aTestPlugin({ ...A_PUSH_SOURCE, sourceType, prepare: "byObject", extractor: {
      enumerate: async function* () {}, fetchObject: async () => { throw new Error("not a provider test"); },
      verifyFileSnapshot: (facts, proof, target) => {
        const count = (proof as { count?: number }).count;
        const prefixes = new Set(facts.map((file) => file.sourceObjectId.split(":").slice(0, 3).join(":")));
        return count === facts.length && prefixes.size === 1 && target.version === "file-v1" &&
          facts.every((file) => file.sourceVersion === "file-v1" && file.kind === target.kind);
      },
      verifyOccurrenceFile: (file, current) => file.sourceObjectId.startsWith(`occ:${current.messageId}:`) &&
        current.chatId === chatId && (current.familyKey === null || file.sourceObjectId.startsWith(`occ:${current.messageId}:${current.familyKey}:`)),
    } }));
  });
  afterAll(async () => { await api?.close(); await google?.close(); });

  let seq = 0;
  const fixture = async () => {
    seq += 1;
    api.resetRegistrationLimit();
    const account = await createTestAccount({ api, google, schema, identity: { sub: `push-shared-${seq}`, email: `push-shared-${seq}@example.test` } });
    const connectionId = await aConnection(schema, account.scope, { sourceType, state: "connecting" });
    await api.app.get(ConnectionLifecycleService).completeConnect(account.scope, connectionId, {
      providerAccountId: String(7000000000 + seq), accountName: `synthetic_${seq}_bot`, nameEntersPath: false, credentialOwnerId: null,
      credential: { kind: "apiKey", secret: JSON.stringify({ accessToken: "synthetic-not-sent" }) },
    });
    await schema.db.transaction((tx) => receiving.startReceiving(account.scope, { connectionId, account: String(7000000000 + seq), accountName: `synthetic_${seq}_bot` }, tx));
    const write = async (editedAt?: Date, currentFamily: string | null = family) => schema.db.transaction(async (tx) => {
      const writer = await receiving.receive(account.scope, connectionId, tx);
      if (!writer) throw new Error("missing received writer");
      const group = await writer.groupFor({ chatId, chatType: "group", isForum: false,
        groupDocument: '{"v":1,"title":"Synthetic group","title_date":1}', initial: { admission: "collecting", reason: "gate_off" }, linkWaitUntil: null }, () => "share");
      const input = { groupId: group.id, chatId, messageId: 1, topicId: null, inForum: false, sentAt: new Date("2026-10-16T08:00:00Z"), day: dayRef.day,
        kind: "content" as const, document: JSON.stringify({ v: 1, text: editedAt ? editedAt.toISOString() : "original" }), familyKey: currentFamily, held: false };
      return editedAt ? writer.storeEdit({ ...input, editedAt }) : writer.storeMessage(input);
    });
    await write();
    const proof = async (): Promise<ReceivedProof> => {
      const day = await receiving.open(account.scope, connectionId, new AbortController().signal).day(dayRef);
      if (!day) throw new Error("missing received day");
      return { day: dayRef, snapshotRevision: day.snapshotRevision };
    };
    const guards: NonNullable<ReadPosition["guards"]> = (tx) => api.app.get(SourceRuntime).landingGuards(account.scope, connectionId, sourceType, tx);
    const land = async (objects: readonly EnumeratedObject[], completions: readonly ParentCompletion[] = [], aliases: readonly GuardedFileAlias[] = [], cursor = "received-next", guarded = true) =>
      reconciliation.reconcile(account.scope, { connectionId, result: { outcome: "completed", coverage: "incremental", objects,
        parentCompletions: completions, aliases, durableReceivedProgress: guarded } }, await episodeOf(schema, connectionId),
      { cursor, at: new Date(), ...(guarded ? { guards } : {}) });
    const repository = () => new ManifestFilesRepository(schema.db);
    const facts = (addresses: readonly { sourceObjectId: string; kind: string }[]) => repository().flatFactsByIdentity(account.scope, connectionId, sourceType, addresses);
    const cursor = async () => (await new ConnectionsRepository(schema.db).findById(account.scope, connectionId))?.cursor;
    return { scope: account.scope, connectionId, write, proof, guards, land, repository, facts, cursor };
  };
  const pending = (parent: EnumeratedObject, received: ReceivedProof): ParentCompletion => ({ parent, children: [], settlement: null, received, expectedPendingParent: expected(parent) });
  const aliasFor = (donors: readonly EnumeratedObject[], received: ReceivedProof, messageId = 1): GuardedFileAlias => {
    const id = `occ:${messageId}:${family}:a`;
    const target = { sourceObjectId: id, kind: "csv", segments: ["shared", `${stableIdToken(id)}.csv`], version: "file-v1" };
    return { sourceType, target, donor: donors[0]!, snapshot: { prefix: `occ:9:${family}:`, expected: donors.map(expected), proof: { count: donors.length } },
      received, occurrence: { ...occurrence, messageId }, path: new Exporter().placement(sourceType, id, target.segments) };
  };

  it("advances receiving over durable NULL debt, then finds it after a new repository session", async () => {
    const f = await fixture(), parent = object("parent", "note", null), proof = await f.proof();
    await f.land([parent], [pending(parent, proof)]);
    expect(await f.cursor()).toBe("received-next");
    const page = await new ManifestFilesRepository(schema.db).filePage(f.scope, f.connectionId, sourceType, { pendingOnly: true, kinds: ["note"], limit: 1 });
    expect(page.files).toMatchObject([{ sourceObjectId: "parent", sourceVersion: null }]);
    expect(page.next).toBeUndefined();
  });

  it.each(["missing-guard", "stale-snapshot", "missing-current-render"])("withholds received cursor for %s", async (failure) => {
    const f = await fixture(), parent = object("parent", "note", null), proof = await f.proof();
    const completion = pending(parent, proof);
    if (failure === "stale-snapshot") await f.write(new Date("2026-10-16T09:00:00Z"));
    await f.land(failure === "missing-current-render" ? [] : [parent], [completion], [], "unsafe", failure !== "missing-guard");
    expect(await f.cursor()).toBeNull();
  });

  it("bounds and scopes 601 pending rows, family pages, exact facts and orphan reconsideration", async () => {
    const f = await fixture(), other = await fixture();
    const parents = Array.from({ length: 601 }, (_, i) => object(`pending:${String(i).padStart(4, "0")}`, "note", null));
    await f.land(parents, [], [], "none", false);
    await other.land([object("pending:foreign", "note", null)], [], [], "none", false);
    const seen: string[] = [];
    let after: string | undefined;
    do {
      const page = await f.repository().filePage(f.scope, f.connectionId, sourceType, { pendingOnly: true, kinds: ["note"], limit: 128, after });
      expect(page.files.length).toBeLessThanOrEqual(128);
      seen.push(...page.files.map((file) => file.sourceObjectId)); after = page.next;
    } while (after !== undefined);
    expect(new Set(seen).size).toBe(601);
    expect(seen).not.toContain("pending:foreign");
    await schema.query("ANALYZE manifest_files");
    const debt = await schema.query<{ "QUERY PLAN": unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) SELECT source_object_id, kind
      FROM manifest_files WHERE vault_id = $1 AND connection_id = $2 AND source_type = $3 AND source_version IS NULL
      AND kind = 'note' AND source_object_id > 'pending:0500' ORDER BY source_object_id, kind LIMIT 8`,
      [f.scope.vaultId, f.connectionId, sourceType]);
    const debtPlan = JSON.stringify(debt.rows[0]!["QUERY PLAN"]);
    expect(debtPlan).toContain('"Node Type":"Index');
    expect(debtPlan).toMatch(/Index Cond.*kind.*note.*source_object_id.*pending:0500/);
    const prefix = await schema.query<{ "QUERY PLAN": unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) SELECT source_object_id, kind
      FROM manifest_files WHERE vault_id = $1 AND connection_id = $2 AND source_type = $3 AND source_object_id LIKE 'pending:000%'
      ORDER BY source_object_id, kind LIMIT 8`, [f.scope.vaultId, f.connectionId, sourceType]);
    const prefixPlan = JSON.stringify(prefix.rows[0]!["QUERY PLAN"]);
    expect(prefixPlan).toMatch(/Index Cond.*source_object_id.*pending:000/);
    const first = await f.repository().filePage(f.scope, f.connectionId, sourceType, { prefix: "pending:00", orphansOnly: true, limit: 3 });
    expect(first.files).toHaveLength(3);
    expect(first.next).toBeDefined();
    expect(await f.repository().flatFactsByIdentity(other.scope, f.connectionId, sourceType, [parents[0]!])).toEqual([]);
    await expect(f.repository().filePage(f.scope, f.connectionId, sourceType, { limit: 1025 })).rejects.toThrow("limit");
  });

  it("lands a complete occurrence alias with trusted hash/size even without Buffer bytes", async () => {
    const f = await fixture(), parent = object("parent", "note", null), proof = await f.proof();
    const donors = [object(`occ:9:${family}:a`, "csv"), object(`occ:9:${family}:b`, "csv")];
    await f.land(donors, [], [], "none", false);
    const alias = aliasFor(donors, proof);
    const child = { ...expected(donors[0]!), sourceObjectId: alias.target.sourceObjectId, path: alias.path };
    await f.land([parent], [{ parent, children: [child], received: proof, expectedPendingParent: expected(parent), settlement: { version: "parent-v1", expectedParent: expected(parent) } }], [alias]);
    expect(await f.facts([alias.target])).toMatchObject([{ path: alias.path, contentHash: donors[0]!.contentHash, sizeBytes: donors[0]!.sizeBytes, sourceVersion: "file-v1" }]);
    expect((await f.repository().factsByIdentity(f.scope, f.connectionId, sourceType, [parent]))[0]?.children).toHaveLength(1);
    expect(await f.cursor()).toBe("received-next");
  });

  it.each(["retired-donor", "changed-donor", "partial-book", "mixed-occurrences", "wrong-kind", "stale-revision", "edited-target", "path-stolen", "foreign-Source", "foreign-Connection", "foreign-Vault"])("keeps an alias pending for %s", async (race) => {
    const f = await fixture(), parent = object("parent", "note", null), proof = await f.proof();
    const donors = [object(`occ:9:${family}:a`, "csv"), object(`occ:9:${family}:b`, "csv")];
    if (race === "foreign-Vault") await (await fixture()).land(donors, [], [], "none", false);
    else if (race === "foreign-Connection") {
      const otherId = await aConnection(schema, f.scope, { sourceType });
      await reconciliation.reconcile(f.scope, { connectionId: otherId, result: { outcome: "completed", coverage: "incremental", objects: donors } }, await episodeOf(schema, otherId));
    } else await f.land(donors, [], [], "none", false);
    await f.land([], [], [], "none", false);
    let alias = aliasFor(donors, proof);
    if (race === "retired-donor") await f.repository().deleteByIdentity(f.scope, f.connectionId, donors[0]!);
    if (race === "changed-donor") await f.land([{ ...donors[0]!, version: "changed" }], [], [], "none", false);
    if (race === "partial-book") alias = { ...alias, snapshot: { ...alias.snapshot, expected: [expected(donors[0]!)] } };
    if (race === "mixed-occurrences") alias = { ...alias, snapshot: { ...alias.snapshot, prefix: "occ:", expected: [...alias.snapshot.expected, expected(object(`occ:8:${family}:c`, "csv"))], proof: { count: 3 } } };
    if (race === "wrong-kind") alias = { ...alias, target: { ...alias.target, kind: "note" } };
    if (race === "stale-revision") alias = { ...alias, target: { ...alias.target, version: "old-renderer" } };
    if (race === "edited-target") await f.write(new Date("2026-10-16T09:00:00Z"), null);
    if (race === "path-stolen") await f.land([{ ...object("path-holder", "csv"), path: alias.path }], [], [], "none", false);
    if (race === "foreign-Source") alias = { ...alias, sourceType: "another-source" };
    const child = { ...expected(donors[0]!), sourceObjectId: alias.target.sourceObjectId, kind: alias.target.kind, path: alias.path, sourceVersion: alias.target.version };
    await f.land([parent], [{ parent, children: [child], received: proof, expectedPendingParent: expected(parent), settlement: { version: "parent-v1", expectedParent: expected(parent) } }], [alias]);
    expect(await f.facts([alias.target])).toEqual([]);
    expect((await f.facts([parent]))[0]?.sourceVersion).toBeNull();
    expect(await f.cursor()).toBe("none");
  });

  it("validates each alias target independently while sharing one full donor snapshot", async () => {
    const f = await fixture(), parent = object("parent", "note", null), proof = await f.proof();
    const donors = [object(`occ:9:${family}:a`, "csv"), object(`occ:9:${family}:b`, "csv")];
    await f.land(donors, [], [], "none", false);
    const ready = aliasFor(donors, proof);
    const first = { ...ready, target: { ...ready.target, version: "stale-renderer" } };
    const id = `occ:1:${family}:b`;
    const second: GuardedFileAlias = { ...first, donor: donors[1]!, target: { ...first.target, sourceObjectId: id, version: "file-v1", segments: ["shared", `${stableIdToken(id)}.csv`] },
      path: new Exporter().placement(sourceType, id, ["shared", `${stableIdToken(id)}.csv`]) };
    await f.land([parent], [pending(parent, proof)], [first, second]);
    expect(await f.facts([first.target])).toEqual([]);
    expect(await f.facts([second.target])).toMatchObject([{ sourceObjectId: id, sourceVersion: "file-v1" }]);
    expect((await f.facts([parent]))[0]?.sourceVersion).toBeNull();
    expect(await f.cursor()).toBe("none");
  });

  it("retires one replaced occurrence, preserves a sibling hash and reconsiders a deferred orphan", async () => {
    const f = await fixture(), parent = object("parent", "note", null), proof = await f.proof();
    const old = object(`occ:1:${family}:a`, "csv"), sibling = object(`occ:2:${family}:a`, "csv");
    await reconciliation.reconcilePortion(f.scope, f.connectionId, [parent, old, sibling], await episodeOf(schema, f.connectionId), [{ parent, child: old }]);
    const buffer = api.app.get(DeliveryBufferService);
    await buffer.store(f.scope, old.contentHash!, new TextEncoder().encode("shared bytes"));
    // First complete replacement drops ownership; the bounded orphan page keeps its identity findable.
    await f.land([], [{ parent, children: [], received: proof, expectedPendingParent: expected(parent), settlement: { version: "parent-v1", expectedParent: expected(parent) } }]);
    const orphans = await f.repository().filePage(f.scope, f.connectionId, sourceType, { prefix: "occ:1:", orphansOnly: true, limit: 1 });
    expect(orphans.files).toHaveLength(1);
    await f.write(new Date("2026-10-16T09:00:00Z"), null);
    const fresh = await f.proof();
    await f.land([parent], [{ parent, children: [], received: fresh, expectedPendingParent: expected(parent),
      retirements: [{ expected: expected(old), occurrence: { ...occurrence, familyKey: null } }], settlement: { version: "parent-v2", expectedParent: expected(parent) } }]);
    expect(await f.facts([old])).toEqual([]);
    expect(await f.facts([sibling])).toHaveLength(1);
    expect(await buffer.available(f.scope, old.contentHash!)).toBe(true);
  });

  it("does not let stale receiving proof retire an old child or replace its membership", async () => {
    const f = await fixture(), parent = object("parent", "note", null), proof = await f.proof(), old = object(`occ:1:${family}:a`, "csv");
    await reconciliation.reconcilePortion(f.scope, f.connectionId, [parent, old], await episodeOf(schema, f.connectionId), [{ parent, child: old }]);
    await f.write(new Date("2026-10-16T09:00:00Z"), null);
    await f.land([], [{ parent, children: [], received: proof, expectedPendingParent: expected(parent),
      retirements: [{ expected: expected(old), occurrence: { ...occurrence, familyKey: null } }], settlement: { version: "parent-v2", expectedParent: expected(parent) } }]);
    expect(await f.facts([old])).toHaveLength(1);
    expect((await f.repository().factsByIdentity(f.scope, f.connectionId, sourceType, [parent]))[0]?.children).toHaveLength(1);
    expect(await f.cursor()).toBeNull();
  });

  it("rejects aliases in addressed Prepare and fences an obsolete attachment episode", async () => {
    const f = await fixture(), proof = await f.proof(), donor = object(`occ:9:${family}:a`, "csv"), alias = aliasFor([donor], proof);
    await expect(reconciliation.reconcile(f.scope, { connectionId: f.connectionId, result: { outcome: "completed", coverage: "addressed-object", objects: [], aliases: [alias] } }, await episodeOf(schema, f.connectionId))).rejects.toThrow("ordinary incremental");
    const applied = await reconciliation.reconcile(f.scope, { connectionId: f.connectionId, result: { outcome: "completed", coverage: "incremental", objects: [], aliases: [alias] } }, new Date(0));
    expect(applied.refusal).toBe("connection-is-no-longer-live");
    expect(await f.facts([alias.target])).toEqual([]);
  });

  it.each(["valid", "debt-only", "stale-snapshot", "missing-parent", "path-conflict", "interrupted-valid", "interrupted-stale-snapshot"])("transactionally validates a bounded Runtime prefix checkpoint: %s", async (race) => {
    const f = await fixture(), plugin = api.app.get(SourceRegistry).require(sourceType);
    if (!("enumerate" in plugin.extractor)) throw new Error("expected push fixture");
    const extractor = plugin.extractor;
    const parent = { sourceObjectId: "checkpoint-parent", kind: "note" }, tail = { sourceObjectId: "unfinished-tail", kind: "note" };
    Object.assign(extractor, { enumerateParents: async function* (session: import("../../src/modules/ingestion/source-session.js").SourceSession) {
      const changes = race === "debt-only" ? undefined : await session.received().changes(undefined, { limit: 1 });
      const day = await session.received().day(changes?.days[0] ?? dayRef);
      if (!day) throw new Error("missing fixture day");
      const received = { day: dayRef, snapshotRevision: day.snapshotRevision };
      yield { parent, received, checkpoint: { cursor: "pinned-page-after-first", through: changes?.days[0] ?? null }, results: (async function* () {
        yield { kind: "entity" as const, entity: { ...anEntity(parent.sourceObjectId, "a"), sourceType }, version: null };
        if (race.startsWith("interrupted-")) yield { kind: "entity" as const, entity: { ...anEntity(tail.sourceObjectId, "b".repeat(20)), sourceType }, version: "child-v1" };
        yield { kind: "complete" as const, parent, settlement: null };
      })() };
      if (race === "debt-only") await session.received().changes(undefined, { limit: 1 });
      yield { parent: tail, received, results: (async function* () {
        yield { kind: "entity" as const, entity: { ...anEntity(tail.sourceObjectId, "b".repeat(20)), sourceType }, version: null };
        yield { kind: "complete" as const, parent: tail, settlement: null };
      })() };
      session.recordCursor("unsafe-drained-page");
    } });
    try {
      const runtime = runtimeFrom(api.app, { bounds: { bodyFetchBudgetBytes: 5 } });
      const outcome = await runtime.read(f.scope, { connectionId: f.connectionId, store: async () => {} });
      expect(outcome.cursor).toBe("pinned-page-after-first");
      expect(outcome.bodyFetchTruncated).toBe(true);
      if (outcome.enumeration.result.outcome !== "completed") throw new Error("expected bounded read");
      const result = outcome.enumeration.result;
      if (race.endsWith("stale-snapshot")) await f.write(new Date("2026-10-16T09:00:00Z"));
      const rendered = result.objects.find((file) => file.sourceObjectId === parent.sourceObjectId)!;
      if (race === "path-conflict") await f.land([{ ...object("path-thief"), path: rendered.path }], [], [], "baseline", false);
      const land = reconciliation.reconcile(f.scope, { ...outcome.enumeration, result: { ...result,
        objects: race === "missing-parent" ? result.objects.filter((file) => file.sourceObjectId !== parent.sourceObjectId) : result.objects } },
      await episodeOf(schema, f.connectionId), { cursor: outcome.cursor, at: new Date(), guards: f.guards });
      if (race === "path-conflict") await expect(land).rejects.toThrow();
      else await land;
      const safe = race === "valid" || race === "debt-only" || race === "interrupted-valid";
      expect(await f.cursor()).toBe(safe ? "pinned-page-after-first" : race === "path-conflict" ? "baseline" : null);
      if (safe) expect((await f.facts([parent]))[0]?.sourceVersion).toBeNull();
    } finally { delete (extractor as { enumerateParents?: unknown }).enumerateParents; }
  });

  it("a new Runtime session reaches a large parent's tail using only durable child facts", async () => {
    const f = await fixture();
    const plugin = api.app.get(SourceRegistry).require(sourceType);
    if (!('enumerate' in plugin.extractor)) throw new Error("expected walking fixture");
    const extractor = plugin.extractor;
    const children = Array.from({ length: 7 }, (_, index) => ({ sourceObjectId: `large-child-${index}`, kind: "note" }));
    Object.assign(extractor, { enumerateParents: async function* (session: import("../../src/modules/ingestion/source-session.js").SourceSession,
      context: import("../../src/modules/ingestion/source-plugin.js").ExtractorContext<unknown>) {
      const changes = await session.received().changes(undefined, { limit: 1 });
      const day = await session.received().day(changes.days[0]!);
      if (!day) throw new Error("missing fixture day");
      const parent = { sourceObjectId: "large-parent", kind: "note" };
      yield { parent, received: { day: dayRef, snapshotRevision: day.snapshotRevision }, results: (async function* () {
        const facts = await context.storedFileFacts!(children);
        yield { kind: "entity" as const, entity: { ...anEntity(parent.sourceObjectId, facts.length === children.length ? "ready day text" : "day text"), sourceType }, version: null };
        for (const child of children) {
          if (!facts.some((fact) => fact.sourceObjectId === child.sourceObjectId && fact.sourceVersion === "child-v1")) {
            yield { kind: "entity" as const, entity: { ...anEntity(child.sourceObjectId, "x".repeat(180)), sourceType }, version: "child-v1" };
          }
          yield { kind: "membership" as const, parent, child };
        }
        yield { kind: "entity" as const, entity: { ...anEntity(parent.sourceObjectId, "ready day text"), sourceType }, version: null };
        yield { kind: "complete" as const, parent, settlement: { version: "parent-v1" } };
      })() };
      session.recordCursor("received-complete");
    } });
    try {
      for (let pass = 0; pass < 5 && await f.cursor() !== "received-complete"; pass++) {
        const now = new Date(Date.now() + pass * 1000);
        await api.app.get(PulseService).pulse(f.scope, { manifestVersion: null }, now);
        // A fresh Runtime/Refresh instance on every pass forbids an in-memory progress shortcut.
        const refresh = refreshWith(api.app, { bounds: { bodyFetchBudgetBytes: 330 } });
        expect(await refresh.readConnection(f.scope, f.connectionId, now)).toMatchObject({ kind: "read" });
      }
      expect(await f.cursor()).toBe("received-complete");
      const parent = (await f.repository().factsByIdentity(f.scope, f.connectionId, sourceType, [{ sourceObjectId: "large-parent", kind: "note" }]))[0]!;
      expect(parent.sourceVersion).toBe("parent-v1");
      expect(parent.children).toHaveLength(7);
      expect((await f.facts(children)).every((fact) => fact.contentHash !== null && fact.sourceVersion === "child-v1")).toBe(true);
      const version = async () => (await schema.query("select manifest_version from vaults where id = $1", [f.scope.vaultId])).rows[0]?.manifest_version;
      const before = await version();
      await refreshWith(api.app, { bounds: { bodyFetchBudgetBytes: 330 } }).readConnection(f.scope, f.connectionId, new Date(Date.now() + 10_000));
      expect(await version()).toBe(before);
      expect((await f.facts([{ sourceObjectId: "large-parent", kind: "note" }]))[0]?.sourceVersion).toBe("parent-v1");
    } finally { delete (extractor as { enumerateParents?: unknown }).enumerateParents; }
  });

  it("holds the receiving Connection lock from snapshot validation through destructive retirement", async () => {
    const f = await fixture(), parent = object("parent", "note", null), old = object(`occ:1:${family}:a`, "csv");
    await reconciliation.reconcilePortion(f.scope, f.connectionId, [parent, old], await episodeOf(schema, f.connectionId), [{ parent, child: old }]);
    await f.write(new Date("2026-10-16T09:00:00Z"), null);
    const proof = await f.proof();
    let reached!: () => void, release!: () => void;
    const validated = new Promise<void>((resolve) => { reached = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    const completion: ParentCompletion = { parent, received: proof, expectedPendingParent: expected(parent), children: [],
      settlement: { version: "parent-v2", expectedParent: expected(parent) }, retirements: [{ expected: expected(old), occurrence: { ...occurrence, familyKey: null } }] };
    const landing = reconciliation.reconcile(f.scope, { connectionId: f.connectionId, result: { outcome: "completed", coverage: "incremental", objects: [],
      parentCompletions: [completion], durableReceivedProgress: true } }, await episodeOf(schema, f.connectionId), {
      cursor: "received-next", at: new Date(), guards: (tx) => {
        const guards = f.guards(tx);
        return { ...guards, received: async (snapshot) => { const valid = await guards.received(snapshot); reached(); await released; return valid; } };
      },
    });
    await validated;
    try {
      // PostgreSQL's named timeout proves the receiver cannot enter while the validator's lock is held.
      await expect(schema.db.transaction(async (tx) => {
        await tx.execute(sql`set local lock_timeout = '50ms'`);
        await receiving.receive(f.scope, f.connectionId, tx);
      })).rejects.toMatchObject({ cause: { code: "55P03" } });
    } finally { release(); }
    await landing;
    expect(await f.facts([old])).toEqual([]);
    expect(await f.write(new Date("2026-10-16T10:00:00Z"), family)).toBe(true);
    expect((await receiving.open(f.scope, f.connectionId, new AbortController().signal).changes(undefined)).days).toHaveLength(1);
  });
});
