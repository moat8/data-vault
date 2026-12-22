import { readAllBytes } from "../../src/platform/storage/object-storage.js";
import { randomBytes } from "node:crypto";
import { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import { DatabaseService } from "../../src/platform/db/database.module.js";
import { asc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ConnectionsRepository } from "../../src/modules/connections/connections.repository.js";
import { ManifestFilesRepository, objectIdentityKey } from "../../src/modules/vault/manifest-files.repository.js";
import { type ManifestFileRow, manifestFiles } from "../../src/modules/vault/manifest-files.table.js";
import { ManifestVersionRepository } from "../../src/modules/vault/manifest-version.repository.js";
import type { ConnectionEnumeration, EnumeratedObject, FileExpectation } from "../../src/modules/vault/enumeration.js";
import { type LandingGuard, type ReadPosition, ReconciliationService } from "../../src/modules/vault/reconciliation.service.js";
import { ALL_CONNECTIONS } from "../../src/platform/db/scope/connection-scope.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { createTestAccount } from "../support/account-fixture.js";
import { aConnection, episodeOf, reconcileLive } from "../support/connection-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import {
  aCensusEntry,
  aCompletedCensusEnumeration,
  aCompletedFullEnumeration,
  aCompletedPartialEnumeration,
  aFailedEnumeration,
  anObject,
  anUnretrievableObject,
  contentHashOf,
} from "../support/enumeration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **Reconciliation, against real Postgres**.
 *
 * Everything here goes through `ReconciliationService`, resolved out of the **real** booted module
 * graph — the same instance a route would get, and the same one L4's Fixture Source will call. No
 * test inserts a Manifest row directly; the only way one appears in this file is an enumeration
 * handed to `reconcile`, which is the point of the split.
 *
 * The Account, its Vault and its scope come from `createTestAccount`, which drives a real Google
 * sign-in and a real Setup-code redemption [never seed a user, in any environment].
 */
