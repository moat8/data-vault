import { describe, expect, it } from "vitest";
import { artifactProof, artifactVersion, attachmentKind, parseTelegramAttachment, readArtifactVersion, TELEGRAM_ATTACHMENT_REVISION, telegramAttachmentId, verifyTelegramSnapshot } from "../src/modules/ingestion/sources/telegram/attachment-codec.js";
import { decodeTelegramCursor, encodeTelegramCursor } from "../src/modules/ingestion/sources/telegram/attachment-read.js";
import { admitTelegramAttachment } from "../src/modules/ingestion/sources/telegram/attachments.js";
import type { ManifestFlatFile } from "../src/modules/vault/manifest-files.repository.js";

const occurrence = { familyKey: "a".repeat(64), chatId: -1001234567890, messageId: 123, mode: "xlsx" as const };
describe("Telegram occurrence identity and reusable full snapshot", () => {
  it("keeps old mode addresses/proofs readable while restarting an older retained-store scan", () => {
    for (const mode of ["pdf", "docx", "pptx", "odt", "odp", "xlsx", "xls", "ods", "txt", "md"] as const) {
      const id = `tga1:${"a".repeat(64)}:-1001234567890:123:${mode}:`;
      expect(parseTelegramAttachment({ sourceObjectId: id, kind: attachmentKind(mode) })).toEqual({ ...occurrence, mode, key: "" });
    }
    expect(readArtifactVersion(`tgav1:1:txt:1:${"b".repeat(64)}:${"c".repeat(64)}:${"d".repeat(64)}`)).toMatchObject({ mode: "txt", count: 1 });
    expect(decodeTelegramCursor(`tgc1:${Buffer.from(JSON.stringify({ revision: "1", since: "123", scanCeiling: "456" })).toString("base64url")}`)).toEqual({});
  });
  it.each([
    ["rows.csv", undefined, "csv"], ["code.ts", undefined, "text"], ["config.yaml", "application/yaml", "text"],
    ["data.xml", " Text/XML ; charset=utf-8", "text"], ["Makefile", undefined, "text"],
    ["notes.md", "text/plain", "md"], ["data.json", "text/plain", undefined], ["page.html", "text/plain", undefined, "excluded"],
    ["page.xhtml", "text/plain", undefined, "excluded"], ["data.xml", "invalid", undefined], ["rows.csv", "image/png", undefined],
    ["data.json", "application/pdf; malformed-parameter", "pdf"],
    ["notes.txt", "application/json", undefined], ["data.json", "application/pdf", "pdf"],
  ])("classifies retained %s with common formats and preserves JSON/HTML boundaries", (file_name, mime_type, mode, outcome = "refused") => {
    const result = admitTelegramAttachment({ file_name: file_name!, descriptor: { file_id: "handle", file_unique_id: "identity", ...(mime_type ? { mime_type } : {}) } });
    expect(result).toMatchObject(mode ? { kind: "admitted", mode } : { kind: outcome });
    if (result.kind === "admitted") {
      const address = { ...occurrence, mode: result.mode, key: "" };
      expect(parseTelegramAttachment({ sourceObjectId: telegramAttachmentId(address), kind: "uploaded_file" })).toEqual(address);
    }
  });
  it.each(["", "  ", "é中🧑‍🚀", "\ufeffa", "\n\t", "x".repeat(1024), "😀".repeat(256)])("roundtrips exact sheet key %j", (key) => {
    const id = telegramAttachmentId({ ...occurrence, key });
    expect(Buffer.byteLength(id)).toBeLessThanOrEqual(2048);
    expect(parseTelegramAttachment({ sourceObjectId: id, kind: "spreadsheet_tab" })).toEqual({ ...occurrence, key });
  });
  it("keeps equal message numbers in different chats and independent families separate, and refuses malformed IDs", () => {
    const id = telegramAttachmentId({ ...occurrence, key: "" });
    expect(telegramAttachmentId({ ...occurrence, chatId: -1001234567891, key: "" })).not.toBe(id);
    expect(() => telegramAttachmentId({ ...occurrence, key: "x".repeat(1025) })).toThrow();
    expect(parseTelegramAttachment({ sourceObjectId: id, kind: "uploaded_file" })).toBeUndefined();
    expect(parseTelegramAttachment({ sourceObjectId: `${id}=`, kind: "spreadsheet_tab" })).toBeUndefined();
  });
  it("keeps a refused original separate from every real sheet, including the empty key", () => {
    const address = { ...occurrence, key: "", original: true as const };
    const id = telegramAttachmentId(address);
    expect(id).not.toBe(telegramAttachmentId({ ...occurrence, key: "" }));
    expect(parseTelegramAttachment({ sourceObjectId: id, kind: "uploaded_file" })).toEqual(address);
    expect(parseTelegramAttachment({ sourceObjectId: id, kind: "spreadsheet_tab" })).toBeUndefined();
    expect(() => telegramAttachmentId({ ...address, key: "sheet" })).toThrow();
    expect(() => telegramAttachmentId({ ...address, mode: "pdf" })).toThrow();
    const proof = artifactProof("xlsx", [{ key: "", text: "value" }]);
    const marker = { sourceObjectId: id, kind: "uploaded_file", path: "book.md", contentHash: "b".repeat(64), sizeBytes: 5,
      sourceVersion: artifactVersion(proof, "value"), unretrievableCode: null };
    expect(verifyTelegramSnapshot([marker], proof)).toBe(false);
  });
  it("requires one complete compatible occurrence, matching key set and artifact snapshot, including target revision", () => {
    const artifacts = [{ key: "one", text: "a" }, { key: "two", text: "b" }], proof = artifactProof("xlsx", artifacts);
    const facts: ManifestFlatFile[] = artifacts.map((artifact) => ({ sourceObjectId: telegramAttachmentId({ ...occurrence, key: artifact.key }),
      kind: attachmentKind("xlsx"), path: `files/${artifact.key}.csv`, contentHash: "b".repeat(64), sizeBytes: 1,
      sourceVersion: artifactVersion(proof, artifact.text), unretrievableCode: null }));
    expect(verifyTelegramSnapshot(facts, proof)).toBe(true);
    expect(verifyTelegramSnapshot(facts.slice(0, 1), proof)).toBe(false);
    expect(verifyTelegramSnapshot([facts[0]!, { ...facts[1]!, sourceObjectId: telegramAttachmentId({ ...occurrence, messageId: 456, key: "two" }) }], proof)).toBe(false);
    expect(verifyTelegramSnapshot(facts, proof, { sourceObjectId: telegramAttachmentId({ ...occurrence, messageId: 456, key: "one" }), kind: "spreadsheet_tab", version: facts[0]!.sourceVersion! })).toBe(true);
    expect(verifyTelegramSnapshot(facts, proof, { sourceObjectId: facts[0]!.sourceObjectId, kind: "spreadsheet_tab", version: facts[0]!.sourceVersion!.replace(/^tgav1:\d+:/, "tgav1:0:") })).toBe(false);
  });
  it("migrates a decimal cursor and roundtrips pinned scan/debt state without skipping tails", () => {
    expect(decodeTelegramCursor("123")).toEqual({ since: "123" });
    const cursor = { revision: TELEGRAM_ATTACHMENT_REVISION, since: "123", horizon: "456", scanCeiling: "789", after: { fileKey: -123, topicId: null, day: "2026-01-01", firstChange: "124" }, debtAfter: "opaque" };
    expect(decodeTelegramCursor(encodeTelegramCursor(cursor))).toEqual(cursor);
    expect(decodeTelegramCursor(encodeTelegramCursor({ ...cursor, scanCeiling: undefined }))).toEqual({ revision: TELEGRAM_ATTACHMENT_REVISION, since: "123", debtAfter: "opaque" });
    expect(decodeTelegramCursor(`tgc1:${Buffer.from(JSON.stringify({ ...cursor, revision: "old" })).toString("base64url")}`)).toEqual({});
    expect(() => decodeTelegramCursor("bad")).toThrow();
  });
  it("admits only selected formats and normalizes Telegram XLS alias without trusting mismatched hints", () => {
    const descriptor = { file_id: "handle", file_unique_id: "identity", mime_type: "application/x-msexcel" };
    expect(admitTelegramAttachment({ file_name: "book.xls", descriptor })).toMatchObject({ kind: "admitted", mode: "xls" });
    expect(admitTelegramAttachment({ file_name: "payload.bin", descriptor: { ...descriptor, mime_type: "application/octet-stream" } })).toMatchObject({ kind: "refused" });
    expect(admitTelegramAttachment({ file_name: "x.txt", descriptor: { ...descriptor, mime_type: "text/plain" } })).toMatchObject({ kind: "admitted", mode: "txt" });
    expect(admitTelegramAttachment({ descriptor_issue: "malformed" })).toMatchObject({ kind: "pending" });
    expect(admitTelegramAttachment({ file_name: "huge.xlsx", descriptor: { ...descriptor, mime_type: "application/octet-stream", file_size: 20 * 1024 * 1024 + 1 } }))
      .toMatchObject({ kind: "refused", book: true });
  });
});
