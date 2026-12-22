import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { connectWithTokenResponseSchema } from "@moat8/contract";
import { afterAll, afterEach, beforeAll, expect } from "vitest";
import { it } from "../support/test-parts.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { CREDENTIAL_CIPHER, type CredentialCipher } from "../../src/modules/connections/credential-cipher.js";
import { TelegramStoreRepository } from "../../src/modules/connections/telegram-store.repository.js";
import { defineTelegramSource } from "../../src/modules/ingestion/sources/telegram/telegram.js";
import { parseTelegramAttachment } from "../../src/modules/ingestion/sources/telegram/attachment-codec.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import { ReconciliationService } from "../../src/modules/vault/reconciliation.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import type { Converted, Converter } from "../../src/platform/converter/index.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount, type TestAccountFixture } from "../support/account-fixture.js";
import { readVault, refreshWith, quickLadder, runtimeFrom } from "../support/bounded-refresh.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { startFakeTelegram, type FakeTelegram, type FakeBot } from "../support/fake-telegram.js";
import { collectEveryGroup } from "../support/telegram-gate.js";
import { bootApi, postAsBrowser, TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi } from "../support/sign-in.js";

const CHAT = { id: -123456789, type: "group", title: "Combined attachment proof" };
const PERSON = { id: 5550000002, is_bot: false, first_name: "Synthetic Reader" };
const PDF = "application/pdf", XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
interface File { source_object_id: string; kind: string; path: string; content_hash: string | null; source_version: string | null; unretrievable_code: string | null }
interface Fixture { account: TestAccountFixture; bot: FakeBot; connection: string }

