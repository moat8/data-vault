import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { ConnectionsRepository } from "../../src/modules/connections/connections.repository.js";
import type { VaultFile } from "../../src/modules/export/vault-file.js";
import type { Entity } from "../../src/modules/ingestion/entity.js";
import type { CensusExtractor, SourcePlugin } from "../../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import type { OutlookMailConfig } from "../../src/modules/ingestion/sources/outlook-mail/config.js";
import { defineOutlookMailSource } from "../../src/modules/ingestion/sources/outlook-mail/outlook-mail.js";
import { outlookMessagePath } from "../../src/modules/ingestion/sources/outlook-mail/paths.js";
import { MESSAGE_SELECT } from "../../src/modules/ingestion/sources/outlook-mail/projection.js";
import type { OutlookMessageRaw } from "../../src/modules/ingestion/sources/outlook-mail/raw.js";
import { outlookMessageVersion } from "../../src/modules/ingestion/sources/outlook-mail/version.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount } from "../support/account-fixture.js";
import { readVault } from "../support/bounded-refresh.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { type FakeGraph, startFakeGraph } from "../support/fake-graph.js";
import { type FakeMail, type FakeMessage, WELL_KNOWN_FOLDER, fakeMail } from "../support/fake-graph-mail.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";
import { underTest } from "../support/vendored-under-test.js";

/**
 * **Outlook Mail through the real runtime and real Postgres, against the fake Graph**: `RefreshService` → `SourceRuntime` → the census and its re-check → the diff against
 * `manifest_files.source_version` → `fetchObject` → the `Exporter` → reconciliation. Only Graph is fake.
 *
 * The overrides are `support/vendored-under-test.ts`'s, as `jira-read.test.ts` makes them: the transport sends
 * `graph.microsoft.com` to the fake's loopback port; the plugin is registered a second time under its own key, and
 * **with `experimental: false`** — the real plugin is experimental, and the runtime drops an experimental census, so
 * deletions are seen only on the copy (Task 19); the pacing is lifted. Every read is seven hours after the last.
 *
 * Paths and bytes come from `outlookMessagePath` and the Normalizer, never a literal.
 */

const graphTarget = vi.hoisted(() => ({ host: "" }));

vi.mock(import("../../src/modules/ingestion/transport.js"), async (importOriginal) => {
  const actual = await importOriginal();
  const { toLoopback } = await import("../support/vendored-under-test.js");
  return { ...actual, FetchHttpTransport: toLoopback(actual.FetchHttpTransport, "graph.microsoft.com", graphTarget) };
});

const OUTLOOK_UNDER_TEST = "outlook_mail_under_test";
const CONNECTION_NAME = "Outlook Mail 1";
const T0 = Date.parse("2026-11-10T08:00:00Z");
const HOURS = 60 * 60 * 1000;
const { inbox: INBOX, sentitems: SENT, deleteditems: DELETED, junkemail: JUNK } = WELL_KNOWN_FOLDER;
const CLIENTS = "fld-clients";
/** A real immutable id is ~150 characters of base64 with `/`, `+` and `=`: its leaf token is clipped and hashed. */
const LONG_ID = "AAkALgAAAAAAHYQDEapmEc2byACqAC/EWg0AqE3jY5e7HE6TlGjuR1WnTwAAAJ1TxbYAAA+AqE3jY5e7HE6TlGjuR1WnTwAAAJ1T0gAAAA==";
const READ_IDS = [LONG_ID, "m-clients-1", "m-clients-2", "m-sent-1"];
const FOLDER_PATH: Readonly<Record<string, string>> = { [INBOX]: "Inbox", [CLIENTS]: "Inbox/Clients", [SENT]: "Sent Items" };
const enc = encodeURIComponent;

/** The real Source's Entities, stamped with the test key the Connection is registered under (a Manifest row is `(source_type, …)`). */
function stamped(extractor: CensusExtractor<OutlookMailConfig, OutlookMessageRaw>): CensusExtractor<OutlookMailConfig, OutlookMessageRaw> {
  return {
    ...extractor,
    fetchObject: async (session, context, ref): Promise<Entity<OutlookMessageRaw>> => ({
      ...(await extractor.fetchObject(session, context, ref)),
      sourceType: OUTLOOK_UNDER_TEST,
    }),
  };
}

