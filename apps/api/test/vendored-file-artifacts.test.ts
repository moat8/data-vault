import { commonFileContract } from "./support/common-file-contract.js";
import { AccountDeleting } from "../src/modules/billing/access.service.js";
import { describe, expect, it } from "vitest";
import { vendoredEntity, vendoredNormalizer, type VendoredSourceTable } from "../src/modules/ingestion/vendored/vendored-normalizer.js";
import { landVendoredFile } from "../src/modules/ingestion/vendored/vendored-artifacts.js";
import { DeferredFileMalformed } from "../src/modules/ingestion/vendored/deferred-file.js";
import { toHttpResponse } from "../src/modules/ingestion/transport.js";
import { HttpResponseError } from "../src/modules/ingestion/transport.js";
import { vendoredExtractor } from "../src/modules/ingestion/vendored/vendored-extractor.js";
import { attachVendoredContent } from "../src/modules/ingestion/vendored/vendored-content.js";
import { attachVendoredAuthority, staticVendoredAuthority } from "../src/modules/ingestion/vendored/vendored-authority.js";
import { RuntimeSourceSession } from "../src/modules/ingestion/source-session.js";
import { airweaveBackendDir, describeWithFork } from "./support/airweave-fork.js";
import { ObjectReadFailure } from "../src/modules/ingestion/source-outcome.js";
import { ConverterUnavailable, type Converted, type Refused } from "../src/platform/converter/index.js";
import { vendoredErrorClassifier } from "../src/modules/ingestion/vendored/vendored-errors.js";