// Existing boot/account/provider/refresh/store harness only: these are composed lifecycle checks.
describeIntegration("Telegram attachments combined lifecycle proof", () => {
  const schema = useIntegrationSchema();
  let api: TestApi, google: FakeGoogle, telegram: FakeTelegram, refresh: RefreshService;
  let conversions = 0, clock = Date.now(), sequence = 7000099000;
  let book: Converted = { kind: "converted", artifacts: [{ key: "sheet", title: "Sheet", ext: "csv", text: "value\n42\n" }] };
  const converter: Converter = { async convert(input) {
    conversions++;
    if (input.bytes[0] === 255) return { kind: "refused", reason: "encrypted" };
    return input.mime === XLSX ? book : { kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "Converted synthetic document\n" }] };
  } };
  /** Production's 500-day pass unless a test shrinks it to show the same paging in a dozen days. */
  function usePlugin(daysPerPass?: number) {
    Object.assign(api.app.get(SourceRegistry).require("telegram"),
      defineTelegramSource(telegram.endpoints, TEST_PUBLIC_ORIGIN, converter, daysPerPass === undefined ? {} : { daysPerPass }));
  }
  async function boot(daysPerPass?: number) {
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    usePlugin(daysPerPass);
    telegram.routeWebhooks(TEST_PUBLIC_ORIGIN, api.baseUrl);
    refresh = refreshWith(api.app, quickLadder());
  }
  beforeAll(async () => { google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET); telegram = await startFakeTelegram(); await boot(); }, 60_000);
  afterEach(() => { telegram.resetCalls(); conversions = 0; });
  afterAll(async () => { await api?.close(); await telegram?.close(); await google?.close(); });
  async function fixture(): Promise<Fixture> {
    api.resetRegistrationLimit();
    const account = await createTestAccount({ api, google, schema, identity: { sub: `proof-${newUuidV7()}`, email: `proof-${newUuidV7()}@example.test` } });
    const bot = telegram.addBot({ id: ++sequence, username: `combined_${sequence}_bot` });
    const response = await fetch(`${api.baseUrl}/api/dashboard/connections/token`, { method: "POST", headers: { origin: TEST_PUBLIC_ORIGIN,
      cookie: `session=${account.browser.session}; session_csrf=${account.browser.csrf}`, "content-type": "application/json", "x-moat8-vault": account.browser.vault!, [CSRF_HEADER]: account.browser.csrf! },
      body: JSON.stringify({ source_type: "telegram", config: {}, token: bot.token }) });
    expect(response.status).toBe(201);
    const connection = connectWithTokenResponseSchema.parse(await response.json()).connection_id;
    await collectEveryGroup({ baseUrl: api.baseUrl, fixture: account, connectionId: connection });
    telegram.resetCalls(); conversions = 0;
    return { account, bot, connection };
  }
  function message(id: number, day: string, fields: Record<string, unknown>) {
    return { message: { message_id: id, date: Date.parse(`${day}T08:00:00Z`) / 1000, chat: CHAT, from: PERSON, ...fields } };
  }
  async function deliver(f: Fixture, ...updates: Record<string, unknown>[]) {
    for (const update of updates) telegram.post(f.bot.id, update);
    expect(await telegram.deliverPending(f.bot.id)).toEqual(updates.map(() => 200));
  }
  const document = (file: string, unique: string, name = "report.pdf", mime = PDF) => ({ file_id: file, file_unique_id: unique, file_name: name, mime_type: mime });
  async function read(f: Fixture, selected = refresh) {
    const at = new Date(clock += 360_000);
    await api.app.get(PulseService).pulse(f.account.scope, { manifestVersion: null }, at);
    expect(await readVault(selected, f.account.scope, at)).toMatchObject({ kind: "refreshed", failedReads: 0, skippedByInterval: 0 });
  }
  const files = async (f: Fixture) => (await schema.query<File>("select source_object_id,kind,path,content_hash,source_version,unretrievable_code from manifest_files where connection_id=$1 order by source_object_id,kind", [f.connection])).rows;
  async function bytes(f: Fixture, file: File): Promise<Buffer> {
    const opened = await api.app.get(DeliveryBufferService).open(f.account.scope, file.content_hash!);
    expect(opened, file.path).toBeDefined();
    return Buffer.from(await new Response(opened!.body).arrayBuffer());
  }
  async function evict(f: Fixture) {
    await schema.query("update buffer_objects set expires_at=now()-interval '1 day' where vault_id=$1", [f.account.scope.vaultId]);
    await api.app.get(DeliveryBufferService).sweep(new Date(), { limit: 10000 });
  }
  async function repair(f: Fixture, file: File) {
    const outcome = await refresh.prepareUnit(f.account.scope, { connectionId: f.connection, sourceType: "telegram", sourceObjectId: file.source_object_id, kind: file.kind }, new Date(clock));
    expect(outcome.kind).toBe("read");
  }

  it("excludes only the observed HTML occurrence and cold-renders its day without a missing child", async () => {
    const f = await fixture();
    telegram.setFile(f.bot.id, "policy-file", { uniqueId: "policy-family", bytes: new Uint8Array([1]) });
    await deliver(f,
      message(1, "2026-03-04", { caption: "Caption survives exclusion", document: document("policy-file", "policy-family") }),
      message(2, "2026-03-05", { caption: "Sibling survives", document: document("policy-file", "policy-family") }));
    await read(f);
    const before = await files(f), children = before.filter(row => row.kind === "uploaded_file");
    for (const day of before.filter(row => row.kind === "telegramDay")) expect(day.source_version).not.toBeNull();
    const removed = children.find(row => parseTelegramAttachment({ sourceObjectId: row.source_object_id, kind: row.kind })!.messageId === 1)!;
    const sibling = children.find(row => row !== removed)!, siblingBytes = await bytes(f, sibling);
    const edited = message(1, "2026-03-04", { caption: "Caption survives exclusion", document: document("policy-file", "policy-family", "page.XHTML", PDF) }).message;
    await deliver(f, { edited_message: { ...edited, edit_date: 2_000_000_001 } });
    telegram.resetCalls(); await read(f);
    const current = await files(f), day = current.find(row => row.kind === "telegramDay" && row.path.includes("2026-03-04"))!;
    expect(current.filter(row => row.kind === "uploaded_file")).toEqual([sibling]);
    expect(await bytes(f, sibling)).toEqual(siblingBytes);
    expect(day.source_version).not.toBeNull();
    const text = (await bytes(f, day)).toString();
    expect(text).toContain("Caption survives exclusion");
    expect(text).toContain("format excluded");
    expect(text).not.toContain(removed.path.split("/").at(-1));
    expect(text).not.toMatch(/Attachment file:|Waiting for attachment processing/);
    expect(telegram.callsTo("getFile")).toHaveLength(0);
    await read(f); expect(await files(f)).toEqual(current);
    await evict(f); telegram.resetCalls(); await repair(f, day);
    expect((await bytes(f, day)).toString()).toBe(text);
    expect(telegram.calls).toHaveLength(0);
    expect(await files(f)).toEqual(current);
    await repair(f, removed); expect(await files(f)).toEqual(current);
    const gone = await f.account.client.post("/api/device/prepare", { paths: [removed.path] });
    expect(gone.status).toBe(200); expect(await gone.json()).toMatchObject({ results: [{ outcome: "gone" }] });
  }, 30_000);

  it("refuses cold child repair for MIME-only HTML without deleting or reopening ordinary progress", async () => {
    const f = await fixture();
    telegram.setFile(f.bot.id, "cold-policy", { uniqueId: "cold-policy-family", bytes: Buffer.from('{"kept":true}\n') });
    await deliver(f, message(1, "2026-03-04", { caption: "Cold parent caption", document: document("cold-policy", "cold-policy-family", "notes.txt", "text/plain") }));
    await read(f);
    const child = (await files(f)).find(row => row.kind === "uploaded_file")!;
    const old = await bytes(f, child);
    const edited = message(1, "2026-03-04", { caption: "Cold parent caption", document: document("cold-policy", "cold-policy-family", "notes.txt", "Text/Html; charset=UTF-8") }).message;
    await deliver(f, { edited_message: { ...edited, edit_date: 2_000_000_001 } });
    const state = () => schema.query("select cursor from connections where id=$1", [f.connection]);
    const progress = await state();
    const edges = () => schema.query("select parent_file_id,child_file_id from manifest_file_memberships order by parent_file_id,child_file_id");
    const ownership = await edges();
    await evict(f); telegram.resetCalls(); await repair(f, child);
    const refused = (await files(f)).find(row => row.source_object_id === child.source_object_id)!;
    expect(refused).toMatchObject({ path: child.path, content_hash: child.content_hash, unretrievable_code: "refused_by_source" });
    const unavailable = await f.account.client.post("/api/device/prepare", { paths: [child.path] });
    expect(unavailable.status).toBe(200); expect(await unavailable.json()).toMatchObject({ results: [{ outcome: "unretrievable" }] });
    expect(telegram.calls).toHaveLength(0); expect(await state()).toEqual(progress); expect(await edges()).toEqual(ownership);
    const day = (await files(f)).find(row => row.kind === "telegramDay")!;
    await repair(f, day);
    const text = (await bytes(f, (await files(f)).find(row => row.source_object_id === day.source_object_id)!)).toString();
    expect(text).toContain("Cold parent caption"); expect(text).toContain("format excluded"); expect(text).not.toContain("Attachment file:");
    expect((await files(f)).some(row => row.source_object_id === child.source_object_id)).toBe(true);
    await read(f);
    expect((await files(f)).some(row => row.source_object_id === child.source_object_id)).toBe(false);
    expect(old.toString()).toBe('{"kept":true}\n');
  }, 30_000);

  it("keeps a supported saved document when only the download response becomes HTML", async () => {
    const f = await fixture();
    telegram.setFile(f.bot.id, "response-policy", { uniqueId: "response-policy-family", bytes: Buffer.from("retained bytes\n") });
    await deliver(f, message(1, "2026-03-04", { document: document("response-policy", "response-policy-family", "data.txt", "text/plain") }));
    await read(f);
    const saved = (await files(f)).find(row => row.kind === "uploaded_file")!, original = await bytes(f, saved);
    telegram.setFile(f.bot.id, "response-policy", { uniqueId: "response-policy-family", bytes: Buffer.from("<html>login</html>"), mime: "text/html; charset=utf-8" });
    await evict(f); telegram.resetCalls(); await repair(f, saved);
    expect((await files(f)).find(row => row.source_object_id === saved.source_object_id)).toEqual(saved);
    expect(telegram.callsTo("getFile")).toHaveLength(1); expect(conversions).toBe(0);
    telegram.setFile(f.bot.id, "response-policy", { uniqueId: "response-policy-family", bytes: original });
    await repair(f, saved); expect(await bytes(f, saved)).toEqual(original);
  }, 30_000);

  it.each(["received", "row", "owners", "config", "episode", "Prepare"] as const)("preserves an HTML candidate when %s changes before final landing", async change => {
    const f = await fixture();
    telegram.setFile(f.bot.id, "stale-policy", { uniqueId: "stale-policy-family", bytes: new Uint8Array([1]) });
    await deliver(f, message(1, "2026-03-04", { document: document("stale-policy", "stale-policy-family") }));
    await read(f);
    const target = (await files(f)).find(row => row.kind === "uploaded_file")!;
    const edited = (name: string, at: number) => ({ edited_message: { ...message(1, "2026-03-04", { document: document("stale-policy", "stale-policy-family", name) }).message, edit_date: at } });
    await deliver(f, edited("excluded.htm", 2_000_000_001));
    telegram.setFile(f.bot.id, "stale-neighbor", { uniqueId: "stale-neighbor-family", bytes: new Uint8Array([2]) });
    await deliver(f, message(2, "2026-03-04", { caption: "Supported neighbor", document: document("stale-neighbor", "stale-neighbor-family") }));
    const held = telegram.holdNext("downloadFile"), at = new Date(clock += 360_000);
    await api.app.get(PulseService).pulse(f.account.scope, { manifestVersion: null }, at);
    const running = readVault(refresh, f.account.scope, at).then(value => ({ value }), (error: unknown) => ({ error }));
    await held.reached;
    try {
      // Early portions may render text, but may never delete the policy candidate.
      expect((await files(f)).find(row => row.source_object_id === target.source_object_id)).toEqual(target);
      if (change === "received") await deliver(f, edited("current.pdf", 2_000_000_002));
      if (change === "row") await schema.query("update manifest_files set path=path||'.new' where connection_id=$1 and source_object_id=$2", [f.connection, target.source_object_id]);
      if (change === "owners") await schema.query("delete from manifest_file_memberships where child_file_id in (select id from manifest_files where connection_id=$1 and source_object_id=$2)", [f.connection, target.source_object_id]);
      if (change === "config") await schema.query("update connections set config=$2::jsonb where id=$1", [f.connection, JSON.stringify({ changed: true })]);
      if (change === "episode") await schema.query("update connections set connected_at=connected_at+interval '1 second' where id=$1", [f.connection]);
      if (change === "Prepare") { await evict(f); await repair(f, target); }
    } finally { held.release(); }
    await running;
    const retained = (await files(f)).find(row => row.source_object_id === target.source_object_id)!;
    expect(retained).toBeDefined(); expect(retained.content_hash).toBe(target.content_hash);
    expect(retained.path).toBe(change === "row" ? `${target.path}.new` : target.path);
    if (change === "Prepare") expect(retained.unretrievable_code).toBe("refused_by_source");
  }, 30_000);

  it.each([400, 401])("retains observed HTML when a neighboring document leaves the read incomplete (%s)", async status => {
    const f = await fixture();
    telegram.setFile(f.bot.id, "incomplete-policy", { uniqueId: "incomplete-policy-family", bytes: new Uint8Array([1]) });
    await deliver(f, message(1, "2026-03-04", { document: document("incomplete-policy", "incomplete-policy-family") }));
    await read(f);
    const target = (await files(f)).find(row => row.kind === "uploaded_file")!;
    await deliver(f, { edited_message: { ...message(1, "2026-03-04", { document: document("incomplete-policy", "incomplete-policy-family", "page.html") }).message, edit_date: 2_000_000_001 } },
      message(2, "2026-03-04", { document: document("unavailable-neighbor", "unavailable-family") }));
    telegram.failNext({ method: "getFile", status });
    const at = new Date(clock += 360_000);
    await api.app.get(PulseService).pulse(f.account.scope, { manifestVersion: null }, at);
    await readVault(refresh, f.account.scope, at);
    expect((await files(f)).find(row => row.source_object_id === target.source_object_id)).toEqual(target);
  }, 30_000);

  it("withholds observed HTML deletion authority when a received read is cancelled after additive portions", async () => {
    const f = await fixture();
    telegram.setFile(f.bot.id, "cancel-policy", { uniqueId: "cancel-policy-family", bytes: new Uint8Array([1]) });
    await deliver(f, message(1, "2026-03-04", { document: document("cancel-policy", "cancel-policy-family") }));
    await read(f);
    const target = (await files(f)).find(row => row.kind === "uploaded_file")!;
    await deliver(f, { edited_message: { ...message(1, "2026-03-04", { document: document("cancel-policy", "cancel-policy-family", "page.htm") }).message, edit_date: 2_000_000_001 } },
      message(2, "2026-03-04", { document: document("cancel-neighbor", "cancel-neighbor-family") }));
    telegram.setFile(f.bot.id, "cancel-neighbor", { uniqueId: "cancel-neighbor-family", bytes: new Uint8Array([2]) });
    const episode = (await schema.query<{ connected_at: Date }>("select connected_at from connections where id=$1", [f.connection])).rows[0]!.connected_at;
    const abort = new AbortController(), held = telegram.holdNext("downloadFile");
    let portions = 0;
    const running = runtimeFrom(api.app, quickLadder()).read(f.account.scope, { connectionId: f.connection, signal: abort.signal,
      store: async file => { if (file.content !== undefined && file.object.contentHash !== undefined) await api.app.get(DeliveryBufferService).store(f.account.scope, file.object.contentHash, file.content); },
      landPortion: async (objects, memberships, guard, silentVersions) => {
        portions++;
        return (await api.app.get(ReconciliationService).reconcilePortion(f.account.scope, f.connection, objects, episode, memberships, guard, silentVersions)).refusal !== "connection-is-no-longer-live";
      } });
    await Promise.race([held.reached, running.then(() => { throw new Error("read finished before the held download"); })]);
    try { abort.abort(new Error("test cancellation")); } finally { held.release(); }
    const outcome = await running;
    expect(portions).toBeGreaterThan(0);
    if (outcome.enumeration.result.outcome === "completed") expect(outcome.enumeration.result.fileExclusions).toBeUndefined();
    expect((await files(f)).find(row => row.source_object_id === target.source_object_id)).toEqual(target);
  }, 30_000);

  it.each([true, false])("excludes only proven historical workbook derivatives (complete proof: %s)", async complete => {
    const f = await fixture(), other = await fixture();
    book = { kind: "converted", artifacts: [{ key: "alpha", title: "Alpha", ext: "csv", text: "a\n1\n" }, { key: "beta", title: "Beta", ext: "csv", text: "b\n2\n" }] };
    for (const item of [f, other]) {
      telegram.setFile(item.bot.id, "policy-book", { uniqueId: "policy-book-family", bytes: new Uint8Array([1]) });
      await deliver(item, message(1, "2026-03-04", { document: document("policy-book", "policy-book-family", "book.xlsx", XLSX) }),
        message(2, "2026-03-05", { document: document("policy-book", "policy-book-family", "sibling.xlsx", XLSX) }));
      await read(item);
    }
    const before = await files(f), otherBefore = await files(other);
    const own = before.filter(row => row.kind === "spreadsheet_tab" && parseTelegramAttachment({ sourceObjectId: row.source_object_id, kind: row.kind })!.messageId === 1);
    if (!complete) await schema.query("update manifest_files set source_version=null where connection_id=$1 and source_object_id=$2", [f.connection, own[0]!.source_object_id]);
    await deliver(f, { edited_message: { ...message(1, "2026-03-04", { caption: "Workbook caption survives", document: document("policy-book", "policy-book-family", "book.xlsx", "application/xhtml+xml") }).message, edit_date: 2_000_000_001 } });
    telegram.resetCalls(); await read(f);
    const current = await files(f), sheets = current.filter(row => row.kind === "spreadsheet_tab");
    expect(sheets).toHaveLength(complete ? 2 : 4);
    for (const sibling of before.filter(row => row.kind === "spreadsheet_tab" && !own.includes(row))) expect(sheets).toContainEqual(sibling);
    expect(await files(other)).toEqual(otherBefore); expect(telegram.callsTo("getFile")).toHaveLength(0);
    expect((await bytes(f, current.find(row => row.kind === "telegramDay" && row.path.includes("2026-03-04"))!)).toString()).not.toContain("Attachment file:");
  }, 30_000);

  it("lands common CSV/XML/YAML/code text in occurrence files and repairs the saved new modes", async () => {
    const f = await fixture();
    const samples = [
      { name: "rows.csv", mime: "text/csv", data: Buffer.from('\ufeffa,b\r\n"x,y",2\r\n'), text: '\ufeffa,b\r\n"x,y",2\r\n', mode: "csv" },
      { name: "config.yaml", mime: "application/yaml; charset=windows-1251", data: Buffer.from([0xcf, 0x0a]), text: "П\n", mode: "text" },
      { name: "data.xml", mime: "text/xml", data: Buffer.from("\ufeff<root/>\n", "utf16le"), text: "\ufeff<root/>\n", mode: "text" },
      { name: "code.ts", mime: "application/octet-stream", data: Buffer.from("const x = 1;\n"), text: "const x = 1;\n", mode: "text" },
      { name: "Makefile", mime: "application/octet-stream", data: Buffer.from("all:\n\t@echo ok\n"), text: "all:\n\t@echo ok\n", mode: "text" },
    ];
    for (const [index, sample] of samples.entries()) {
      telegram.setFile(f.bot.id, `common-${index}`, { uniqueId: `common-family-${index}`, bytes: sample.data });
      await deliver(f, message(index + 1, "2026-03-04", { caption: "Common text", document: document(`common-${index}`, `common-family-${index}`, sample.name, sample.mime) }));
    }
    await read(f);
    const before = await files(f), children = before.filter((row) => row.kind === "uploaded_file");
    expect(children).toHaveLength(samples.length); expect(conversions).toBe(0);
    for (const child of children) {
      const address = parseTelegramAttachment({ sourceObjectId: child.source_object_id, kind: child.kind })!;
      const sample = samples[address.messageId - 1]!;
      expect(address.mode).toBe(sample.mode);
      expect(child.path.endsWith(sample.mode === "csv" ? ".csv" : ".txt")).toBe(true);
      expect((await bytes(f, child)).toString()).toBe(sample.text);
    }
    const csv = children.find((child) => child.path.endsWith(".csv"))!;
    await evict(f); await repair(f, csv);
    expect((await bytes(f, csv)).toString()).toBe(samples[0]!.text);
    expect(await files(f)).toEqual(before); expect(conversions).toBe(0);
  }, 30_000);

  it("preserves JSON/HTML admission boundaries and message rendering", async () => {
    const f = await fixture();
    for (const [index, [name, mime]] of [["data.json", "text/plain"], ["page.html", "text/plain"], ["notes.txt", "application/json"], ["code.ts", "text/html"], ["binary.json", PDF]].entries()) {
      telegram.setFile(f.bot.id, `excluded-${index}`, { uniqueId: `excluded-family-${index}`, bytes: Buffer.from([1]) });
      await deliver(f, message(index + 1, "2026-03-04", { caption: `Preserved message ${index}`, document: document(`excluded-${index}`, `excluded-family-${index}`, name!, mime!) }));
    }
    await read(f);
    const current = await files(f), children = current.filter((row) => row.kind === "uploaded_file");
    expect(children).toHaveLength(1);
    expect(parseTelegramAttachment({ sourceObjectId: children[0]!.source_object_id, kind: "uploaded_file" })).toMatchObject({ messageId: 5, mode: "pdf" });
    expect(telegram.callsTo("getFile")).toHaveLength(1);
    const text = (await bytes(f, current.find((row) => row.kind === "telegramDay")!)).toString();
    for (let n = 0; n < 5; n++) expect(text).toContain(`Preserved message ${n}`);
    expect(text).toContain("Unsupported attachment format");
  }, 30_000);

  it("keeps old TXT identity/path/hash/ownership on malformed text and restores it, including saved-mode Prepare", async () => {
    const f = await fixture(), original = Buffer.from("\ufeffvalid text\n");
    telegram.setFile(f.bot.id, "text-history", { uniqueId: "text-history-family", bytes: original });
    await deliver(f, message(1, "2026-03-04", { document: document("text-history", "text-history-family", "original.txt", "text/plain") }));
    await read(f);
    const saved = (await files(f)).find((row) => row.kind === "uploaded_file")!;
    const ownership = () => schema.query("select parent_file_id,child_file_id from manifest_file_memberships order by parent_file_id,child_file_id");
    const beforeOwnership = await ownership();
    telegram.setFile(f.bot.id, "text-history", { uniqueId: "text-history-family", bytes: Buffer.from([0xff]) });
    const edited = (name: string, date: number, mime = "text/plain") => ({ edited_message: { ...message(1, "2026-03-04", { document: document("text-history", "text-history-family", name, mime) }).message, edit_date: date } });
    await deliver(f, edited("renamed.txt", 2_000_000_001, "text/plain; charset=utf-8"));
    await evict(f); await repair(f, saved);
    expect((await files(f)).find((row) => row.source_object_id === saved.source_object_id)).toMatchObject({ path: saved.path, content_hash: saved.content_hash });
    expect(await ownership()).toEqual(beforeOwnership);
    await read(f);
    const refused = (await files(f)).find((row) => row.source_object_id === saved.source_object_id)!;
    expect(refused).toMatchObject({ path: saved.path, content_hash: saved.content_hash, unretrievable_code: "refused_by_source" });
    expect(await ownership()).toEqual(beforeOwnership);
    telegram.setFile(f.bot.id, "text-history", { uniqueId: "text-history-family", bytes: original });
    await deliver(f, edited("original.txt", 2_000_000_002)); await read(f);
    const recovered = (await files(f)).find((row) => row.source_object_id === saved.source_object_id)!;
    expect(recovered).toMatchObject({ path: saved.path, content_hash: saved.content_hash, unretrievable_code: null });
    await deliver(f, edited("current.xml", 2_000_000_003));
    const beforePrepare = await files(f);
    await evict(f); await repair(f, recovered);
    expect(await bytes(f, recovered)).toEqual(original);
    expect(await files(f)).toEqual(beforePrepare);
    expect(await ownership()).toEqual(beforeOwnership);
  }, 30_000);

  it("does not reuse a text family across incompatible charset hints", async () => {
    const f = await fixture();
    telegram.setFile(f.bot.id, "charset-family", { uniqueId: "charset-family", bytes: Buffer.from("A\n") });
    await deliver(f, message(1, "2026-03-04", { document: document("charset-family", "charset-family", "first.csv", "text/csv; charset=utf-8") }));
    await read(f);
    const saved = (await files(f)).find((row) => row.kind === "uploaded_file")!;
    await deliver(f, message(2, "2026-03-05", { document: document("charset-family", "charset-family", "second.csv", "text/csv; charset=unknown") }));
    await read(f);
    const current = await files(f);
    expect(current.find((row) => row.source_object_id === saved.source_object_id)).toEqual(saved);
    expect(current.find((row) => row.kind === "uploaded_file" && parseTelegramAttachment({ sourceObjectId: row.source_object_id, kind: row.kind })?.messageId === 2)).toMatchObject({ content_hash: null, unretrievable_code: "refused_by_source" });
    expect(telegram.callsTo("getFile")).toHaveLength(2);
  }, 30_000);

  it("preserves legacy JSON response bytes instead of reusing another text occurrence's decoded output", async () => {
    const f = await fixture(), raw = Buffer.from([0xcf]);
    telegram.setFile(f.bot.id, "strict-handle", { uniqueId: "response-family", bytes: raw });
    await deliver(f, message(1, "2026-03-04", { document: document("strict-handle", "response-family", "first.txt", "text/plain; charset=windows-1251") }));
    await read(f);
    const first = (await files(f)).find((row) => row.kind === "uploaded_file")!;
    expect((await bytes(f, first)).toString()).toBe("П");
    telegram.setFile(f.bot.id, "legacy-handle", { uniqueId: "response-family", bytes: raw, mime: "application/json; charset=unknown" });
    await deliver(f, message(2, "2026-03-05", { document: document("legacy-handle", "response-family", "second.txt", "text/plain; charset=windows-1251") }));
    await read(f);
    const second = (await files(f)).find((row) => row.kind === "uploaded_file" && parseTelegramAttachment({ sourceObjectId: row.source_object_id, kind: row.kind })?.messageId === 2)!;
    expect(await bytes(f, second)).toEqual(raw);
    expect(telegram.callsTo("getFile")).toHaveLength(2);
  }, 30_000);

  it("revisits retained descriptors from revision1 without changing old mode addresses or downloading placeholders", async () => {
    const f = await fixture();
    for (const [id, name] of [[1, "old.txt"], [2, "new.csv"]] as const) {
      telegram.setFile(f.bot.id, `adopt-${id}`, { uniqueId: `adopt-family-${id}`, bytes: Buffer.from("a\n1\n") });
      await deliver(f, message(id, "2026-03-04", { document: document(`adopt-${id}`, `adopt-family-${id}`, name, "application/octet-stream") }));
    }
    await deliver(f, message(3, "2026-03-04", { text: "Historical retained message" }));
    const group = (await schema.query<{ group_id: string }>("select group_id from telegram_messages where connection_id=$1 and message_id=3", [f.connection])).rows[0]!;
    await schema.db.transaction(async (tx) => {
      const writer = await new TelegramStoreRepository(tx, api.app.get<CredentialCipher>(CREDENTIAL_CIPHER)).openForReceiving(f.account.scope, f.connection);
      expect(await writer!.storeEdit({ groupId: group.group_id, chatId: CHAT.id, messageId: 3, topicId: null, inForum: false,
        sentAt: new Date("2026-03-04T08:00:00Z"), day: "2026-03-04", kind: "content", held: false, familyKey: null,
        editedAt: new Date("2030-01-01T00:00:00Z"), document: JSON.stringify({ v: 1, caption: "Historical placeholder", media: { kind: "document", file_name: "legacy.csv" } }),
      })).toBe(true);
    });
    await read(f);
    const before = await files(f), old = before.find((row) => row.path.endsWith(".txt"))!, csv = before.find((row) => row.path.endsWith(".csv"))!;
    await schema.query("delete from manifest_files where connection_id=$1 and source_object_id=$2", [f.connection, csv.source_object_id]);
    await schema.query("update manifest_files set source_version=replace(replace(source_version,'tgav1:2:','tgav1:1:'),'tgp1:2:','tgp1:1:') where connection_id=$1", [f.connection]);
    const cursor = `tgc1:${Buffer.from(JSON.stringify({ revision: "1", since: "9223372036854775807", scanCeiling: "9223372036854775807" })).toString("base64url")}`;
    await schema.query("update connections set cursor=$2 where id=$1", [f.connection, cursor]);
    telegram.resetCalls(); await read(f);
    const adopted = await files(f);
    expect(adopted.find((row) => row.source_object_id === old.source_object_id)).toMatchObject({ path: old.path, content_hash: old.content_hash });
    expect(adopted.find((row) => row.source_object_id === csv.source_object_id)).toMatchObject({ path: csv.path, content_hash: csv.content_hash });
    expect(adopted.find((row) => row.source_object_id === old.source_object_id)!.source_version).toMatch(/^tgav1:2:txt:/);
    expect(adopted.find((row) => row.kind === "telegramDay")!.source_version).toMatch(/^tgp1:2:/);
    expect(telegram.callsTo("getFile")).toHaveLength(2);
    expect(adopted.filter((row) => row.kind === "uploaded_file")).toHaveLength(2);
    expect((await bytes(f, adopted.find((row) => row.kind === "telegramDay")!)).toString()).toContain("legacy.csv");
  }, 30_000);

  it("keeps TXT and Markdown bytes exact and renders hostile names as literal final leaves", async () => {
    const f = await fixture(), original = Buffer.from([0xef, 0xbb, 0xbf, 0xc3, 0xa9, 0x41, 10]);
    telegram.setFile(f.bot.id, "original-txt", { uniqueId: "original-txt-family", bytes: original });
    telegram.setFile(f.bot.id, "original-md", { uniqueId: "original-md-family", bytes: original });
    await deliver(f,
      message(1, "2026-03-04", { caption: "Text bytes", document: document("original-txt", "original-txt-family", "a`[b]\n.txt", "text/plain") }),
      message(2, "2026-03-04", { caption: "Markdown bytes", document: document("original-md", "original-md-family", "a`[b]\n.md", "text/markdown") }));
    await read(f);
    const current = await files(f), children = current.filter((row) => row.kind === "uploaded_file");
    expect(children).toHaveLength(2); expect(conversions).toBe(0);
    const day = current.find((row) => row.kind === "telegramDay")!, rendered = (await bytes(f, day)).toString();
    for (const child of children) {
      expect(await bytes(f, child)).toEqual(original);
      expect(rendered).toContain(child.path.split("/").at(-1)!);
      expect(child.path).not.toMatch(/[\n\r\0]/);
    }
    expect(JSON.stringify(current) + rendered).not.toContain("original-txt");
    expect(JSON.stringify(current) + rendered).not.toContain("original-md");
  }, 30_000);

  it("renders unsupported filenames with dangerous direction controls as data", async () => {
    const f = await fixture();
    await deliver(f, message(1, "2026-03-04", { caption: "Useful text survives unsupported metadata", document: document("unsupported-file", "unsupported-family", "bad\u202e`[name].exe", "application/octet-stream") }));
    await read(f);
    const day = (await files(f)).find((row) => row.kind === "telegramDay")!, text = (await bytes(f, day)).toString();
    expect(text).toContain("Useful text survives unsupported metadata"); expect(text).toContain("Unsupported attachment format");
    expect(text).not.toMatch(/[\u202a-\u202e\u2066-\u2069]/); expect(telegram.callsTo("getFile")).toHaveLength(0); expect(conversions).toBe(0);
  }, 30_000);

  it.each(["replace", "disconnect-reconnect"])("fences old binary-download results across %s", async (action) => {
    const f = await fixture();
    telegram.setFile(f.bot.id, "episode-file", { uniqueId: "episode-family", bytes: new Uint8Array([1]) });
    await deliver(f, message(1, "2026-03-04", { caption: "Original episode", document: document("episode-file", "episode-family") }));
    const held = telegram.holdNext("downloadFile"), at = new Date(clock += 360_000);
    await api.app.get(PulseService).pulse(f.account.scope, { manifestVersion: null }, at);
    const old = readVault(refresh, f.account.scope, at).then((value) => ({ value }), (error: unknown) => ({ error }));
    await held.reached;
    try {
      if (action === "disconnect-reconnect") {
        expect((await postAsBrowser(api, `/api/dashboard/connections/${f.connection}/disconnect`, f.account.browser)).status).toBe(200);
      }
      const token = telegram.revoke(f.bot.id);
      expect((await postAsBrowser(api, `/api/dashboard/connections/${f.connection}/token`, f.account.browser, { token })).status).toBe(200);
    } finally { held.release(); }
    await old;
    expect((await files(f)).filter((row) => row.kind === "uploaded_file")).toHaveLength(0);
    if (action === "disconnect-reconnect") {
      expect((await schema.query("select 1 from telegram_messages where connection_id=$1", [f.connection])).rows).toHaveLength(0);
      await collectEveryGroup({ baseUrl: api.baseUrl, fixture: f.account, connectionId: f.connection });
      await deliver(f, message(2, "2026-03-05", { text: "New episode only" }));
    }
    await read(f);
    const current = await files(f);
    if (action === "replace") expect(current.filter((row) => row.kind === "uploaded_file")).toHaveLength(1);
    else {
      expect(current.filter((row) => row.kind === "uploaded_file")).toHaveLength(0);
      expect((await bytes(f, current.find((row) => row.kind === "telegramDay")!)).toString()).toContain("New episode only");
    }
  }, 30_000);

  it.each([400, 503, "dropped", "expired-path", "malformed"])("keeps download %s pending, preserves text/neighbors, and obtains a fresh path later", async (failure) => {
    const f = await fixture();
    telegram.setFile(f.bot.id, "matrix-file", { uniqueId: "matrix-family", bytes: new Uint8Array([1]) });
    await deliver(f, message(1, "2026-03-04", { caption: "Useful text survives download failure", document: document("matrix-file", "matrix-family") }),
      message(2, "2026-03-05", { text: "Independent successful neighbor" }));
    if (typeof failure === "number") telegram.failNext({ method: "getFile", status: failure });
    else if (failure === "dropped") telegram.dropConnection("getFile");
    else if (failure === "expired-path") telegram.failNext({ method: "downloadFile", status: 404 });
    else telegram.replyNext("getFile", { ok: true, result: {} });
    await read(f);
    const pending = await files(f);
    expect(pending.filter((row) => row.kind === "uploaded_file")).toHaveLength(0);
    const day = pending.find((row) => row.kind === "telegramDay" && row.path.includes("2026-03-04"))!;
    expect(day.source_version).toBeNull(); expect((await bytes(f, day)).toString()).toContain("Useful text survives download failure");
    expect((await bytes(f, pending.find((row) => row.path.includes("2026-03-05"))!)).toString()).toContain("Independent successful neighbor");
    expect(conversions).toBe(0);
    telegram.setFile(f.bot.id, "matrix-file", { uniqueId: "matrix-family", bytes: new Uint8Array([1]), path: "documents/new-path.pdf" });
    telegram.resetCalls(); await read(f);
    const child = (await files(f)).find((row) => row.kind === "uploaded_file")!;
    expect((await bytes(f, child)).toString()).toContain("Converted synthetic document");
    expect(telegram.callsTo("getFile")).toHaveLength(1); expect(telegram.callsTo("downloadFile")).toHaveLength(1);
  }, 30_000);

  it.each([401, 429])("passes download %s through the existing Runtime auth/throttle ladder", async (status) => {
    const f = await fixture();
    telegram.setFile(f.bot.id, "classified-file", { uniqueId: "classified-family", bytes: new Uint8Array([1]) });
    await deliver(f, message(1, "2026-03-04", { caption: "Durable text before classified download", document: document("classified-file", "classified-family") }));
    telegram.failNext({ method: "getFile", status, parameters: { retry_after: 1 } });
    const at = new Date(clock += 360_000);
    await api.app.get(PulseService).pulse(f.account.scope, { manifestVersion: null }, at);
    await readVault(refresh, f.account.scope, at);
    const current = await files(f), state = (await schema.query<{ state: string; last_read_outcome: string }>("select state,last_read_outcome from connections where id=$1", [f.connection])).rows[0]!;
    expect((await bytes(f, current.find((row) => row.kind === "telegramDay")!)).toString()).toContain("Durable text before classified download");
    if (status === 401) {
      expect(state).toMatchObject({ state: "needs_reconnect", last_read_outcome: "credentialStale" });
      expect(current.filter((row) => row.kind === "uploaded_file")).toHaveLength(0); expect(conversions).toBe(0);
    } else {
      expect(state.state).toBe("active"); expect(current.filter((row) => row.kind === "uploaded_file")).toHaveLength(1);
      expect(telegram.callsTo("getFile").length).toBeGreaterThanOrEqual(2); expect(conversions).toBe(1);
    }
  }, 30_000);

  it("reuses full books across groups/topics in reverse day order while keeping each occurrence name", async () => {
    const f = await fixture();
    book = { kind: "converted", artifacts: [{ key: "alpha", title: "Alpha", ext: "csv", text: "a\n1\n" }, { key: "beta", title: "Beta", ext: "csv", text: "b\n2\n" }] };
    telegram.setFile(f.bot.id, "reverse-book", { uniqueId: "reverse-family", bytes: new Uint8Array([1]) });
    await deliver(f, message(9, "2026-03-05", { document: document("reverse-book", "reverse-family", "later-name.xlsx", XLSX) }));
    await read(f);
    await deliver(f,
      message(9, "2026-03-01", { chat: { ...CHAT, id: -223456789, type: "supergroup", is_forum: true }, message_thread_id: 5, is_topic_message: true,
        document: document("reverse-book", "reverse-family", "earlier-name.xlsx", XLSX) }),
      message(9, "2026-03-02", { chat: { ...CHAT, id: -323456789, title: "Another group" }, document: document("reverse-book", "reverse-family", "other-name.xlsx", XLSX) }));
    await read(f);
    const current = await files(f), children = current.filter((row) => row.kind === "spreadsheet_tab");
    expect(children).toHaveLength(6); expect(new Set(children.map((row) => row.path)).size).toBe(6);
    for (const name of ["later-name", "earlier-name", "other-name"]) expect(children.filter((row) => row.path.includes(name))).toHaveLength(2);
    expect(children.filter((row) => /\/topics\/[^/]*__5\//.test(row.path))).toHaveLength(2);
    for (const day of current.filter((row) => row.kind === "telegramDay")) {
      const text = (await bytes(f, day)).toString();
      const own = children.filter((row) => row.path.split("/attachments/")[0] === day.path.split("/").slice(0, -1).join("/"));
      expect(own).toHaveLength(2);
      for (const child of own) expect(text).toContain(child.path.split("/").at(-1)!);
    }
    expect(conversions).toBe(1); expect(telegram.callsTo("getFile")).toHaveLength(1);
    telegram.setFile(f.bot.id, "separate-upload", { uniqueId: "independent-upload-family", bytes: new Uint8Array([1]) });
    await deliver(f, message(10, "2026-03-05", { document: document("separate-upload", "independent-upload-family", "independent.xlsx", XLSX) }));
    await read(f);
    expect(conversions).toBe(2); expect((await files(f)).filter((row) => row.kind === "spreadsheet_tab")).toHaveLength(8);
  }, 30_000);

  it.each(["Unicode", "controls"])("routes exact %s and empty sheet keys through Manifest and selected CSV repair", async (kind) => {
    const f = await fixture();
    const entropy = randomBytes(1024);
    const key = kind === "controls" ? "\n\t" : Array.from({ length: 512 }, (_, n) => String.fromCodePoint(0x100 + ((entropy[n * 2]! << 8 | entropy[n * 2 + 1]!) % 0x600))).join("");
    expect(Buffer.byteLength(key)).toBe(kind === "controls" ? 2 : 1024);
    book = { kind: "converted", artifacts: [{ key, title: "Unicode sheet", ext: "csv", text: "name,value\nUnicode,42\n" }, { key: "", title: "Empty key", ext: "csv", text: "empty,key\n1,2\n" }] };
    telegram.setFile(f.bot.id, "unicode-book", { uniqueId: "unicode-book-family", bytes: new Uint8Array([1]) });
    await deliver(f, message(1, "2026-03-04", { caption: "Actual sheet names", document: document("unicode-book", "unicode-book-family", "sheets.xlsx", XLSX) }));
    await read(f);
    const before = await files(f), children = before.filter((row) => row.kind === "spreadsheet_tab");
    expect(children).toHaveLength(2);
    expect(children.map((file) => parseTelegramAttachment({ sourceObjectId: file.source_object_id, kind: file.kind })!.key).sort()).toEqual(["", key].sort());
    for (const child of children) expect(Buffer.byteLength(child.source_object_id)).toBeLessThanOrEqual(2048);
    const original = new Map(await Promise.all(children.map(async (file) => [file.source_object_id, await bytes(f, file)] as const)));
    const day = before.find((row) => row.kind === "telegramDay")!, dayBytes = await bytes(f, day);
    for (const child of children) expect(dayBytes.toString()).toContain(child.path.split("/").at(-1)!);
    await evict(f); telegram.resetCalls(); conversions = 0;
    await repair(f, children[0]!);
    expect(await bytes(f, children[0]!)).toEqual(original.get(children[0]!.source_object_id));
    expect(await api.app.get(DeliveryBufferService).open(f.account.scope, children[1]!.content_hash!)).toBeUndefined();
    expect(await files(f)).toEqual(before);
    expect(telegram.callsTo("getFile")).toHaveLength(1); expect(conversions).toBe(1);
    await repair(f, children[1]!);
    expect(await bytes(f, children[1]!)).toEqual(original.get(children[1]!.source_object_id));
    telegram.resetCalls(); telegram.failEveryCall(500); const count = conversions;
    await repair(f, day);
    expect(await bytes(f, day)).toEqual(dayBytes); expect(telegram.calls).toHaveLength(0); expect(conversions).toBe(count);
  }, 30_000);

  it("cold-repairs occurrence 40 beyond the bounded family-witness prefix without changing sibling ownership", async () => {
    const f = await fixture();
    telegram.setFile(f.bot.id, "shared-handle", { uniqueId: "forty-occurrences", bytes: new Uint8Array([1]) });
    await deliver(f, ...Array.from({ length: 40 }, (_, n) => message(n + 1, "2026-03-04", { caption: `Own occurrence ${n + 1}`, document: document("shared-handle", "forty-occurrences", `own-${n + 1}.pdf`) })));
    await read(f);
    const before = await files(f), children = before.filter((row) => row.kind === "uploaded_file");
    expect(children).toHaveLength(40); expect(new Set(children.map((row) => row.path)).size).toBe(40);
    expect(new Set(children.map((row) => row.content_hash)).size).toBe(1);
    expect(conversions).toBe(1); expect(telegram.callsTo("getFile")).toHaveLength(1);
    const last = children.find((row) => parseTelegramAttachment({ sourceObjectId: row.source_object_id, kind: row.kind })!.messageId === 40)!;
    const original = await bytes(f, last);
    await evict(f); telegram.resetCalls(); conversions = 0;
    await repair(f, last);
    expect(await bytes(f, last)).toEqual(original); expect(await files(f)).toEqual(before);
    expect(telegram.callsTo("getFile")).toHaveLength(1); expect(conversions).toBe(1);
  }, 30_000);

  it.each(["pdf", "xlsx"].flatMap((format) => ["conversion", "metadata-size", "actual-size"].map((failure) => ({ format, failure }))))(
    "reproduces the durable $format $failure refusal after complete eviction without provider access", async ({ format, failure }) => {
    const f = await fixture();
    const payload = failure === "conversion" ? new Uint8Array([255]) : failure === "actual-size" ? new Uint8Array(20_971_521) : new Uint8Array([1]);
    telegram.setFile(f.bot.id, "refused-handle", { uniqueId: "refused-family", bytes: payload, ...(failure === "metadata-size" ? { reportedSize: 20_971_521 } : {}) });
    await deliver(f, message(1, "2026-03-04", { caption: "Keep useful text despite refusal",
      document: document("refused-handle", "refused-family", `report.${format}`, format === "xlsx" ? XLSX : PDF) }));
    await read(f);
    const before = await files(f), day = before.find((row) => row.kind === "telegramDay")!, original = await bytes(f, day);
    expect(original.toString()).toContain("Keep useful text despite refusal");
    expect(original.toString()).toMatch(/refus|20 MiB|limit/i);
    expect(original.toString()).not.toContain("Waiting for attachment processing");
    expect(original.toString()).toContain(format === "xlsx" && failure !== "conversion" ? "20 MiB" : "Attachment conversion refused");
    const refusal = before.find((row) => row.kind === "uploaded_file")!;
    expect(refusal).toMatchObject({ content_hash: null, unretrievable_code: failure === "conversion" ? "refused_by_source" : "too_large" });
    const calls = telegram.calls.length;
    const prepare = await f.account.client.post("/api/device/prepare", { paths: [refusal.path] });
    expect(prepare.status).toBe(200);
    expect(await prepare.json()).toMatchObject({ results: [{ path: refusal.path, outcome: "unretrievable", unretrievable_reason: refusal.unretrievable_code }] });
    expect(telegram.calls).toHaveLength(calls);
    if (format === "xlsx") {
      expect(before.filter((row) => row.kind === "spreadsheet_tab")).toHaveLength(0);
      expect(day.source_version).toBeNull();
      expect(parseTelegramAttachment({ sourceObjectId: refusal.source_object_id, kind: refusal.kind })?.original).toBe(true);
    }
    await evict(f); telegram.resetCalls(); telegram.failEveryCall(500); const count = conversions;
    await repair(f, day);
    expect(await bytes(f, day)).toEqual(original); expect(telegram.calls).toHaveLength(0); expect(conversions).toBe(count); expect(await files(f)).toEqual(before);
  }, 30_000);

  it("keeps an ambiguous workbook download pending without recording a permanent refusal", async () => {
    const f = await fixture();
    telegram.setFile(f.bot.id, "pending-book", { uniqueId: "pending-book-family", bytes: new Uint8Array([1]) });
    await deliver(f, message(1, "2026-03-04", { caption: "Useful text with an unavailable book", document: document("pending-book", "pending-book-family", "book.xlsx", XLSX) }));
    telegram.failNext({ method: "getFile", status: 400, description: "temporarily unavailable" });
    await read(f);
    const current = await files(f), day = current.find((row) => row.kind === "telegramDay")!;
    expect(current.filter((row) => row.kind === "uploaded_file" || row.kind === "spreadsheet_tab")).toHaveLength(0);
    expect(day.source_version).toBeNull();
    expect((await bytes(f, day)).toString()).toContain("Waiting for attachment processing");
    expect(conversions).toBe(0);
  }, 30_000);

  it("retires the original refusal after a successful book retry and reuses actual sheets including the empty key", async () => {
    const f = await fixture();
    telegram.setFile(f.bot.id, "retry-book", { uniqueId: "retry-book-family", bytes: new Uint8Array([255]) });
    await deliver(f, message(1, "2026-03-04", { document: document("retry-book", "retry-book-family", "book.xlsx", XLSX) }));
    await read(f);
    expect((await files(f)).filter((row) => row.kind === "uploaded_file")).toHaveLength(1);
    book = { kind: "converted", artifacts: [{ key: "", title: "Empty key", ext: "csv", text: "empty\n1\n" }, { key: "second", title: "Second", ext: "csv", text: "second\n2\n" }] };
    telegram.setFile(f.bot.id, "retry-book", { uniqueId: "retry-book-family", bytes: new Uint8Array([1]) });
    await read(f);
    const recovered = await files(f), day = recovered.find((row) => row.kind === "telegramDay")!;
    expect(recovered.filter((row) => row.kind === "uploaded_file")).toHaveLength(0);
    expect(recovered.filter((row) => row.kind === "spreadsheet_tab")).toHaveLength(2);
    expect(day.source_version).not.toBeNull();
    expect((await bytes(f, day)).toString()).not.toMatch(/refused|Waiting for attachment processing/);
    const attempts = conversions;
    await deliver(f, message(2, "2026-03-05", { document: document("retry-book", "retry-book-family", "forwarded.xlsx", XLSX) }));
    await read(f);
    expect(conversions).toBe(attempts);
    expect((await files(f)).filter((row) => row.kind === "spreadsheet_tab")).toHaveLength(4);
  }, 30_000);

  it("retires only the removed occurrence's refusal, preserving the sibling and its durable explanation", async () => {
    const f = await fixture();
    telegram.setFile(f.bot.id, "removed-book", { uniqueId: "removed-book-family", bytes: new Uint8Array([255]) });
    await deliver(f,
      message(1, "2026-03-04", { document: document("removed-book", "removed-book-family", "book.xlsx", XLSX) }),
      message(2, "2026-03-05", { document: document("removed-book", "removed-book-family", "sibling.xlsx", XLSX) }));
    await read(f);
    const original = await files(f), sibling = original.find((row) => row.kind === "uploaded_file" &&
      parseTelegramAttachment({ sourceObjectId: row.source_object_id, kind: row.kind })?.messageId === 2)!;
    expect(original.filter((row) => row.kind === "uploaded_file")).toHaveLength(2);
    await deliver(f, { edited_message: { ...message(1, "2026-03-04", { text: "Removed book" }).message, edit_date: 2_000_000_000 } });
    await read(f);
    const current = await files(f);
    expect(current.filter((row) => row.kind === "uploaded_file")).toEqual([sibling]);
    expect(current.find((row) => row.kind === "telegramDay" && row.path.includes("2026-03-04"))?.source_version).not.toBeNull();
  }, 30_000);

  it("preserves siblings on accepted replacement/removal and rejects a late child Prepare after retirement", async () => {
    const f = await fixture();
    telegram.setFile(f.bot.id, "first-family", { uniqueId: "family-A", bytes: new Uint8Array([1]) });
    telegram.setFile(f.bot.id, "replacement-family", { uniqueId: "family-B", bytes: new Uint8Array([2]) });
    await deliver(f,
      message(1, "2026-03-04", { caption: "First occurrence", document: document("first-family", "family-A", "first.pdf") }),
      message(2, "2026-03-05", { caption: "Sibling occurrence", document: document("first-family", "family-A", "sibling.pdf") }));
    await read(f);
    const children = (await files(f)).filter((row) => row.kind === "uploaded_file");
    const first = children.find((row) => parseTelegramAttachment({ sourceObjectId: row.source_object_id, kind: row.kind })!.messageId === 1)!;
    const sibling = children.find((row) => row !== first)!;
    const siblingBytes = await bytes(f, sibling);
    const replacement = message(1, "2026-03-04", { caption: "Replacement occurrence", document: document("replacement-family", "family-B", "replacement.pdf") }).message;
    await deliver(f, { edited_message: { ...replacement, edit_date: 2_000_000_000 } });
    await read(f);
    let current = await files(f);
    expect(current.some((row) => row.source_object_id === first.source_object_id)).toBe(false);
    expect(current.find((row) => row.source_object_id === sibling.source_object_id)).toEqual(sibling);
    expect(await bytes(f, sibling)).toEqual(siblingBytes);
    const target = current.find((row) => row.kind === "uploaded_file" && row.source_object_id !== sibling.source_object_id)!;
    await evict(f);
    const held = telegram.holdNext("downloadFile");
    const late = refresh.prepareUnit(f.account.scope, { connectionId: f.connection, sourceType: "telegram", sourceObjectId: target.source_object_id, kind: target.kind }, new Date(clock));
    await held.reached;
    try {
      const removed = message(1, "2026-03-04", { text: "Attachment removed; text survives" }).message;
      await deliver(f, { edited_message: { ...removed, edit_date: 2_000_000_001 } });
      await read(f);
      expect((await files(f)).some((row) => row.source_object_id === target.source_object_id)).toBe(false);
    } finally { held.release(); }
    expect((await late).kind).toBe("read");
    current = await files(f);
    expect(current.filter((row) => row.kind === "uploaded_file")).toEqual([sibling]);
    expect(await bytes(f, sibling)).toEqual(siblingBytes);
    const day = current.find((row) => row.kind === "telegramDay" && row.path.includes("2026-03-04"))!;
    expect((await bytes(f, day)).toString()).toContain("Attachment removed; text survives");
    telegram.resetCalls(); await repair(f, target);
    expect(telegram.calls).toHaveLength(0); expect(await files(f)).toEqual(current);
  }, 30_000);

  it("does not reuse a partial workbook proof, keeps prior sheets on refusal, and cold repair retains invalidated mode", async () => {
    const f = await fixture();
    book = { kind: "converted", artifacts: [{ key: "alpha", title: "Alpha", ext: "csv", text: "alpha\n1\n" }, { key: "beta", title: "Beta", ext: "csv", text: "beta\n2\n" }] };
    telegram.setFile(f.bot.id, "proof-book", { uniqueId: "proof-book-family", bytes: new Uint8Array([1]) });
    await deliver(f, message(1, "2026-03-04", { caption: "Prior useful sheets", document: document("proof-book", "proof-book-family", "first.xlsx", XLSX) }));
    await read(f);
    const before = (await files(f)).filter((row) => row.kind === "spreadsheet_tab"), priorBytes = await bytes(f, before[0]!);
    // Represents a partial renderer invalidation: one surviving version cannot certify the workbook.
    await schema.query("update manifest_files set source_version=null where connection_id=$1 and source_object_id=$2", [f.connection, before[0]!.source_object_id]);
    telegram.setFile(f.bot.id, "proof-book", { uniqueId: "proof-book-family", bytes: new Uint8Array([255]) });
    await deliver(f, message(2, "2026-03-05", { caption: "New occurrence waits for complete proof", document: document("proof-book", "proof-book-family", "own.xlsx", XLSX) }));
    const attempts = conversions;
    await read(f);
    const refused = await files(f);
    expect(conversions).toBeGreaterThan(attempts);
    expect(refused.filter((row) => row.kind === "spreadsheet_tab")).toHaveLength(2);
    const pending = refused.find((row) => row.kind === "telegramDay" && row.path.includes("2026-03-05"))!;
    expect(pending.source_version).toBeNull();
    const pendingBytes = await bytes(f, pending);
    expect(pendingBytes.toString()).toContain("New occurrence waits for complete proof");
    expect(pendingBytes.toString()).toContain("Attachment conversion refused");
    expect(await bytes(f, before[0]!)).toEqual(priorBytes);
    await evict(f); telegram.resetCalls(); telegram.failEveryCall(500);
    await repair(f, pending); expect(await bytes(f, pending)).toEqual(pendingBytes); expect(telegram.calls).toHaveLength(0);
    telegram.resetCalls(); telegram.setFile(f.bot.id, "proof-book", { uniqueId: "proof-book-family", bytes: new Uint8Array([1]), path: "documents/restored-mode.xlsx" });
    const nullChild = (await files(f)).find((row) => row.source_object_id === before[0]!.source_object_id)!;
    expect(nullChild.source_version).toBeNull();
    await repair(f, nullChild);
    expect(await bytes(f, nullChild)).toEqual(priorBytes);
    expect((await files(f)).find((row) => row.source_object_id === nullChild.source_object_id)?.source_version).toBeNull();
    expect((await files(f)).filter((row) => row.kind === "spreadsheet_tab")).toHaveLength(2);
  }, 30_000);

  it("revisits a deferred orphan after its last membership disappears while keeping sibling Buffer bytes", async () => {
    const f = await fixture();
    telegram.setFile(f.bot.id, "orphan-file", { uniqueId: "orphan-family", bytes: new Uint8Array([1]) });
    await deliver(f,
      message(1, "2026-03-04", { document: document("orphan-file", "orphan-family", "remove.pdf") }),
      message(2, "2026-03-05", { document: document("orphan-file", "orphan-family", "keep.pdf") }));
    await read(f);
    const children = (await files(f)).filter((row) => row.kind === "uploaded_file");
    const orphan = children.find((row) => parseTelegramAttachment({ sourceObjectId: row.source_object_id, kind: row.kind })!.messageId === 1)!;
    const sibling = children.find((row) => row !== orphan)!, original = await bytes(f, sibling);
    // Seed the durable state left by a previously deferred candidate after its final edge was removed.
    await schema.query("delete from manifest_file_memberships where child_file_id in (select id from manifest_files where connection_id=$1 and source_object_id=$2)", [f.connection, orphan.source_object_id]);
    const removed = message(1, "2026-03-04", { text: "Current occurrence has no attachment" }).message;
    await deliver(f, { edited_message: { ...removed, edit_date: 2_000_000_001 } });
    telegram.resetCalls(); await read(f);
    expect((await files(f)).some((row) => row.source_object_id === orphan.source_object_id)).toBe(false);
    expect((await files(f)).find((row) => row.source_object_id === sibling.source_object_id)).toEqual(sibling);
    expect(await bytes(f, sibling)).toEqual(original); expect(telegram.callsTo("getFile")).toHaveLength(0);
  }, 30_000);

  it("does not reuse identical Telegram family hints across separate Vault Connections", async () => {
    const first = await fixture(), second = await fixture();
    for (const f of [first, second]) {
      telegram.setFile(f.bot.id, "scoped-file", { uniqueId: "same-provider-unique-hint", bytes: new Uint8Array([1]) });
      await deliver(f, message(1, "2026-03-04", { document: document("scoped-file", "same-provider-unique-hint") }));
      await read(f);
    }
    expect(conversions).toBe(2);
    expect(telegram.callsTo("getFile")).toHaveLength(2);
    expect((await files(first)).filter((row) => row.kind === "uploaded_file")).toHaveLength(1);
    expect((await files(second)).filter((row) => row.kind === "uploaded_file")).toHaveLength(1);
  }, 30_000);

  it("reaches a large workbook tail across bounded fresh Runtime reads without losing completed prefix sheets", async () => {
    const f = await fixture(), started = performance.now(), heapStart = process.memoryUsage().heapUsed;
    book = { kind: "converted", artifacts: Array.from({ length: 24 }, (_, n) => ({ key: `exact-key-${n}`, title: `Sheet ${n}`, ext: "csv" as const, text: `${n},${"x".repeat(4096)}\n` })) };
    telegram.setFile(f.bot.id, "large-book", { uniqueId: "large-book-family", bytes: new Uint8Array([1]) });
    await deliver(f, message(1, "2026-03-04", { caption: "All sheets must eventually arrive", document: document("large-book", "large-book-family", "large.xlsx", XLSX) }));
    let passes = 0, previous: File[] = [];
    for (; passes < 10; passes++) {
      await read(f, refreshWith(api.app, { ...quickLadder(), bounds: { bodyFetchBudgetBytes: 22_000 } }));
      const current = await files(f), children = current.filter((row) => row.kind === "spreadsheet_tab");
      expect(children.length).toBeGreaterThanOrEqual(previous.length);
      for (const earlier of previous) expect(children.find((row) => row.source_object_id === earlier.source_object_id)).toEqual(earlier);
      previous = children;
      if (current.find((row) => row.kind === "telegramDay")?.source_version !== null) break;
    }
    expect(passes).toBeGreaterThan(0); expect(passes).toBeLessThan(10); expect(previous).toHaveLength(24);
    const day = (await files(f)).find((row) => row.kind === "telegramDay")!, text = (await bytes(f, day)).toString();
    for (const child of previous) { expect(text).toContain(child.path.split("/").at(-1)!); expect((await bytes(f, child)).toString()).toContain("x".repeat(4096)); }
    process.stdout.write(JSON.stringify({ proof: "large-book-ready-prefix-tail", passes: passes + 1, elapsedMs: Math.round(performance.now() - started), heapStart, heapFinish: process.memoryUsage().heapUsed, rssFinish: process.memoryUsage().rss, sheets: previous.length, bodyFetchBudgetBytes: 22_000 }) + "\n");
  }, 60_000);

  it("keeps a first-parent interrupted workbook as debt while delivering the next changed day's text", async () => {
    const f = await fixture();
    book = { kind: "converted", artifacts: Array.from({ length: 12 }, (_, n) => ({ key: `large-${n}`, title: `Large ${n}`, ext: "csv" as const, text: `${n}\n${"x".repeat(4096)}\n` })) };
    telegram.setFile(f.bot.id, "first-parent-book", { uniqueId: "first-parent-family", bytes: new Uint8Array([1]) });
    await deliver(f, message(1, "2026-06-01", { caption: "Large first parent", document: document("first-parent-book", "first-parent-family", "first.xlsx", XLSX) }),
      message(2, "2026-06-02", { text: "Later text must escape the interrupted workbook" }));
    const bounded = () => refreshWith(api.app, { ...quickLadder(), bounds: { bodyFetchBudgetBytes: 6000 } });
    await read(f, bounded());
    const prefix = (await files(f)).filter((row) => row.kind === "spreadsheet_tab");
    expect(prefix.length).toBeGreaterThan(0); expect(prefix.length).toBeLessThan(12);
    let later: File | undefined;
    for (let n = 0; n < 5 && !later; n++) {
      await read(f, bounded());
      later = (await files(f)).find((row) => row.kind === "telegramDay" && row.path.includes("2026-06-02"));
    }
    expect(later).toBeDefined(); expect((await bytes(f, later!)).toString()).toContain("Later text must escape");
    const current = await files(f);
    expect(current.find((row) => row.kind === "telegramDay" && row.path.includes("2026-06-01"))?.source_version).toBeNull();
    for (const saved of prefix) expect(current.find((row) => row.source_object_id === saved.source_object_id)).toEqual(saved);
    expect(current.filter((row) => row.kind === "spreadsheet_tab").length).toBeGreaterThan(prefix.length);
  }, 30_000);

  it("advances past a body-budget interrupted changed page and services old debt during continuous arrivals", async () => {
    const f = await fixture();
    const budget = 22_000;
    await deliver(f, ...[1, 2, 3].map((n) => message(n, `2026-04-0${n}`, {
      caption: `Pending day ${n}: ${"x".repeat(10_000)}`, document: document(`budget-${n}`, `budget-family-${n}`),
    })));
    let third: File | undefined;
    for (let pass = 0; pass < 8 && !third; pass++) {
      await read(f, refreshWith(api.app, { ...quickLadder(), bounds: { bodyFetchBudgetBytes: budget } }));
      third = (await files(f)).find((row) => row.kind === "telegramDay" && row.path.includes("2026-04-03"));
    }
    expect(third, "a fresh Runtime must resume beyond the durable prefix").toBeDefined();
    expect((await bytes(f, third!)).toString()).toContain("Pending day 3");
    telegram.setFile(f.bot.id, "budget-1", { uniqueId: "budget-family-1", bytes: new Uint8Array([1]) });
    let child: File | undefined;
    for (let n = 0; n < 10 && !child; n++) {
      await deliver(f, message(100 + n, `2026-05-${String(n + 1).padStart(2, "0")}`, { text: `New day ${n}: ${"y".repeat(10_000)}` }));
      await read(f, refreshWith(api.app, { ...quickLadder(), bounds: { bodyFetchBudgetBytes: budget } }));
      child = (await files(f)).find((row) => row.kind === "uploaded_file" && parseTelegramAttachment({ sourceObjectId: row.source_object_id, kind: row.kind })!.messageId === 1);
    }
    expect(child, "new arrivals must leave bounded opportunities for old attachment debt").toBeDefined();
    expect((await bytes(f, child!)).toString()).toContain("Converted synthetic document");
  }, 60_000);

  it("delivers new days past more pending parents than one pass pages and revisits old debt after restart and keyset wrap", async () => {
    // A 10-day pass with 14 pending parents is production's 500-day page with 560.
    const PASS_DAYS = 10;
    usePlugin(PASS_DAYS);
    const f = await fixture();
    const updates = Array.from({ length: 14 }, (_, n) => {
      const day = new Date(Date.UTC(2020, 0, n + 1)).toISOString().slice(0, 10);
      return message(n + 1, day, { caption: `Pending historical day ${n}`, document: document(`pending-${n}`, `pending-family-${n}`) });
    });
    await deliver(f, ...updates);
    await read(f);
    await deliver(f, message(9999, "2030-01-01", { text: "New text must not wait for old attachments" }));
    await read(f); await read(f); await read(f);
    let stored = await files(f);
    expect(stored.filter((row) => row.kind === "telegramDay" && row.source_version === null).length).toBeGreaterThan(PASS_DAYS);
    const newDay = stored.find((row) => row.kind === "telegramDay" && row.path.includes("2030-01-01"));
    expect(newDay).toBeDefined(); expect((await bytes(f, newDay!)).toString()).toContain("New text must not wait for old attachments");
    await api.close(); await boot(PASS_DAYS);
    telegram.setFile(f.bot.id, "pending-0", { uniqueId: "pending-family-0", bytes: new Uint8Array([1]) });
    for (let n = 0; n < 12 && !(await files(f)).some((row) => row.kind === "uploaded_file"); n++) {
      await deliver(f, message(10000 + n, `2030-02-${String(n + 1).padStart(2, "0")}`, { text: `Continuous new text ${n}` }));
      await read(f);
    }
    stored = await files(f);
    expect(stored.some((row) => row.kind === "uploaded_file" && parseTelegramAttachment({ sourceObjectId: row.source_object_id, kind: row.kind })!.messageId === 1)).toBe(true);
    expect(telegram.callsTo("getFile").filter((call) => call.params.file_id === "pending-0").length).toBeGreaterThan(1);
    usePlugin();
  }, 60_000);
});
