import { commonFileContract } from "./support/common-file-contract.js";
import { type Converter, ConverterUnavailable } from "../src/platform/converter/index.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sourceCredentialForTest } from "../src/modules/connections/source-credential.testing.js";
import { Exporter } from "../src/modules/export/exporter.js";
import { authorizerFor } from "../src/modules/ingestion/credential-authorizer.js";
import { CredentialRenewalNotBuilt } from "../src/modules/ingestion/credential-renewal.js";
import { InMemoryReadProgress } from "../src/modules/ingestion/read-progress.js";
import { InMemoryRequestBudget, connectionScopedBudgetAccount } from "../src/modules/ingestion/request-budget.js";
import { ExponentialBackoffRetryPolicy } from "../src/modules/ingestion/retry-policy.js";
import type { SourcePlugin } from "../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { SourceRuntime } from "../src/modules/ingestion/source-runtime.js";
import { type StoredRead, readObjectsStoring, readStoring } from "./support/stored-read.js";
import { GOOGLE_DRIVE_SOURCE_TYPE } from "../src/modules/ingestion/sources/google-drive/config.js";
import { DriveSharedDrivesUnbounded, MAX_DRIVES_PAGES } from "../src/modules/ingestion/sources/google-drive/drive-api.js";
import { defineGoogleDriveSource } from "../src/modules/ingestion/sources/google-drive/google-drive.js";
import {
  MY_DRIVE_NODE_ID,
  SHARED_WITH_ME_NODE_ID,
} from "../src/modules/ingestion/sources/google-drive/selection.js";
import { FAKE_MY_DRIVE_ROOT_ID, type FakeDrive, startFakeDrive } from "./support/fake-drive.js";

/**
 * **The Drive read path, driven through the real Source Runtime against a fake Drive.**
 *
 * Everything between the plugin and the socket is the real thing: `SourceRuntime`'s branch on the
 * declaration, its refusal to construct a census from a walk that did not end on its own terms, its
 * body pass and its coverage rule; the budgeted transport with its host allowlist and its two
 * per-API buckets; the real `Exporter` with its path rules and its refusals. Only the two things
 * that need a database — the Connection lookup and the credential store — are stood in for, exactly
 * as `source-runtime.test.ts` does and for the same reason.
 *
 * ⚠ **The version *diff* is not proved here, and cannot be**: `#storedVersions` reads
 * `manifest_files.source_version`, this harness has no database, so every entry compares unequal and
 * every object is fetched. That is the runtime's own declared degradation — *expensive rather than
 * wrong* — and it is `test/integration/google-drive.test.ts` that holds the other half.
 *
 * What that buys is the thing the prototype's dead Gmail retry is the standing warning about: every
 * declaration in `google-drive.ts` has a caller here, so a slot that is wrong fails rather than
 * reads well. See `support/fake-drive.ts` for what a fake Drive can and cannot prove.
 */

const VAULT_ID = "018f5b3c-0000-7000-8000-00000000d21e";
const CONNECTION_ID = "018f5b3c-0000-7000-8000-00000000d21f";
const scope = { vaultId: VAULT_ID } as never;

const WORK_FOLDER = "0Bwork";
const ENGINEERING_DRIVE = "0ABengineering";

let drive: FakeDrive;
let plugin: SourcePlugin;
let runtime: SourceRuntime;
let registry: SourceRegistry;
let selection: string[];
/** `connections.provider_account_id` — nullable until the account is bound, so a test can unset it. */
let providerAccountId: string | null;
/** A clock the budget's own pause can advance, so a `throttled` bucket unblocks in one hop. */
let clock: number;
let converter: Converter;

beforeAll(async () => {
  drive = await startFakeDrive();
});

afterAll(async () => {
  await drive?.close();
});

/** The corpus every test starts from — one of every enumerable shape and one that is invisible. */
function seedDrive(): void {
  drive.put({ id: WORK_FOLDER, name: "Work", mimeType: "application/vnd.google-apps.folder", parents: [FAKE_MY_DRIVE_ROOT_ID] });
  drive.put({
    id: "doc-q3",
    name: "Q3 plan",
    mimeType: "application/vnd.google-apps.document",
    parents: [WORK_FOLDER],
    webViewLink: "https://docs.google.com/document/d/doc-q3/edit",
    content: "# Q3\n\nthe plan\n",
  });
  drive.put({ id: "txt-notes", name: "notes.txt", mimeType: "text/plain", parents: [FAKE_MY_DRIVE_ROOT_ID], content: "plain notes" });
  drive.put({
    id: "sheet-budget",
    name: "Budget",
    mimeType: "application/vnd.google-apps.spreadsheet",
    parents: [WORK_FOLDER],
    tabs: [
      { sheetId: 0, title: "Overview", rows: [["heading", "value"], ["total", "42"]] },
      { sheetId: 7, title: "Q3", rows: [["a,b", 'say "hi"']] },
    ],
  });
  // ⚠ Invisible, not skipped. It must produce no Entity **and** no skip, because a
  // `forbidden` skip would downgrade every full read and disable deletion for this whole Connection.
  drive.put({ id: "img-holiday", name: "holiday.jpg", mimeType: "image/jpeg", parents: [FAKE_MY_DRIVE_ROOT_ID] });
  drive.put({
    id: "doc-nda",
    name: "Mutual NDA",
    mimeType: "application/vnd.google-apps.document",
    // A parent we cannot read, which is the ordinary shape of a file somebody shared with us.
    parents: ["0Bsomeone-elses-folder"],
    sharedWithMe: true,
    content: "# NDA\n",
  });

  drive.addSharedDrive({ id: ENGINEERING_DRIVE, name: "Engineering" });
  drive.put({
    id: "doc-spec",
    name: "Design spec",
    mimeType: "application/vnd.google-apps.document",
    parents: [ENGINEERING_DRIVE],
    driveId: ENGINEERING_DRIVE,
    content: "# Spec\n",
  });
}

beforeEach(async () => {
  await drive.close().catch(() => undefined);
  drive = await startFakeDrive();
  selection = [];
  providerAccountId = "person@example.test";
  clock = 0;

  registry = new SourceRegistry();
  converter = { convert: async () => ({ kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "# Converted\n" }] }) };
  plugin = defineGoogleDriveSource(drive.endpoints, { convert: (input) => converter.convert(input) }) as SourcePlugin;
  registry.register(plugin);

  const connections = {
    find: async () => ({
      id: CONNECTION_ID,
      vaultId: VAULT_ID,
      sourceType: GOOGLE_DRIVE_SOURCE_TYPE,
      displayName: "Google Drive",
      config: { selection },
      state: "active",
      providerAccountId,
      credentialOwnerId: null,
      connectedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
    markNeedsReconnect: async () => undefined as never,
  };
  const credentials = {
    open: async () =>
      sourceCredentialForTest({ connectionId: CONNECTION_ID, secret: JSON.stringify({ accessToken: "an-access-token" }) }),
  };
  const renewal = {
    renew: async () => {
      throw new CredentialRenewalNotBuilt("oauth2-refresh");
    },
  };

  runtime = new SourceRuntime(
    registry,
    connections as never,
    credentials as never,
    new Exporter(),
    // The **real** in-memory budget, with the two host-keyed buckets the plugin declares. `sleep`
    // advances the clock rather than the wall, so a `throttled` pause is honoured in one hop instead
    // of a minute.
    new InMemoryRequestBudget({
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    }),
    new ExponentialBackoffRetryPolicy({ maxAttempts: 3, baseDelayMs: 0, random: () => 0 }),
    renewal as never,
    new InMemoryReadProgress(),
  );

  seedDrive();
});

const read = (options: { readonly cursor?: string; readonly forceFull?: boolean } = {}): Promise<StoredRead> =>
  readStoring(runtime, scope, { connectionId: CONNECTION_ID, ...options });

const pathsOf = (outcome: StoredRead): string[] => outcome.files.map((file) => file.object.path).sort();

/**
 * **The census this read produced, or `undefined` for one that did not earn a deletion permit.**
 *
 * ⚠ Read through `result.census` and never through `coverage`, which for a census Source is
 * **always** `incremental` and deliberately so: a census read's `objects` are the ones whose version
 * moved, so calling that pass `full-connection` would hand `deleteAbsentFromConnection` a kept set of
 * *what changed today* [`source-runtime.ts`, `#coverage`]. The permit is the census's **presence**,
 * and presence is completeness — a census that threw or that admitted an incompleteness is absent.
 */
const censusOf = (outcome: StoredRead): readonly { sourceObjectId: string; kind: string; version: string }[] | undefined =>
  outcome.enumeration.result.outcome === "completed" ? outcome.enumeration.result.census : undefined;

/** Every address the census named, sorted — what reconciliation would keep. */
const censusIdsOf = (outcome: StoredRead): string[] =>
  (censusOf(outcome) ?? []).map((entry) => `${entry.sourceObjectId}:${entry.kind}`).sort();

const versionOf = (outcome: StoredRead, sourceObjectId: string): string | undefined =>
  censusOf(outcome)?.find((entry) => entry.sourceObjectId === sourceObjectId)?.version;

const contentOf = (outcome: StoredRead, ends: string): string =>
  Buffer.from(outcome.files.find((file) => file.object.path.endsWith(ends))?.content ?? new Uint8Array()).toString("utf8");

/** A session for the two slots that are called outside a read [`source-runtime.ts`, `openSession`]. */
async function withSession<T>(use: (session: Parameters<NonNullable<SourcePlugin["selection"]>["browse"]>[0]) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  try {
    return await use(
      runtime.openSession({
        connectionId: CONNECTION_ID,
        scope,
        // Both of those slots run before or beside the account being known, so they take the
        // connection-scoped bucket exactly as the two real callers do.
        budgetIdentity: { kind: "discovery", connectionId: CONNECTION_ID },
        plugin,
        access: authorizerFor(
          plugin.authKind,
          sourceCredentialForTest({ connectionId: CONNECTION_ID, secret: JSON.stringify({ accessToken: "an-access-token" }) }),
        ),
        signal: controller.signal,
      }),
    );
  } finally {
    controller.abort();
  }
}

