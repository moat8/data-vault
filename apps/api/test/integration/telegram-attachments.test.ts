import { connectWithTokenResponseSchema } from "@moat8/contract";
import { afterAll, beforeAll, expect, it } from "vitest";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { defineTelegramSource } from "../../src/modules/ingestion/sources/telegram/telegram.js";
import { RefreshConsumer } from "../../src/modules/refresh/refresh.consumer.js";
import type { Converter } from "../../src/platform/converter/index.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { createTestAccount, type TestAccountFixture } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { startFakeGoogle, type FakeGoogle } from "../support/fake-google.js";
import { startFakeTelegram, type FakeTelegram, type FakeBot } from "../support/fake-telegram.js";
import { readsSettled } from "../support/queue.js";
import { collectEveryGroup, migrationWaitsOver } from "../support/telegram-gate.js";
import { bootApi, TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi } from "../support/sign-in.js";

const CHAT = { id: -1001234567890, type: "supergroup", title: "Attachment Group" };
const PERSON = { id: 5550000002, is_bot: false, first_name: "Reader" };
interface Line { path: string; content_hash: string; kind: string }
const mimes = { pdf: "application/pdf", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation", odt: "application/vnd.oasis.opendocument.text",
  odp: "application/vnd.oasis.opendocument.presentation", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/x-msexcel", ods: "application/vnd.oasis.opendocument.spreadsheet", txt: "text/plain", md: "text/markdown" };

describeIntegration("Telegram attachment ordinary read and addressed repair", () => {
  const schema = useIntegrationSchema();
  let telegram: FakeTelegram, google: FakeGoogle, api: TestApi;
  let conversions = 0;
  const converter: Converter = { async convert(input) {
    conversions++;
    return input.mime?.includes("spreadsheet") || input.mime === "application/vnd.ms-excel" ?
      { kind: "converted", artifacts: [{ key: "Revenue 2026", title: "Revenue", ext: "csv", text: "quarter,total\nQ1,10\n" }, { key: "", title: "Empty key", ext: "csv", text: "name\nvalue\n" }] } :
      { kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "Converted attachment text\n" }] };
  } };
  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET); telegram = await startFakeTelegram();
    api = await bootApi({ schema: schema.name, googleUrl: google.url });
    Object.assign(api.app.get(SourceRegistry).require("telegram"), defineTelegramSource(telegram.endpoints, TEST_PUBLIC_ORIGIN, converter));
    telegram.routeWebhooks(TEST_PUBLIC_ORIGIN, api.baseUrl);
    expect(api.app.get(RefreshConsumer).start()).toBe(true);
  }, 60_000);
  afterAll(async () => { await api?.close(); await telegram?.close(); await google?.close(); });
  let botSeq = 7000090000;
  async function fixture(): Promise<{ account: TestAccountFixture; bot: FakeBot; connection: string }> {
    api.resetRegistrationLimit();
    const account = await createTestAccount({ api, google, schema, identity: { sub: `telegram-attachment-${newUuidV7()}`, email: `attachment-${newUuidV7()}@example.test` } });
    const bot = telegram.addBot({ id: ++botSeq, username: `attachment_${botSeq}_bot` });
    const response = await fetch(`${api.baseUrl}/api/dashboard/connections/token`, { method: "POST", headers: { origin: TEST_PUBLIC_ORIGIN,
      cookie: `session=${account.browser.session}; session_csrf=${account.browser.csrf}`, "content-type": "application/json", "x-moat8-vault": account.browser.vault!, [CSRF_HEADER]: account.browser.csrf! },
      body: JSON.stringify({ source_type: "telegram", config: {}, token: bot.token }) });
    expect(response.status).toBe(201);
    const connection = connectWithTokenResponseSchema.parse(await response.json()).connection_id;
    await collectEveryGroup({ baseUrl: api.baseUrl, fixture: account, connectionId: connection });
    await readsSettled(api.queuePrefix);
    return { account, bot, connection };
  }
  async function deliver(bot: FakeBot, id: number, name: string, mime: string, uniqueId: string, bytes: Uint8Array, day = "2026-03-04") {
    const fileId = `handle-${uniqueId}`;
    telegram.setFile(bot.id, fileId, { uniqueId, bytes });
    telegram.post(bot.id, { message: { message_id: id, date: Date.parse(`${day}T12:00:00Z`) / 1000, chat: CHAT, from: PERSON,
      caption: `Message ${id}`, document: { file_id: fileId, file_unique_id: uniqueId, file_name: name, mime_type: mime, file_size: bytes.byteLength } } });
    expect(await telegram.deliverPending(bot.id)).toEqual([200]);
  }
  async function read(f: Awaited<ReturnType<typeof fixture>>) {
    await migrationWaitsOver(schema, f.account.scope.vaultId);
    await schema.query("update connections set last_read_at=now()-interval '2 hours',last_read_failed_at=null where id=$1", [f.connection]);
    expect((await f.account.client.post("/api/device/pulse", { manifest_version: null })).status).toBe(200);
    await readsSettled(api.queuePrefix);
  }
  const manifest = async (account: TestAccountFixture): Promise<Line[]> =>
    ((await (await account.client.get("/api/device/manifest")).json()) as { items: Line[] }).items;
  async function bytes(account: TestAccountFixture, path: string): Promise<Buffer> {
    const response = await account.client.get(`/api/device/files/download?path=${encodeURIComponent(path)}`);
    expect(response.status).toBe(200); return Buffer.from(await response.arrayBuffer());
  }
  it("delivers all selected formats, exact occurrence leaves, original text bytes and one full book per occurrence", async () => {
    const f = await fixture(); telegram.resetCalls(); conversions = 0;
    let id = 0;
    for (const [mode, mime] of Object.entries(mimes)) await deliver(f.bot, ++id, `original.${mode}`, mime, `format-${mode}`, new Uint8Array([0xef, 0xbb, 0xbf, 0x41, 0xc3, 0xa9]));
    expect(telegram.callsTo("getFile")).toHaveLength(0); expect(conversions).toBe(0);
    await read(f);
    const lines = await manifest(f.account), children = lines.filter((line) => ["uploaded_file", "spreadsheet_tab"].includes(line.kind));
    expect(children).toHaveLength(13);
    const day = lines.find((line) => line.kind === "telegramDay")!;
    const text = (await bytes(f.account, day.path)).toString("utf8");
    for (const child of children) expect(text).toContain(child.path.split("/").at(-1)!);
    for (const child of children.filter((line) => /\.txt$|original__.*\.md$/.test(line.path))) {
      if (child.path.endsWith(".txt")) expect(await bytes(f.account, child.path)).toEqual(Buffer.from([0xef, 0xbb, 0xbf, 0x41, 0xc3, 0xa9]));
    }
    expect(conversions).toBe(8); expect(telegram.callsTo("getFile")).toHaveLength(10);
  }, 30_000);
});