/** The mailbox every test starts from: a nested folder, two well-known ones read, two not read. */
function seed(mail: FakeMail): void {
  mail.addFolder({ id: CLIENTS, displayName: "Clients", parentFolderId: INBOX });
  mail.addMessage({
    id: LONG_ID,
    folderId: INBOX,
    changeKey: "ck-renewal",
    subject: "Q3 renewal",
    text: "Hello Ann. The renewal is attached.",
    receivedDateTime: "2026-11-03T09:14:07Z",
    attachments: [{ name: "Renewal.pdf", contentType: "application/pdf", size: 184_320, isInline: false }],
  });
  mail.addMessage({ id: "m-clients-1", folderId: CLIENTS, subject: "Kickoff notes", receivedDateTime: "2026-10-28T16:00:00Z" });
  mail.addMessage({ id: "m-clients-2", folderId: CLIENTS, subject: "Invoice 42", receivedDateTime: "2026-01-15T08:00:00Z" });
  // The last half hour of a year in UTC: its month is December, whatever the host's zone.
  mail.addMessage({ id: "m-sent-1", folderId: SENT, subject: "Signed contract", receivedDateTime: "2025-12-31T23:30:00Z" });
  mail.addMessage({ id: "m-deleted", folderId: DELETED, subject: "Old newsletter" });
  mail.addMessage({ id: "m-junk", folderId: JUNK, subject: "You won" });
}