// ── The census read ──────────────────────────────────────────────────────────────────────────────

describe("a census read of the whole addressable corpus", () => {
  it.each(["html", "htm", "xhtml"])("exports native Docs and Sheets with .%s titles through read and Prepare", async (extension) => {
    converter = { convert: async () => { throw new Error("native Google resources must not reach Converter"); } };
    drive.put({ id: "native-doc", name: `Document.${extension}`, mimeType: "application/vnd.google-apps.document", parents: [WORK_FOLDER], content: "# Native document\n" });
    drive.put({ id: "native-sheet", name: `Book.${extension}`, mimeType: "application/vnd.google-apps.spreadsheet", parents: [WORK_FOLDER],
      tabs: [{ sheetId: 0, title: "First", rows: [["first", "1"]] }, { sheetId: 7, title: "Second", rows: [["second", "2"]] }] });
    const expected = [
      { sourceObjectId: "native-doc", kind: "document", path: `google_drive/person@example.test/My Drive/Work/Document.${extension}__native-doc.md`, text: "# Native document\n" },
      { sourceObjectId: "native-sheet~0", kind: "spreadsheet_tab", path: `google_drive/person@example.test/My Drive/Work/Book.${extension}/First__native-sheet~0.csv`, text: "first,1" },
      { sourceObjectId: "native-sheet~7", kind: "spreadsheet_tab", path: `google_drive/person@example.test/My Drive/Work/Book.${extension}/Second__native-sheet~7.csv`, text: "second,2" },
    ];
    const ordinary = await read();
    expect(censusIdsOf(ordinary)).toEqual(expect.arrayContaining(expected.map(({ sourceObjectId, kind }) => `${sourceObjectId}:${kind}`)));
    expect(ordinary.enumeration.result.outcome === "completed" && ordinary.enumeration.result.fileExclusions).toEqual([]);
    const prepared = await readObjectsStoring(runtime, scope, CONNECTION_ID, expected.map(({ sourceObjectId, kind }) => ({ sourceObjectId, kind })));
    for (const result of [ordinary, prepared]) {
      expect(result.enumeration.result.outcome).toBe("completed");
      for (const file of expected) {
        const output = result.files.find(({ object }) => object.sourceObjectId === file.sourceObjectId);
        expect(output?.object.path).toBe(file.path);
        expect(Buffer.from(output!.content!).toString()).toBe(file.text);
      }
    }
  });

  it("keeps a supported target in the census when an HTML-named shortcut is listed first", async () => {
    drive.put({ id: "html-shortcut", name: "Keep.html", mimeType: "application/vnd.google-apps.shortcut", parents: [WORK_FOLDER],
      shortcutDetails: { targetId: "shortcut-target", targetMimeType: "text/plain" } });
    drive.put({ id: "shortcut-target", name: "Keep.txt", mimeType: "text/plain", parents: [WORK_FOLDER], content: "keep this file" });
    const outcome = await read();
    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(censusIdsOf(outcome)).toContain("shortcut-target:uploaded_file");
    expect(censusOf(outcome)?.some(({ sourceObjectId }) => sourceObjectId === "html-shortcut")).toBe(false);
    expect(outcome.enumeration.result.outcome === "completed" && outcome.enumeration.result.fileExclusions).toEqual([]);
    expect(contentOf(outcome, "Keep__shortcut-target.txt")).toBe("keep this file");
  });

  it.each(commonFileContract)("common file contract: Drive $name", async (example) => {
    converter = { convert: async (input) => {
      expect(Buffer.from(input.bytes)).toEqual(Buffer.from(example.bytes));
      if (!example.converted) throw new Error("text/refused input reached Converter");
      return { kind: "converted", artifacts: example.converted };
    } };
    drive.put({ id: "common-contract", name: example.name, mimeType: example.mime ?? "", responseMime: example.responseMime, parents: [WORK_FOLDER], content: example.bytes });
    const key = example.converted?.[0]?.ext === "csv" ? "~7" : "";
    const sourceObjectId = `common-contract${key}`;
    const result = await read();
    expect(result.enumeration.result.outcome).toBe("completed");
    const output = result.files.find((file) => file.object.sourceObjectId === sourceObjectId);
    if (example.text === undefined) expect(output?.content).toBeUndefined();
    else {
      expect(Buffer.from(output!.content!).toString()).toBe(example.text);
      const prepared = await readObjectsStoring(runtime, scope, CONNECTION_ID, [{ sourceObjectId, kind: output!.object.kind }]);
      expect(prepared.files[0]?.object.path).toBe(output!.object.path);
      expect(Buffer.from(prepared.files[0]!.content!).toString()).toBe(example.text);
    }
  });

  it("admits common name fallbacks and decodes metadata and response charsets through read and addressed Prepare", async () => {
    drive.put({ id: "common-yaml", name: "config.yaml", mimeType: "application/octet-stream", parents: [WORK_FOLDER], content: Buffer.from([0x63, 0x61, 0x66, 0xe9]), responseMime: "application/yaml; charset=windows-1252" });
    drive.put({ id: "common-code", name: "code.py", mimeType: " Text/Plain; charset=UTF-16LE ", parents: [WORK_FOLDER], content: Buffer.from("answer = 42", "utf16le") });
    drive.put({ id: "common-name", name: "Makefile", mimeType: "", parents: [WORK_FOLDER], content: "all: build" });
    const outcome = await read();
    expect(censusIdsOf(outcome)).toEqual(expect.arrayContaining(["common-yaml:uploaded_file", "common-code:uploaded_file", "common-name:uploaded_file"]));
    const yaml = outcome.files.find((file) => file.object.sourceObjectId === "common-yaml");
    expect(yaml?.object.path).toBe("google_drive/person@example.test/My Drive/Work/config__common-yaml.yaml");
    expect(yaml?.content).toEqual(new TextEncoder().encode("café"));
    expect(outcome.files.find((file) => file.object.sourceObjectId === "common-code")?.content).toEqual(new TextEncoder().encode("answer = 42"));
    const prepared = await readObjectsStoring(runtime, scope, CONNECTION_ID, [{ sourceObjectId: "common-yaml", kind: "uploaded_file" }]);
    expect(prepared.files[0]?.content).toEqual(new TextEncoder().encode("café"));
  });

  it.each([
    ["rows.csv", "text/csv", "a,b\r\n", "a,b\r\n", true],
    ["data.xml", " Application/XML ", "<a>42</a>", "<a>42</a>", true],
    ["code.py", "application/octet-stream", "print(42)", "print(42)", true],
    ["Dockerfile", "", "FROM scratch", "FROM scratch", true],
    ["mismatch.csv", "application/pdf", "%PDF-fixture", "# Converted\n", true],
    ["alias.xls", "application/x-msexcel", "book", "", true],
    ["forged.txt", "image/png", "hi", "", false],
    ["invalid.txt", "text/plain;broken", "hi", "", false],
    ["Native.txt", "application/vnd.google-apps.presentation", "hi", "", false],
    ["Link.txt", "application/vnd.google-apps.shortcut", "hi", "", false],
  ])("applies the common matrix to listing/read/Prepare for %s and %s", async (name, mimeType, content, expected, accepted) => {
    const book = name === "alias.xls";
    if (book) converter = { convert: async () => ({ kind: "converted", artifacts: [{ key: "7", title: "Data", ext: "csv", text: "42\r\n" }] }) };
    drive.put({ id: "matrix", name, mimeType, content, parents: [WORK_FOLDER] });
    const outcome = await read();
    const sourceObjectId = book ? "matrix~7" : "matrix";
    const kind = book ? "spreadsheet_tab" : "uploaded_file";
    const file = outcome.files.find((item) => item.object.sourceObjectId === sourceObjectId);
    expect(censusIdsOf(outcome).includes(`${sourceObjectId}:${kind}`)).toBe(accepted);
    if (accepted) {
      expect(Buffer.from(file!.content!).toString("utf8")).toBe(book ? "42\r\n" : expected);
      const prepared = await readObjectsStoring(runtime, scope, CONNECTION_ID, [{ sourceObjectId, kind }]);
      expect(Buffer.from(prepared.files[0]!.content!).toString("utf8")).toBe(book ? "42\r\n" : expected);
    } else expect(file).toBeUndefined();
    drive.pageSize = 100;
    const page = await withSession((session) => plugin.selection!.browse(session, WORK_FOLDER, undefined));
    expect(page.nodes.some((node) => node.id === "matrix")).toBe(accepted);
  });

  it.each([
    ["bad-utf8", "notes.txt", "text/plain", "application/octet-stream", Buffer.from([0xff]), "malformed text"],
    ["bad-bom", "notes.txt", "text/plain; charset=utf-8", "application/octet-stream", Buffer.from([0xff, 0xfe, 65, 0]), "conflicting charset/BOM"],
    ["bad-charset", "notes.txt", "text/plain; charset=unknown", "application/octet-stream", Buffer.from("hi"), "unsupported charset"],
    ["bad-response", "notes.txt", "text/plain", "text/csv", Buffer.from("hi"), "disagrees"],
  ])("keeps %s in the census with an explained content refusal", async (id, name, mimeType, responseMime, content, detail) => {
    drive.put({ id, name, mimeType, responseMime, content, parents: [WORK_FOLDER] });
    const outcome = await read();
    expect(censusIdsOf(outcome)).toContain(`${id}:uploaded_file`);
    const file = outcome.files.find((item) => item.object.sourceObjectId === id);
    expect(file?.content).toBeUndefined();
    expect(file?.object.unretrievable?.detail).toContain(detail);
    const prepared = await readObjectsStoring(runtime, scope, CONNECTION_ID, [{ sourceObjectId: id, kind: "uploaded_file" }]);
    expect(prepared.files[0]?.object.unretrievable?.detail).toContain(detail);
  });

  it.each([
    ["data.json", "application/json", undefined, true],
    ["data.json", "application/json; charset=windows-1252", undefined, false],
    ["data.json", "APPLICATION/JSON", undefined, false],
    ["data.json", "application/octet-stream", undefined, false],
    ["data.json", "text/plain; charset=utf-16le", undefined, true],
    ["page.html", "text/html; charset=utf-16le", undefined, false],
    ["page.html", "application/octet-stream", undefined, false],
    ["page.html", "application/pdf", undefined, false],
    ["data.html", "application/json", undefined, false],
    ["report.pdf", "text/html", undefined, false],
    ["document", 'Application/XHTML+XML; charset="utf-8"', undefined, false],
    ["page.xhtml", "invalid MIME", undefined, false],
    ["page.htm", "TEXT/HTML", undefined, false],
    ["page.xhtml", "application/xml", undefined, false],
    ["page.xhtml", "text/plain; charset=utf-16le", undefined, false],
    ["data.yaml", "application/problem+json", undefined, false],
    ["data.yaml", "text/plain", "text/html; charset=utf-16le", false],
    ["data.yaml", "application/yaml", "application/json", false],
    ["data.json", "application/pdf", undefined, true],
  ])("preserves JSON compatibility and excludes original/response HTML for %s %s %s", async (name, mimeType, responseMime, accepted) => {
    const bytes = Buffer.from([0xff, 0xfe, 0x61, 0]);
    drive.put({ id: "compat", name, mimeType, responseMime, content: bytes, parents: [WORK_FOLDER] });
    const outcome = await read();
    const file = outcome.files.find((item) => item.object.sourceObjectId === "compat");
    if (accepted) {
      expect(file?.content).toEqual(mimeType === "application/pdf" ? new TextEncoder().encode("# Converted\n") : bytes);
      expect(censusIdsOf(outcome)).toContain("compat:uploaded_file");
    } else if (responseMime?.startsWith("text/html")) {
      expect(file?.content).toBeUndefined();
      expect(file?.object.unretrievable?.detail).toContain("HTML content response");
      expect(censusIdsOf(outcome)).toContain("compat:uploaded_file");
    } else if (mimeType === "application/yaml") {
      expect(file?.content).toBeUndefined();
      expect(file?.object.unretrievable?.detail).toContain("JSON/HTML");
    } else {
      expect(file).toBeUndefined();
      expect(censusIdsOf(outcome)).not.toContain("compat:uploaded_file");
    }
  });

  it("lands a census conversion refusal as one file and recovers to sheets", async () => {
    drive.put({ id: "book-refused", name: "Budget.ods", mimeType: "application/vnd.oasis.opendocument.spreadsheet", parents: [WORK_FOLDER], content: "book" });
    converter = { convert: async () => ({ kind: "refused", reason: "no_text" }) };
    const refused = await read();
    const placeholder = refused.files.find((file) => file.object.sourceObjectId === "book-refused");
    expect(placeholder?.object.path).toBe("google_drive/person@example.test/My Drive/Work/Budget.ods__book-refused.csv");
    expect(placeholder?.object.unretrievable).toEqual({ code: "refused_by_source", detail: "converter: no_text" });
    expect(placeholder?.content).toBeUndefined();
    expect(censusIdsOf(refused)).toContain("book-refused:uploaded_file");
    converter = { convert: async () => ({ kind: "converted", artifacts: [{ key: "Data", title: "Data", ext: "csv", text: "42\r\n" }] }) };
    const recovered = await read();
    expect(censusIdsOf(recovered)).not.toContain("book-refused:uploaded_file");
    expect(censusIdsOf(recovered)).toContain("book-refused~Data:spreadsheet_tab");
    expect(pathsOf(recovered)).toContain("google_drive/person@example.test/My Drive/Work/Budget.ods__book-refused/Data__book-refused~Data.csv");
  });

  it.each(["text/plain", "text/csv", "application/pdf"])("refuses %s responses as workbook inventory in ordinary and addressed reads", async (responseMime) => {
    drive.put({ id: "book-response", name: "book.xls", mimeType: "application/octet-stream", responseMime, parents: [WORK_FOLDER], content: "response content" });
    const outcome = await read();
    expect(censusIdsOf(outcome).filter((id) => id.startsWith("book-response"))).toEqual(["book-response:uploaded_file"]);
    expect(outcome.files.find((file) => file.object.sourceObjectId === "book-response")?.object.unretrievable).toEqual({ code: "refused_by_source", detail: "content response is not a workbook" });
    const addressed = await readObjectsStoring(runtime, scope, CONNECTION_ID, [{ sourceObjectId: "book-response~7", kind: "spreadsheet_tab" }]);
    expect(addressed.files).toEqual([]);
    expect(addressed.skipped.map((skip) => skip.outcome.kind)).toEqual(["unretrievable"]);
  });

  it("fails an unavailable book census without giving permission to delete", async () => {
    drive.put({ id: "book-retry", name: "Budget.ods", mimeType: "application/vnd.oasis.opendocument.spreadsheet", parents: [WORK_FOLDER], content: "book" });
    converter = { convert: async () => { throw new ConverterUnavailable("no_socket"); } };
    const outcome = await read();
    expect(outcome.enumeration.result.outcome).toBe("failed");
    expect(outcome.files).toEqual([]);
    expect(censusOf(outcome)).toBeUndefined();
  });

  it("lists oversized books at one file leaf without downloading or converting", async () => {
    drive.put({ id: "book-large", name: "Budget.xls", mimeType: "application/vnd.ms-excel", parents: [WORK_FOLDER], content: "book", sizeBytes: 40 * 1024 * 1024 });
    converter = { convert: async () => { throw new Error("oversized input must not reach conversion"); } };
    const outcome = await read();
    const placeholder = outcome.files.find((file) => file.object.sourceObjectId === "book-large");
    expect(placeholder?.object.path).toBe("google_drive/person@example.test/My Drive/Work/Budget.xls__book-large.csv");
    expect(placeholder?.object.unretrievable?.code).toBe("too_large");
    expect(drive.requests.some((request) => request.includes("book-large") && request.includes("alt=media"))).toBe(false);
  });

  it("keeps census membership when a sheet goes between listing and its body", async () => {
    drive.put({ id: "book-gone", name: "Budget.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", parents: [WORK_FOLDER], content: "book" });
    let calls = 0;
    converter = { convert: async () => ({ kind: "converted", artifacts: [{ key: calls++ === 0 ? "7" : "12", title: "Data", ext: "csv", text: "42\r\n" }] }) };
    const outcome = await read();
    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(outcome.skipped.map((skip) => skip.outcome.kind)).toEqual(["itemGone"]);
    expect(censusIdsOf(outcome)).toContain("book-gone~7:spreadsheet_tab");
    expect(outcome.files.some((file) => file.object.sourceObjectId === "book-gone~7")).toBe(false);
  });

  it("uses sheet titles for paths and keeps arbitrary keys for identity", async () => {
    drive.put({ id: "book-keys", name: "Budget.ods", mimeType: "application/vnd.oasis.opendocument.spreadsheet", parents: [WORK_FOLDER], content: "book" });
    const key = "a~b,c/Бюджет";
    converter = { convert: async () => ({ kind: "converted", artifacts: [{ key, title: "Readable", ext: "csv", text: "42\r\n" }] }) };
    const outcome = await read();
    const file = outcome.files.find((file) => file.object.sourceObjectId === `book-keys~${key}`);
    expect(file?.object.path).toContain("Budget.ods__book-keys/Readable__book-keys~a~b,c_Бюджет.csv");
    expect(file?.content).toEqual(new TextEncoder().encode("42\r\n"));
  });

  it("preserves XLS sheet whitespace through census, export and addressed repair", async () => {
    const fileId = "F".repeat(61);
    const keys = ["итоги2025", "оптовые продажи", " страны экспорта ", "расходы ", "Partner's report", " страны экспорта"];
    converter = { convert: async () => ({ kind: "converted", artifacts: keys.map((key, index) => ({ key, title: key, ext: "csv", text: `${index}\r\n` })) }) };
    drive.put({ id: fileId, name: "Budget.xls", mimeType: "application/vnd.ms-excel", parents: [WORK_FOLDER], content: "book" });
    const refs = keys.map((key) => ({ sourceObjectId: `${fileId}~${key}`, kind: "spreadsheet_tab" }));

    const ordinary = await read();
    expect(ordinary.enumeration.result.outcome).toBe("completed");
    expect(censusIdsOf(ordinary)).toEqual(expect.arrayContaining(refs.map((ref) => `${ref.sourceObjectId}:${ref.kind}`)));
    const prepared = await readObjectsStoring(runtime, scope, CONNECTION_ID, refs);
    for (const result of [ordinary, prepared]) {
      const files = result.files.filter((file) => file.object.sourceObjectId.startsWith(`${fileId}~`));
      expect(files).toHaveLength(keys.length);
      expect(new Set(files.map((file) => file.object.path)).size).toBe(keys.length);
      for (const [index, ref] of refs.entries()) {
        const file = files.find((file) => file.object.sourceObjectId === ref.sourceObjectId);
        expect(file?.content).toEqual(new TextEncoder().encode(`${index}\r\n`));
        expect(file?.object.path).toBe(ordinary.files.find((file) => file.object.sourceObjectId === ref.sourceObjectId)?.object.path);
      }
      expect(files.find((file) => file.object.sourceObjectId === refs[2]!.sourceObjectId)?.object.path).toMatch(/-f24e0b38\.csv$/);
      expect(files.find((file) => file.object.sourceObjectId === refs[5]!.sourceObjectId)?.object.path).toMatch(/-908d59a6\.csv$/);
    }
  });

  it("uses the census title when a sheet conversion subsequently refuses", async () => {
    drive.put({ id: "book-body-refused", name: "Budget.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", parents: [WORK_FOLDER], content: "book" });
    let calls = 0;
    converter = { convert: async () => calls++ === 0 ? { kind: "converted", artifacts: [{ key: "7", title: "Actual title", ext: "csv", text: "42\r\n" }] } : { kind: "refused", reason: "encrypted" } };
    const outcome = await read();
    const file = outcome.files.find((file) => file.object.sourceObjectId === "book-body-refused~7");
    expect(file?.object.path).toBe("google_drive/person@example.test/My Drive/Work/Budget.xlsx__book-body-refused/Actual title__book-body-refused~7.csv");
    expect(file?.object.unretrievable).toEqual({ code: "refused_by_source", detail: "converter: encrypted" });
    expect(file?.content).toBeUndefined();
    expect(censusIdsOf(outcome)).toContain("book-body-refused~7:spreadsheet_tab");
  });

  it("does not invent a sheet path when an addressed book conversion refuses", async () => {
    drive.put({ id: "book-addressed", name: "Budget.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", parents: [WORK_FOLDER], content: "book" });
    converter = { convert: async () => ({ kind: "refused", reason: "encrypted" }) };
    const outcome = await readObjectsStoring(runtime, scope, CONNECTION_ID, [{ sourceObjectId: "book-addressed~7", kind: "spreadsheet_tab" }]);
    expect(outcome.files).toEqual([]);
    expect(outcome.skipped.map((skip) => skip.outcome.kind)).toEqual(["unretrievable"]);
  });

  it("lands converted books as sheets under the complete source name", async () => {
    let calls = 0;
    converter = { convert: async () => { calls++; return { kind: "converted", artifacts: [{ key: "7", title: "Overview", ext: "csv", text: "a,b\r\n" }, { key: "12", title: "Hidden", ext: "csv", text: "" }] }; } };
    drive.put({ id: "book-xlsx", name: "Budget.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", parents: [WORK_FOLDER], content: "book" });
    const outcome = await read();
    expect(pathsOf(outcome)).toContain("google_drive/person@example.test/My Drive/Work/Budget.xlsx__book-xlsx/Overview__book-xlsx~7.csv");
    expect(pathsOf(outcome)).toContain("google_drive/person@example.test/My Drive/Work/Budget.xlsx__book-xlsx/Hidden__book-xlsx~12.csv");
    expect(calls).toBe(3);
    expect(outcome.files.find((file) => file.object.sourceObjectId === "book-xlsx~7")?.content).toEqual(new TextEncoder().encode("a,b\r\n"));
  });

  it("retains the declared-size gate for native Docs before exporting", async () => {
    drive.put({ id: "doc-native-large", name: "Native large", mimeType: "application/vnd.google-apps.document", parents: [WORK_FOLDER], content: "must not export", sizeBytes: 40 * 1024 * 1024 });
    const outcome = await read();
    const file = outcome.files.find((file) => file.object.sourceObjectId === "doc-native-large");
    expect(file?.object.path).toBe("google_drive/person@example.test/My Drive/Work/Native large__doc-native-large.md");
    expect(file?.object.unretrievable?.code).toBe("too_large");
    expect(drive.requests.some((request) => request.includes("doc-native-large/export"))).toBe(false);
  });

  it("keeps native versions and existing paths while revising uploaded text processing", async () => {
    const modifiedTime = "2026-10-01T00:00:00.000Z";
    drive.put({ id: "doc-q3", name: "Q3 plan", mimeType: "application/vnd.google-apps.document", parents: [WORK_FOLDER], content: "# Q3\n\nthe plan\n", modifiedTime });
    drive.put({ id: "txt-notes", name: "notes.txt", mimeType: "text/plain", parents: [FAKE_MY_DRIVE_ROOT_ID], content: "plain notes", modifiedTime });
    drive.put({ id: "sheet-budget", name: "Budget", mimeType: "application/vnd.google-apps.spreadsheet", parents: [WORK_FOLDER], tabs: [{ sheetId: 7, title: "Q3", rows: [["a,b", 'say "hi"']] }, { sheetId: 0, title: "Overview", rows: [["heading", "value"], ["total", "42"]] }], modifiedTime });
    const outcome = await read();
    expect(versionOf(outcome, "doc-q3")).toBe("2026-10-01T00:00:00.000Z~6BdmhFtxXVptrdEo");
    expect(versionOf(outcome, "txt-notes")).toBe("2026-10-01T00:00:00.000Z!formats1~bvXoNwED9oCrka7U");
    expect(versionOf(outcome, "sheet-budget~7")).toBe("2026-10-01T00:00:00.000Z~_9nvTI0GU_0XSCkL~0,7");
    expect(pathsOf(outcome)).toContain("google_drive/person@example.test/My Drive/Work/Q3 plan__doc-q3.md");
    expect(pathsOf(outcome)).toContain("google_drive/person@example.test/My Drive/notes__txt-notes.txt");
    expect(pathsOf(outcome)).toContain("google_drive/person@example.test/My Drive/Work/Budget/Q3__sheet-budget~7.csv");
    expect(outcome.files.find((file) => file.object.sourceObjectId === "doc-q3")?.content).toEqual(Buffer.from("# Q3\n\nthe plan\n"));
    expect(outcome.files.find((file) => file.object.sourceObjectId === "txt-notes")?.content).toEqual(new TextEncoder().encode("plain notes"));
  });

  it("keeps refused documents path-only and preserves the completed census", async () => {
    converter = { convert: async () => ({ kind: "refused", reason: "no_text" }) };
    drive.put({ id: "pdf-scan", name: "scan.pdf", mimeType: "application/pdf", parents: [WORK_FOLDER], content: "%PDF-test" });
    const outcome = await read();
    const file = outcome.files.find((file) => file.object.sourceObjectId === "pdf-scan");
    expect(file?.object.path).toBe("google_drive/person@example.test/My Drive/Work/scan.pdf__pdf-scan.md");
    expect(file?.object.unretrievable).toEqual({ code: "refused_by_source", detail: "converter: no_text" });
    expect(file?.content).toBeUndefined();
    expect(censusIdsOf(outcome)).toContain("pdf-scan:uploaded_file");
    expect(outcome.skipped).toEqual([]);
    expect(pathsOf(outcome)).toContain("google_drive/person@example.test/My Drive/Work/Q3 plan__doc-q3.md");
  });

  it("retries unavailable conversion without landing a Manifest object", async () => {
    converter = { convert: async () => { throw new ConverterUnavailable("no_socket"); } };
    drive.put({ id: "pdf-retry", name: "retry.pdf", mimeType: "application/pdf", parents: [WORK_FOLDER], content: "%PDF-test" });
    const outcome = await read();
    expect(outcome.files.some((file) => file.object.sourceObjectId === "pdf-retry")).toBe(false);
    expect(outcome.skipped.map((skip) => skip.outcome.kind)).toEqual(["retry"]);
    expect(censusIdsOf(outcome)).toContain("pdf-retry:uploaded_file");
  });

  it("lands an oversized document refusal at the converted leaf without conversion", async () => {
    converter = { convert: async () => { throw new Error("must not download or convert oversized input"); } };
    drive.put({ id: "pdf-large", name: "large.pdf", mimeType: "application/pdf", parents: [WORK_FOLDER], content: "%PDF-test", sizeBytes: 40 * 1024 * 1024 });
    const outcome = await read();
    const file = outcome.files.find((file) => file.object.sourceObjectId === "pdf-large");
    expect(file?.object.path).toBe("google_drive/person@example.test/My Drive/Work/large.pdf__pdf-large.md");
    expect(file?.object.unretrievable?.code).toBe("too_large");
    expect(file?.content).toBeUndefined();
  });

  it("lands converted documents with their source extension intact", async () => {
    drive.put({ id: "pdf-report", name: "report.pdf", mimeType: "application/pdf", parents: [WORK_FOLDER], content: "%PDF-test" });
    const outcome = await read();
    const file = outcome.files.find((file) => file.object.sourceObjectId === "pdf-report");
    expect(file?.object.path).toBe("google_drive/person@example.test/My Drive/Work/report.pdf__pdf-report.md");
    expect(file?.content).toEqual(new TextEncoder().encode("# Converted\n"));
    expect(file?.object.kind).toBe("uploaded_file");
  });

  it("lands every enumerable object at the expected path, and nothing else", async () => {
    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(pathsOf(outcome)).toEqual([
      "google_drive/person@example.test/My Drive/Work/Budget/Overview__sheet-budget~0.csv",
      "google_drive/person@example.test/My Drive/Work/Budget/Q3__sheet-budget~7.csv",
      "google_drive/person@example.test/My Drive/Work/Q3 plan__doc-q3.md",
      "google_drive/person@example.test/My Drive/notes__txt-notes.txt",
      "google_drive/person@example.test/Shared drives/Engineering/Design spec__doc-spec.md",
      "google_drive/person@example.test/Shared with me/Mutual NDA__doc-nda.md",
    ]);
  });

  it("⚠⚠ earns the deletion permit by naming the corpus, and names exactly the objects it lands", async () => {
    const outcome = await read();

    // **Presence is completeness**. The permit is the census being *there* at all, and
    // the coverage is `incremental` on purpose — a census read's `objects` are only what changed, so
    // `full-connection` would hand the deletion the wrong kept set entirely.
    expect(outcome.enumeration.result.coverage).toBe("incremental");
    expect(censusOf(outcome)).toBeDefined();

    // ⚠ The kept set and the rendered set are the **same six objects** on a first read, and they have
    // to be built by the same rules or a census would delete what an export had just written. The
    // photo is in neither: it is *not enumerated at all* rather than skipped, which is
    // what stops one `image/jpeg` disabling deletion for a whole Connection.
    expect(censusIdsOf(outcome)).toEqual([
      "doc-nda:document",
      "doc-q3:document",
      "doc-spec:document",
      "sheet-budget~0:spreadsheet_tab",
      "sheet-budget~7:spreadsheet_tab",
      "txt-notes:uploaded_file",
    ]);
    expect(censusIdsOf(outcome)).toEqual(
      outcome.files.map((file) => `${file.object.sourceObjectId}:${file.object.kind}`).sort(),
    );
    expect(outcome.skipped).toEqual([]);
  });

  it("⚠ names a spreadsheet by its tabs, because a tab is the object and the census decides deletion", async () => {
    // The one place Drive's census must make a per-object call [`drive-api.ts`, `spreadsheetTabs`]. A
    // census naming `sheet-budget` where the Manifest holds `sheet-budget~0` would name nothing the
    // Manifest holds, and reconciliation would delete every tab of every workbook in the Vault.
    const census = censusOf(await read()) ?? [];

    expect(census.filter((entry) => entry.sourceObjectId.startsWith("sheet-budget")).map((entry) => entry.sourceObjectId)).toEqual(
      ["sheet-budget~0", "sheet-budget~7"],
    );
    expect(census.some((entry) => entry.sourceObjectId === "sheet-budget")).toBe(false);
  });

  it("stores no cursor, because a census re-derives the corpus from the provider every read", async () => {
    // Drive's `driveId → token` map is deleted with the change feed. There is nothing
    // to store, nothing to invalidate, and no `changes.list` — which is also why the fake no longer
    // serves one.
    expect((await read()).cursor).toBeUndefined();
    expect(drive.requests.some((path) => path.includes("/changes"))).toBe(false);
  });

  it("writes the provider's bytes verbatim, with no header of ours in front of them", async () => {
    const outcome = await read();

    // A Doc's `.md` is exactly `files.export`'s `text/markdown`. the prototype's behaviour
    // reproduced exactly. A provenance header would break the second.
    expect(contentOf(outcome, "Q3 plan__doc-q3.md")).toBe("# Q3\n\nthe plan\n");
    expect(contentOf(outcome, "Overview__sheet-budget~0.csv")).toBe("heading,value\r\ntotal,42");
    expect(contentOf(outcome, "Q3__sheet-budget~7.csv")).toBe('"a,b","say ""hi"""');
    expect(contentOf(outcome, "notes__txt-notes.txt")).toBe("plain notes");
  });

  it("leaves a trashed file out, reversibly", async () => {
    drive.trash("doc-q3");
    expect(pathsOf(await read())).not.toContain("google_drive/person@example.test/My Drive/Work/Q3 plan__doc-q3.md");

    // And it comes back, because it was readable all along — which is what a trash *is*.
    drive.put({
      id: "doc-q3",
      name: "Q3 plan",
      mimeType: "application/vnd.google-apps.document",
      parents: [WORK_FOLDER],
      content: "# Q3\n\nthe plan\n",
    });
    expect(pathsOf(await read())).toContain("google_drive/person@example.test/My Drive/Work/Q3 plan__doc-q3.md");
  });

  it("⚠⚠ produces no census at all when Drive answers incompleteSearch", async () => {
    drive.incompleteSearchNext = true;
    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    // ⚠ The whole shape of the gate moved with the census, and this is the sharper end of it. Under
    // the crawl this downgraded *coverage*; under a census the runtime refuses to construct the
    // census itself, because a complete-looking listing over an admitted prefix of the corpus is the
    // one shape whose failure direction is **deletes wrongly**.
    expect(censusOf(outcome)).toBeUndefined();
    // And the read still did its other half: the objects it did see were still fetched and exported,
    // so an `incompleteSearch` costs a pulse's deletions and no content at all.
    expect(outcome.files.length).toBeGreaterThan(0);
    // ⚠ The skip list stays honest: `markIncomplete` rather than a synthetic `forbidden` skip, which
    // would have withheld the permit too and put *"no access to this item"* in the log about no item
    // at all.
    expect(outcome.skipped).toEqual([]);
  });
});