const identity = { connectionName: "Files", providerAccountId: "owner" };
const table: VendoredSourceTable = { sourceType: "onedrive", corpusSegment: "onedrive", permalinkField: "web_url", bodyFields: {}, identity: "graphDrive", safeText: true };
function dump(extra: Record<string, unknown> = {}) {
  return { entity_id: "same", id: "same", drive_id: "drive:one", name: "Report", moat8: { entityType: "OneDriveDriveItemEntity", fields: [] }, ...extra };
}
describe("canonical vendored artifacts", () => {
  it.each(commonFileContract)("common file contract: deferred $name", async (example) => {
    const parent = vendoredEntity(dump() as never, table, identity)!;
    const entities = await landVendoredFile(parent, { version: 1, name: example.name, mime: example.mime, content: { kind: "providerRequest", url: "https://graph.microsoft.com/content" } }, {
      signal: new AbortController().signal,
      fetch: async () => toHttpResponse(200, example.responseMime ? { "content-type": example.responseMime } : {}, example.bytes),
      converter: { convert: async (input) => {
        expect(Buffer.from(input.bytes)).toEqual(Buffer.from(example.bytes));
        if (!example.converted) throw new Error("text/refused input reached Converter");
        return { kind: "converted", artifacts: example.converted };
      } },
    });
    const files = entities.flatMap((entity) => vendoredNormalizer(table)(entity));
    const output = files.find((file) => file.kind === "spreadsheet_tab") ?? files[0]!;
    if (example.text === undefined) expect(output.unretrievable).toBeDefined();
    else {
      expect(output.unretrievable).toBeUndefined();
      const text = Buffer.from(output.content!).toString();
      if (example.converted?.[0]?.ext === "csv" || example.name === "rows.csv") expect(text).toBe(example.text);
      else expect(text).toContain(example.text);
      if (example.converted?.[0]?.ext === "csv") expect(Buffer.from(files[0]!.content!).toString()).toContain("Data");
    }
  });

  it("refuses XHTML-name text before its old compatibility download", async () => {
    const parent = vendoredEntity(dump() as never, table, identity)!;
    const entities = await landVendoredFile(parent, { version: 1, name: "page.xhtml", mime: "text/plain; charset=windows-1251", content: { kind: "providerRequest", url: "https://graph.microsoft.com/content" } }, {
      signal: new AbortController().signal,
      fetch: async () => { throw new Error("excluded original must not download"); },
    });
    expect(vendoredNormalizer(table)(entities[0]!)[0]!.unretrievable?.code).toBe("refused_by_source");
  });

  it.each([
    ["data.json", undefined, undefined, "utf8", "plain"],
    ["data.JSON", "text/plain; charset=unknown", undefined, "utf8", "plain"],
    ["unknown", "application/json; charset=unknown", undefined, "utf8", "plain"],
    ["code.ts", undefined, "application/json; charset=unknown", "utf8", "plain"],
    ["code.ts", undefined, "text/x-json; charset=unknown", "utf8", "plain"],
    ["page.htm", undefined, undefined, "utf8", undefined],
    ["unknown", "text/html; charset=unknown", undefined, "utf8", undefined],
    ["data.json", "application/json; charset=windows-1251", undefined, "encoded", undefined],
    ["data.json", "application/yaml", undefined, "utf8", undefined],
    ["page.html", "application/xhtml+xml", undefined, "utf8", undefined],
    ["data.json", "image/png", undefined, "utf8", undefined],
    ["data.json", undefined, "text/html", "utf8", undefined],
  ])("keeps JSON handling and refuses HTML files for %s / %s / %s", async (name, mime, responseMime, encoding, mode) => {
    const parent = vendoredEntity(dump() as never, table, identity)!;
    const text = '<script>x</script>{"x":"é"}';
    const entities = await landVendoredFile(parent, { version: 1, name: name!, mime, content: { kind: "providerRequest", url: "https://graph.microsoft.com/content" } }, {
      signal: new AbortController().signal,
      fetch: async () => toHttpResponse(200, responseMime ? { "content-type": responseMime } : {}, encoding === "encoded" ? new Uint8Array([0xcf]) : Buffer.from(text)),
    });
    const file = vendoredNormalizer(table)(entities[0]!)[0]!;
    expect(entities[0]!.stableId).toBe(parent.stableId); expect(file.kind).toBe(parent.kind);
    expect(file.segments).toEqual(vendoredNormalizer(table)(parent)[0]!.segments);
    if (mode === undefined) expect(file.unretrievable).toBeDefined();
    else {
      expect(file.unretrievable).toBeUndefined();
      const output = Buffer.from(file.content!).toString();
      expect(output).toContain(mode === "html" ? `\`\`\`html\n${text}\n\`\`\`` : `\`\`\`text\n${text}\n\`\`\``);
      expect(output).toContain("moat8_source_type: onedrive");
    }
  });
  it.each(["metadata", "response"])("decodes explicit charset from %s without changing the Markdown presentation", async (from) => {
    const parent = vendoredEntity(dump() as never, table, identity)!;
    const mime = " Text/Plain ; charset=windows-1251";
    const entities = await landVendoredFile(parent, { version: 1, name: "notes.txt", ...(from === "metadata" ? { mime } : {}), content: { kind: "providerRequest", url: "https://graph.microsoft.com/content" } }, {
      signal: new AbortController().signal,
      fetch: async () => toHttpResponse(200, from === "response" ? { "content-type": mime } : {}, new Uint8Array([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2])),
    });
    const file = vendoredNormalizer(table)(entities[0]!)[0]!;
    expect(file.unretrievable).toBeUndefined();
    expect(file.segments).toEqual(vendoredNormalizer(table)(parent)[0]!.segments);
    expect(Buffer.from(file.content!).toString()).toContain("```text\nПривет\n```");
  });
  it("names drive-scoped identities before landing and preserves raw request IDs", () => {
    const first = vendoredEntity(dump() as never, table, identity)!;
    const second = vendoredEntity(dump({ drive_id: "drive:two" }) as never, table, identity)!;
    expect(first.stableId).toBe("provider:v1.ZHJpdmVpdGVt.ZHJpdmU6b25l.c2FtZQ");
    expect(second.stableId).not.toBe(first.stableId);
    expect(first.raw.dump.id).toBe("same");
    expect(() => vendoredEntity(dump({ drive_id: null }) as never, table, identity)).toThrow();
    expect(vendoredNormalizer(table)(first)[0]!.segments.at(-1)).toContain("provider_v1");
  });
  it("names drive items by immutable drive and item components, so delimiters cannot alias another pair", () => {
    const first = vendoredEntity(dump({ entity_id: "ambiguous:pair", drive_id: "d:1", id: "a" }) as never, table, identity)!;
    const second = vendoredEntity(dump({ entity_id: "ambiguous:pair", drive_id: "d", id: "1:a" }) as never, table, identity)!;
    expect(first.kind).toBe("driveitem"); expect(second.stableId).not.toBe(first.stableId);
  });
  it.each(["not a date", "2026-02-30T00:00:00Z", "2026-01-01T25:00:00Z"])("refuses a supplied malformed provider date: %s", (updated_at) => {
    expect(() => vendoredEntity(dump({ updated_at }) as never, table, identity)).toThrow();
    expect(vendoredEntity(dump({ updated_at: null, created_at: null }) as never, table, identity)!.contentAt).toBeUndefined();
  });
  it("refuses unknown kinds and unknown declared body media instead of silently dropping/reinterpreting them", () => {
    expect(() => vendoredEntity(dump() as never, { ...table, kinds: ["other"] }, identity)).toThrow();
    expect(() => vendoredEntity(dump({ body: "<script>x</script>", content_type: "unexpected" }) as never, { ...table, bodyCandidates: { driveitem: [{ field: "body", media: "plain", mediaField: "content_type" }] } }, identity)).toThrow();
  });
  it("renders selected plain bodies and alternate HTML as inert text and escapes metadata", () => {
    const tenantTable: VendoredSourceTable = { sourceType: "zendesk", corpusSegment: "zendesk", permalinkField: "web_url", safeText: true,
      bodyCandidates: { comment: [{ field: "body", media: "plain" }, { field: "html_body", media: "html" }] }, fieldMedia: { html_body: "html", diff_hunk: "plain" } };
    const entity = vendoredEntity({ entity_id: "1", name: "<img onerror=evil>", body: "literal ``` <script>x</script>", html_body: "<img src=x onerror=evil>````",
      moat8: { entityType: "ZendeskCommentEntity", fields: [{ field: "html_body", label: "HTML", value: "<img src=x onerror=evil>````" }, { field: "author", label: "Author", value: "<script>evil</script>" }, { field: "diff_hunk", label: "Diff", value: "@@ -1 +1 @@\n-old\n+<script>new</script>" }] } }, tenantTable, identity)!;
    const rendered = Buffer.from(vendoredNormalizer(tenantTable)(entity)[0]!.content!).toString();
    expect(rendered).toContain("# &lt;img onerror=evil&gt;");
    expect(rendered).toContain("- **Author:** &lt;script&gt;evil&lt;/script&gt;");
    expect(rendered).toContain("````text\nliteral ``` <script>x</script>\n````");
    expect(rendered).toContain("`````html\n<img src=x onerror=evil>````\n`````");
    expect(rendered).toContain("```text\n@@ -1 +1 @@\n-old\n+<script>new</script>\n```");
  });
  it("does not start conversion if Account deletion begins after downloading", async () => {
    const refused = new AccountDeleting();
    let conversions = 0;
    await expect(landVendoredFile(vendoredEntity(dump() as never, table, identity)!, {
      version: 1, name: "report.docx", content: { kind: "providerRequest", url: "https://graph.microsoft.com/content" },
    }, {
      signal: new AbortController().signal,
      fetch: async () => toHttpResponse(200, {}, new Uint8Array([1])),
      admit: async () => { throw refused; },
      converter: { convert: async () => { conversions++; throw new Error("must not convert"); } },
    })).rejects.toBe(refused);
    expect(conversions).toBe(0);
  });
  it("rechecks work admission when the content response supplies a concrete binary type", async () => {
    const refused = new AccountDeleting();
    await expect(landVendoredFile(vendoredEntity(dump() as never, table, identity)!, {
      version: 1, name: "report.txt", content: { kind: "providerRequest", url: "https://graph.microsoft.com/content" },
    }, {
      signal: new AbortController().signal, fetch: async () => toHttpResponse(200, { "content-type": "application/pdf" }, new Uint8Array([1])),
      admit: async () => { throw refused; }, converter: { convert: async () => ({ kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "content" }] }) },
    })).rejects.toBe(refused);
  });
  it("downloads and converts one admitted document once, rendering metadata beside converted Markdown", async () => {
    const parent = vendoredEntity(dump() as never, table, identity)!;
    let downloads = 0, conversions = 0;
    const entities = await landVendoredFile(parent, { version: 1, name: "report.docx", content: { kind: "providerRequest", url: "https://graph.microsoft.com/content" } }, {
      signal: new AbortController().signal,
      fetch: async () => { downloads++; return toHttpResponse(200, {}, new Uint8Array([1, 2])); },
      converter: { convert: async ({ name, bytes }) => { conversions++; expect(name).toBe("report.docx"); expect([...bytes]).toEqual([1, 2]); return { kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "## Converted\n\nFull document" }] }; } },
    });
    expect(downloads).toBe(1); expect(conversions).toBe(1);
    expect(entities).toHaveLength(1); expect(entities[0]!.stableId).toBe(parent.stableId);
    const content = Buffer.from(vendoredNormalizer(table)(entities[0]!)[0]!.content!).toString();
    expect(content).toContain("# Report"); expect(content).toContain("## Converted\n\nFull document");
  });
  it("lands a permanent workbook index and separately keyed faithful CSV children", async () => {
    const parent = vendoredEntity(dump({ name: "Book.xlsx" }) as never, table, identity)!;
    const csv = '\ufeffName,Value\r\n"a,b",=1+2\r\n';
    const entities = await landVendoredFile(parent, { version: 1, name: "Book.xlsx", content: { kind: "providerRequest", url: "https://graph.microsoft.com/content" } }, {
      signal: new AbortController().signal, fetch: async () => toHttpResponse(200, {}, new Uint8Array([1])),
      converter: { convert: async () => ({ kind: "converted", artifacts: [{ key: "sheet:1.~", title: "First / sheet", ext: "csv", text: csv }, { key: "", title: "Empty key", ext: "csv", text: "" }] }) },
    });
    expect(entities).toHaveLength(3); expect(entities[0]!.kind).toBe("driveitem");
    expect(entities[1]!.kind).toBe("spreadsheet_tab");
    expect(entities[1]!.stableId).toContain(".c2hlZXQ6MS5-");
    expect(entities[1]!.stableId).not.toBe(entities[2]!.stableId);
    const parentFile = vendoredNormalizer(table)(entities[0]!)[0]!;
    const childFile = vendoredNormalizer(table)(entities[1]!)[0]!;
    expect(Buffer.from(childFile.content!).toString()).toBe(csv);
    expect(childFile.segments.slice(0, 3)).toEqual(parentFile.segments.slice(0, 3));
    expect(childFile.segments[3]).toContain("Book.xlsx__");
    expect(Buffer.from(parentFile.content!).toString()).toContain("First / sheet");
    expect(Buffer.from(parentFile.content!).toString()).toContain(".csv)");
  });
  it.each(["text/plain", "application/pdf"])("refuses a %s response for an admitted workbook inventory", async (responseMime) => {
    const parent = vendoredEntity(dump({ name: "book.xls" }) as never, table, identity)!;
    const entities = await landVendoredFile(parent, { version: 1, name: "book.xls", mime: "application/octet-stream", content: { kind: "providerRequest", url: "https://graph.microsoft.com/content" } }, {
      signal: new AbortController().signal,
      fetch: async () => toHttpResponse(200, { "content-type": responseMime }, Buffer.from("response text")),
      converter: { convert: async () => ({ kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "converted document" }] }) },
    });
    expect(entities).toHaveLength(1);
    expect(entities[0]!.stableId).toBe(parent.stableId);
    const file = vendoredNormalizer(table)(entities[0]!)[0]!;
    expect(file.unretrievable).toMatchObject({ code: "refused_by_source", detail: expect.stringContaining("workbook") });
    expect(file.content).toBeUndefined();
  });
  it.each([["archive.zip", undefined], ["huge.pdf", 32 * 1024 * 1024 + 1]])("refuses %s before any download or conversion while retaining the parent identity", async (name, declaredSize) => {
    const parent = vendoredEntity(dump() as never, table, identity)!;
    const entities = await landVendoredFile(parent, { version: 1, name, ...(declaredSize === undefined ? {} : { declaredSize }), content: { kind: "providerRequest", url: "https://graph.microsoft.com/content" } }, {
      signal: new AbortController().signal, fetch: async () => { throw new Error("download must not run"); }, converter: { convert: async () => { throw new Error("converter must not run"); } },
    });
    expect(entities[0]!.stableId).toBe(parent.stableId);
    expect(vendoredNormalizer(table)(entities[0]!)[0]!.unretrievable?.code).toBe(declaredSize === undefined ? "refused_by_source" : "too_large");
  });
  it.each([
    ["rows.csv", undefined, '\ufeffName,Value\r\n"a,b",=1+2\r\n', "csv"],
    ["Makefile", undefined, "all:\n\t@echo ok\n", "text"],
    [".gitignore", undefined, "", "text"],
    ["config.unknown", "application/json", "{}", "text"],
  ])("preserves admitted UTF-8 %s without calling the binary Converter", async (name, mime, text, mode) => {
    const parent = vendoredEntity(dump() as never, table, identity)!;
    const bytes = Buffer.from(text!);
    const entities = await landVendoredFile(parent, { version: 1, name: name!, ...(mime ? { mime } : {}), content: { kind: "providerRequest", url: "https://graph.microsoft.com/content" } }, {
      signal: new AbortController().signal, fetch: async () => toHttpResponse(200, {}, bytes), converter: { convert: async () => { throw new Error("text must not call Converter"); } },
    });
    const file = vendoredNormalizer(table)(entities[0]!)[0]!;
    expect(file.unretrievable).toBeUndefined();
    if (mode === "csv") expect(file.content).toEqual(bytes);
    else { const rendered = Buffer.from(file.content!).toString(); expect(rendered).toContain(text!); expect(rendered).toContain(mode === "html" ? "`````html" : "```text"); }
  });
  it.each([new Uint8Array([0xc3, 0x28]), new Uint8Array([65, 0, 66])])("refuses invalid or binary bytes admitted only by a code extension", async (bytes) => {
    const entities = await landVendoredFile(vendoredEntity(dump() as never, table, identity)!, { version: 1, name: "code.ts", content: { kind: "providerRequest", url: "https://graph.microsoft.com/content" } }, {
      signal: new AbortController().signal, fetch: async () => toHttpResponse(200, {}, bytes),
    });
    expect(vendoredNormalizer(table)(entities[0]!)[0]!.unretrievable?.code).toBe("refused_by_source");
  });
  it("refuses inline provider text for every adopted Source, before any fetch or Converter", async () => {
    const input = { signal: new AbortController().signal, fetch: async () => { throw new Error("inline must not fetch"); }, converter: { convert: async () => { throw new Error("inline must not convert"); } } };
    const file = { version: 1 as const, name: "message.html", content: { kind: "inlineText" as const, media: "html" as const, text: "<script>x</script>" } };
    await expect(landVendoredFile(vendoredEntity(dump() as never, table, identity)!, file, input)).rejects.toThrow(DeferredFileMalformed);
    const onenote: VendoredSourceTable = { sourceType: "onenote", corpusSegment: "onenote", permalinkField: "web_url", identity: "onenote", safeText: true };
    const page = vendoredEntity({ entity_id: "p", id: "p", name: "Page", moat8: { entityType: "OneNotePageFileEntity", fields: [] } }, onenote, identity)!;
    await expect(landVendoredFile(page, file, input)).rejects.toThrow(DeferredFileMalformed);
  });
  it.each([
    { mime: "application/pdf", url: "https://graph.microsoft.com/v1.0/me/onenote/pages/p1/content" },
    { mime: "text/html", url: "https://graph.microsoft.com/v1.0/me/onenote/pages/other/content" },
    { mime: "text/html", url: "https://graph.microsoft.com/v1.0/me/drive/items/p1/content" },
  ])("rejects malformed OneNote body provenance before content access: $mime / $url", async ({ mime, url }) => {
    const onenote: VendoredSourceTable = { sourceType: "onenote", corpusSegment: "onenote", permalinkField: "web_url", identity: "onenote", safeText: true };
    const parent = vendoredEntity({ entity_id: "p1", id: "p1", name: "Page", moat8: { entityType: "OneNotePageFileEntity", fields: [] } }, onenote, identity)!;
    await expect(landVendoredFile(parent, { version: 1, name: "page.html", mime, content: { kind: "providerRequest", url } }, {
      signal: new AbortController().signal, fetch: async () => { throw new Error("malformed body must not fetch"); },
    })).rejects.toThrow("malformed deferred file descriptor");
  });
  it("refuses final escaped metadata over the Device delivery limit without producing oversized bytes", () => {
    const entity = vendoredEntity(dump({ moat8: { entityType: "OneDriveDriveItemEntity", fields: [{ field: "description", label: "Description", value: "<".repeat(26 * 1024 * 1024) }] } }) as never, table, identity)!;
    const file = vendoredNormalizer(table)(entity)[0]!;
    expect(file.content === undefined).toBe(true); expect(file.unretrievable?.code).toBe("too_large");
  });
  it("keeps the permanent parent through refusal, recovery and renamed/current workbook sheets", async () => {
    const parent = vendoredEntity(dump({ name: "Book.xlsx" }) as never, table, identity)!;
    const file = { version: 1 as const, name: "Book.xlsx", content: { kind: "providerRequest" as const, url: "https://graph.microsoft.com/content" } };
    let result: Converted | Refused = { kind: "refused", reason: "encrypted" };
    const input = { signal: new AbortController().signal, fetch: async () => toHttpResponse(200, {}, new Uint8Array([1])), converter: { convert: async () => result } };
    const refused = await landVendoredFile(parent, file, input);
    result = { kind: "converted", artifacts: [{ key: "stable-xlsx-id", title: "Old tab", ext: "csv", text: "value\r\n1\r\n" }, { key: "removed", title: "Removed", ext: "csv", text: "old" }] };
    const success = await landVendoredFile(parent, file, input);
    const identical = await landVendoredFile(parent, file, input);
    expect(identical.map(vendoredNormalizer(table))).toEqual(success.map(vendoredNormalizer(table)));
    result = { kind: "converted", artifacts: [{ key: "stable-xlsx-id", title: "Renamed tab", ext: "csv", text: "value\r\n1\r\n" }] };
    const renamed = await landVendoredFile(parent, file, input);
    expect(renamed[1]!.stableId).toBe(success[1]!.stableId);
    expect(vendoredNormalizer(table)(renamed[1]!)[0]!.segments).not.toEqual(vendoredNormalizer(table)(success[1]!)[0]!.segments);
    expect(Buffer.from(vendoredNormalizer(table)(renamed[0]!)[0]!.content!).toString()).not.toContain("Removed");
    result = { kind: "refused", reason: "encrypted" };
    const again = await landVendoredFile(parent, file, input);
    expect(again).toHaveLength(1);
    expect([refused[0], success[0], renamed[0], again[0]].map((entity) => vendoredNormalizer(table)(entity!)[0]!.segments)).toEqual(Array(4).fill(vendoredNormalizer(table)(parent)[0]!.segments));
    result = { kind: "converted", artifacts: [{ key: "New name", title: "New name", ext: "csv", text: "same" }] };
    const nameKeyRename = await landVendoredFile(parent, { ...file, name: "Book.ods" }, input);
    expect(nameKeyRename[1]!.stableId).not.toBe(success[1]!.stableId);
  });
  it("discards a dispatched Converter result after cancellation and classifies unavailable as retry", async () => {
    const controller = new AbortController();
    let settle: ((value: Converted | Refused) => void) | undefined;
    let started: (() => void) | undefined;
    const converting = new Promise<void>((resolve) => { started = resolve; });
    const operation = landVendoredFile(vendoredEntity(dump() as never, table, identity)!, { version: 1, name: "doc.pdf", content: { kind: "providerRequest", url: "https://graph.microsoft.com/content" } }, {
      signal: controller.signal, fetch: async () => toHttpResponse(200, {}, new Uint8Array([1])), converter: { convert: () => new Promise((resolve) => { settle = resolve; started!(); }) },
    });
    await converting;
    const reason = new Error("read cancelled"); controller.abort(reason);
    let completed = false; operation.finally(() => { completed = true; }).catch(() => undefined);
    await Promise.resolve(); expect(completed).toBe(false);
    settle!({ kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "must be discarded" }] });
    await expect(operation).rejects.toBe(reason);
    expect(vendoredErrorClassifier("files")(new ConverterUnavailable("no_socket"))).toMatchObject({ kind: "retry" });
  });
  it.each([
    ["document.docx", [{ key: "", title: "", ext: "csv", text: "bad" }]],
    ["document.docx", [{ key: "sheet", title: "", ext: "md", text: "bad" }]],
    ["book.xlsx", [{ key: "1", title: "Tab", ext: "md", text: "bad" }]],
    ["book.xlsx", [{ key: "1", title: "Tab", ext: "csv", text: "ok" }, { key: "1", title: "Other", ext: "csv", text: "bad" }]],
    ["book.xlsx", [{ key: "\ud800", title: "Tab", ext: "csv", text: "bad" }]],
    ["book.xlsx", [{ key: "line\nkey", title: "Tab", ext: "csv", text: "bad" }]],
  ])("validates the complete %s output before returning any book children", async (name, artifacts) => {
    const entities = await landVendoredFile(vendoredEntity(dump() as never, table, identity)!, { version: 1, name: name as string, content: { kind: "providerRequest", url: "https://graph.microsoft.com/content" } }, {
      signal: new AbortController().signal, fetch: async () => toHttpResponse(200, {}, new Uint8Array([1])), converter: { convert: async () => ({ kind: "converted", artifacts: artifacts as never }) },
    });
    expect(entities).toHaveLength(1);
    expect(vendoredNormalizer(table)(entities[0]!)[0]!.unretrievable?.detail).toBe("converter: crashed");
  });
  it.each(["javascript:alert(1)", "https://u:p@example.com/view", "https://graph.microsoft.com/v1.0/me/onenote/pages/id/content"])("does not use an unsafe/API URL as browser provenance: %s", (web_url) => {
    expect(vendoredEntity(dump({ web_url }) as never, table, identity)!.sourceUrl).toBeUndefined();
  });
  it("refuses invalid Unicode identity components rather than replacement-colliding", () => {
    expect(() => vendoredEntity(dump({ drive_id: "\ud800" }) as never, table, identity)).toThrow();
  });
  it("uses the CSV parent path on invalid-byte refusal as well as success", async () => {
    const parent = vendoredEntity(dump() as never, table, identity)!;
    const file = { version: 1 as const, name: "rows.csv", content: { kind: "providerRequest" as const, url: "https://graph.microsoft.com/content" } };
    const first = await landVendoredFile(parent, file, { signal: new AbortController().signal, fetch: async () => toHttpResponse(200, {}, Buffer.from("x\r\n=1\r\n")) });
    const refused = await landVendoredFile(parent, file, { signal: new AbortController().signal, fetch: async () => toHttpResponse(200, {}, new Uint8Array([0])) });
    expect(vendoredNormalizer(table)(refused[0]!)[0]!.segments).toEqual(vendoredNormalizer(table)(first[0]!)[0]!.segments);
  });
});