describeIntegration("Outlook Mail: a read lands every readable message, re-checks the absent and deletes only what left", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let refresh: RefreshService;
  let pulses: PulseService;
  let graph: FakeGraph;
  let mail: FakeMail;
  /** Every file the Normalizer produced, latest by path — what the Manifest's hashes are held to. */
  const normalized = new Map<string, VaultFile>();

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({
      schema: schema.name,
      googleUrl: google.url,
      env: { MICROSOFT_SOURCE_CLIENT_ID: "outlook-under-test-client", MICROSOFT_SOURCE_CLIENT_SECRET: "outlook-under-test-secret" },
    });
    refresh = api.app.get(RefreshService);
    pulses = api.app.get(PulseService);

    const real = defineOutlookMailSource();
    const registered = underTest(real, { sourceType: OUTLOOK_UNDER_TEST, normalized });
    api.app.get(SourceRegistry).register({ ...registered, experimental: false, extractor: stamped(real.extractor as CensusExtractor<OutlookMailConfig, OutlookMessageRaw>) } as SourcePlugin);
  }, 120_000);

  beforeEach(async () => {
    graph = await startFakeGraph();
    graphTarget.host = graph.host;
    mail = fakeMail(graph);
    normalized.clear();
    seed(mail);
  });

  afterEach(async () => {
    graphTarget.host = "";
    await graph.close();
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
      identity: { sub: `outlook-${newUuidV7()}`, email: `outlook-${newUuidV7()}@example.com` },
    });
    const lifecycle = api.app.get(ConnectionLifecycleService);
    const created = await lifecycle.beginConnect(account.scope, { sourceType: OUTLOOK_UNDER_TEST, typedName: CONNECTION_NAME, config: {} });
    await lifecycle.completeConnect(account.scope, created.id, {
      providerAccountId: graph.me.id,
      accountName: null,
      nameEntersPath: { orElse: "Outlook Mail" },
      credentialOwnerId: null,
      credential: { kind: "oauth2-refresh", secret: JSON.stringify({ accessToken: "fake-graph-token", refreshToken: "fake-graph-refresh" }) },
    });
    return { scope: account.scope, connectionId: created.id };
  };

  const readAt = async (fixture: Fixture, atMs: number): Promise<{ failedReads: number }> => {
    const at = new Date(atMs);
    await pulses.pulse(fixture.scope, { manifestVersion: null }, at);
    const outcome = await readVault(refresh, fixture.scope, at);
    expect(outcome).toMatchObject({ kind: "refreshed", connections: 1, skippedByInterval: 0 });
    return outcome as { failedReads: number };
  };

  interface ManifestRow {
    readonly id: string;
    readonly source_object_id: string;
    readonly kind: string;
    readonly path: string;
    readonly content_hash: string | null;
    readonly source_version: string | null;
  }

  const rowsOf = async (fixture: Fixture): Promise<ManifestRow[]> => {
    const { rows } = await schema.query<ManifestRow>(
      "select id, source_object_id, kind, path, content_hash, source_version from manifest_files where vault_id = $1 order by path",
      [fixture.scope.vaultId],
    );
    return rows;
  };

  const rowOf = (rows: readonly ManifestRow[], id: string): ManifestRow | undefined => rows.find((row) => row.source_object_id === id);
  const idsOf = (rows: readonly ManifestRow[]): string[] => rows.map((row) => row.source_object_id).sort();

  const stateOf = async (fixture: Fixture): Promise<string | undefined> =>
    (await api.app.get(ConnectionLifecycleService).find(fixture.scope, fixture.connectionId))?.state;

  /** A pick, saved the production way: the config bag `ConnectService` writes, `forceFullNextRead` and all. */
  const pick = async (fixture: Fixture, selection: readonly string[], atMs: number): Promise<void> => {
    await new ConnectionsRepository(schema.db).updateConfig(
      fixture.scope,
      fixture.connectionId,
      { selection },
      { forceFullNextRead: true, invalidateCursor: false, at: new Date(atMs) },
    );
  };

  /** Where the layout puts a message, from the fake's own fields. */
  const pathOf = (message: FakeMessage): string =>
    outlookMessagePath({
      id: message.id,
      subject: message.subject,
      receivedAt: message.receivedDateTime,
      sentAt: message.receivedDateTime,
      connectionName: CONNECTION_NAME,
      account: graph.me.id,
    } as OutlookMessageRaw).join("/");

  const sha256 = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");
  const text = (path: string): string => new TextDecoder().decode(normalized.get(path)?.content);

  /** Requests for one message by id since `from`: the fetch asks `MESSAGE_SELECT`, the re-check anything else. */
  const byId = (id: string, from: number) => graph.journal.slice(from).filter((request) => request.path === `/v1.0/me/messages/${enc(id)}`);
  const fetches = (id: string, from = 0): number => byId(id, from).filter((request) => request.query.get("$select") === MESSAGE_SELECT).length;
  const asks = (id: string, from = 0): number => byId(id, from).filter((request) => request.query.get("$select") !== MESSAGE_SELECT).length;
  const everyFetch = (from: number): number =>
    graph.journal.slice(from).filter((request) => /^\/v1\.0\/me\/messages\/[^/]+$/.test(request.path) && request.query.get("$select") === MESSAGE_SELECT).length;
  const listings = (folderId: string, from = 0): number => graph.journal.slice(from).filter((request) => request.path === `/v1.0/me/mailFolders/${enc(folderId)}/messages`).length;

  /** A message answered differently from now on: the fake's fields are fixed at `addMessage`, so it is added again. */
  const replace = (id: string, over: Partial<FakeMessage>): void => {
    const was = mail.message(id);
    mail.remove(id);
    mail.addMessage({ ...was, unlisted: undefined, raw: undefined, ...over });
  };

  // ── The first read, and the next ───────────────────────────────────────────────────────────────

  it("lands every message under YYYY/MM, byte for byte the Normalizer's", async () => {
    const fixture = await aConnectedVault();
    expect(await readAt(fixture, T0)).toMatchObject({ failedReads: 0 });

    const rows = await rowsOf(fixture);
    const read = READ_IDS.map((id) => mail.message(id));
    expect(rows.map((row) => row.path)).toEqual(read.map(pathOf).sort());
    for (const message of read) {
      const row = rowOf(rows, message.id);
      // Year and month of `receivedDateTime` in UTC, read off the fake's own string.
      expect(row?.path.split("/").slice(2, 4), message.id).toEqual([message.receivedDateTime.slice(0, 4), message.receivedDateTime.slice(5, 7)]);
      expect(row?.content_hash, message.id).toBe(sha256(normalized.get(row?.path ?? "")?.content ?? ""));
      expect(row?.source_version, message.id).toBe(outlookMessageVersion(message.changeKey, FOLDER_PATH[message.folderId] ?? ""));
      expect(row?.kind).toBe("message");
    }
    // The text body was asked for and printed; Deleted Items and Junk were never listed.
    expect(text(pathOf(mail.message(LONG_ID)))).toContain("Hello Ann. The renewal is attached.");
    expect(text(pathOf(mail.message(LONG_ID)))).not.toContain("<p>");
    expect(listings(DELETED) + listings(JUNK)).toBe(0);
    for (const request of graph.journal.filter((r) => r.path.startsWith("/v1.0/me/"))) expect(request.headers.prefer, request.path).toContain('IdType="ImmutableId"');
  }, 120_000);

  it("a second read fetches only the message whose changeKey moved", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture);

    const mark = graph.journal.length;
    mail.message("m-clients-1").changeKey = "ck-moved";
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    expect(everyFetch(mark)).toBe(1);
    expect(fetches("m-clients-1", mark)).toBe(1);
    const after = await rowsOf(fixture);
    expect(after.map((row) => row.path)).toEqual(before.map((row) => row.path));
    const changed = after.filter((row, index) => row.source_version !== before[index]?.source_version).map((row) => row.source_object_id);
    expect(changed).toEqual(["m-clients-1"]);
    expect(rowOf(after, "m-clients-1")?.source_version).toBe(outlookMessageVersion("ck-moved", "Inbox/Clients"));
  }, 120_000);

  it("⚠ a message edited in place — same folder, new changeKey — is fetched again and its file carries the new subject", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const was = rowOf(await rowsOf(fixture), "m-clients-1");

    const mark = graph.journal.length;
    replace("m-clients-1", { changeKey: "ck-edited", subject: "Kickoff notes, revised" });
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    expect(fetches("m-clients-1", mark)).toBe(1);
    const after = await rowsOf(fixture);
    const now = rowOf(after, "m-clients-1");
    const path = pathOf(mail.message("m-clients-1"));
    expect(now?.id).toBe(was?.id);
    expect(now?.path).toBe(path);
    expect(now?.path).not.toBe(was?.path);
    expect(now?.content_hash).toBe(sha256(normalized.get(path)?.content ?? ""));
    expect(text(path)).toContain("Kickoff notes, revised");
    expect(now?.source_version).toBe(outlookMessageVersion("ck-edited", "Inbox/Clients"));
    expect(after).toHaveLength(READ_IDS.length);
  }, 120_000);

  it("a folder rename re-reads that folder's messages and no other", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture);

    const mark = graph.journal.length;
    mail.folder(CLIENTS).displayName = "Customers";
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    expect(everyFetch(mark)).toBe(2);
    const after = await rowsOf(fixture);
    for (const id of ["m-clients-1", "m-clients-2"]) {
      expect(fetches(id, mark), id).toBe(1);
      expect(rowOf(after, id)?.source_version).toBe(outlookMessageVersion(`ck-${id}`, "Inbox/Customers"));
      // The folder is printed in the file, not in its path.
      expect(rowOf(after, id)?.path).toBe(rowOf(before, id)?.path);
      expect(rowOf(after, id)?.content_hash).not.toBe(rowOf(before, id)?.content_hash);
    }
    for (const id of [LONG_ID, "m-sent-1"]) expect(rowOf(after, id), id).toEqual(rowOf(before, id));
  }, 120_000);

  // ── The re-check: nothing leaves unasked ───────────────────────────────────────────────────────

  it("⚠ a message the listing skipped keeps its file; one moved to Deleted Items leaves", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture);

    const mark = graph.journal.length;
    mail.unlist("m-clients-2");
    mail.move("m-sent-1", DELETED);
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    const after = await rowsOf(fixture);
    expect(rowOf(after, "m-clients-2")).toEqual(rowOf(before, "m-clients-2"));
    expect(rowOf(after, "m-sent-1")).toBeUndefined();
    expect(idsOf(after)).toEqual(READ_IDS.filter((id) => id !== "m-sent-1").sort());
    for (const id of ["m-clients-2", "m-sent-1"]) expect(asks(id, mark), id).toBe(1);
    expect(everyFetch(mark)).toBe(0);
  }, 120_000);

  it("⚠ 150 stored messages absent from the listing, 140 really gone and 10 alive that paging skipped: the 140 files leave, the 10 stay", async () => {
    const bulk = Array.from({ length: 150 }, (_, n) => mail.addMessage({ id: `s${String(n).padStart(3, "0")}`, folderId: INBOX }).id);
    // Spread across the id order the re-check walks: s007, s022, … s142.
    const alive = bulk.filter((_, n) => n % 15 === 7);
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture);
    expect(before).toHaveLength(READ_IDS.length + bulk.length);

    const mark = graph.journal.length;
    for (const id of bulk) {
      if (alive.includes(id)) mail.unlist(id);
      else mail.remove(id);
    }
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    const after = await rowsOf(fixture);
    expect(idsOf(after)).toEqual([...READ_IDS, ...alive].sort());
    for (const id of alive) expect(rowOf(after, id), id).toEqual(rowOf(before, id));
    for (const id of bulk) expect(asks(id, mark), id).toBe(1);
    expect(everyFetch(mark)).toBe(0);
  }, 240_000);

  it("⚠ a folder deselected: its messages are asked by id, answer from a folder that is not read, and leave", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture);

    const mark = graph.journal.length;
    await pick(fixture, [INBOX], T0 + 7 * HOURS);
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    expect(listings(SENT, mark)).toBe(0);
    expect(asks("m-sent-1", mark)).toBe(1);
    const after = await rowsOf(fixture);
    expect(rowOf(after, "m-sent-1")).toBeUndefined();
    // Inbox and the folder under it are the pick.
    for (const id of [LONG_ID, "m-clients-1", "m-clients-2"]) expect(rowOf(after, id), id).toEqual(rowOf(before, id));
    expect(after).toHaveLength(3);
  }, 120_000);

  it("⚠ a folder whose entry came back without a name: the stored messages of both folders keep their files, the readable folder still updates, and the next read with a whole tree deletes what really left", async () => {
    mail.addFolder({ id: "fld-projects", displayName: "Projects" });
    mail.addMessage({ id: "p-1", folderId: "fld-projects", subject: "Roadmap" });
    mail.addMessage({ id: "p-2", folderId: "fld-projects", subject: "Budget" });
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture);
    expect(before).toHaveLength(READ_IDS.length + 2);

    // The folder's entry loses its name; meanwhile one message of each folder really leaves and one is edited.
    mail.removeFolder("fld-projects");
    mail.addFolder({ id: "fld-projects", displayName: "Projects", raw: { displayName: undefined } });
    mail.move("p-1", DELETED);
    mail.remove("m-clients-2");
    mail.message("m-clients-1").changeKey = "ck-edited";
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    const damaged = await rowsOf(fixture);
    for (const id of ["p-1", "p-2", "m-clients-2", LONG_ID, "m-sent-1"]) expect(rowOf(damaged, id), id).toEqual(rowOf(before, id));
    expect(rowOf(damaged, "m-clients-1")?.source_version).toBe(outlookMessageVersion("ck-edited", "Inbox/Clients"));
    expect(damaged).toHaveLength(before.length);

    mail.removeFolder("fld-projects");
    mail.addFolder({ id: "fld-projects", displayName: "Projects" });
    expect(await readAt(fixture, T0 + 14 * HOURS)).toMatchObject({ failedReads: 0 });

    const whole = await rowsOf(fixture);
    expect(idsOf(whole)).toEqual([LONG_ID, "m-clients-1", "m-sent-1", "p-2"].sort());
    expect(rowOf(whole, "p-2")).toEqual(rowOf(before, "p-2"));
  }, 240_000);

  // ── One bad answer is one message ──────────────────────────────────────────────────────────────

  it.each<[string, Partial<FakeMessage>["raw"]]>([
    ["toRecipients", { toRecipients: undefined }],
    ["body", { body: undefined }],
    ["body.content", { body: { contentType: "text" } }],
    ["hasAttachments", { hasAttachments: undefined }],
  ])("⚠ a message whose second answer lost %s keeps its old file byte for byte and its old source_version, and the next read fetches it again", async (_part, broken) => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture);

    replace("m-clients-1", { changeKey: "ck-second", raw: broken });
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });
    expect(await rowsOf(fixture)).toEqual(before);

    const mark = graph.journal.length;
    replace("m-clients-1", { raw: undefined });
    expect(await readAt(fixture, T0 + 14 * HOURS)).toMatchObject({ failedReads: 0 });

    expect(fetches("m-clients-1", mark)).toBe(1);
    expect(rowOf(await rowsOf(fixture), "m-clients-1")?.source_version).toBe(outlookMessageVersion("ck-second", "Inbox/Clients"));
  }, 240_000);

  it("⚠ a folder the folder listing skipped at a page boundary: its stored messages keep their files byte for byte and their source_version, and the next read with a whole tree reads that folder", async () => {
    for (let n = 0; n < 100; n += 1) mail.addFolder({ id: `fld-p${String(n).padStart(3, "0")}`, displayName: `Project ${n}` });
    const skipped = mail.children()[100];
    if (skipped === undefined) throw new Error("the fake has fewer than 101 root folders");
    mail.addMessage({ id: "m-skipped", folderId: skipped.id, changeKey: "ck-first", subject: "Site visit" });
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture);
    expect(rowOf(before, "m-skipped")?.source_version).toBe(outlookMessageVersion("ck-first", skipped.displayName));

    // A root folder of page 1 is moved under Inbox before page 2, so the first root of page 2 slides into page 1's range.
    mail.message("m-skipped").changeKey = "ck-second";
    graph.beforePage({ path: /^\/v1\.0\/me\/mailFolders$/, page: 2 }, () => void (mail.folder("fld-p000").parentFolderId = INBOX));
    let mark = graph.journal.length;
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    expect(listings(skipped.id, mark)).toBe(0);
    expect(asks("m-skipped", mark)).toBe(1);
    expect(await rowsOf(fixture)).toEqual(before);

    mark = graph.journal.length;
    expect(await readAt(fixture, T0 + 14 * HOURS)).toMatchObject({ failedReads: 0 });

    expect(listings(skipped.id, mark)).toBe(1);
    expect(fetches("m-skipped", mark)).toBe(1);
    expect(rowOf(await rowsOf(fixture), "m-skipped")?.source_version).toBe(outlookMessageVersion("ck-second", skipped.displayName));
  }, 240_000);

  it("⚠ a stored message whose re-check answer came back without parentFolderId keeps its file byte for byte and its source_version", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture);

    const mark = graph.journal.length;
    mail.unlist("m-clients-2");
    graph.failNext({ path: new RegExp(`^/v1\\.0/me/messages/m-clients-2$`) }, { status: 200, body: { id: "m-clients-2", changeKey: "ck-moved" } });
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    expect(asks("m-clients-2", mark)).toBe(1);
    expect(fetches("m-clients-2", mark)).toBe(0);
    expect(await rowsOf(fixture)).toEqual(before);
  }, 120_000);

  // ── The census guards ──────────────────────────────────────────────────────────────────────────

  it("⚠ a 429 mid-census ends the read completed", async () => {
    const fixture = await aConnectedVault();
    // Sent Items is listed after the tree and Inbox's messages.
    graph.failNext({ path: new RegExp(`^/v1\\.0/me/mailFolders/${SENT}/messages$`) }, { status: 429, headers: { "Retry-After": "0.05" }, body: { error: { code: "TooManyRequests", message: "slow down" } } });

    expect(await readAt(fixture, T0)).toMatchObject({ failedReads: 0 });

    expect(listings(INBOX)).toBe(1);
    expect(listings(SENT)).toBe(2);
    expect((await rowsOf(fixture)).map((row) => row.path)).toEqual(READ_IDS.map((id) => pathOf(mail.message(id))).sort());
  }, 120_000);

  it("⚠ a first listing that is 404 fails the read and retires nothing", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture);

    mail.remove("m-sent-1");
    const mark = graph.journal.length;
    graph.failNext({ path: /^\/v1\.0\/me\/mailFolders$/ }, { status: 404, body: { error: { code: "ErrorItemNotFound", message: "The specified object was not found in the store." } } }, 1_000);
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 1 });

    // `fatal`: read once, not retried.
    expect(graph.journal.slice(mark).filter((request) => request.path === "/v1.0/me/mailFolders")).toHaveLength(1);
    expect(await rowsOf(fixture)).toEqual(before);
  }, 240_000);

  it("a message with no usable date keeps its old file byte for byte while the others update and the read completes", async () => {
    const fixture = await aConnectedVault();
    await readAt(fixture, T0);
    const before = await rowsOf(fixture);

    replace("m-clients-1", { changeKey: "ck-undated", raw: { receivedDateTime: "31/02/2026", sentDateTime: null } });
    mail.message("m-sent-1").changeKey = "ck-sent-moved";
    expect(await readAt(fixture, T0 + 7 * HOURS)).toMatchObject({ failedReads: 0 });

    const after = await rowsOf(fixture);
    expect(rowOf(after, "m-clients-1")).toEqual(rowOf(before, "m-clients-1"));
    expect(rowOf(after, "m-sent-1")?.source_version).toBe(outlookMessageVersion("ck-sent-moved", "Sent Items"));
    expect(after).toHaveLength(before.length);
    expect(await stateOf(fixture)).toBe("active");
  }, 120_000);
});