// ── The version diff ─────────────────────────────────────────────────────────────────────────────

/**
 * **What the cursor used to be tested for, and what tests it now.**
 *
 * This block held Drive's `driveId → token` map: one token per stream, a newly joined shared drive
 * crawled alone, an unreadable position discarded as `cursorInvalid`. None of it exists — a census
 * Source stores no position  — and the questions those tests were really asking (*does
 * a change reach the Vault?*, *does a new shared drive?*, *does a departure?*) are all now questions
 * about the **version** and about **absence from the census**.
 *
 * ⚠ The diff itself — *the runtime fetches only what changed* — cannot be driven here, because
 * `#storedVersions` reads `manifest_files.source_version` and this harness has no database, so every
 * entry compares unequal and every object is fetched. That half is
 * `test/integration/google-drive.test.ts`'s. What is proved here is the **input** to the diff: that
 * the versions Drive names move exactly when they must.
 */
describe("the version diff, which is what replaced the change feed", () => {
  it("moves an object's version when its content is written, and nobody else's", async () => {
    const first = await read();
    drive.put({
      id: "doc-q3",
      name: "Q3 plan",
      mimeType: "application/vnd.google-apps.document",
      parents: [WORK_FOLDER],
      content: "# Q3\n\nrevised\n",
    });

    const second = await read();

    expect(versionOf(second, "doc-q3")).not.toBe(versionOf(first, "doc-q3"));
    // Everything else is byte-for-byte the version it had, which is the property the whole design
    // rests on: a version that never compared equal would turn every pulse into a full re-fetch.
    for (const id of ["txt-notes", "doc-nda", "doc-spec", "sheet-budget~0", "sheet-budget~7"]) {
      expect(versionOf(second, id), id).toBe(versionOf(first, id));
    }
    expect(contentOf(second, "doc-q3.md")).toBe("# Q3\n\nrevised\n");
  });

  it("⚠⚠ moves the versions beneath a renamed folder, which no `modifiedTime` ever does", async () => {
    // **The case that made the version more than `modifiedTime`** [`extractor.ts`,
    // `driveObjectVersion`]. Renaming a folder re-paths every file under it and touches none of their
    // timestamps, so under `modifiedTime` alone those files would keep the old path in the Manifest
    // **forever**, silently — the exact under-report `CensusEntry`'s law forbids.
    //
    // `DriveSubtreeMembershipChanged` used
    // to escalate a folder move to a re-export of the whole corpus, and the version diff re-fetches
    // the files that actually moved and nothing else.
    const first = await read();
    drive.rename(WORK_FOLDER, "Work 2026");

    const second = await read();

    expect(pathsOf(second)).toContain("google_drive/person@example.test/My Drive/Work 2026/Q3 plan__doc-q3.md");
    for (const id of ["doc-q3", "sheet-budget~0", "sheet-budget~7"]) {
      expect(versionOf(second, id), id).not.toBe(versionOf(first, id));
    }
    // And a file that is not under the renamed folder does not move, so the re-fetch is bounded by
    // the subtree rather than by the Connection.
    expect(versionOf(second, "txt-notes")).toBe(versionOf(first, "txt-notes"));
  });

  it("stops naming an object that left Drive, which is what deletes it", async () => {
    // Deleted, or un-shared — Drive refuses to say which, and no call recovers the distinction. Under
    // the change feed this arrived as `removed: true`, *"a hint and never an order"*, and the file
    // waited for a full read that might never come. Under a census the absence **is** the evidence,
    // on the very next pulse, and it is the only mechanism: there is still no code path by which a
    // change record removes a row.
    expect(censusIdsOf(await read())).toContain("txt-notes:uploaded_file");

    drive.remove("txt-notes");
    const second = await read();

    expect(censusIdsOf(second)).not.toContain("txt-notes:uploaded_file");
    expect(censusOf(second)).toBeDefined();
    expect(second.skipped).toEqual([]);
  });

  it("picks up a shared drive the account has just joined, with no special case for it", async () => {
    drive.addSharedDrive({ id: "0ABsales", name: "Sales" });
    drive.put({
      id: "doc-pitch",
      name: "Pitch",
      mimeType: "application/vnd.google-apps.document",
      parents: ["0ABsales"],
      driveId: "0ABsales",
      content: "# Pitch\n",
    });

    const outcome = await read();

    // It is now no branch at all: a census
    // walks every stream every read, so a drive that appeared is simply in the walk.
    expect(pathsOf(outcome)).toContain("google_drive/person@example.test/Shared drives/Sales/Pitch__doc-pitch.md");
    expect(censusIdsOf(outcome)).toContain("doc-pitch:document");
  });

  it("⚠ stops naming the files of a shared drive the account has left", async () => {
    // The assertion `fake-drive.ts` carried the fixture for and could not make while Drive read
    // incrementally: proving it needed a `full-connection` read after the departure, and nothing
    // scheduled one. Under a census every read is that read.
    expect(censusIdsOf(await read())).toContain("doc-spec:document");

    drive.removeSharedDrive(ENGINEERING_DRIVE);
    const outcome = await read();

    expect(censusIdsOf(outcome)).not.toContain("doc-spec:document");
    expect(censusOf(outcome)).toBeDefined();
    // The stream is gone, so its files are absent — and nothing was skipped, which is what makes the
    // absence evidence rather than a hole.
    expect(outcome.skipped).toEqual([]);
  });
});

