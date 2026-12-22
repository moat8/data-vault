import { Logger } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyFile, processFile } from "../src/platform/file-content/index.js";
import { ConverterUnavailable } from "../src/platform/converter/index.js";

afterEach(() => vi.restoreAllMocks());
describe("common file policy", () => {
  it("keeps missing binary conversion infrastructure distinct from a content refusal", async () => {
    await expect(processFile({ name: "report.pdf", bytes: Buffer.from("%PDF-1.4") })).rejects.toBeInstanceOf(ConverterUnavailable);
  });

  it.each(["", "Sheet\none", "Sheet\tone", "\0"])("preserves protocol-valid workbook key %j", async (key) => {
    const result = await processFile({ name: "book.xlsx", bytes: Buffer.from("workbook") }, {
      convert: async () => ({ kind: "converted", artifacts: [{ key, title: "Sheet", ext: "csv", text: "value\n1\n" }] }),
    });
    expect(result).toMatchObject({ kind: "processed", artifacts: [{ key, title: "Sheet", ext: "csv", text: "value\n1\n" }] });
  });

  it("dispatches a supported binary MIME alias through the canonical Converter hint", async () => {
    const convert = vi.fn(async () => ({ kind: "converted" as const, artifacts: [{ key: "7", title: "Sheet", ext: "csv" as const, text: "a\r\n1\r\n" }] }));
    const bytes = new Uint8Array([1]);
    expect(await processFile({ name: "book.xls", mime: "application/x-msexcel", responseMime: "application/vnd.ms-excel", bytes }, { convert })).toMatchObject({ kind: "processed", format: { kind: "binary", code: 5 }, artifacts: [{ key: "7", text: "a\r\n1\r\n" }] });
    expect(convert).toHaveBeenCalledWith({ name: "book.xls", mime: "application/vnd.ms-excel", bytes });
  });
  it.each([
    ["download.bin", "application/octet-stream"], ["misleading.txt", "application/octet-stream"],
    ["download.bin", "application/force-download"], ["misleading.txt", "application/force-download"],
  ])("keeps concrete metadata MIME when the response is generic: %s %s", async (name, responseMime) => {
    const convert = vi.fn(async () => ({ kind: "converted" as const, artifacts: [{ key: "", title: "", ext: "md" as const, text: "converted" }] }));
    expect(await processFile({ name, mime: "application/pdf", responseMime, bytes: Buffer.from("%PDF") }, { convert }))
      .toMatchObject({ kind: "processed", format: { kind: "binary", code: 1 }, artifacts: [{ text: "converted" }] });
    expect(convert).toHaveBeenCalledOnce();
  });
  it.each([["txt", "text/plain"], ["md", "text/markdown"], ["csv", "text/csv"]])("treats force-download as generic for %s metadata and responses", async (ext, concrete) => {
    for (const [mime, responseMime] of [[concrete, "application/force-download"], ["application/octet-stream", "application/force-download"],
      ["application/force-download", concrete], ["application/force-download", "application/octet-stream"],
      ["application/force-download", " Application/Force-Download ; charset=utf-8 "], ["application/force-download", undefined]]) {
      expect(await processFile({ name: `note.${ext}`, mime, responseMime, bytes: Buffer.from("Привет\r\n") }))
        .toMatchObject({ kind: "processed", artifacts: [{ ext, text: "Привет\r\n" }] });
    }
  });
  it("keeps format, encoding and HTML refusals with force-download", async () => {
    for (const name of ["unknown.bin", "page.html", "page.xhtml"]) {
      expect(classifyFile({ name, mime: "application/force-download" }).kind).toBe("refused");
    }
    expect(await processFile({ name: "note.txt", mime: "application/force-download", responseMime: "text/html", bytes: Buffer.from("<html>login</html>") }))
      .toMatchObject({ kind: "refused" });
    expect(await processFile({ name: "note.txt", mime: "text/plain; charset=utf-8", responseMime: "application/force-download; charset=windows-1251", bytes: Buffer.from("A") }))
      .toMatchObject({ kind: "refused", detail: "conflicting charset/BOM" });
    expect(await processFile({ name: "note.txt", mime: "application/force-download", bytes: new Uint8Array([0xff]) }))
      .toMatchObject({ kind: "refused", reason: "malformed" });
  });
  it.each([["text/plain", "text/markdown"], ["text/markdown", "text/plain"]])("refuses conflicting concrete text MIME: %s and %s", async (mime, responseMime) => {
    expect(await processFile({ name: "note.txt", mime, responseMime, bytes: Buffer.from("text") }))
      .toMatchObject({ kind: "refused", detail: "the content response media disagrees with the admitted format" });
  });
  it.each([
    ["text/plain", [0x63, 0x61, 0x66, 0xc3, 0xa9], "café"],
    ['text/plain; note=";charset=not-an-encoding"', [0x63, 0x61, 0x66, 0xc3, 0xa9], "café"],
    ["text/plain; charset=windows-1251", [0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2], "Привет"],
    ["text/plain", [0xef, 0xbb, 0xbf, 65], "\ufeffA"],
    ["text/plain", [0xff, 0xfe, 65, 0], "\ufeffA"],
    ["text/plain", [0xfe, 0xff, 0, 65], "\ufeffA"],
    ['text/plain; charset="utf-8"; charset=UTF8', [65], "A"],
    ["text/plain; charset=utf-8", [0xff, 0xfe, 65, 0], undefined],
    ["text/plain; charset=utf-8; charset=windows-1251", [65], undefined],
    ["text/plain; charset=unknown", [65], undefined],
    ["text/plain", [0xe9], undefined],
    ["text/plain; charset=utf-16le", [65], undefined],
    ["text/plain", [65, 0, 66], undefined],
  ])("decodes only explicit charset/BOM or strict UTF-8: %s %j", async (mime, bytes, expected) => {
    const result = await processFile({ name: "notes.txt", mime: mime as string, bytes: new Uint8Array(bytes as number[]) });
    if (expected === undefined) expect(result).toMatchObject({ kind: "refused", reason: "malformed" });
    else expect(result).toMatchObject({ kind: "processed", artifacts: [{ ext: "txt", text: expected }] });
  });
  it("retains metadata and response charset, refusing conflicts instead of guessing", async () => {
    expect(await processFile({ name: "a.csv", mime: "application/csv", responseMime: "text/csv; charset=windows-1251", bytes: new Uint8Array([0xcf]) })).toMatchObject({ kind: "processed", artifacts: [{ ext: "csv", text: "П" }] });
    expect(await processFile({ name: "a.csv", mime: "text/csv", responseMime: "application/csv", bytes: Buffer.from("A") })).toMatchObject({ kind: "processed", artifacts: [{ ext: "csv", text: "A" }] });
    expect(await processFile({ name: "unknown.bin", responseMime: "text/plain; charset=utf-8", bytes: Buffer.from("A") })).toMatchObject({ kind: "processed", artifacts: [{ text: "A" }] });
    expect(await processFile({ name: "a.csv", mime: "text/csv", responseMime: "text/csv; charset=windows-1251", bytes: new Uint8Array([0xcf]) })).toMatchObject({ kind: "processed", artifacts: [{ ext: "csv", text: "П" }] });
    expect(await processFile({ name: "a.txt", mime: "text/plain; charset=utf-8", responseMime: "text/plain; charset=windows-1251", bytes: Buffer.from("A") })).toMatchObject({ kind: "refused", detail: "conflicting charset/BOM" });
    expect(await processFile({ name: "download.bin", mime: "text/plain; charset=windows-1251", responseMime: "application/octet-stream", bytes: new Uint8Array([0xcf]) })).toMatchObject({ kind: "processed", artifacts: [{ text: "П" }] });
    expect(await processFile({ name: "download.bin", mime: "text/plain; charset=utf-8", responseMime: "application/octet-stream; charset=windows-1251", bytes: Buffer.from("A") })).toMatchObject({ kind: "refused", detail: "conflicting charset/BOM" });
  });
  it("bounds input and UTF-8 output after explicit decoding", async () => {
    expect(await processFile({ name: "a.txt", bytes: new Uint8Array(32 * 1024 * 1024 + 1) })).toMatchObject({ kind: "refused", reason: "input_too_large" });
    expect(await processFile({ name: "a.txt", mime: "text/plain; charset=windows-1252", bytes: new Uint8Array(23 * 1024 * 1024).fill(0x80) })).toMatchObject({ kind: "refused", reason: "output_too_large" });
  });
  it.each([
    ["a.PDF", undefined, { kind: "binary", code: 1, shape: "document" }],
    ["a.docx", " Application/PDF ; charset=utf-8 ", { kind: "binary", code: 1 }],
    ["a.xlsx", "application/octet-stream", { kind: "binary", code: 4, shape: "book" }],
    ["a.xls", "application/x-msexcel", { kind: "binary", code: 5 }],
    ["a.csv", undefined, { kind: "text", ext: "csv" }],
    ["a.csv", "application/csv", { kind: "text", ext: "csv" }],
    ["a.yaml", "application/yaml", { kind: "text", ext: "txt" }],
    ["a.xml", undefined, { kind: "text", ext: "txt" }],
    ["README.markdown", undefined, { kind: "text", ext: "md" }],
    ["Makefile", undefined, { kind: "text", ext: "txt" }],
    ["Dockerfile", undefined, { kind: "text", ext: "txt" }],
    ["Jenkinsfile", undefined, { kind: "text", ext: "txt" }],
    ["gitignore", undefined, { kind: "text", ext: "txt" }],
    [".env", undefined, { kind: "text", ext: "txt" }],
    ["code.TS", "application/octet-stream", { kind: "text", ext: "txt" }],
    ["a.pdf", "text/plain", { kind: "text", ext: "txt" }],
    ["a.csv", "image/png", { kind: "refused", reason: "unsupported_content" }],
    ["a.txt", "text/plain; charset", { kind: "refused", reason: "unsupported_content" }],
    ["a.txt", "text /plain", { kind: "refused", reason: "unsupported_content" }],
    ["a.txt", "text/*", { kind: "refused", reason: "unsupported_content" }],
    ["a.zip", undefined, { kind: "refused", reason: "unsupported_content" }],
    ["data.json", undefined, { kind: "refused" }],
    ["page.html", undefined, { kind: "refused" }],
    ["unknown", "application/json", { kind: "refused" }],
    ["unknown", "text/html", { kind: "refused" }],
  ])("classifies %s with %s before acquiring bytes", (name, mime, result) => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    expect(classifyFile({ name: name as string, mime: mime as string | undefined })).toMatchObject(result);
  });
  it("diagnoses invalid MIME and MIME/name disagreement without the full name or contents", async () => {
    const warnings = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    await processFile({ name: "PRIVATE.txt", mime: "invalid", bytes: Buffer.from("SECRET") });
    expect(warnings).toHaveBeenCalledWith({ mime: "invalid", extension: ".txt", outcome: "refused: invalid MIME" });
    classifyFile({ name: "PRIVATE.docx", mime: "application/pdf" });
    expect(warnings).toHaveBeenCalledWith({ mime: "application/pdf", extension: ".docx", outcome: "selected application/pdf" });
    classifyFile({ name: "PRIVATE.bin", mime: "application/pdf" });
    expect(warnings).toHaveBeenCalledWith({ mime: "application/pdf", extension: ".bin", outcome: "selected application/pdf" });
    expect(JSON.stringify(warnings.mock.calls)).not.toMatch(/PRIVATE|SECRET/);
  });
});
