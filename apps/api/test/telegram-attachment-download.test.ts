import { commonFileContract } from "./support/common-file-contract.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { tokenAuthorizer } from "../src/modules/ingestion/credential-authorizer.js";
import type { SourceSession } from "../src/modules/ingestion/source-session.js";
import { FetchHttpTransport } from "../src/modules/ingestion/transport.js";
import { downloadTelegramAttachment, TELEGRAM_ATTACHMENT_MAX_BYTES, TelegramAttachmentPending, TelegramAttachmentTooLarge } from "../src/modules/ingestion/sources/telegram/download.js";
import { BotApiError } from "../src/modules/ingestion/sources/telegram/telegram-api.js";
import { admitTelegramAttachment, convertTelegramAttachment } from "../src/modules/ingestion/sources/telegram/attachments.js";
import { startFakeTelegram, type FakeTelegram } from "./support/fake-telegram.js";

describe("Telegram hosted attachment attempt", () => {
  let fake: FakeTelegram;
  let session: SourceSession;
  const descriptor = { file_id: "synthetic-download-handle", file_unique_id: "synthetic-identity" };
  const botId = 5550000001;
  beforeAll(async () => {
    fake = await startFakeTelegram();
    const bot = fake.addBot({ id: botId, username: "attachments" });
    const transport = new FetchHttpTransport({ allowedHosts: [fake.host], authorize: tokenAuthorizer({ kind: "telegramPairing", apiHosts: [fake.host] }, bot.token) });
    session = { admitWork: async () => undefined, signal: new AbortController().signal, http: () => transport } as unknown as SourceSession;
  });
  afterAll(async () => fake?.close());

  it.each(commonFileContract)("common file contract: Telegram $name", async (example) => {
    const retained = { ...descriptor, mime_type: example.mime, file_size: example.bytes.byteLength };
    const admission = admitTelegramAttachment({ file_name: example.name, descriptor: retained });
    fake.setFile(botId, descriptor.file_id, { uniqueId: descriptor.file_unique_id, bytes: example.bytes, ...(example.responseMime ? { mime: example.responseMime } : {}) });
    if (example.text === undefined) {
      if (admission.kind === "admitted") await expect(convertTelegramAttachment(session, fake.endpoints, undefined, retained, admission.mode, example.name)).rejects.toMatchObject({ reason: "malformed" });
      else expect(admission.kind).toBe("refused");
    } else {
      if (admission.kind !== "admitted") throw new Error("expected admitted contract input");
      const result = await convertTelegramAttachment(session, fake.endpoints, { convert: async (input) => {
        expect(Buffer.from(input.bytes)).toEqual(Buffer.from(example.bytes));
        if (!example.converted) throw new Error("text/refused input reached Converter");
        return { kind: "converted", artifacts: example.converted };
      } }, retained, admission.mode, example.name);
      expect(result.artifacts[0]!.text).toBe(example.text);
      const prepared = await convertTelegramAttachment(session, fake.endpoints, { convert: async () => {
        if (!example.converted) throw new Error("text repair reached Converter");
        return { kind: "converted", artifacts: example.converted };
      } }, retained, admission.mode, example.name, true);
      expect(prepared.artifacts).toEqual(result.artifacts);
    }
  });

  it.each([false, true])("refuses response text for a workbook inventory (saved mode: %s)", async (savedMode) => {
    const retained = { ...descriptor, mime_type: "application/octet-stream" };
    fake.setFile(botId, descriptor.file_id, { uniqueId: descriptor.file_unique_id, bytes: Buffer.from("not a workbook\n"), mime: "text/plain" });
    await expect(convertTelegramAttachment(session, fake.endpoints, undefined, retained, "xls", "book.xls", savedMode))
      .rejects.toMatchObject({ reason: "unsupported_content" });
  });

  it.each(["metadata", "response"])("processes CSV through the common explicit charset from %s", async (from) => {
    fake.setFile(botId, descriptor.file_id, { uniqueId: descriptor.file_unique_id, bytes: new Uint8Array([0xcf, 0x0a]), ...(from === "response" ? { mime: "text/csv; charset=windows-1251" } : {}) });
    const result = await convertTelegramAttachment(session, fake.endpoints, undefined, { ...descriptor, ...(from === "metadata" ? { mime_type: "text/csv; charset=windows-1251" } : {}) }, "csv", "rows.csv");
    expect(result.artifacts).toEqual([{ key: "", title: "", ext: "csv", text: "П\n" }]);
  });

  it("downloads exact binary bytes with a fresh path on each bounded attempt", async () => {
    fake.resetCalls();
    const bytes = new Uint8Array([0, 255, 1, 128]);
    fake.setFile(botId, descriptor.file_id, { uniqueId: descriptor.file_unique_id, bytes });
    expect((await downloadTelegramAttachment(session, fake.endpoints, descriptor)).bytes).toEqual(Buffer.from(bytes));
    fake.setFile(botId, descriptor.file_id, { uniqueId: descriptor.file_unique_id, bytes, path: "documents/rotated.bin" });
    expect((await downloadTelegramAttachment(session, fake.endpoints, descriptor)).bytes).toEqual(Buffer.from(bytes));
    expect(fake.callsTo("getFile")).toHaveLength(2);
    expect(fake.callsTo("downloadFile")).toHaveLength(2);
  });

  it("checks declared, getFile and actual limits independently, inclusive at20MiB", async () => {
    fake.resetCalls();
    await expect(downloadTelegramAttachment(session, fake.endpoints, { ...descriptor, file_size: TELEGRAM_ATTACHMENT_MAX_BYTES + 1 })).rejects.toBeInstanceOf(TelegramAttachmentTooLarge);
    expect(fake.calls).toHaveLength(0);
    fake.setFile(botId, descriptor.file_id, { uniqueId: descriptor.file_unique_id, bytes: new Uint8Array(1), reportedSize: TELEGRAM_ATTACHMENT_MAX_BYTES + 1 });
    await expect(downloadTelegramAttachment(session, fake.endpoints, descriptor)).rejects.toBeInstanceOf(TelegramAttachmentTooLarge);
    expect(fake.callsTo("downloadFile")).toHaveLength(0);
    for (const size of [TELEGRAM_ATTACHMENT_MAX_BYTES - 1, TELEGRAM_ATTACHMENT_MAX_BYTES, TELEGRAM_ATTACHMENT_MAX_BYTES + 1, 33 * 1024 * 1024]) {
      fake.setFile(botId, descriptor.file_id, { uniqueId: descriptor.file_unique_id, bytes: new Uint8Array(size), reportedSize: 1 });
      const attempt = downloadTelegramAttachment(session, fake.endpoints, descriptor);
      if (size <= TELEGRAM_ATTACHMENT_MAX_BYTES) expect((await attempt).bytes.byteLength).toBe(size);
      else await expect(attempt).rejects.toBeInstanceOf(TelegramAttachmentTooLarge);
    }
  });

  it("refuses malformed metadata and traversal before binary GET", async () => {
    for (const result of [null, {}, { ...descriptor, file_size: -1, file_path: "documents/file.bin" }, { ...descriptor, file_path: "documents/%2e%2e/secret" }]) {
      fake.resetCalls(); fake.replyNext("getFile", { ok: true, result });
      await expect(downloadTelegramAttachment(session, fake.endpoints, descriptor)).rejects.toBeInstanceOf(TelegramAttachmentPending);
      expect(fake.callsTo("downloadFile")).toHaveLength(0);
    }
  });

  it("retains raw status/throttle but scrubs handles; refuses redirects without refresh loops", async () => {
    for (const status of [400, 401, 429, 503]) {
      fake.resetCalls(); fake.failNext({ method: "getFile", status, description: descriptor.file_id, parameters: { retry_after: 3 } });
      const error = await downloadTelegramAttachment(session, fake.endpoints, descriptor).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(BotApiError);
      expect(error).toMatchObject({ status, retryAfterSeconds: 3 });
      expect(String(error)).not.toContain(descriptor.file_id);
    }
    fake.setFile(botId, descriptor.file_id, { uniqueId: descriptor.file_unique_id, bytes: new Uint8Array(1) });
    fake.resetCalls(); fake.redirectNext("https://evil.test/secret");
    await expect(downloadTelegramAttachment(session, fake.endpoints, descriptor)).rejects.toMatchObject({ status: 302 });
    expect(fake.callsTo("getFile")).toHaveLength(1);
    expect(fake.callsTo("downloadFile")).toHaveLength(1);
  });
});