// ── The selection ────────────────────────────────────────────────────────────────────────────────

describe("a selection, which is a set of ids with inheritance", () => {
  it("takes a folder to mean its whole subtree, and excludes everything else", async () => {
    selection = [WORK_FOLDER];

    expect(pathsOf(await read())).toEqual([
      "google_drive/person@example.test/My Drive/Work/Budget/Overview__sheet-budget~0.csv",
      "google_drive/person@example.test/My Drive/Work/Budget/Q3__sheet-budget~7.csv",
      "google_drive/person@example.test/My Drive/Work/Q3 plan__doc-q3.md",
    ]);
  });

  it("takes a whole shared drive, and My Drive, and the shared-with-me bucket, by their root ids", async () => {
    selection = [ENGINEERING_DRIVE];
    expect(pathsOf(await read())).toEqual(["google_drive/person@example.test/Shared drives/Engineering/Design spec__doc-spec.md"]);

    selection = [SHARED_WITH_ME_NODE_ID];
    expect(pathsOf(await read())).toEqual(["google_drive/person@example.test/Shared with me/Mutual NDA__doc-nda.md"]);

    selection = [MY_DRIVE_NODE_ID];
    // My Drive whole: everything with no `driveId` and no `sharedWithMe`, at every depth.
    expect(pathsOf(await read())).toEqual([
      "google_drive/person@example.test/My Drive/Work/Budget/Overview__sheet-budget~0.csv",
      "google_drive/person@example.test/My Drive/Work/Budget/Q3__sheet-budget~7.csv",
      "google_drive/person@example.test/My Drive/Work/Q3 plan__doc-q3.md",
      "google_drive/person@example.test/My Drive/notes__txt-notes.txt",
    ]);
  });

  it("tests membership on every read, so a file added to a selected folder simply appears", async () => {
    selection = [WORK_FOLDER];

    drive.put({ id: "txt-outside", name: "outside.txt", mimeType: "text/plain", parents: [FAKE_MY_DRIVE_ROOT_ID], content: "no" });
    drive.put({ id: "txt-inside", name: "inside.txt", mimeType: "text/plain", parents: [WORK_FOLDER], content: "yes" });

    const outcome = await read();

    // With a selection present the prototype's targeted path ran, its cursor was assigned and never
    // read, and *selecting anything silently converted a Connection to a full re-fetch on every
    // read*. Here membership is recomputed for every object of every census, through the ancestry
    // cache the folder pass fills — and it is the census's membership that decides deletion, so the
    // rule that admits a file and the rule that keeps its row are literally the same code.
    expect(censusIdsOf(outcome)).toEqual(["sheet-budget~0:spreadsheet_tab", "sheet-budget~7:spreadsheet_tab", "doc-q3:document", "txt-inside:uploaded_file"].sort());
    expect(censusIdsOf(outcome)).not.toContain("txt-outside:uploaded_file");
  });

  it("⚠⚠ moves a subtree out of the selection with no escalation, and no corpus re-export", async () => {
    // So the old plugin threw
    // `DriveSubtreeMembershipChanged`, which classified `cursorInvalid` and re-exported the entire
    // selected corpus.
    selection = [WORK_FOLDER];
    expect(pathsOf(await read())).toContain("google_drive/person@example.test/My Drive/Work/Q3 plan__doc-q3.md");

    // The selected folder is filed inside a folder nobody selected — every file under it has just
    // left the selection, and Drive touched none of their timestamps.
    drive.put({ id: "0Bpersonal", name: "Personal", mimeType: "application/vnd.google-apps.folder", parents: [FAKE_MY_DRIVE_ROOT_ID] });
    drive.move(WORK_FOLDER, "0Bpersonal");
    const after = await read();

    // Still inside, because a selected folder means itself wherever it sits  — but the
    // **path** moved, which is exactly the change `modifiedTime` cannot see and the version's path
    // digest can. The permit is intact, so the Manifest row follows the file on this pulse.
    expect(pathsOf(after)).toEqual([
      "google_drive/person@example.test/My Drive/Personal/Work/Budget/Overview__sheet-budget~0.csv",
      "google_drive/person@example.test/My Drive/Personal/Work/Budget/Q3__sheet-budget~7.csv",
      "google_drive/person@example.test/My Drive/Personal/Work/Q3 plan__doc-q3.md",
    ]);
    expect(censusOf(after)).toBeDefined();
  });

  it("⚠ costs nothing when a folder nobody selected appears somewhere else", async () => {
    // The defect that made the old escalation expensive: it was thrown on **`selection.size > 0`**,
    // before any membership test, for every folder record in every stream — so a colleague creating a
    // folder in a shared drive re-exported the selected corpus on the next pulse. Under a census
    // there is no escalation to mis-fire: an unrelated folder is a folder, and no object's version
    // moved, so the next read fetches nothing at all.
    selection = [WORK_FOLDER];
    const first = await read();

    drive.put({
      id: "0Bcolleagues-holiday-photos",
      name: "Holiday photos",
      mimeType: "application/vnd.google-apps.folder",
      parents: [ENGINEERING_DRIVE],
      driveId: ENGINEERING_DRIVE,
    });

    const second = await read();

    expect(censusIdsOf(second)).toEqual(censusIdsOf(first));
    for (const id of ["doc-q3", "sheet-budget~0", "sheet-budget~7"]) {
      expect(versionOf(second, id), id).toBe(versionOf(first, id));
    }
  });

  it("brings a subtree that arrives inside the selection in on the next pulse", async () => {
    // A subtree that became visible, which *"no
    // `changes.list` will ever mention"*. The census does not have to be told: it walks the corpus.
    selection = [WORK_FOLDER];
    await read();

    drive.put({ id: "0Bdrafts", name: "Drafts", mimeType: "application/vnd.google-apps.folder", parents: [WORK_FOLDER] });
    drive.put({ id: "txt-draft", name: "draft.txt", mimeType: "text/plain", parents: ["0Bdrafts"], content: "later" });

    expect(pathsOf(await read())).toContain("google_drive/person@example.test/My Drive/Work/Drafts/draft__txt-draft.txt");
  });
});