describeIntegration("reconciliation and the Manifest", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let reconciliation: ReconciliationService;

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    reconciliation = api.app.get(ReconciliationService);
  });

  afterEach(() => api.resetRegistrationLimit());

  afterAll(async () => {
    await api?.close();
    await google?.close();
  });

  /**
   * ⚠ **Every reconcile in this file is a read landing in the Connection's *current* attachment
   * episode**. `reconcile`'s third parameter is required, so saying "the ordinary case"
   * is a decision a test has to make out loud; `reconcileLive` reads the episode back off the row
   * the way `RefreshService.#land` carries it off the `ConnectionRow` its read started from. The
   * refusal that guard exists for is a **stale** episode, and it is driven where it belongs — from
   * inside a read, in `connection-lifecycle.test.ts`.
   */
  const reconcile = (scope: VaultScope, enumeration: ConnectionEnumeration, position?: ReadPosition) =>
    reconcileLive(reconciliation, schema, scope, enumeration, position);

  let seq = 0;
  const aVault = async (): Promise<VaultScope> => {
    seq += 1;
    const fixture = await createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `reconcile-${seq}-${newUuidV7()}`, email: `person-${seq}@example.com` },
    });
    return fixture.scope;
  };

  /** What a **Device** is served — the four public fields, and only the rows that have all four. */
  const pathsIn = async (scope: VaultScope): Promise<string[]> => {
    const page = await new ManifestFilesRepository(schema.db).page(scope, ALL_CONNECTIONS, { limit: 100 });
    return page.map((line) => line.path);
  };

  /**
   * What the **Manifest** holds, path-ordered — the server's view, which is wider than the page
   * above by exactly the rows with no content identity. Read through
   * the table rather than through a repository method because the two views differing *is* the
   * thing under test, and a helper that read the page would be unable to see it.
   */
  const rowsIn = async (scope: VaultScope): Promise<ManifestFileRow[]> => {
    const rows = await schema.db
      .select()
      .from(manifestFiles)
      .where(eq(manifestFiles.vaultId, scope.vaultId))
      .orderBy(asc(manifestFiles.path));
    return rows;
  };

  const versionOf = async (scope: VaultScope): Promise<bigint> => {
    const version = await new ManifestVersionRepository(schema.db).current(scope);
    if (version === undefined) throw new Error("the fixture's vault vanished");
    return version;
  };

  it("locally excludes only terminal .html rows and every owner without provider work", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const parent = anObject({ sourceObjectId: "owner", path: "fixture/owner.md" });
    const html = anObject({ sourceObjectId: "html", path: "fixture/page.HTML" });
    const keep = ["dir.html/keep.pdf", "page.html.md", "page.htm", "page.xhtml", "data.json"].map((path, i) =>
      anObject({ sourceObjectId: `keep-${i}`, path: `fixture/${path}` }));
    await reconcile(scope, { connectionId, result: { outcome: "completed", coverage: "incremental",
      objects: [parent, html, ...keep], memberships: [{ parent, child: html }] } });
    const connection = await new ConnectionsRepository(schema.db).findById(scope, connectionId);
    const before = await versionOf(scope);
    expect(await reconciliation.excludeSavedHtml(scope, connection!)).toBe(1);
    expect(await pathsIn(scope)).toEqual([parent.path, ...keep.map(file => file.path)].sort());
    expect(await versionOf(scope)).toBe(before + 1n);
    expect((await new ManifestFilesRepository(schema.db).factsByIdentity(scope, connectionId, "fixture", [parent]))[0]?.children).toEqual([]);
    expect(await reconciliation.excludeSavedHtml(scope, connection!)).toBe(0);
    expect(await versionOf(scope)).toBe(before + 1n);
  });

  it("clears pending versions explicitly and lazy facts include nullable rows", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const parent = anObject({ sourceObjectId: "parent", path: "fixture/parent.md", version: "v1" });
    await reconcile(scope, aCompletedPartialEnumeration(connectionId, "incremental", [parent]));
    await reconcile(scope, aCompletedPartialEnumeration(connectionId, "incremental", [{ ...parent, version: null }]));
    const files = new ManifestFilesRepository(schema.db);
    const address = { sourceObjectId: "parent", kind: "note" };
    expect(await files.factsByIdentity(scope, connectionId, "fixture", [address])).toEqual([
      { ...address, path: parent.path, contentHash: parent.contentHash, sourceVersion: null,
        unretrievableCode: null, children: [], parents: [] },
    ]);
    await reconcile(scope, aCompletedPartialEnumeration(connectionId, "incremental", [{ ...parent, version: undefined }]));
    expect((await files.factsByIdentity(scope, connectionId, "fixture", [address]))[0]?.sourceVersion).toBeNull();
    await reconcile(scope, aCompletedPartialEnumeration(connectionId, "incremental", [parent]));
    expect((await files.factsByIdentity(scope, connectionId, "fixture", [address]))[0]?.sourceVersion).toBe("v1");
  });

  it("adds partial memberships and retains a shared child until the last live owner retires", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const a = { ...anObject({ sourceObjectId: "a", path: "fixture/a.md" }), version: null };
    const b = { ...anObject({ sourceObjectId: "b", path: "fixture/b.md" }), version: null };
    const child = anObject({ sourceObjectId: "child", path: "fixture/child.md", version: "child-v1" });
    const episode = await episodeOf(schema, connectionId);
    await reconciliation.reconcilePortion(scope, connectionId, [a, b, child], episode, [
      { parent: a, child }, { parent: b, child },
    ]);
    const files = new ManifestFilesRepository(schema.db);
    const facts = await files.factsByIdentity(scope, connectionId, "fixture", [a, b, child]);
    expect(facts.find((row) => row.sourceObjectId === "child")?.parents.map((row) => row.sourceObjectId)).toEqual(["a", "b"]);
    await reconcile(scope, aCompletedCensusEnumeration(connectionId, [aCensusEntry({ sourceObjectId: "b" })]));
    expect(await pathsIn(scope)).toEqual(["fixture/b.md", "fixture/child.md"]);
    const retired = await reconcile(scope, aCompletedCensusEnumeration(connectionId, []));
    expect(retired.deleted).toBe(2);
    expect(await pathsIn(scope)).toEqual([]);
  });

  it("known discovery without settlement retains additions and old edges while permitting independent deletion", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const parent = { ...anObject({ sourceObjectId: "parent", path: "fixture/parent.md" }), version: null };
    const oldChild = anObject({ sourceObjectId: "old", path: "fixture/old.md", version: "old-v1" });
    const newChild = anObject({ sourceObjectId: "new", path: "fixture/new.md", version: "new-v1" });
    const gone = anObject({ sourceObjectId: "gone", path: "fixture/gone.md" });
    await reconciliation.reconcilePortion(scope, connectionId, [parent, oldChild, newChild, gone], await episodeOf(schema, connectionId), [
      { parent, child: oldChild },
    ]);
    const enumeration: ConnectionEnumeration = { connectionId, result: {
      outcome: "completed", coverage: "incremental", objects: [],
      census: [aCensusEntry({ sourceObjectId: "parent", version: "parent-v2" })],
      parentCompletions: [{ parent, children: [expected(newChild)], settlement: null }],
    } };
    const outcome = await reconcile(scope, enumeration, { cursor: "must-not-advance", at: new Date() });
    expect(outcome.deleted).toBe(1);
    expect(await pathsIn(scope)).toEqual(["fixture/new.md", "fixture/old.md", "fixture/parent.md"]);
    const facts = await new ManifestFilesRepository(schema.db).factsByIdentity(scope, connectionId, "fixture", [parent]);
    expect(facts[0]?.children.map((child) => child.sourceObjectId)).toEqual(["new", "old"]);
    expect(facts[0]?.sourceVersion).toBeNull();
    expect((await new ConnectionsRepository(schema.db).findById(scope, connectionId))?.cursor).toBeNull();
  });

  it("atomically settles a complete empty replacement and explicitly retires its old child", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const parent = { ...anObject({ sourceObjectId: "parent", path: "fixture/parent.md" }), version: null };
    const child = anObject({ sourceObjectId: "child", path: "fixture/child.md", version: "child-v1" });
    await reconciliation.reconcilePortion(scope, connectionId, [parent, child], await episodeOf(schema, connectionId), [{ parent, child }]);
    const outcome = await reconcile(scope, { connectionId, result: {
      outcome: "completed", coverage: "incremental", objects: [],
      census: [aCensusEntry({ sourceObjectId: "parent", version: "parent-v2" })],
      parentCompletions: [{ parent, children: [], settlement: { version: "parent-v2", expectedParent: expected(parent) } }],
    } }, { cursor: "complete", at: new Date() });
    expect(outcome.deleted).toBe(1);
    expect(outcome.versionBumped).toBe(true);
    expect(await new ManifestFilesRepository(schema.db).factsByIdentity(scope, connectionId, "fixture", [parent])).toEqual([
      { sourceObjectId: "parent", kind: "note", path: parent.path, contentHash: parent.contentHash,
        sourceVersion: "parent-v2", unretrievableCode: null, children: [], parents: [] },
    ]);
    expect((await new ConnectionsRepository(schema.db).findById(scope, connectionId))?.cursor).toBe("complete");
  });

  it.each([
    ["child", "path"], ["child", "contentHash"], ["child", "sourceVersion"], ["child", "unretrievableCode"],
    ["parent", "path"], ["parent", "contentHash"],
  ] as const)(
    "rejects stale %s %s and rolls back final deletes, edges, version and cursor", async (target, field) => {
      const scope = await aVault();
      const connectionId = await aConnection(schema, scope);
      const parent = { ...anObject({ sourceObjectId: "parent", path: "fixture/parent.md" }), version: null };
      const child = anObject({ sourceObjectId: "child", path: "fixture/child.md", version: "child-v1" });
      const gone = anObject({ sourceObjectId: "gone", path: "fixture/gone.md" });
      const episode = await episodeOf(schema, connectionId);
      await reconciliation.reconcilePortion(scope, connectionId, [parent, child, gone], episode, [{ parent, child }]);
      const before = await versionOf(scope);
      await expect(reconciliation.reconcile(scope, { connectionId, result: {
        outcome: "completed", coverage: "incremental", objects: [],
        census: [aCensusEntry({ sourceObjectId: "parent" })],
        parentCompletions: [{ parent, children: [{ ...expected(child), ...(target === "child" ? { [field]: "different" } : {}) }],
          settlement: { version: "parent-v2", expectedParent: { ...expected(parent), ...(target === "parent" ? { [field]: "different" } : {}) } } }],
      } }, episode, { cursor: "must-not-advance", at: new Date() })).rejects.toThrow("expected render and children");
      expect(await versionOf(scope)).toBe(before);
      expect(await pathsIn(scope)).toEqual(["fixture/child.md", "fixture/gone.md", "fixture/parent.md"]);
      const facts = await new ManifestFilesRepository(schema.db).factsByIdentity(scope, connectionId, "fixture", [parent]);
      expect(facts[0]?.children.map((row) => row.sourceObjectId)).toEqual(["child"]);
      expect(facts[0]?.sourceVersion).toBeNull();
      expect((await new ConnectionsRepository(schema.db).findById(scope, connectionId))?.cursor).toBeNull();
    },
  );

  it.each(["portion", "final"] as const)("keeps the final parent render already landed by a portion during %s reconciliation", async (landing) => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const initial = { ...anObject({ sourceObjectId: "parent", path: "fixture/parent.md", body: "Attachment pending" }), version: null };
    const final = { ...anObject({ sourceObjectId: "parent", path: "fixture/parent.md", body: "Attachment: report.csv" }), version: null };
    const child = anObject({ sourceObjectId: "child", path: "fixture/report.csv", version: "child-v1" });
    await reconciliation.reconcilePortion(scope, connectionId, [final, child], await episodeOf(schema, connectionId), [{ parent: final, child }]);

    const outcome = landing === "portion"
      ? await reconciliation.reconcilePortion(scope, connectionId, [initial, child, final], await episodeOf(schema, connectionId))
      : await reconcile(scope, { connectionId, result: {
        outcome: "completed", coverage: "incremental", objects: [initial, child, final],
        census: [aCensusEntry({ sourceObjectId: "parent", version: "parent-v2" })],
        parentCompletions: [{ parent: final, children: [expected(child)], settlement: { version: "parent-v2", expectedParent: expected(final) } }],
      } }, { cursor: "complete", at: new Date() });

    expect(outcome.upserted).toBe(3);
    expect(await new ManifestFilesRepository(schema.db).factsByIdentity(scope, connectionId, "fixture", [final])).toEqual([
      { sourceObjectId: "parent", kind: "note", path: "fixture/parent.md", contentHash: contentHashOf("Attachment: report.csv"),
        sourceVersion: landing === "portion" ? null : "parent-v2", unretrievableCode: null, children: [{ sourceObjectId: "child", kind: "note", path: "fixture/report.csv",
          contentHash: child.contentHash, sourceVersion: "child-v1", unretrievableCode: null }], parents: [] },
    ]);
    expect((await new ConnectionsRepository(schema.db).findById(scope, connectionId))?.cursor).toBe(landing === "portion" ? null : "complete");
  });

  it.each(["portion", "final"] as const)("preserves delivered bytes and an explicit version before a later refusal during %s reconciliation", async (landing) => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const delivered = anObject({ sourceObjectId: "file", path: "fixture/file.md", body: "Fresh delivered content", version: "file-v2" });
    const refused = anUnretrievableObject({ sourceObjectId: "file", path: "fixture/file.md" });
    const objects = [delivered, refused];
    if (landing === "portion") {
      await reconciliation.reconcilePortion(scope, connectionId, objects, await episodeOf(schema, connectionId));
    } else {
      await reconcile(scope, aCompletedPartialEnumeration(connectionId, "incremental", objects));
    }
    expect(await new ManifestFilesRepository(schema.db).factsByIdentity(scope, connectionId, "fixture", [delivered])).toEqual([
      { sourceObjectId: "file", kind: "note", path: "fixture/file.md", contentHash: contentHashOf("Fresh delivered content"),
        sourceVersion: "file-v2", unretrievableCode: "too_large", children: [], parents: [] },
    ]);
  });

  it("delete-first frees an obsolete child's path before its replacement lands", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const parent = { ...anObject({ sourceObjectId: "parent", path: "fixture/parent.md" }), version: null };
    const oldChild = anObject({ sourceObjectId: "old", path: "fixture/report.md", version: "old-v1" });
    const child = anObject({ sourceObjectId: "new", path: "fixture/report.md", version: "new-v1" });
    const episode = await episodeOf(schema, connectionId);
    await reconciliation.reconcilePortion(scope, connectionId, [parent, oldChild], episode, [{ parent, child: oldChild }]);
    await reconciliation.reconcilePortion(scope, connectionId, [child], episode, [{ parent, child }]);
    const outcome = await reconcile(scope, { connectionId, result: {
      outcome: "completed", coverage: "incremental", objects: [child],
      census: [aCensusEntry({ sourceObjectId: "parent" })],
      parentCompletions: [{ parent, children: [expected(child)], settlement: { version: "parent-v2", expectedParent: expected(parent) } }],
    } });
    expect(outcome.deleted).toBe(1);
    const facts = await new ManifestFilesRepository(schema.db).factsByIdentity(scope, connectionId, "fixture", [parent]);
    expect(facts[0]?.children.map((row) => row.sourceObjectId)).toEqual(["new"]);
    expect(facts[0]?.sourceVersion).toBe("parent-v2");
  });

  const publicationGuard = async (scope: VaultScope, connectionId: string, parents: readonly EnumeratedObject[]): Promise<LandingGuard> => {
    const files = new ManifestFilesRepository(schema.db);
    const identities = await files.identitiesByConnection(scope, connectionId, "fixture");
    const facts = await files.factsByIdentity(scope, connectionId, "fixture", identities);
    return {
      config: (await new ConnectionsRepository(schema.db).findById(scope, connectionId))!.config,
      rows: await files.comparableByIdentity(scope, connectionId, identities),
      ownership: new Map(facts.map((fact) => [objectIdentityKey({ ...fact, sourceType: "fixture" }), fact.children.map((child) => ({ ...child, sourceType: "fixture" }))])),
      owners: new Map(facts.map((fact) => [objectIdentityKey({ ...fact, sourceType: "fixture" }), fact.parents.map((parent) => ({ ...parent, sourceType: "fixture" }))])),
      identities, parentRenders: new Map(parents.map((parent) => [objectIdentityKey(parent), expected(parent)])), landedParents: new Set(),
    };
  };

  it("accepts this transaction's successive received-parent renders without mistaking them for concurrent writes", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const first = { ...anObject({ sourceObjectId: "day", path: "fixture/day.md", body: "waiting for child" }), version: null };
    const final = { ...anObject({ sourceObjectId: "day", path: "fixture/day.md", body: "child is ready" }), version: null };
    const guard = await publicationGuard(scope, connectionId, []);
    const outcome = await reconciliation.reconcilePortion(scope, connectionId, [first, final], await episodeOf(schema, connectionId), [], guard, [first]);
    expect(outcome.superseded).toBe(0);
    expect((await new ManifestFilesRepository(schema.db).factsByIdentity(scope, connectionId, "fixture", [first]))[0]?.contentHash).toBe(final.contentHash);
  });

  it("excludes a shared file with all owners and keeps a sibling's shared Buffer hash", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const a = anObject({ sourceObjectId: "a", path: "fixture/a.md" });
    const b = anObject({ sourceObjectId: "b", path: "fixture/b.md" });
    const html = anObject({ sourceObjectId: "html", path: "fixture/page.md", body: "shared bytes" });
    const sibling = anObject({ sourceObjectId: "sibling", path: "fixture/sibling.json", body: "shared bytes" });
    const otherConnection = await aConnection(schema, scope);
    const other = anObject({ sourceObjectId: "html", path: "other/page.md", body: "shared bytes" });
    const buffer = api.app.get(DeliveryBufferService);
    await buffer.store(scope, html.contentHash!, new TextEncoder().encode("shared bytes"));
    await reconcile(scope, { connectionId, result: { outcome: "completed", coverage: "incremental", objects: [a, b, html, sibling], memberships: [{ parent: a, child: html }, { parent: b, child: html }] } });
    await reconcile(scope, aCompletedPartialEnumeration(otherConnection, "incremental", [other]));
    const guard = await publicationGuard(scope, connectionId, []);
    const outcome = await reconciliation.reconcile(scope, { connectionId, result: { outcome: "completed", coverage: "incremental", objects: [], fileExclusions: [{ artifacts: [html] }] } }, await episodeOf(schema, connectionId), undefined, undefined, guard);
    expect(outcome.deleted).toBe(1);
    expect(await pathsIn(scope)).toEqual([a.path, b.path, sibling.path, other.path].sort());
    const files = new ManifestFilesRepository(schema.db);
    expect((await files.factsByIdentity(scope, connectionId, "fixture", [a, b])).every(fact => fact.children.length === 0)).toBe(true);
    const stored = await buffer.open(scope, sibling.contentHash!);
    expect(new TextDecoder().decode(await readAllBytes(stored!.body))).toBe("shared bytes");
    expect((await schema.query<{expires_at: Date}>("select expires_at from buffer_objects where vault_id = $1 and content_hash = $2", [scope.vaultId, html.contentHash])).rows[0]!.expires_at.getTime()).toBeGreaterThan(Date.now());
    await reconcile(scope, aCompletedFullEnumeration(otherConnection, []));
    await reconciliation.reconcile(scope, { connectionId, result: { outcome: "completed", coverage: "incremental", objects: [], fileExclusions: [{ artifacts: [sibling] }] } }, await episodeOf(schema, connectionId), undefined, undefined, await publicationGuard(scope, connectionId, []));
    expect((await schema.query<{expires_at: Date}>("select expires_at from buffer_objects where vault_id = $1 and content_hash = $2", [scope.vaultId, html.contentHash])).rows[0]!.expires_at.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it.each(["row", "path", "owner", "parent", "config", "episode"] as const)("rejects stale exclusion %s before deleting any rows or ownership", async race => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const parent = anObject({ sourceObjectId: "parent", path: "fixture/parent.md" });
    const child = anObject({ sourceObjectId: "html", path: "fixture/page.html" });
    const extra = anObject({ sourceObjectId: "extra", path: "fixture/extra.md" });
    await reconcile(scope, { connectionId, result: { outcome: "completed", coverage: "incremental", objects: [parent, child, extra], memberships: [{ parent, child }] } });
    const guard = await publicationGuard(scope, connectionId, []);
    const episode = await episodeOf(schema, connectionId);
    if (race === "row" || race === "path" || race === "parent") {
      const object = race === "parent" ? parent : child;
      await reconcile(scope, aCompletedPartialEnumeration(connectionId, "incremental", [anObject({ sourceObjectId: object.sourceObjectId, path: race === "path" ? "fixture/new.txt" : object.path, body: race === "path" ? "body of html" : "new bytes" })]));
    } else if (race === "owner") await reconcile(scope, { connectionId, result: { outcome: "completed", coverage: "incremental", objects: [], memberships: [{ parent: extra, child }] } });
    else if (race === "config") await schema.query("update connections set config = '{\"changed\":true}'::jsonb where id = $1", [connectionId]);
    else await schema.query("update connections set connected_at = connected_at + interval '1 second' where id = $1", [connectionId]);
    const before = await versionOf(scope);
    const landing = reconciliation.reconcile(scope, { connectionId, result: { outcome: "completed", coverage: "incremental", objects: [], fileExclusions: [{ artifacts: [child] }] } }, episode, undefined, undefined, guard);
    if (race === "episode") expect((await landing).refusal).toBe("connection-is-no-longer-live");
    else await expect(landing).rejects.toThrow(race === "config" ? "configuration changed" : race === "owner" ? "ownership changed" : "rows changed");
    expect(await versionOf(scope)).toBe(before);
    expect((await new ManifestFilesRepository(schema.db).factsByIdentity(scope, connectionId, "fixture", [child]))[0]?.parents.length).toBe(race === "owner" ? 2 : 1);
    expect((await pathsIn(scope)).length).toBe(3);
  });

  it("rolls back the local transition when its version transaction fails", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const parent = anObject({ sourceObjectId: "parent", path: "fixture/parent.md" });
    const child = anObject({ sourceObjectId: "html", path: "fixture/page.html" });
    await reconcile(scope, { connectionId, result: { outcome: "completed", coverage: "incremental", objects: [parent, child], memberships: [{ parent, child }] } });
    const connection = (await new ConnectionsRepository(schema.db).findById(scope, connectionId))!;
    const before = await versionOf(scope);
    await schema.query("create function fail_html_version() returns trigger language plpgsql as $$ begin raise exception 'injected HTML transition rollback'; end $$");
    await schema.query("create trigger reject_html_version before update on vaults for each row execute function fail_html_version()");
    try {
      await expect(reconciliation.excludeSavedHtml(scope, connection)).rejects.toThrow();
      expect(await versionOf(scope)).toBe(before);
      expect(await pathsIn(scope)).toEqual([child.path, parent.path].sort());
      expect((await new ManifestFilesRepository(schema.db).factsByIdentity(scope, connectionId, "fixture", [parent]))[0]?.children).toHaveLength(1);
    } finally {
      await schema.query("drop trigger reject_html_version on vaults");
      await schema.query("drop function fail_html_version()");
    }
    expect(await reconciliation.excludeSavedHtml(scope, connection)).toBe(1);
  });

  it("does not let an in-flight addressed Prepare resurrect locally excluded history", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const child = anObject({ sourceObjectId: "html", path: "fixture/page.html" });
    await reconcile(scope, aCompletedPartialEnumeration(connectionId, "incremental", [child]));
    const connection = (await new ConnectionsRepository(schema.db).findById(scope, connectionId))!;
    const found = await reconciliation.rowsAsFound(scope, connectionId, child);
    expect(await reconciliation.excludeSavedHtml(scope, connection)).toBe(1);
    const outcome = await reconciliation.reconcile(scope, aCompletedPartialEnumeration(connectionId, "addressed-object", [child]), connection.connectedAt, undefined, found, { config: connection.config, rows: new Map(found) });
    expect(outcome.superseded).toBe(1);
    expect(await pathsIn(scope)).toEqual([]);
  });

  it("bounds the local transition to eight batches and resumes the remainder normally", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const html = Array.from({ length: 1025 }, (_, index) => anObject({ sourceObjectId: `html-${String(index).padStart(4, "0")}`, path: `fixture/page-${index}.html` }));
    const keep = anObject({ sourceObjectId: "keep", path: "fixture/keep.json" });
    await reconcile(scope, aCompletedPartialEnumeration(connectionId, "incremental", [...html, keep]));
    const connection = (await new ConnectionsRepository(schema.db).findById(scope, connectionId))!;
    const before = await versionOf(scope);
    expect(await reconciliation.excludeSavedHtml(scope, connection)).toBe(1024);
    expect((await rowsIn(scope)).length).toBe(2);
    expect(await versionOf(scope)).toBe(before + 8n);
    expect(await reconciliation.excludeSavedHtml(scope, connection)).toBe(1);
    expect(await pathsIn(scope)).toEqual([keep.path]);
    expect(await versionOf(scope)).toBe(before + 9n);
  });

  it.each(["paused", "inactive"] as const)("local transition preserves a %s Connection", async state => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const child = anObject({ sourceObjectId: "html", path: "fixture/page.html" });
    await reconcile(scope, aCompletedPartialEnumeration(connectionId, "incremental", [child]));
    const connection = (await new ConnectionsRepository(schema.db).findById(scope, connectionId))!;
    if (state === "paused") await schema.query("update connections set tariff_paused = true where id = $1", [connectionId]);
    else await schema.query("update connections set state = 'needs_reconnect' where id = $1", [connectionId]);
    const before = await versionOf(scope);
    expect(await reconciliation.excludeSavedHtml(scope, connection)).toBe(0);
    expect(await pathsIn(scope)).toEqual([child.path]);
    expect(await versionOf(scope)).toBe(before);
  });

  it.each(["received", "occurrence", "codec"] as const)("rejects stale received exclusion %s proof", async invalid => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const child = anObject({ sourceObjectId: "html", path: "fixture/page.md" });
    await reconcile(scope, aCompletedPartialEnumeration(connectionId, "incremental", [child]));
    const guard = await publicationGuard(scope, connectionId, []);
    const before = await versionOf(scope);
    await expect(reconciliation.reconcile(scope, { connectionId, result: { outcome: "completed", coverage: "incremental", objects: [], fileExclusions: [{ artifacts: [child], received: { day: { fileKey: 1, topicId: null, day: "2026-11-01" }, snapshotRevision: "observed" }, occurrence: { chatId: 1, messageId: 2, familyKey: null } }] } }, await episodeOf(schema, connectionId), {
      cursor: undefined, guards: () => ({ received: async () => invalid !== "received", occurrence: async () => invalid !== "occurrence", verifyOccurrenceFile: () => invalid !== "codec", verifyFileSnapshot: () => false }),
    }, undefined, guard)).rejects.toThrow("received occurrence changed");
    expect(await pathsIn(scope)).toEqual([child.path]);
    expect(await versionOf(scope)).toBe(before);
  });

  it.each(["entity", "membership", "completion", "alias", "addressed", "unguarded"] as const)("refuses contradictory or unauthorized exclusion %s", async conflict => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const child = anObject({ sourceObjectId: "html", path: "fixture/page.md" });
    const parent = anObject({ sourceObjectId: "parent", path: "fixture/parent.md" });
    await reconcile(scope, aCompletedPartialEnumeration(connectionId, "incremental", [parent, child]));
    const guard = await publicationGuard(scope, connectionId, []);
    const before = await versionOf(scope);
    await expect(reconciliation.reconcile(scope, { connectionId, result: {
      outcome: "completed", coverage: conflict === "addressed" ? "addressed-object" : "incremental", objects: conflict === "entity" ? [child] : [], fileExclusions: [{ artifacts: [child] }],
      ...(conflict === "membership" ? { memberships: [{ parent, child }] } : {}),
      ...(conflict === "completion" ? { parentCompletions: [{ parent, children: [child], settlement: null }] } : {}),
      ...(conflict === "alias" ? { aliases: [{ sourceType: "fixture", path: "fixture/alias.md", target: { ...child, segments: ["fixture", "alias.md"], version: "v1" }, donor: parent, snapshot: { prefix: "html", expected: [], proof: null }, occurrence: { chatId: 1, messageId: 2, familyKey: null }, received: { day: { fileKey: 1, topicId: null, day: "2026-11-01" }, snapshotRevision: "v1" } }] } : {}),
    } }, await episodeOf(schema, connectionId), undefined, undefined, conflict === "unguarded" ? undefined : guard)).rejects.toThrow();
    expect(await versionOf(scope)).toBe(before);
    expect(await pathsIn(scope)).toEqual([child.path, parent.path].sort());
  });

  it.each(["parent", "child"] as const)("defers a path-conflicted %s and dependent publication until final deletion", async (conflict) => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const old = anObject({ sourceObjectId: "obsolete", path: "fixture/taken.md" });
    const parent = { ...anObject({ sourceObjectId: "parent", path: conflict === "parent" ? old.path : "fixture/parent.md" }), version: null };
    const child = anObject({ sourceObjectId: "child", path: conflict === "child" ? old.path : "fixture/child.md", version: "child-v1" });
    await reconcile(scope, aCompletedFullEnumeration(connectionId, [old]));
    const guard = await publicationGuard(scope, connectionId, [parent]);
    const episode = await episodeOf(schema, connectionId);
    const edge = { parent, child };
    await reconciliation.reconcilePortion(scope, connectionId, [parent, child], episode, [edge], guard);
    expect(await pathsIn(scope)).toEqual([old.path]);
    const final: ConnectionEnumeration = { connectionId, result: {
      outcome: "completed", coverage: "incremental", objects: [parent, child], memberships: [edge],
      census: [aCensusEntry({ sourceObjectId: "parent" })],
      parentCompletions: [{ parent, children: [expected(child)], settlement: { version: "parent-v2", expectedParent: expected(parent) } }],
    } };
    await reconciliation.reconcile(scope, final, episode, undefined, undefined, guard);
    expect(await pathsIn(scope)).toEqual([parent.path, child.path].sort());
    const facts = await new ManifestFilesRepository(schema.db).factsByIdentity(scope, connectionId, "fixture", [parent]);
    expect(facts[0]?.children.map((row) => row.sourceObjectId)).toEqual(["child"]);
    expect(facts[0]?.sourceVersion).toBe("parent-v2");
  });

  it("cannot use an older parent row when its required render was path-deferred", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const oldParent = anObject({ sourceObjectId: "parent", path: "fixture/old-parent.md" });
    const holder = anObject({ sourceObjectId: "holder", path: "fixture/taken.md" });
    await reconcile(scope, aCompletedFullEnumeration(connectionId, [oldParent, holder]));
    const parent = { ...oldParent, path: holder.path, version: null };
    const child = anObject({ sourceObjectId: "child", path: "fixture/child.md", version: "child-v1" });
    const guard = await publicationGuard(scope, connectionId, [parent]);
    const episode = await episodeOf(schema, connectionId);
    await reconciliation.reconcilePortion(scope, connectionId, [parent], episode, [], guard);
    await reconciliation.reconcilePortion(scope, connectionId, [child], episode, [{ parent, child }], guard);
    expect(await pathsIn(scope)).toEqual([oldParent.path, holder.path].sort());
    await expect(reconciliation.reconcile(scope, { connectionId, result: {
      outcome: "completed", coverage: "incremental", objects: [child], memberships: [{ parent, child }],
    } }, episode, undefined, undefined, guard)).rejects.toThrow("current-stream render");
    expect(await pathsIn(scope)).toEqual([oldParent.path, holder.path].sort());
    // The failed final transaction must not advance its own expectations.
    await reconciliation.reconcile(scope, { connectionId, result: {
      outcome: "completed", coverage: "full-connection", objects: [parent, child], memberships: [{ parent, child }],
    } }, episode, undefined, undefined, guard);
    expect(await pathsIn(scope)).toEqual([parent.path, child.path].sort());
  });

  it("refuses ownership-only races and writes away and back before any portion mutation", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const parent = { ...anObject({ sourceObjectId: "parent", path: "fixture/parent.md" }), version: null };
    const other = anObject({ sourceObjectId: "other", path: "fixture/other.md" });
    const child = anObject({ sourceObjectId: "child", path: "fixture/child.md", version: "child-v1" });
    await reconciliation.reconcilePortion(scope, connectionId, [parent, other, child], await episodeOf(schema, connectionId), [{ parent: other, child }]);
    const episode = await episodeOf(schema, connectionId);
    const guard = await publicationGuard(scope, connectionId, [parent]);
    await reconciliation.reconcilePortion(scope, connectionId, [parent], episode, [], guard);
    await reconciliation.reconcilePortion(scope, connectionId, [], episode, [{ parent, child }]);
    const fresh = anObject({ sourceObjectId: "fresh", path: "fixture/fresh.md" });
    await expect(reconciliation.reconcilePortion(scope, connectionId, [fresh], episode, [{ parent, child: fresh }], guard)).rejects.toThrow("ownership changed");
    expect(await pathsIn(scope)).not.toContain(fresh.path);
    const next = await publicationGuard(scope, connectionId, [parent]);
    await reconciliation.reconcilePortion(scope, connectionId, [parent], episode, [], next);
    await reconciliation.reconcilePortion(scope, connectionId, [anObject({ sourceObjectId: "child", path: child.path, body: "newer", version: "child-v1" })], episode);
    await reconciliation.reconcilePortion(scope, connectionId, [child], episode);
    await expect(reconciliation.reconcilePortion(scope, connectionId, [fresh], episode, [{ parent, child }], next)).rejects.toThrow("rows changed");
    expect(await pathsIn(scope)).not.toContain(fresh.path);
  });

  it("recognizes committed own additions across overlapping parent streams and retains every shared owner", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const a = { ...anObject({ sourceObjectId: "a", path: "fixture/a.md" }), version: null };
    const b = { ...anObject({ sourceObjectId: "b", path: "fixture/b.md" }), version: null };
    const child = anObject({ sourceObjectId: "shared", path: "fixture/shared.md", version: "child-v1" });
    const guard = await publicationGuard(scope, connectionId, [a, b]);
    const episode = await episodeOf(schema, connectionId);
    await Promise.all([a, b].map((parent) => reconciliation.reconcilePortion(scope, connectionId, [parent, child], episode, [{ parent, child }], guard)));
    // A later reused edge must recognize both of this attempt's earlier committed additions.
    await reconciliation.reconcilePortion(scope, connectionId, [], episode, [{ parent: a, child }, { parent: b, child }], guard);
    await reconciliation.reconcile(scope, { connectionId, result: {
      outcome: "completed", coverage: "full-connection", objects: [a, b, child], memberships: [{ parent: a, child }, { parent: b, child }],
      parentCompletions: [a, b].map((parent) => ({ parent, children: [expected(child)], settlement: { version: "parent-v1", expectedParent: expected(parent) } })),
    } }, episode, undefined, undefined, guard);
    const files = new ManifestFilesRepository(schema.db);
    expect((await files.factsByIdentity(scope, connectionId, "fixture", [child]))[0]?.parents.map((parent) => parent.sourceObjectId)).toEqual(["a", "b"]);
    await reconcile(scope, { connectionId, result: { outcome: "completed", coverage: "full-connection", objects: [], census: [aCensusEntry({ sourceObjectId: "b" })] } });
    expect(await pathsIn(scope)).toEqual([b.path, child.path]);
    await reconcile(scope, aCompletedFullEnumeration(connectionId, []));
    expect(await pathsIn(scope)).toEqual([]);
  });

  it("validates prior children before a ready replacement removes their ownership", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const parent = { ...anObject({ sourceObjectId: "parent", path: "fixture/parent.md" }), version: null };
    const child = anObject({ sourceObjectId: "old", path: "fixture/old.md", version: "old-v1" });
    const episode = await episodeOf(schema, connectionId);
    await reconciliation.reconcilePortion(scope, connectionId, [parent, child], episode, [{ parent, child }]);
    const guard = await publicationGuard(scope, connectionId, [parent]);
    await reconciliation.reconcilePortion(scope, connectionId, [parent], episode, [], guard);
    const newer = anObject({ sourceObjectId: "old", path: child.path, body: "newer shared child", version: "old-v2" });
    await reconciliation.reconcilePortion(scope, connectionId, [newer], episode);
    await expect(reconciliation.reconcile(scope, { connectionId, result: {
      outcome: "completed", coverage: "full-connection", objects: [parent],
      parentCompletions: [{ parent, children: [], settlement: { version: "parent-v2", expectedParent: expected(parent) } }],
    } }, episode, undefined, undefined, guard)).rejects.toThrow("rows changed");
    const facts = await new ManifestFilesRepository(schema.db).factsByIdentity(scope, connectionId, "fixture", [parent]);
    expect(facts[0]?.sourceVersion).toBeNull();
    expect(facts[0]?.children).toMatchObject([{ sourceObjectId: "old", contentHash: newer.contentHash, sourceVersion: "old-v2" }]);
  });

  it("rejects cross-Connection/Source edges, addressed ownership writes and an obsolete episode", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const otherConnection = await aConnection(schema, scope);
    const parent = { ...anObject({ sourceObjectId: "parent", path: "fixture/parent.md" }), version: null };
    const other = anObject({ sourceObjectId: "other", path: "fixture/other.md" });
    const episode = await episodeOf(schema, connectionId);
    await reconciliation.reconcilePortion(scope, connectionId, [parent], episode);
    await reconciliation.reconcilePortion(scope, otherConnection, [other], await episodeOf(schema, otherConnection));
    await expect(reconcile(scope, { connectionId, result: {
      outcome: "completed", coverage: "incremental", objects: [], memberships: [{ parent, child: other }],
    } })).rejects.toThrow("guarded scope");
    await expect(reconcile(scope, { connectionId, result: {
      outcome: "completed", coverage: "incremental", objects: [], memberships: [{ parent, child: { ...other, sourceType: "gmail" } }],
    } })).rejects.toThrow("same Source");
    await expect(reconcile(scope, { connectionId, result: {
      outcome: "completed", coverage: "addressed-object", objects: [], memberships: [{ parent, child: other }],
    } })).rejects.toThrow("Prepare cannot write ownership");
    const stale = await reconciliation.reconcilePortion(scope, connectionId, [other], new Date(0), [{ parent, child: other }]);
    expect(stale.refusal).toBe("connection-is-no-longer-live");
    expect((await new ManifestFilesRepository(schema.db).factsByIdentity(scope, connectionId, "fixture", [parent]))[0]?.children).toEqual([]);
  });

  it("returns every ownership descriptor across bounded relation pages", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const parent = { ...anObject({ sourceObjectId: "parent", path: "fixture/parent.md" }), version: null };
    const children = Array.from({ length: 150 }, (_, index) => anObject({ sourceObjectId: `child-${index}`, path: `fixture/child-${index}.md`, version: "child-v1" }));
    await reconciliation.reconcilePortion(scope, connectionId, [parent, ...children], await episodeOf(schema, connectionId),
      children.map((child) => ({ parent, child })));
    // The normalizer reset clears versions, preserving delivered bytes and ownership.
    await schema.query("update manifest_files set source_version = null where connection_id = $1", [connectionId]);
    const facts = await new ManifestFilesRepository(schema.db).factsByIdentity(scope, connectionId, "fixture", [parent, ...children]);
    expect(facts).toHaveLength(151);
    expect(facts.every((row) => row.sourceVersion === null && row.contentHash !== null)).toBe(true);
    expect(facts.find((row) => row.sourceObjectId === "parent")?.children.map((row) => row.sourceObjectId).sort())
      .toEqual(children.map((row) => row.sourceObjectId).sort());
    expect(facts.filter((row) => row.sourceObjectId !== "parent").every((row) => row.parents.length === 1 && row.parents[0]?.sourceObjectId === "parent")).toBe(true);
  });

  const expected = (object: EnumeratedObject): FileExpectation => ({
    sourceType: object.sourceType, sourceObjectId: object.sourceObjectId, kind: object.kind,
    path: object.path, contentHash: object.contentHash ?? null, sourceVersion: object.version ?? null,
    unretrievableCode: object.unretrievable?.code ?? null,
  });

  describe("a census — the second sufficient input to the deletion permit", () => {
    it("deletes what it did not name, on a read whose coverage is `incremental`", async () => {
      // ⚠⚠  The permit used to be *"this read rendered the whole
      // corpus"*. It is now *"this read knows what the whole corpus is"*, and a listing-only pass
      // answers that for a thousandth of the calls — which is what turns a deletion latency of a day
      // into one of a pulse. The coverage below is `incremental`, and it deletes.
      const scope = await aVault();
      const connectionId = await aConnection(schema, scope);
      await reconcile(
        scope,
        aCompletedFullEnumeration(connectionId, [
          anObject({ sourceObjectId: "stays", path: "fixture/stays.md" }),
          anObject({ sourceObjectId: "goes", path: "fixture/goes.md" }),
        ]),
      );

      const outcome = await reconcile(
        scope,
        aCompletedCensusEnumeration(connectionId, [aCensusEntry({ sourceObjectId: "stays" })]),
      );

      expect(outcome.deleted).toBe(1);
      expect(await pathsIn(scope)).toEqual(["fixture/stays.md"]);
      // ⚠ One boolean and one expression: `reconciled` and `refusal` are two readings of `#refusal`
      // and cannot disagree. Written the other way — `refusal === undefined || census !== undefined`
      // — this read would carry `reconciled: true` beside `read-was-not-a-full-enumeration`, and the
      // operator log would say skips cost this read its deletions on a read that deleted one.
      expect(outcome.reconciled).toBe(true);
      expect(outcome.refusal).toBeUndefined();
    });

    it("keeps the union: an object this read fetched survives a census that has not caught up", async () => {
      // The kept set is `census ∪ objects`, not the census alone.
      // Delete-then-upsert would hide the difference inside one transaction — the row would go and
      // come straight back — but that ordering exists for *renames*, and a second property leaning
      // on it is a second thing to break the day the order is revisited.
      const scope = await aVault();
      const connectionId = await aConnection(schema, scope);
      await reconcile(
        scope,
        aCompletedFullEnumeration(connectionId, [anObject({ sourceObjectId: "old", path: "fixture/old.md" })]),
      );

      const outcome = await reconcile(
        scope,
        aCompletedCensusEnumeration(
          connectionId,
          [aCensusEntry({ sourceObjectId: "old" })],
          [anObject({ sourceObjectId: "fetched", path: "fixture/fetched.md", version: "v9" })],
        ),
      );

      expect(outcome.deleted).toBe(0);
      expect((await pathsIn(scope)).sort()).toEqual(["fixture/fetched.md", "fixture/old.md"]);
    });

    it("stores the version it fetched at, which is what the next census compares against", async () => {
      // Without it a
      // census finds every new object and every absent one and never a changed one.
      const scope = await aVault();
      const connectionId = await aConnection(schema, scope);

      await reconcile(
        scope,
        aCompletedCensusEnumeration(
          connectionId,
          [aCensusEntry({ sourceObjectId: "a", version: "v9" })],
          [anObject({ sourceObjectId: "a", path: "fixture/a.md", version: "v9" })],
        ),
      );
      expect(await new ManifestFilesRepository(schema.db).versionsByIdentity(scope, connectionId, "fixture")).toEqual([
        { sourceType: "fixture", sourceObjectId: "a", kind: "note", version: "v9" },
      ]);

      // ⚠ And a read with **no** version to offer — every addressed repair, every walking Source —
      // leaves the stored one alone rather than nulling it. Erasing it would make the next census
      // call the object changed, so one reported Buffer miss would cost a re-fetch on every later
      // read of that Connection, for ever.
      await reconcile(
        scope,
        aCompletedPartialEnumeration(connectionId, "addressed-object", [
          anObject({ sourceObjectId: "a", path: "fixture/a.md", body: "repaired" }),
        ]),
      );
      expect(await new ManifestFilesRepository(schema.db).versionsByIdentity(scope, connectionId, "fixture")).toEqual([
        { sourceType: "fixture", sourceObjectId: "a", kind: "note", version: "v9" },
      ]);
    });

    it("deletes nothing when the census is absent, whatever the read did fetch", async () => {
      // *Presence is completeness.* A census that declined, threw or was aborted is **absent**, and
      // an absent census is an ordinary incremental read: it may update rows and may never delete
      // one.
      const scope = await aVault();
      const connectionId = await aConnection(schema, scope);
      await reconcile(
        scope,
        aCompletedFullEnumeration(connectionId, [
          anObject({ sourceObjectId: "stays", path: "fixture/stays.md" }),
          anObject({ sourceObjectId: "goes", path: "fixture/goes.md" }),
        ]),
      );

      const outcome = await reconcile(
        scope,
        aCompletedPartialEnumeration(connectionId, "incremental", [
          anObject({ sourceObjectId: "stays", path: "fixture/stays.md" }),
        ]),
      );

      expect(outcome.deleted).toBe(0);
      expect(outcome.refusal).toBe("read-was-not-a-full-enumeration");
      expect((await pathsIn(scope)).sort()).toEqual(["fixture/goes.md", "fixture/stays.md"]);
    });
  });

  it("raises a database error when a different object claims a taken path", async () => {
    // `(vault_id, path)` is what makes a collision loud. Two *different*
    // objects — different `source_object_id`, so no identity conflict — claiming one path: the
    // second insert finds no identity to update and violates the path unique index.
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);

    const collided = await reconcile(
      scope,
      aCompletedFullEnumeration(connectionId, [
        anObject({ sourceObjectId: "one", path: "fixture/notes/shared.md" }),
        anObject({ sourceObjectId: "two", path: "fixture/notes/shared.md" }),
      ]),
    )
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(collided).toBeInstanceOf(Error);
    expect(String((collided as { cause?: unknown }).cause)).toMatch(/duplicate key value violates unique constraint/);
    // The transaction rolled back, so the *first* object did not survive either — a collision is a
    // failed reconciliation, not a partly-applied one.
    expect(await pathsIn(scope)).toEqual([]);
    expect(await versionOf(scope)).toBe(0n);
  });

  it("moves a retitled object rather than duplicating it: one row, new path, old path gone", async () => {
    // The identity index is the conflict target, so the same
    // object under a new path updates the row it finds. Under the prototype's silent
    // random-object-id fallback this branch could never fire, and a changed title read as
    // delete-plus-create on the user's disk.
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const before = anObject({ sourceObjectId: "thread-9f2a1c", path: "fixture/2026/06/old-title.md" });
    await reconcile(scope, aCompletedFullEnumeration(connectionId, [before]));

    const after = anObject({ sourceObjectId: "thread-9f2a1c", path: "fixture/2026/06/new-title.md" });
    const outcome = await reconcile(scope, aCompletedFullEnumeration(connectionId, [after]));

    expect(await pathsIn(scope)).toEqual(["fixture/2026/06/new-title.md"]);
    expect(outcome.deleted).toBe(0);
    expect(await new ManifestFilesRepository(schema.db).countInConnection(scope, connectionId)).toBe(1);
    // The id is the proof it *moved*: a delete-plus-create would have minted a new one.
    const moved = await new ManifestFilesRepository(schema.db).findByPath(scope, ALL_CONNECTIONS, "fixture/2026/06/new-title.md");
    const original = await schema.query<{ id: string }>("select id from manifest_files");
    expect(original.rows).toHaveLength(1);
    expect(moved?.id).toBe(original.rows[0]?.id);
  });

  it("lets a moved object take a path freed by an object that did not come back", async () => {
    // The delete-before-upsert order inside the transaction is what makes this legal. With the
    // upserts first, a legitimate rename onto a dying row's path would raise 23505.
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    await reconcile(
      scope,
      aCompletedFullEnumeration(connectionId, [
        anObject({ sourceObjectId: "stays", path: "fixture/a.md" }),
        anObject({ sourceObjectId: "goes", path: "fixture/b.md" }),
      ]),
    );

    const outcome = await reconcile(
      scope,
      aCompletedFullEnumeration(connectionId, [anObject({ sourceObjectId: "stays", path: "fixture/b.md" })]),
    );

    expect(outcome.deleted).toBe(1);
    expect(await pathsIn(scope)).toEqual(["fixture/b.md"]);
  });

  it("deletes what did not come back and bumps the version", async () => {
    // The Manifest is reconciled, not accretive. The prototype upserted A, B and D
    // and never looked at C — which then became a permanent demand for a full re-crawl from every
    // connected Device, and a file on the user's disk forever.
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    await reconcile(
      scope,
      aCompletedFullEnumeration(connectionId, [
        anObject({ sourceObjectId: "a", path: "fixture/a.md" }),
        anObject({ sourceObjectId: "b", path: "fixture/b.md" }),
        anObject({ sourceObjectId: "c", path: "fixture/c.md" }),
      ]),
    );
    const first = await versionOf(scope);

    const outcome = await reconcile(
      scope,
      aCompletedFullEnumeration(connectionId, [
        anObject({ sourceObjectId: "a", path: "fixture/a.md" }),
        anObject({ sourceObjectId: "b", path: "fixture/b.md" }),
        anObject({ sourceObjectId: "d", path: "fixture/d.md" }),
      ]),
    );

    expect(outcome.reconciled).toBe(true);
    expect(outcome.deleted).toBe(1);
    expect(await pathsIn(scope)).toEqual(["fixture/a.md", "fixture/b.md", "fixture/d.md"]);
    expect(outcome.manifestVersion).toBe(first + 1n);
    expect(outcome.versionBumped).toBe(true);
  });

  /**
   * ⚠⚠ **An object that cannot be delivered must never be indistinguishable from one that is gone**.
   *
   * This is the vendor defect, written as a test. In the ingestion product we are leaving, a
   * document that outgrew the size its connector could fetch simply stopped being emitted: the HEAD
   * check swallowed the `403`, the connector logged a warning and returned `False`, and no entity
   * was produced. The sync then reported success — and the full-sync cleanup, which treats anything
   * the run did not mention as an orphan, **deleted the user's copy of a file that was still sitting
   * in their Drive.** An outcome indistinguishable from *the object is gone* became an assertion
   * that the person had deleted it.
   *
   * So the ninth outcome carries **identity without a body**, and it must stay distinguishable from
   * `itemGone` the whole way down — into the Manifest, and across the next full read.
   */
  describe("an object that was listed and will never be handed over", () => {
    it("⚠⚠ keeps its row across a full read, while a genuinely deleted sibling still goes", async () => {
      const scope = await aVault();
      const connectionId = await aConnection(schema, scope);
      await reconcile(
        scope,
        aCompletedFullEnumeration(connectionId, [
          anObject({ sourceObjectId: "a", path: "fixture/a.md" }),
          anObject({ sourceObjectId: "big", path: "fixture/big.md" }),
          anObject({ sourceObjectId: "gone", path: "fixture/gone.md" }),
        ]),
      );

      // The next full read: `big` outgrew the export cap and comes back listed-without-content,
      // `gone` was deleted at the provider and does not come back at all.
      const outcome = await reconcile(
        scope,
        aCompletedFullEnumeration(connectionId, [
          anObject({ sourceObjectId: "a", path: "fixture/a.md" }),
          anUnretrievableObject({ sourceObjectId: "big", path: "fixture/big.md" }),
        ]),
      );

      // **One deletion, and it is the right one.** The undeliverable object was in the enumeration,
      // so `deleteAbsentFromConnection` never considered it; the deleted one was absent, so it went.
      expect(outcome.deleted).toBe(1);
      expect(await rowsIn(scope)).toEqual([
        expect.objectContaining({ path: "fixture/a.md", unretrievableReason: null }),
        expect.objectContaining({
          path: "fixture/big.md",
          unretrievableReason: expect.stringContaining("exportSizeLimitExceeded"),
        }),
      ]);
      // ⚠ And the read kept its deletion permit, which is the half tickets 06 and 11 were owed: one
      // permanently oversized document used to downgrade every full read to `incremental`, so
      // `fixture/gone.md` would have lingered in this Vault forever with nothing to say why.
      expect(outcome.reconciled).toBe(true);
    });

    it("⚠ keeps the content identity of a version it really did deliver", async () => {
      // The row a person is most likely to own: a Doc that synced happily for a year and then grew
      // past the cap. Nulling its hash would drop it out of `GET /api/device/manifest`, and a Device's
      // cleanup would then delete the local copy of a file that still exists at Google — the same
      // deletion, arriving by a quieter road. The last version we genuinely produced stays.
      const scope = await aVault();
      const connectionId = await aConnection(schema, scope);
      await reconcile(
        scope,
        aCompletedFullEnumeration(connectionId, [anObject({ sourceObjectId: "big", path: "fixture/big.md", body: "v1" })]),
      );
      const delivered = (await rowsIn(scope))[0];

      await reconcile(
        scope,
        aCompletedFullEnumeration(connectionId, [anUnretrievableObject({ sourceObjectId: "big", path: "fixture/big.md" })]),
      );

      const [row] = await rowsIn(scope);
      expect(row?.contentHash).toBe(delivered?.contentHash);
      expect(row?.sizeBytes).toBe(delivered?.sizeBytes);
      expect(row?.unretrievableReason).toContain("exportSizeLimitExceeded");
      // Still on the Device's page, because it still has a content identity to diff against.
      expect(await pathsIn(scope)).toEqual(["fixture/big.md"]);
    });

    it("is absent from a Device's Manifest page while it has no content identity", async () => {
      // A Manifest line is a **delivery instruction**, and `content_hash` is the operative half: the
      // wire type requires it (`z.string().min(1)`) precisely because a line without one tells a
      // Device to diff against nothing. So the row exists, and this page does not carry it — the
      // outcome is expressed at `POST /api/device/prepare`, which answers `gone`, rather than by inventing
      // a hash for content that does not exist.
      const scope = await aVault();
      const connectionId = await aConnection(schema, scope);

      await reconcile(
        scope,
        aCompletedFullEnumeration(connectionId, [
          anObject({ sourceObjectId: "a", path: "fixture/a.md" }),
          anUnretrievableObject({ sourceObjectId: "big", path: "fixture/big.md" }),
        ]),
      );

      expect(await pathsIn(scope)).toEqual(["fixture/a.md"]);
      expect((await rowsIn(scope)).map((row) => row.path)).toEqual(["fixture/a.md", "fixture/big.md"]);
    });

    it("becomes an ordinary file again, in place, the moment the provider hands it over", async () => {
      // The document was shrunk below the cap. Nothing about the row's identity changed, so the
      // upsert finds it and fills in what it was missing — and the reason is **cleared**, or the
      // file would answer `gone` at `POST /api/device/prepare` forever with its bytes sitting in the Buffer.
      const scope = await aVault();
      const connectionId = await aConnection(schema, scope);
      await reconcile(
        scope,
        aCompletedFullEnumeration(connectionId, [anUnretrievableObject({ sourceObjectId: "big", path: "fixture/big.md" })]),
      );

      await reconcile(
        scope,
        aCompletedFullEnumeration(connectionId, [anObject({ sourceObjectId: "big", path: "fixture/big.md", body: "now small" })]),
      );

      const [row] = await rowsIn(scope);
      expect(row?.unretrievableReason).toBeNull();
      expect(row?.contentHash).toBe(contentHashOf("now small"));
      expect(await pathsIn(scope)).toEqual(["fixture/big.md"]);
    });
  });

  it("bumps the version on a completed reconciliation that produced zero files", async () => {
    // **The authoritative-empty marker.** Empty at version ≥ 1 is
    // legitimately empty and a Device may delete accordingly; empty at version 0 is unknown. That
    // one rule is why there is no second column, and it is what makes disconnecting a lone
    // Connection distinguishable from a truncated read.
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);

    const outcome = await reconcile(scope, aCompletedFullEnumeration(connectionId, []));

    expect(outcome.reconciled).toBe(true);
    expect(outcome.upserted).toBe(0);
    expect(outcome.deleted).toBe(0);
    expect(outcome.versionBumped).toBe(true);
    expect(outcome.manifestVersion).toBe(1n);
    expect(await pathsIn(scope)).toEqual([]);
  });

  /**
   * ⚠⚠ **A bump is an instruction to every Device to re-page the whole Manifest**, so it is
   * reserved for a Manifest that moved.
   *
   * The rule this holds is the composition of two edits that are meaningless apart: the upsert's
   * `where`, which stops an identical row being rewritten, and `shouldBump`'s narrowing from
   * `deletionCapable || mutated` to `mutated || (deletionCapable && version === 0)`. With either
   * one alone a quiet pulse still bumps — the first because the bump did not consult the write,
   * the second because the write reported one that never happened.
   */
  describe("a read that found nothing new", () => {
    it("⚠⚠ writes no row and bumps nothing, however completely it enumerated", async () => {
      // The Gmail case that priced this: a person composing a reply for twenty minutes makes the
      // thread's version move on every autosave, so every 45-second pulse re-fetches it and
      // re-renders **byte-identical** markdown. Under the old rule that was 26 bumps — 26 full
      // Manifest re-pages on every Device of the Vault — for a file nobody changed.
      const scope = await aVault();
      const connectionId = await aConnection(schema, scope);
      const objects = [
        anObject({ sourceObjectId: "a", path: "fixture/a.md" }),
        anObject({ sourceObjectId: "b", path: "fixture/b.md" }),
      ];
      await reconcile(scope, aCompletedFullEnumeration(connectionId, objects));
      const first = await versionOf(scope);
      const rowsBefore = await schema.query<{ id: string; updated_at: string }>(
        "select id, updated_at from manifest_files order by path",
      );

      const outcome = await reconcile(scope, aCompletedFullEnumeration(connectionId, objects));

      // It still reconciled and still earned its deletion permit — nothing about coverage changed.
      expect(outcome.reconciled).toBe(true);
      expect(outcome.versionBumped).toBe(false);
      expect(outcome.manifestVersion).toBe(first);
      expect(await versionOf(scope)).toBe(first);
      // `updated_at` is the proof no row was rewritten. A row count would not be: the old upsert
      // wrote every row every time and the count never moved.
      const rowsAfter = await schema.query<{ id: string; updated_at: string }>(
        "select id, updated_at from manifest_files order by path",
      );
      expect(rowsAfter.rows).toEqual(rowsBefore.rows);
    });

    it("bumps for the one object that did change, and for nothing else in the same read", async () => {
      const scope = await aVault();
      const connectionId = await aConnection(schema, scope);
      await reconcile(
        scope,
        aCompletedFullEnumeration(connectionId, [
          anObject({ sourceObjectId: "a", path: "fixture/a.md" }),
          anObject({ sourceObjectId: "b", path: "fixture/b.md" }),
        ]),
      );
      const first = await versionOf(scope);

      const outcome = await reconcile(
        scope,
        aCompletedFullEnumeration(connectionId, [
          anObject({ sourceObjectId: "a", path: "fixture/a.md" }),
          anObject({ sourceObjectId: "b", path: "fixture/b.md", body: "a reply arrived" }),
        ]),
      );

      expect(outcome.versionBumped).toBe(true);
      expect(outcome.manifestVersion).toBe(first + 1n);
      const [a, b] = await rowsIn(scope);
      expect(b?.contentHash).toBe(contentHashOf("a reply arrived"));
      // And `a` was left alone, which is what makes the bump above attributable to one file.
      expect(a?.contentHash).toBe(contentHashOf("body of a"));
    });

    it("counts a rename as a change, because the Device has to move the file", async () => {
      // `path` is in the upsert's distinctness list beside `content_hash` for exactly this: the
      // bytes are identical and the instruction is not.
      const scope = await aVault();
      const connectionId = await aConnection(schema, scope);
      await reconcile(
        scope,
        aCompletedFullEnumeration(connectionId, [anObject({ sourceObjectId: "t", path: "fixture/old.md" })]),
      );
      const first = await versionOf(scope);

      const outcome = await reconcile(
        scope,
        aCompletedFullEnumeration(connectionId, [anObject({ sourceObjectId: "t", path: "fixture/new.md" })]),
      );

      expect(outcome.versionBumped).toBe(true);
      expect(outcome.manifestVersion).toBe(first + 1n);
    });

    it("does not re-write the row of an object that is still undeliverable for the same reason", async () => {
      // ⚠ The arm an `excluded`-based comparison would get wrong. The undeliverable branch leaves
      // `content_hash` alone, so comparing the row against the *insert*'s columns — where the hash
      // is absent and therefore null — would call every repeat read of the same oversized document
      // a change, and bump on it forever.
      const scope = await aVault();
      const connectionId = await aConnection(schema, scope);
      await reconcile(
        scope,
        aCompletedFullEnumeration(connectionId, [anObject({ sourceObjectId: "big", path: "fixture/big.md", body: "v1" })]),
      );
      await reconcile(
        scope,
        aCompletedFullEnumeration(connectionId, [anUnretrievableObject({ sourceObjectId: "big", path: "fixture/big.md" })]),
      );
      const first = await versionOf(scope);
      const rowsBefore = await schema.query<{ updated_at: string }>("select updated_at from manifest_files");

      const outcome = await reconcile(
        scope,
        aCompletedFullEnumeration(connectionId, [anUnretrievableObject({ sourceObjectId: "big", path: "fixture/big.md" })]),
      );

      expect(outcome.versionBumped).toBe(false);
      expect(await versionOf(scope)).toBe(first);
      expect((await schema.query<{ updated_at: string }>("select updated_at from manifest_files")).rows).toEqual(
        rowsBefore.rows,
      );
      // The row kept the content identity of the version that really was delivered, as before.
      expect((await rowsIn(scope))[0]?.contentHash).toBe(contentHashOf("v1"));
    });

    it("⚠ still bumps a Vault off version 0, which is the one thing an empty read has to say", async () => {
      // The authoritative-empty marker, now the *only* reason a read with no writes bumps. Empty at 1 is legitimately
      // empty and a Device may delete accordingly. The second read is the narrowing: it says the
      // same true thing about the same empty Connection and is no longer news.
      const scope = await aVault();
      const connectionId = await aConnection(schema, scope);

      const first = await reconcile(scope, aCompletedFullEnumeration(connectionId, []));
      const second = await reconcile(scope, aCompletedFullEnumeration(connectionId, []));

      expect(first.versionBumped).toBe(true);
      expect(first.manifestVersion).toBe(1n);
      expect(second.versionBumped).toBe(false);
      expect(second.manifestVersion).toBe(1n);
    });

    it("does not bump on an incremental read that re-delivered an unchanged object", async () => {
      // The narrowing is about writes, not about coverage: an incremental read that wrote nothing
      // asserts nothing about anything, exactly like the addressed one beside it.
      const scope = await aVault();
      const connectionId = await aConnection(schema, scope);
      await reconcile(
        scope,
        aCompletedFullEnumeration(connectionId, [anObject({ sourceObjectId: "a", path: "fixture/a.md" })]),
      );
      const first = await versionOf(scope);

      const outcome = await reconcile(
        scope,
        aCompletedPartialEnumeration(connectionId, "incremental", [
          anObject({ sourceObjectId: "a", path: "fixture/a.md" }),
        ]),
      );

      expect(outcome.upserted).toBe(1);
      expect(outcome.versionBumped).toBe(false);
      expect(outcome.manifestVersion).toBe(first);
    });
  });

  it("empties a Connection's slice when a completed enumeration returns nothing", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    await reconcile(
      scope,
      aCompletedFullEnumeration(connectionId, [anObject({ sourceObjectId: "a", path: "fixture/a.md" })]),
    );

    const outcome = await reconcile(scope, aCompletedFullEnumeration(connectionId, []));

    expect(outcome.deleted).toBe(1);
    expect(await pathsIn(scope)).toEqual([]);
    expect(outcome.manifestVersion).toBe(2n);
  });

  it("changes nothing and bumps nothing when the read failed half way", async () => {
    // Reconciling half
    // an enumeration deletes half the Manifest, and a fully-managed client folder then deletes half
    // the user's files.
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    await reconcile(
      scope,
      aCompletedFullEnumeration(connectionId, [
        anObject({ sourceObjectId: "a", path: "fixture/a.md" }),
        anObject({ sourceObjectId: "b", path: "fixture/b.md" }),
      ]),
    );
    const before = await versionOf(scope);
    const rowsBefore = await schema.query<{ id: string; path: string; updated_at: string }>(
      "select id, path, updated_at from manifest_files order by path",
    );

    const outcome = await reconcile(
      scope,
      // It *had* object `a`, and a new object `z`. Neither is written.
      aFailedEnumeration(connectionId, [
        anObject({ sourceObjectId: "a", path: "fixture/a.md" }),
        anObject({ sourceObjectId: "z", path: "fixture/z.md" }),
      ]),
    );

    expect(outcome.reconciled).toBe(false);
    expect(outcome.refusal).toBe("read-did-not-complete");
    expect(outcome.upserted).toBe(0);
    expect(outcome.deleted).toBe(0);
    expect(outcome.versionBumped).toBe(false);
    expect(outcome.manifestVersion).toBe(before);
    expect(await versionOf(scope)).toBe(before);
    const rowsAfter = await schema.query<{ id: string; path: string; updated_at: string }>(
      "select id, path, updated_at from manifest_files order by path",
    );
    // Byte-for-byte the same rows — not merely the same count. `updated_at` would move if a
    // "harmless" upsert had slipped through.
    expect(rowsAfter.rows).toEqual(rowsBefore.rows);
  });

  it("updates rows but never deletes on an incremental or addressed read", async () => {
    // A cursor cannot distinguish "not returned because unchanged"
    // from "not returned because deleted"; an addressed read returns one object and is not an
    // enumeration at all.
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    await reconcile(
      scope,
      aCompletedFullEnumeration(connectionId, [
        anObject({ sourceObjectId: "a", path: "fixture/a.md" }),
        anObject({ sourceObjectId: "b", path: "fixture/b.md" }),
      ]),
    );
    const afterFull = await versionOf(scope);

    const incremental = await reconcile(
      scope,
      aCompletedPartialEnumeration(connectionId, "incremental", [
        anObject({ sourceObjectId: "a", path: "fixture/a.md", body: "changed" }),
      ]),
    );

    expect(incremental.reconciled).toBe(false);
    expect(incremental.refusal).toBe("read-was-not-a-full-enumeration");
    expect(incremental.deleted).toBe(0);
    // `b` is untouched: absence from an incremental page is not evidence of anything.
    expect(await pathsIn(scope)).toEqual(["fixture/a.md", "fixture/b.md"]);
    // It wrote a row, so it bumped — a Device comparing for equality must see that something moved.
    expect(incremental.versionBumped).toBe(true);
    expect(incremental.manifestVersion).toBe(afterFull + 1n);

    const addressed = await reconcile(
      scope,
      aCompletedPartialEnumeration(connectionId, "addressed-object", []),
    );

    // An addressed read that wrote nothing asserts nothing about the whole, so it is not news.
    expect(addressed.versionBumped).toBe(false);
    expect(addressed.manifestVersion).toBe(afterFull + 1n);
  });

  it("⚠⚠ lets an addressed read write a row only if it is still the one found before the read", async () => {
    // A repair and a pass of one Vault run side
    // by side. A repair that read an object and landed after a pass wrote a newer version of it must
    // not put its older bytes back — for a Source that renders only what changed since a cursor, the
    // newer content would be off every Device until the object changed again.
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    await reconcile(
      scope,
      aCompletedFullEnumeration(connectionId, [
        anObject({ sourceObjectId: "a", path: "fixture/a.md", body: "a, first" }),
        anObject({ sourceObjectId: "b", path: "fixture/b.md", body: "b, first" }),
      ]),
    );
    // Two repairs begin: each notes its object's rows before it reads.
    const foundA = await reconciliation.rowsAsFound(scope, connectionId, { sourceType: "fixture", sourceObjectId: "a" });
    const foundB = await reconciliation.rowsAsFound(scope, connectionId, { sourceType: "fixture", sourceObjectId: "b" });
    expect([...foundA.keys()]).toEqual([objectIdentityKey({ sourceType: "fixture", sourceObjectId: "a", kind: "note" })]);

    // A pass lands a newer `a` while they read.
    await reconcile(
      scope,
      aCompletedPartialEnumeration(connectionId, "incremental", [
        anObject({ sourceObjectId: "a", path: "fixture/a.md", body: "a, newest" }),
      ]),
    );
    const afterPass = await versionOf(scope);
    const episode = await episodeOf(schema, connectionId);

    // The repair of `a` read the version before the pass's: its row moved, so it writes nothing.
    const stale = await reconciliation.reconcile(
      scope,
      aCompletedPartialEnumeration(connectionId, "addressed-object", [
        anObject({ sourceObjectId: "a", path: "fixture/a.md", body: "a, second" }),
      ]),
      episode,
      undefined,
      foundA,
    );
    expect(stale).toMatchObject({ superseded: 1, versionBumped: false, manifestVersion: afterPass });
    expect((await rowsIn(scope)).find((row) => row.sourceObjectId === "a")?.contentHash).toBe(contentHashOf("a, newest"));

    // The repair of `b` found its row as it left it, so its newer render lands as always.
    const fresh = await reconciliation.reconcile(
      scope,
      aCompletedPartialEnumeration(connectionId, "addressed-object", [
        anObject({ sourceObjectId: "b", path: "fixture/b.md", body: "b, second" }),
      ]),
      episode,
      undefined,
      foundB,
    );
    expect(fresh).toMatchObject({ superseded: 0, versionBumped: true, manifestVersion: afterPass + 1n });
    expect((await rowsIn(scope)).find((row) => row.sourceObjectId === "b")?.contentHash).toBe(contentHashOf("b, second"));
  });

  it("stores incompressible 2048-byte attachment identities through the actual composite B-tree", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const identity = randomBytes(1536).toString("base64url");
    const objects = ["uploaded_file", "spreadsheet_tab"].map((kind) => anObject({ sourceObjectId: identity, kind, path: `fixture/${kind}.txt`, version: "v1" }));
    await reconcile(scope, aCompletedFullEnumeration(connectionId, objects));
    const sizes = await schema.query<{ bytes: number; stored_bytes: number }>(
      "select octet_length(source_object_id) as bytes, pg_column_size(source_object_id) as stored_bytes from manifest_files where vault_id = $1", [scope.vaultId]);
    expect(sizes.rows).toHaveLength(2);
    for (const row of sizes.rows) { expect(row.bytes).toBe(2048); expect(row.stored_bytes).toBeGreaterThanOrEqual(2048); }
    await reconcile(scope, aCompletedPartialEnumeration(connectionId, "incremental", objects.map((object) => ({ ...object, version: null }))));
    const facts = await new ManifestFilesRepository(api.app.get(DatabaseService).db).factsByIdentity(scope, connectionId, "fixture", objects);
    expect(facts.map((row) => ({ sourceObjectId: row.sourceObjectId, kind: row.kind, sourceVersion: row.sourceVersion })).sort((a, b) => a.kind.localeCompare(b.kind))).toEqual([
      { sourceObjectId: identity, kind: "spreadsheet_tab", sourceVersion: null },
      { sourceObjectId: identity, kind: "uploaded_file", sourceVersion: null },
    ]);
  });

  it("rejects addressed output kinds absent from the original snapshot", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    await reconcile(scope, aCompletedFullEnumeration(connectionId, [anObject({ sourceObjectId: "a", path: "fixture/a.md" })]));
    const found = await reconciliation.rowsAsFound(scope, connectionId, { sourceType: "fixture", sourceObjectId: "a" });
    const before = await versionOf(scope);
    const outcome = await reconciliation.reconcile(scope, aCompletedPartialEnumeration(connectionId, "addressed-object", [
      anObject({ sourceObjectId: "a", kind: "unexpected", path: "fixture/a.csv" }),
    ]), await episodeOf(schema, connectionId), undefined, found);
    expect(outcome).toMatchObject({ superseded: 1, versionBumped: false, manifestVersion: before });
    expect(await rowsIn(scope)).toHaveLength(1);
  });

  it("does not resurrect an addressed file retired while its fetch was running", async () => {
    const scope = await aVault();
    const connectionId = await aConnection(schema, scope);
    const original = anObject({ sourceObjectId: "retired", path: "fixture/retired.md", version: "v1" });
    await reconcile(scope, aCompletedFullEnumeration(connectionId, [original]));
    const found = await reconciliation.rowsAsFound(scope, connectionId, original);
    await reconcile(scope, aCompletedFullEnumeration(connectionId, []));
    const before = await versionOf(scope);
    const outcome = await reconciliation.reconcile(scope, aCompletedPartialEnumeration(connectionId, "addressed-object", [
      { ...original, version: undefined },
    ]), await episodeOf(schema, connectionId), undefined, found);
    expect(outcome).toMatchObject({ superseded: 1, versionBumped: false, manifestVersion: before });
    expect(await rowsIn(scope)).toEqual([]);
  });

  it("reconciles one Connection's slice and leaves the other Connection's rows alone", async () => {
    // The unit is the Connection. `deleteAbsentFromConnection` is the only
    // destructive statement in the service and its `where` names both the Vault and the Connection.
    const scope = await aVault();
    const first = await aConnection(schema, scope);
    const second = await aConnection(schema, scope);
    await reconcile(
      scope,
      aCompletedFullEnumeration(first, [anObject({ sourceObjectId: "a", path: "first/a.md" })]),
    );
    await reconcile(
      scope,
      aCompletedFullEnumeration(second, [anObject({ sourceObjectId: "a", path: "second/a.md" })]),
    );

    await reconcile(scope, aCompletedFullEnumeration(first, []));

    expect(await pathsIn(scope)).toEqual(["second/a.md"]);
  });

  it("keeps one Vault's reconciliation entirely out of another's", async () => {
    // The first genuinely Vault-partitioned table in the system, so this is where the scope
    // machinery earns its keep.
    //
    // ⚠ This used to hand **one** Connection id to both Vaults, and that is no longer expressible.
    // The two Vaults therefore get a Connection each and the assertion gets stronger rather than
    // weaker — the same path and the same object id still land twice with no collision, and the
    // scope now guards the Manifest write at its own transaction rather than only at its `where`.
    const mine = await aVault();
    const theirs = await aVault();
    const connectionId = await aConnection(schema, mine);
    const theirConnectionId = await aConnection(schema, theirs);
    await reconcile(
      mine,
      aCompletedFullEnumeration(connectionId, [anObject({ sourceObjectId: "a", path: "fixture/a.md" })]),
    );
    await reconcile(
      theirs,
      aCompletedFullEnumeration(theirConnectionId, [anObject({ sourceObjectId: "a", path: "fixture/a.md" })]),
    );

    // Same path, same object id — two Vaults, so two rows and no collision.
    await reconcile(mine, aCompletedFullEnumeration(connectionId, []));

    expect(await pathsIn(mine)).toEqual([]);
    expect(await pathsIn(theirs)).toEqual(["fixture/a.md"]);
    expect(await versionOf(theirs)).toBe(1n);
  });

  it("refuses a read offered under a Vault that does not own the Connection", async () => {
    // ⚠ The other half of the sentence above, as a behaviour. no rows, no version bump. Before the episode guard this
    // wrote a Manifest slice against a Connection id from somewhere else entirely, and only
    // `manifest_files`' own `where` kept the two apart.
    const mine = await aVault();
    const theirs = await aVault();
    const connectionId = await aConnection(schema, mine);

    const outcome = await reconcile(
      theirs,
      aCompletedFullEnumeration(connectionId, [anObject({ sourceObjectId: "a", path: "fixture/a.md" })]),
    );

    expect(outcome.refusal).toBe("connection-is-no-longer-live");
    expect(outcome.versionBumped).toBe(false);
    expect(await pathsIn(theirs)).toEqual([]);
    expect(await versionOf(theirs)).toBe(0n);
  });

  /**
   * **The cursor, written last and inside this transaction**.
   *
   * `RefreshService` is the only caller that passes a `ReadPosition`, and what it passes is read
   * back here off the `connections` row rather than through a view, because the claim is about
   * *which columns moved* and nothing above the row can answer that.
   */
  describe("where the read got to", () => {
    interface PositionRow {
      readonly cursor: string | null;
      readonly last_full_read_at: string | null;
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

    it("stores it, stamps the clock and clears both flags when the read was allowed to delete", async () => {
      // The full set of writes on the one branch that has them all. `force_full_next_read` and
      // `cursor_reset` are put there first by the two writes that actually set them in production —
      // a config write  — so this is a clearing, not a default.
      const scope = await aVault();
      const connectionId = await aConnection(schema, scope);
      const at = new Date("2026-08-06T09:00:00.000Z");
      await new ConnectionsRepository(schema.db).updateConfig(
        scope,
        connectionId,
        { selection: ["folder-1"] },
        {
          forceFullNextRead: true,
          invalidateCursor: true,
          cursorResetReason: "the selection widened",
          at: new Date("2026-08-05T09:00:00.000Z"),
        },
      );
      expect(await positionOf(connectionId)).toMatchObject({ cursor: null, force_full_next_read: true });

      const outcome = await reconcile(
        scope,
        aCompletedFullEnumeration(connectionId, [anObject({ sourceObjectId: "a", path: "fixture/a.md" })]),
        { cursor: "page-2", at },
      );

      expect(outcome.reconciled).toBe(true);
      const position = await positionOf(connectionId);
      expect(position.cursor).toBe("page-2");
      expect(new Date(position.last_full_read_at ?? "")).toEqual(at);
      // Cleared on the same coverage that stamped the clock: what the narrowed selection needed was
      // a *complete* read, and this was one.
      expect(position.force_full_next_read).toBe(false);
      // And the display fact stops being true the moment there is a saved position again.
      expect(position.cursor_reset).toBeNull();
    });

    it("stores it but does not stamp the clock when the read was refused a delete", async () => {
      // ⚠ **The drift proof.** `last_full_read_at` is stamped on the caller's own deletion gate, so
      // the read that may not delete is by construction the read that does not restart the clock
      // scheduling the next chance to. A read downgraded by a `forbidden` skip or by
      // `session.markIncomplete` arrives here as exactly this shape.
      const scope = await aVault();
      const connectionId = await aConnection(schema, scope);

      const outcome = await reconcile(
        scope,
        aCompletedPartialEnumeration(connectionId, "incremental", [
          anObject({ sourceObjectId: "a", path: "fixture/a.md" }),
        ]),
        { cursor: "page-7", at: new Date("2026-08-06T09:00:00.000Z") },
      );

      expect(outcome.refusal).toBe("read-was-not-a-full-enumeration");
      const position = await positionOf(connectionId);
      // It still advances: the objects it *did* see are in the Manifest, and re-reading them next
      // time would spend quota writing rows that are already right.
      expect(position.cursor).toBe("page-7");
      expect(position.last_full_read_at).toBeNull();
    });

    it("writes nothing at all when the read failed part-way", async () => {
      // The one ordering that matters: a cursor durable ahead of the rows it describes means the
      // next read starts after objects whose files never landed, and no later read ever mentions
      // them again. The early return above the transaction is what makes it unreachable.
      const scope = await aVault();
      const connectionId = await aConnection(schema, scope);
      await reconcile(scope, aCompletedFullEnumeration(connectionId, []), {
        cursor: "page-1",
        at: new Date("2026-08-06T09:00:00.000Z"),
      });
      const before = await positionOf(connectionId);

      await reconcile(
        scope,
        aFailedEnumeration(connectionId, [anObject({ sourceObjectId: "z", path: "fixture/z.md" })]),
        { cursor: "page-2", at: new Date("2026-08-06T10:00:00.000Z") },
      );

      expect(await positionOf(connectionId)).toEqual(before);
    });

    it("leaves a stored cursor alone when the read recorded none", async () => {
      // An `alwaysFull` Source records none on every read. Treating that as "clear it" would be the
      // same write as an invalidation, which has its own two callers on the connect path.
      const scope = await aVault();
      const connectionId = await aConnection(schema, scope);
      const at = new Date("2026-08-06T09:00:00.000Z");
      await reconcile(scope, aCompletedFullEnumeration(connectionId, []), { cursor: "page-1", at });

      const later = new Date("2026-08-06T11:00:00.000Z");
      await reconcile(scope, aCompletedFullEnumeration(connectionId, []), {
        cursor: undefined,
        at: later,
      });

      const position = await positionOf(connectionId);
      expect(position.cursor).toBe("page-1");
      // The clock still moves — a read with no cursor is still a read that saw everything.
      expect(new Date(position.last_full_read_at ?? "")).toEqual(later);
    });

    it("writes no position at all when it was not given one", async () => {
      // Every caller that is not a Source read — the test factory here, and any future one — reaches
      // the same `reconcile` and moves none of these columns.
      const scope = await aVault();
      const connectionId = await aConnection(schema, scope);

      await reconcile(scope, aCompletedFullEnumeration(connectionId, []));

      expect(await positionOf(connectionId)).toMatchObject({ cursor: null, last_full_read_at: null });
    });
  });

  it("hard-deletes a Connection's rows on the disconnect seam, and that delete bumps the version", async () => {
    // This is the seam it
    // calls. exercised here with a Connection id and nothing else.
    const scope = await aVault();
    const kept = await aConnection(schema, scope);
    const disconnected = await aConnection(schema, scope);
    await reconcile(
      scope,
      aCompletedFullEnumeration(kept, [anObject({ sourceObjectId: "a", path: "kept/a.md" })]),
    );
    await reconcile(
      scope,
      aCompletedFullEnumeration(disconnected, [
        anObject({ sourceObjectId: "a", path: "gone/a.md" }),
        anObject({ sourceObjectId: "b", path: "gone/b.md" }),
      ]),
    );
    const before = await versionOf(scope);

    const outcome = await reconciliation.purgeConnection(scope, disconnected);

    expect(outcome.deleted).toBe(2);
    expect(outcome.manifestVersion).toBe(before + 1n);
    expect(await pathsIn(scope)).toEqual(["kept/a.md"]);
  });

  /**
   * ⚠⚠ **How many statements the Connection's exclusive lock is held for**.
   *
   * `reconcile` opens by taking that lock and holds it to its commit; `disconnect`'s **first**
   * statement asks for the same one, and no `lock_timeout` or `statement_timeout` is configured
   * anywhere. So the length of the upsert loop is how long a person waits after pressing
   * *Disconnect* — and the loop was sized in wave 1 against two **census** Sources, whose `objects`
   * is only what changed. An `alwaysFull` Source offers its whole corpus on every pulse: a
   * 5 000-object Connection at a 45-second pulse ran 5 000 sequential statements under an exclusive
   * lock, every pulse, for ever.
   *
   * The proof has to be about **round trips**, because nothing else moves: the rows, the counts, the
   * version and the outcome are identical either way. So the service is built over a handle that
   * counts the statements it is asked for — the real Postgres underneath it, the real transaction,
   * the real repositories.
   */
  describe("what an unchanged corpus costs the lock", () => {
    /**
     * `ReconciliationService` over a `DatabaseService` whose executor counts `insert`s and hands the
     * same counter down into the transaction it opens. Everything else — the pool, the SQL, the
     * repositories — is exactly what the booted graph uses.
     */
    const countingReconciliation = (): { readonly service: ReconciliationService; readonly upserts: () => number } => {
      let upserts = 0;
      const counting = (executor: object): object =>
        new Proxy(executor, {
          get(target, property) {
            const value = Reflect.get(target, property) as unknown;
            if (typeof value !== "function") return value;
            if (property === "insert") {
              return (...args: unknown[]) => {
                upserts += 1;
                return (value as (...called: unknown[]) => unknown).apply(target, args);
              };
            }
            if (property === "transaction") {
              return (callback: (tx: object) => unknown, ...rest: unknown[]) =>
                (value as (...called: unknown[]) => unknown).call(
                  target,
                  (tx: object) => callback(counting(tx)),
                  ...rest,
                );
            }
            return (value as (...called: unknown[]) => unknown).bind(target);
          },
        });
      const database = { db: counting(schema.db) } as unknown as ConstructorParameters<typeof ReconciliationService>[0];
      return { service: new ReconciliationService(database, api.app.get(DeliveryBufferService)), upserts: () => upserts };
    };

    const aCorpus = (size: number) =>
      [...Array(size).keys()].map((n) => anObject({ sourceObjectId: `o-${n}`, path: `fixture/o-${n}.md` }));

    it("⚠⚠ costs no upsert at all when nothing moved, and reports exactly what it did before", async () => {
      const scope = await aVault();
      const connectionId = await aConnection(schema, scope);
      const corpus = aCorpus(25);
      const { service, upserts } = countingReconciliation();

      // The first read is the whole corpus, and every object of it is genuinely a write.
      const first = await reconcileLive(service, schema, scope, aCompletedFullEnumeration(connectionId, corpus));
      expect(first.versionBumped).toBe(true);
      const afterFirst = upserts();
      expect(afterFirst).toBeGreaterThanOrEqual(corpus.length);

      // The second offers the same corpus — which for an `alwaysFull` Source is every pulse.
      const second = await reconcileLive(service, schema, scope, aCompletedFullEnumeration(connectionId, corpus));

      expect(upserts() - afterFirst).toBe(0);
      // And nothing else about the answer moved: the read still handed over 25 objects, the slice was
      // still replaced, and the Manifest still did not change.
      expect(second).toMatchObject({ reconciled: true, upserted: corpus.length, deleted: 0, versionBumped: false });
      expect([...(await pathsIn(scope))].sort()).toEqual(corpus.map((object) => object.path).sort());
    });

    it("still writes the objects that did move, and only those", async () => {
      const scope = await aVault();
      const connectionId = await aConnection(schema, scope);
      const corpus = aCorpus(10);
      const { service, upserts } = countingReconciliation();
      await reconcileLive(service, schema, scope, aCompletedFullEnumeration(connectionId, corpus));
      const afterFirst = upserts();

      // One object's bytes changed, one was retitled, one became undeliverable, one is new — and the
      // other seven are byte-identical repeats. Each of the four is a different arm of the
      // comparison `upsertWouldWriteNothing` mirrors [`manifest-files.repository.ts`].
      const moved = [
        ...corpus.slice(3),
        anObject({ sourceObjectId: "o-0", path: "fixture/o-0.md", body: "somebody edited it" }),
        anObject({ sourceObjectId: "o-1", path: "fixture/renamed.md" }),
        anUnretrievableObject({ sourceObjectId: "o-2", path: "fixture/o-2.md" }),
        anObject({ sourceObjectId: "o-new", path: "fixture/o-new.md" }),
      ];

      const outcome = await reconcileLive(service, schema, scope, aCompletedFullEnumeration(connectionId, moved));

      expect(upserts() - afterFirst).toBe(4);
      expect(outcome.versionBumped).toBe(true);
      // The Manifest is exactly what the read offered — the rename included, which is the arm that
      // makes delete-then-upsert matter.
      expect([...(await pathsIn(scope))].sort()).toEqual(moved.map((object) => object.path).sort());
    });

    it("writes a version the census named even when the rendered bytes did not move", async () => {
      // ⚠ The arm that is not about what a Device sees: a version-only change **must**
      // be written, or the next census computes the same difference, fetches the same object, renders
      // the same bytes and stores nothing — for ever, at one provider call per object per pulse. The
      // shortcut must not be the thing that reintroduces that loop.
      const scope = await aVault();
      const connectionId = await aConnection(schema, scope);
      const object = anObject({ sourceObjectId: "a", path: "fixture/a.md", version: "v1" });
      const { service, upserts } = countingReconciliation();
      await reconcileLive(service, schema, scope, aCompletedFullEnumeration(connectionId, [object]));
      const afterFirst = upserts();

      const outcome = await reconcileLive(
        service,
        schema,
        scope,
        aCompletedFullEnumeration(connectionId, [anObject({ sourceObjectId: "a", path: "fixture/a.md", version: "v2" })]),
      );

      expect(upserts() - afterFirst).toBe(1);
      expect(outcome.versionBumped).toBe(true);
    });

    it("does not read the whole slice to find out — only the objects the read offered", async () => {
      // The pre-read is bounded by the *read*, not by the corpus, which is what keeps it from being
      // a regression for an incremental Source: a two-object read against a large Connection reads
      // two rows [`ManifestFilesRepository.comparableByIdentity`].
      const scope = await aVault();
      const connectionId = await aConnection(schema, scope);
      await reconcileLive(service0(), schema, scope, aCompletedFullEnumeration(connectionId, aCorpus(20)));

      const rows = await new ManifestFilesRepository(schema.db).comparableByIdentity(scope, connectionId, [
        { sourceType: "fixture", sourceObjectId: "o-1", kind: "note" },
        { sourceType: "fixture", sourceObjectId: "not-in-this-connection", kind: "note" },
      ]);

      expect([...rows.keys()]).toHaveLength(1);
      expect(rows.get(objectIdentityKey({ sourceType: "fixture", sourceObjectId: "o-1", kind: "note" }))).toMatchObject({
        path: "fixture/o-1.md",
      });
    });

    /** The uncounted service, for the one test above that is about the read rather than the writes. */
    const service0 = (): ReconciliationService => reconciliation;
  });
});