describeWithFork("the opted-in extractor file pipeline", () => {
  it("continues after a file-specific refusal and a forbidden file, landing the final file sequentially", async () => {
    const rows = ["refused", "forbidden", "final"].map((id) => ({ entity_id: id, name: `${id}.pdf`, local_path: "opaque-marker", url: "https://api.box.com/content",
      moat8: { entityType: "BoxFileEntity", fields: [], file: { version: 1, name: `${id}.pdf`, content: { kind: "providerRequest", url: "https://api.box.com/content" } } } }));
    const fixtureTable: VendoredSourceTable = { sourceType: "fixture.entities", corpusSegment: "files", permalinkField: "web_url", identity: "box", safeText: true };
    const session = new RuntimeSourceSession({ sourceType: "fixture.entities", connectionId: "connection", cursor: undefined, mode: "full", signal: new AbortController().signal, http: { send: async () => { throw new Error("ordinary HTTP must not fetch content"); } } });
    attachVendoredAuthority(session, staticVendoredAuthority("unused"));
    const downloads: string[] = [], conversions: string[] = [];
    attachVendoredContent(session, async ({ dump }) => {
      const id = String(dump.entity_id); downloads.push(id);
      if (id === "forbidden") throw new HttpResponseError({ method: "GET", url: "https://api.box.com/content" }, toHttpResponse(403, {}, new Uint8Array()));
      return toHttpResponse(200, {}, Buffer.from(id));
    }, () => undefined);
    const extractor = vendoredExtractor(fixtureTable, { backendDir: airweaveBackendDir()! }, true, { deferredFiles: true }, { convert: async ({ bytes }) => {
      const id = Buffer.from(bytes).toString(); conversions.push(id);
      return id === "refused" ? { kind: "refused", reason: "no_text" } : { kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "Final page content" }] };
    } });
    const iterator = extractor.enumerate(session, { connectionId: "connection", providerAccountId: "owner", pathName: "Files", config: { selection: [], entities: rows } } as never)[Symbol.asyncIterator]();
    const refused = await iterator.next();
    expect(vendoredNormalizer(fixtureTable)(refused.value!)[0]!.unretrievable?.detail).toBe("converter: no_text");
    await expect(iterator.next()).rejects.toBeInstanceOf(ObjectReadFailure);
    const final = await iterator.next();
    expect(Buffer.from(vendoredNormalizer(fixtureTable)(final.value!)[0]!.content!).toString()).toContain("Final page content");
    expect(final.value!.raw.dump).not.toHaveProperty("local_path");
    expect(final.value!.raw.dump).not.toHaveProperty("url");
    expect(final.value!.raw.dump.moat8).not.toHaveProperty("file");
    expect((await iterator.next()).done).toBe(true);
    expect(downloads).toEqual(["refused", "forbidden", "final"]); expect(conversions).toEqual(["refused", "final"]);
  });
});