// ── The two slots called outside a read ──────────────────────────────────────────────────────────

describe("providerAccount and the browse tree", () => {
  it("identifies the Connection by the account's primary email, lowercased", async () => {
    drive.account = "Person@Example.Test";

    // Through the session the flow builds exactly as `SourceRuntime` does — the same authorized,
    // host-restricted, budgeted transport an Extractor gets and no more.
    // ⚠ A **pair**, and not a fifteenth slot: the account, plus the principal the
    // credential acts as — `null`, because a Google credential *is* the account.
    await expect(withSession((session) => plugin.providerAccount(session))).resolves.toEqual({
      account: "person@example.test",
      credentialOwner: null,
      accountName: null,
    });
  });

  it("offers My Drive, Shared with me and each shared drive as pickable roots", async () => {
    const page = await withSession((session) => plugin.selection?.browse(session, null, undefined) as Promise<never>);

    expect(page).toMatchObject({
      nodes: [
        { id: MY_DRIVE_NODE_ID, name: "My Drive", kind: "root" },
        { id: SHARED_WITH_ME_NODE_ID, name: "Shared with me", kind: "root" },
        { id: ENGINEERING_DRIVE, name: "Engineering", kind: "root" },
      ],
    });
  });

  it("pages `drives.list` to the end, so a user in more drives than one page sees all of them", async () => {
    drive.addSharedDrive({ id: "0ABsales", name: "Sales" });
    drive.addSharedDrive({ id: "0ABlegal", name: "Legal" });
    // One drive per page, so the drain is exercised rather than assumed. `drives.list` pages at 100
    // and nothing else in this suite had ever made it page at all.
    drive.drivesPageSize = 1;

    const page = await withSession((session) => plugin.selection?.browse(session, null, undefined) as Promise<never>);

    expect((page as { nodes: { id: string }[] }).nodes.map((node) => node.id)).toEqual([
      MY_DRIVE_NODE_ID,
      SHARED_WITH_ME_NODE_ID,
      ENGINEERING_DRIVE,
      "0ABsales",
      "0ABlegal",
    ]);
  });

  it("stops a `drives.list` that never ends, rather than paging forever behind the route's deadline", async () => {
    // ⚠ The drain was unbounded in both directions [`drive-api.ts`, `MAX_DRIVES_PAGES`]. The browse
    // route's twenty-second deadline is a `Promise.race`, so it answers the *caller* and leaves the
    // loop running — quota spent on a page chain nobody is waiting for any more.
    drive.neverEndsDrivesList = true;

    await expect(
      withSession((session) => plugin.selection?.browse(session, null, undefined) as Promise<never>),
    ).rejects.toThrow(DriveSharedDrivesUnbounded);
    // And it stopped where the bound says, rather than somewhere a timeout happened to land.
    expect(drive.requests.filter((path) => path.startsWith("/drive/v3/drives")).length).toBe(MAX_DRIVES_PAGES);
  });

  it("fails the read rather than reading a corpus it could not decompose into streams", async () => {
    // The same drain, on the path every read takes: an absent shared drive is an absent *stream*,
    // and a stream missing from a full read is a set of files reconciliation would be entitled to
    // delete. Loud beats partial here [`extractor.ts`, `#nameDrives`].
    drive.neverEndsDrivesList = true;

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("failed");
  });

  it("offers only what this Source can actually land, so no leaf is a file that will never arrive", async () => {
    // One page holding all three children, so the filter is what removes the photo rather than the
    // page boundary.
    drive.pageSize = 100;
    const page = await withSession(
      (session) => plugin.selection?.browse(session, MY_DRIVE_NODE_ID, undefined) as Promise<never>,
    );

    // `holiday.jpg` is under My Drive and is absent: offering it would invite a user to select
    // something that can never appear in their Vault.
    expect((page as { nodes: { id: string }[] }).nodes.map((node) => node.id)).toEqual([WORK_FOLDER, "txt-notes"]);
  });
});

describe("the `fields` masks, and the whole class of error they belong to", () => {
  it("checks the mask on every call this Source makes, not the one a test remembered", async () => {
    // ⚠ The guard is only worth having if it is *reached*. Every masked call the plugin makes is
    // listed here by hand, so a new call with a new mask that nothing exercises shows up as a gap in
    // this assertion rather than as a green suite and a dead Connection.
    await withSession((session) => plugin.providerAccount(session));
    await read();

    const masked = drive.requests.filter((request) => request.includes("fields="));
    expect(masked.some((request) => request.startsWith("/drive/v3/about?"))).toBe(true);
    expect(masked.some((request) => request.startsWith("/drive/v3/drives?"))).toBe(true);
    // The census's own listing …
    expect(masked.some((request) => request.startsWith("/drive/v3/files?"))).toBe(true);
    // … the `files.get` behind `fetchObject` and the ancestry walk's root lookup …
    expect(masked.some((request) => /^\/drive\/v3\/files\/[^/?]+\?/.test(request))).toBe(true);
    // … and the tab list, which the census makes for every spreadsheet.
    expect(masked.some((request) => request.startsWith("/v4/spreadsheets/"))).toBe(true);
    // `changes.list` and `changes/startPageToken` had masks of their own and are gone with the change
    // feed; the fake no longer serves either, so a re-added call fails loudly here.
    expect(drive.requests.some((request) => request.includes("/changes"))).toBe(false);
  });

  it("keeps a shared-drive file on its drive, where Drive never populates a share time at all", async () => {
    // Drive's *Shared drive versus My Drive API differences* lists `sharedWithMeTime` among the
    // fields *"only set when the user has been granted file access permissions on an item"* — a
    // shared drive's members get none. That is harmless only because `driveId` is tested **first**
    // by both placers [`normalizer.ts`'s `residenceOf`, `selection.ts`'s `isSelected`], so the
    // question is never asked about an item the field would be silent on. This fake refuses to emit
    // the time for a `driveId` file at all, so the ordering is exercised rather than assumed.
    drive.put({
      id: "doc-shared-spec",
      name: "Shared spec",
      mimeType: "application/vnd.google-apps.document",
      parents: [ENGINEERING_DRIVE],
      driveId: ENGINEERING_DRIVE,
      // Ignored on the wire, exactly as a real Drive ignores it.
      sharedWithMe: true,
      content: "# Shared\n",
    });

    expect(pathsOf(await read())).toContain("google_drive/person@example.test/Shared drives/Engineering/Shared spec__doc-shared-spec.md");
    // And by root id, which is the other half of the same ordering.
    selection = [ENGINEERING_DRIVE];
    expect(pathsOf(await read())).toContain("google_drive/person@example.test/Shared drives/Engineering/Shared spec__doc-shared-spec.md");
  });
});

// ── The runtime's reactions, proved rather than declared ─────────────────────────────────────────

describe("what the runtime does with what this plugin recognises", () => {
  it("retries a 429 rather than merely declaring that it would", async () => {
    // ⚠ The prototype's cautionary tale, answered: its Gmail retry passed a bare
    // callable as tenacity's `retry=` condition, tenacity invoked it with a `RetryCallState` instead
    // of the exception, *"so it always returned False and nothing ever retried"*. **A retry policy
    // that is never exercised looks exactly like one that works.**
    drive.failNext({ status: 429, reason: "rateLimitExceeded", whenPathContains: "/drive/v3/files" });

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(outcome.files.length).toBeGreaterThan(0);
  });

  it("moves the Connection to needs_reconnect on a 401 it cannot renew away", async () => {
    drive.failNext({ status: 401, reason: "authError", message: "Invalid Credentials" });
    drive.failNext({ status: 401, reason: "authError", message: "Invalid Credentials" });

    const outcome = await read();

    // `credentialStale` → renew once → this build's renewal throws `CredentialRenewalNotBuilt` for a
    // harness with no OAuth client, and the runtime's answer to *repair requires the user* is the
    // same one a revoked grant gets.
    expect(outcome.connectionBroken).toBe(true);
    expect(outcome.cursor).toBeUndefined();
  });

  it("fetches one object by its id, and one tab by its compound id [prepare: byObject]", async () => {
    const doc = await readObjectsStoring(runtime, scope, CONNECTION_ID, [{ sourceObjectId: "doc-q3", kind: "document" }]);
    expect(pathsOf(doc)).toEqual(["google_drive/person@example.test/My Drive/Work/Q3 plan__doc-q3.md"]);
    // An addressed read is not an enumeration at all: reconciliation may update the row and may
    // never delete one.
    expect(doc.enumeration.result.coverage).toBe("addressed-object");

    const tab = await readObjectsStoring(runtime, scope, CONNECTION_ID, [
      { sourceObjectId: "sheet-budget~7", kind: "spreadsheet_tab" },
    ]);
    expect(pathsOf(tab)).toEqual(["google_drive/person@example.test/My Drive/Work/Budget/Q3__sheet-budget~7.csv"]);
  });

  it("⚠⚠ fails an addressed read outright when the account's domain has disabled Drive apps", async () => {
    // **The hole the §4.1.1 amendment closes, on the one path no listing protects**. `read()` cannot show it:
    // every enumeration lists first, and a domain refusal fails the listing as `fatal`.
    // `readObjects()` has no listing at all — `DriveRead.one` goes straight at the object — so
    // until `domainPolicy` left `FORBIDDEN` this Connection answered a Device's Buffer miss with a
    // **silent skip inside a read that reported success**, on both of its first two calls, and
    // nothing anywhere said the domain had turned Drive off.
    //
    // Both calls are asserted because they used to answer differently, which is the defect in one
    // sentence: `files.get` is `object-metadata` and landed in `FORBIDDEN` → `forbidden`; the
    // export behind it is `object-content` and fell past that gate into the positional rule →
    // `unretrievable`, a Manifest verdict of *permanently undeliverable* on the person's own file.
    // One refusal, three answers by call site. Now the place does not decide.
    const ref = [{ sourceObjectId: "doc-q3", kind: "document" }];

    drive.failNext({ status: 403, reason: "domainPolicy", whenPathContains: "/files/doc-q3" });
    const metadata = await readObjectsStoring(runtime, scope, CONNECTION_ID, ref);

    expect(metadata.enumeration.result.outcome).toBe("failed");
    expect(metadata.skipped).toEqual([]);
    expect(metadata.files).toEqual([]);

    drive.failNext({ status: 403, reason: "domainPolicy", whenPathContains: "/export" });
    const content = await readObjectsStoring(runtime, scope, CONNECTION_ID, ref);

    expect(content.enumeration.result.outcome).toBe("failed");
    // ⚠ The assertion that catches the wrong door: not a listed-but-undeliverable object, and not a
    // skip either. A refusal of the whole application may never be filed as a fact about one file.
    expect(content.files).toEqual([]);
    expect(content.skipped).toEqual([]);
    expect(content.enumeration.result.outcome === "failed" ? content.enumeration.result.reason : "").toContain(
      "domainPolicy",
    );
  });

  it.each([
    [403, "insufficientFilePermissions"],
    [404, "notFound"],
  ])("⚠⚠ skips an object it lost access to or that vanished mid-read (%i), keeps the deletion permit and reads on", async (status, reason) => {
    // Pinned to **this** document's export rather than to any `/export`: a census read fetches the
    // changed set concurrently, so an unpinned refusal would land on whichever document won the race.
    // The **census** named the file and the census is what earns the permit, so a body that failed to
    // arrive cannot shorten the kept set: the row is kept, and everything else must still arrive.
    drive.failNext({ status, reason, whenPathContains: "/doc-q3/export" });

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(outcome.skipped.map((skip) => skip.outcome.kind)).toEqual(["itemGone"]);
    expect(outcome.skipped[0]?.ref).toEqual({ sourceObjectId: "doc-q3", kind: "document" });
    expect(outcome.files.find((file) => file.object.unretrievable !== undefined)).toBeUndefined();
    expect(pathsOf(outcome)).toEqual([
      "google_drive/person@example.test/My Drive/Work/Budget/Overview__sheet-budget~0.csv",
      "google_drive/person@example.test/My Drive/Work/Budget/Q3__sheet-budget~7.csv",
      "google_drive/person@example.test/My Drive/notes__txt-notes.txt",
      "google_drive/person@example.test/Shared drives/Engineering/Design spec__doc-spec.md",
      "google_drive/person@example.test/Shared with me/Mutual NDA__doc-nda.md",
    ]);
    expect(censusOf(outcome)).toBeDefined();
    expect(censusIdsOf(outcome)).toContain("doc-q3:document");
  });

  it("⚠ lists a file too large to fetch instead of ending every read of this Connection", async () => {
    // The severe half: **a stranger can plant this**. Any Google account can share a >32 MiB
    // `text/plain` file at the victim's address; it lands in *Shared with me*, is enumerated like
    // any other file, and — while `ResponseTooLarge` was a plain `Error` classified `fatal` — killed
    // the whole Connection's sync permanently. `DriveFile.size` has been in `FILE_FIELDS` since the
    // plugin was written and was read by nothing.
    drive.put({
      id: "txt-enormous",
      name: "shared-by-a-stranger.txt",
      mimeType: "text/plain",
      sharedWithMe: true,
      parents: ["0Bsomeone-elses-folder"],
      content: "the bytes never travel — the refusal happens on the size Drive already reported",
      sizeBytes: 40 * 1024 * 1024,
    });

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    // ⚠⚠ **Not a skip.**  It was one until the outcome existed, and the
    // skip cost this read its deletion permit — so a stranger's 40 MB text file, or one oversized
    // Doc of the user's own, suspended deletion for the entire Connection forever. The object is now
    // *listed*: it is in the enumeration, with its real path, and with no content hash.
    expect(outcome.skipped).toEqual([]);
    const listed = outcome.files.find((file) => file.object.path.includes("shared-by-a-stranger"));
    expect(listed?.object.path).toBe("google_drive/person@example.test/Shared with me/shared-by-a-stranger__txt-enormous.txt");
    expect(listed?.object.contentHash).toBeUndefined();
    expect(listed?.object.unretrievable?.detail).toMatch(/over the \d+-byte ceiling/);
    expect(listed?.object.unretrievable?.code).toBe("too_large");
    // Nothing is offered to the Delivery Buffer for it, because no byte of it ever travelled.
    expect(listed?.content).toBeUndefined();
    // The rest of the Drive is read exactly as before …
    expect(pathsOf(outcome)).toContain("google_drive/person@example.test/My Drive/Work/Q3 plan__doc-q3.md");
    // … and this is what tickets 06 and 11 were owed: the census names the whole Connection, so files
    // the person really did delete at Google still leave their Vault — and the oversized file is in
    // the census too, so its own row survives instead of looking like a deletion.
    expect(censusOf(outcome)).toBeDefined();
    expect(censusIdsOf(outcome)).toContain("txt-enormous:uploaded_file");
  });

  /**
   * ⚠⚠ **A per-object `retry` skips that object and the rest of the Drive syncs**.
   *
   * **This test asserted the opposite until the census's isolation was fixed, and the loss it
   * recorded was real.** `#censusOnce` isolated on `isSkipping` — `itemGone`, `forbidden`,
   * `unretrievable` — and `retry` is not among them, so a `500` on one document's export was
   * read-wide: thrown to the ladder, which re-listed the whole corpus, three attempts, then a failed
   * read. Transiently that merely cost two extra censuses; **permanently it ended every read of the
   * Connection, on every pulse, for ever** — one flaky document and a Drive that syncs nothing, which
   * is §4.2's founding defect verbatim, reintroduced by the path that replaced the crawl.
   *
   * So the body pass now asks the same question `#enumerateOnce` and `#fetchObjects` ask, through the
   * same `objectFailure`: the Extractor wrapped the failure [`ObjectReadFailure`], `retry` is not
   * read-wide, therefore it costs this object and nothing else. The compensation is §4.2's own — *the
   * next pulse is the retry*  — and it is asserted below rather than assumed.
   */
  it("⚠⚠ skips one object's transient failure and syncs the rest of the Drive", async () => {
    // The fake serves a queued refusal **once**, so the *next* read exports cleanly — which is
    // exactly the transient case, and what "the next pulse is the retry" has to mean.
    drive.failNext({ status: 500, reason: "backendError", whenPathContains: "/doc-q3/export" });

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    // One skip, named, and pinned to the object it was about rather than to the read.
    expect(outcome.skipped.map((skip) => skip.outcome.kind)).toEqual(["retry"]);
    expect(outcome.skipped[0]?.ref).toEqual({ sourceObjectId: "doc-q3", kind: "document" });
    expect(outcome.skipped[0]?.subject).toMatch(/^the Drive object doc-q3 \(.+\)$/);
    // Five of the six: everything except the document whose bytes did not arrive.
    expect(outcome.files).toHaveLength(5);
    expect(pathsOf(outcome)).not.toContain("google_drive/person@example.test/My Drive/Work/Q3 plan__doc-q3.md");
    // ⚠ **And the permit survives**, which is the part only a census makes true: the census named
    // `doc-q3`, so its row is kept and nothing is deleted over a body we could not fetch.
    expect(censusOf(outcome)).toBeDefined();
    expect(censusIdsOf(outcome)).toContain("doc-q3:document");
    // And the Connection is untouched: one file's `500` is not a reason to ask anybody to reconnect.
    expect(outcome.connectionBroken).toBe(false);

    // **The next pulse is the retry**, and it is one read rather than a ladder — the version diff
    // makes it cheap, and the file lands with nothing else re-exported on its account.
    const next = await read();
    expect(next.skipped).toEqual([]);
    expect(pathsOf(next)).toContain("google_drive/person@example.test/My Drive/Work/Q3 plan__doc-q3.md");
  });

  it("⚠ retries the whole read when the *listing* fails, rather than skipping past it", async () => {
    // The boundary isolation may not blur. A `500` on `files.list` is not a fact about any object —
    // it is a corpus we did not see — so it goes to the runtime's retry ladder, which re-runs the
    // enumeration from the start. Isolating it would produce a read that "completed" having
    // enumerated a fraction of the Drive, with a deletion permit if nothing else went wrong.
    drive.failNext({ status: 500, reason: "backendError", whenPathContains: "/files" });

    const outcome = await read();

    // The whole corpus, from a second census — and **nothing skipped**, which is the assertion: an
    // isolated listing failure would have produced a `retry` skip here and a short corpus. Under a
    // census the stakes are higher still: a listing failure that shortened the walk would hand the
    // deletion permit to a *prefix* of the Drive, which is why a census that throws produces no
    // census at all.
    expect(outcome.skipped).toEqual([]);
    expect(outcome.files).toHaveLength(6);
    expect(censusIdsOf(outcome)).toHaveLength(6);
  });

  it("⚠⚠ lists a Doc past Drive's export cap, with the 403 a live Drive actually answered", async () => {
    // The live blocker, in miniature. A worker read of a real Connection answered
    // `403 exportSizeLimitExceeded — This file is too large to be exported.` on one Doc, and under
    // the eight outcomes that was a `fatal`: the whole Connection could not be read, on every pulse,
    // forever — empty Manifest, empty `last_read_at`, nothing to sync.
    drive.failNext({
      status: 403,
      reason: "exportSizeLimitExceeded",
      message: "This file is too large to be exported.",
      whenPathContains: "/doc-q3/export",
    });

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(outcome.skipped).toEqual([]);
    const listed = outcome.files.find((file) => file.object.unretrievable !== undefined);
    expect(listed?.object.unretrievable?.detail).toContain("exportSizeLimitExceeded");
    expect(listed?.object.unretrievable?.detail).toContain("This file is too large to be exported.");
    // The verdict a Device is given: only a size refusal may say *split it and it will sync*.
    expect(listed?.object.unretrievable?.code).toBe("too_large");
    // The whole corpus arrived — the five that exported plus this one, listed. Under `forbidden`
    // this read returned five objects and no deletion permit; it now returns six and keeps it.
    expect(outcome.files).toHaveLength(6);
    expect(censusOf(outcome)).toBeDefined();
  });

  it("⚠⚠ lets a workbook's tabs go when its tab list says access is lost or Sheets will not open it", async () => {
    // Both are settled
    // answers about this one file, so the census holds no tab of it and the rest of the Drive keeps
    // its deletion permit. Until 2026-09-23 a refused tab list was `markIncomplete`: no census, so
    // nothing on the Connection could be deleted for as long as the refusal lasted — for ever.
    for (const reason of ["insufficientFilePermissions", "FAILED_PRECONDITION"]) {
      drive.failNext({ status: reason === "FAILED_PRECONDITION" ? 400 : 403, reason, whenPathContains: "/v4/spreadsheets/sheet-budget" });

      const outcome = await read();

      expect(outcome.enumeration.result.outcome, reason).toBe("completed");
      expect(outcome.skipped, reason).toEqual([]);
      const census = censusOf(outcome);
      expect(census, reason).toBeDefined();
      expect((census ?? []).some((entry) => entry.sourceObjectId.startsWith("sheet-budget")), reason).toBe(false);
      expect(pathsOf(outcome), reason).toContain("google_drive/person@example.test/My Drive/Work/Q3 plan__doc-q3.md");
    }
  });

  it("fails the whole read when the Sheets API itself is refused, and never files it against a file", async () => {
    // The refusal `driveRequestScope` orders the arms for: an API disabled in the Cloud project fails
    // the **tab list** first, which is `object-metadata`, so an unnamed `403` there falls to `fatal`
    // rather than reaching the content rule that would mark somebody's spreadsheet permanently
    // undeliverable [`errors.ts`].
    drive.failNext({
      status: 403,
      reason: "accessNotConfigured",
      message: "Google Sheets API has not been used in project 123 before or it is disabled.",
      whenPathContains: "/v4/spreadsheets/sheet-budget",
    });

    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("failed");
    expect(outcome.files).toEqual([]);
  });

  it("⚠⚠ refuses to read at all when the Connection has no account, on both read paths", async () => {
    // Every path is rooted at `google_drive/<account>/`, so a
    // read without one would invent a segment — and a made-up segment costs a person's folder layout
    // for good, where a refused read costs a pulse. Calendar's rule, verbatim.
    providerAccountId = null;

    const census = await read();
    expect(census.enumeration.result.outcome).toBe("failed");
    expect(census.enumeration.result.outcome === "failed" ? census.enumeration.result.reason : "").toContain(
      "no provider account id",
    );
    expect(census.files).toEqual([]);

    const addressed = await readObjectsStoring(runtime, scope, CONNECTION_ID, [{ sourceObjectId: "doc-q3", kind: "document" }]);
    // Read-wide, not one skipped object: a Connection with no identity is not a fact about a file.
    expect(addressed.enumeration.result.outcome).toBe("failed");
    expect(addressed.skipped).toEqual([]);
    expect(addressed.files).toEqual([]);

    // Nothing is spent before the check.
    expect(drive.requests).toEqual([]);
  });
});
