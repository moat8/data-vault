import { describe, expect, it } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import { MAX_SEGMENT_BYTES, leafCarriesStableId } from "../src/modules/export/path-rules.js";
import type { Entity } from "../src/modules/ingestion/entity.js";
import { providerObjectId } from "../src/modules/ingestion/provider-object-id.js";
import { normalizeGmailEntity } from "../src/modules/ingestion/sources/gmail/normalizer.js";
import {
  GMAIL_CORPUS_SEGMENT,
  gmailSourceObjectId,
  gmailThreadTitle,
  gmailVaultPath,
} from "../src/modules/ingestion/sources/gmail/paths.js";
import { GMAIL_NO_SUBJECT, GMAIL_THREAD_KIND, type GmailThreadRaw } from "../src/modules/ingestion/sources/gmail/raw.js";
import { aGmailMessage, aGmailThread } from "./support/gmail-thread.js";

/**
 * **The Gmail path scheme, asserted through the real Exporter**.
 *
 * Every expected path below is what `Exporter.export` *actually returned*, not what `gmailVaultPath`
 * proposed — `google-drive-paths.test.ts`'s discipline, and it matters more here than it did there.
 * Which
 * gave up the one shape that survives a blind tail truncation for free. What now keeps a Gmail leaf
 * legal is `sanitiseLeaf` cutting *around* the id token, and the only way to know that holds is to
 * construct against the thing that would reject it rather than against a copy of its rules.
 *
 * So there is no double of the sanitiser here and no re-implementation of `leafCarriesStableId`.
 */

const THREAD_ID = "1839a2f0c4b5d6e7";
const MAILBOX = "alice@example.com";

const exporter = new Exporter();

/** The path this thread lands at on a Device's disk — sanitised, capped, and id-checked. */
function exportedPath(thread: GmailThreadRaw): string {
  const placement = gmailVaultPath(thread);
  const entity: Entity<GmailThreadRaw> = {
    stableId: providerObjectId(placement.sourceObjectId),
    sourceType: "gmail",
    title: gmailThreadTitle(thread),
    kind: GMAIL_THREAD_KIND,
    contentAt: thread.receivedAt,
    breadcrumbs: [],
    sourceUrl: undefined,
    body: undefined,
    raw: thread,
  };

  const files = exporter.export(entity, normalizeGmailEntity);
  expect(files).toHaveLength(1);
  return files[0]?.object.path ?? "";
}

const leafOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

// ── The scheme ───────────────────────────────────────────────────────────────────────────────────

describe("the path of an ordinary thread", () => {
  it("is gmail/<address>/<yyyy>/<mm>/<subject>__<threadId>.md", () => {
    const thread = aGmailThread({
      threadId: THREAD_ID,
      mailbox: MAILBOX,
      subject: "Q3 renewal — Acme",
      messages: [
        aGmailMessage({ internalDate: new Date("2026-06-02T09:14:07.000Z") }),
        aGmailMessage({ messageId: "msg-2", internalDate: new Date("2026-06-04T16:41:22.000Z") }),
      ],
    });

    expect(exportedPath(thread)).toBe("gmail/alice@example.com/2026/06/Q3 renewal — Acme__1839a2f0c4b5d6e7.md");
  });

  it("names the corpus in fixed lowercase English, and the account by its identity and not by a display name", () => {
    // Segment 2 is exactly
    // `connections.provider_account_id`. which is why a Workspace rename is a *different account* and
    // a new Connection rather than a silent relocation of a mailbox.
    expect(GMAIL_CORPUS_SEGMENT).toBe("gmail");
    expect(gmailVaultPath(aGmailThread({ mailbox: "someone.else@example.test" })).segments.slice(0, 2)).toEqual([
      "gmail",
      "someone.else@example.test",
    ]);
  });

  it("⚠ buckets on the OLDEST rendered message in UTC, so a reply never moves the file", () => {
    const opened = aGmailThread({
      receivedAt: new Date("2026-06-02T09:14:07.000Z"),
      lastMessageAt: new Date("2026-06-04T16:41:22.000Z"),
    });
    // The same conversation four months later: `receivedAt` is a `min` over a set that only grows, so
    // it is the one aggregate an append cannot move. A move reads on a Device as delete-then-create.
    const replied = aGmailThread({
      receivedAt: new Date("2026-06-02T09:14:07.000Z"),
      lastMessageAt: new Date("2026-10-31T23:59:59.000Z"),
    });

    expect(exportedPath(opened)).toBe(exportedPath(replied));
    expect(exportedPath(opened)).toContain("/2026/06/");
  });

  it("zero-pads the month and never uses the server's timezone", () => {
    // 00:30 UTC on the first of January is 19:30 on 31 December in New York. A bucket read from a
    // local calendar would move this file the day the server moved.
    const newYear = aGmailThread({ receivedAt: new Date("2027-01-01T00:30:00.000Z") });
    expect(gmailVaultPath(newYear).segments.slice(2, 4)).toEqual(["2027", "01"]);
  });

  it("carries the bare thread id as the object id, never compounded", () => {
    // `<fileId>~<sheetId>` exists because one Drive object yields several Vault objects. A thread
    // yields one file, so there is nothing to disambiguate.
    const placement = gmailVaultPath(aGmailThread({ threadId: THREAD_ID }));
    expect(placement.sourceObjectId).toBe(THREAD_ID);
    expect(gmailSourceObjectId({ threadId: THREAD_ID })).toBe(THREAD_ID);
    expect(placement.kind).toBe(GMAIL_THREAD_KIND);
  });

  it("has no `undated/` bucket to reach, because the type has no absent date to branch on", () => {
    // The prototype's `undated/` was populated by attachment entities. and
    // a bucket reachable only by a bug is a bucket nobody debugs.
    expect(exportedPath(aGmailThread({}))).not.toContain("undated");
  });
});

// ── The leaf, held against `path-rules.ts` ───────────────────────────────────────────────────────

describe("a subject that a durable leaf has to survive", () => {
  it("renders `(no subject)` in the leaf, the front matter and the heading — all three, from one call", () => {
    const thread = aGmailThread({ threadId: THREAD_ID, mailbox: MAILBOX, subject: GMAIL_NO_SUBJECT });
    const file = Buffer.from(
      (normalizeGmailEntity({
        stableId: providerObjectId(THREAD_ID),
        sourceType: "gmail",
        title: GMAIL_NO_SUBJECT,
        kind: GMAIL_THREAD_KIND,
        contentAt: thread.receivedAt,
        breadcrumbs: [],
        sourceUrl: undefined,
        body: undefined,
        raw: thread,
      })[0]?.content ?? new Uint8Array()) as Uint8Array,
    ).toString("utf8");

    expect(leafOf(exportedPath(thread))).toBe("(no subject)__1839a2f0c4b5d6e7.md");
    expect(file).toContain(`moat8_title: "${GMAIL_NO_SUBJECT}"`);
    expect(file).toContain(`# ${GMAIL_NO_SUBJECT}`);
  });

  it("⚠ never produces a leaf that opens with the separator, even for a blank Subject header", () => {
    // The Extractor is documented to substitute the constant; this is what happens when a blank-but-
    // present `Subject:` gets through it. `__1839….md` reads as a bug in the Vault rather than as mail
    // with no subject, and the Exporter cannot check for it.
    expect(leafOf(exportedPath(aGmailThread({ threadId: THREAD_ID, subject: "   " })))).toBe(
      "(no subject)__1839a2f0c4b5d6e7.md",
    );
    expect(gmailThreadTitle({ subject: "" })).toBe(GMAIL_NO_SUBJECT);
  });

  it("hands the Exporter a raw subject and lets it do the sanitising — slashes, controls and all", () => {
    const path = exportedPath(
      aGmailThread({ threadId: THREAD_ID, mailbox: MAILBOX, subject: "Re: ../../etc/passwd\tand\nback" }),
    );

    // A `/` in a subject is an illegal *character*, not a separator: a Normalizer cannot smuggle a
    // directory — or a `..` — through a subject line, and the path has exactly its five segments.
    expect(path.split("/")).toHaveLength(5);
    // Controls become `_` *before* whitespace collapses, so the tab and the newline survive as
    // separators rather than vanishing into a space — which is the sanitiser's order, not this
    // Source's choice, and is asserted here so a change to it shows up as a moved Gmail file.
    expect(leafOf(path)).toBe("Re_ .._.._etc_passwd__and_back__1839a2f0c4b5d6e7.md");
  });

  it("⚠⚠ keeps the id and the `.md` when an absurdly long subject overflows the segment cap", () => {
    // 300 Cyrillic characters is 600 **bytes** against a 120-byte cap.
    const thread = aGmailThread({ threadId: THREAD_ID, mailbox: MAILBOX, subject: "Квартальный план ".repeat(20) });
    const leaf = leafOf(exportedPath(thread));

    expect(Buffer.byteLength(leaf, "utf8")).toBeLessThanOrEqual(MAX_SEGMENT_BYTES);
    expect(leafCarriesStableId(leaf, THREAD_ID)).toBe(true);
    expect(leaf.endsWith(`${THREAD_ID}.md`)).toBe(true);
    // ⚠ **And the `__` is gone**, which is `sanitiseLeaf`'s documented behaviour rather than a defect
    // here: the separator sits inside the clipped run and goes with it, and the Exporter *"inventing
    // one back would be deciding how a name is punctuated, which is the Normalizer's business"*
    // [`path-rules.ts`]. So an overflowing Gmail leaf reads `…план-903e2617<threadId>.md`: the id
    // survives, the extension survives, the punctuation does not. Asserted so nobody reads the
    // missing `__` as a bug and "fixes" the sanitiser under every other Source.
    expect(leaf).toMatch(/-[0-9a-f]{8}1839a2f0c4b5d6e7\.md$/);
  });

  it("gives two threads with one subject two paths, so a collision is unconstructable rather than handled", () => {
    const first = exportedPath(aGmailThread({ threadId: "thread-aaa", subject: "Re: lunch" }));
    const second = exportedPath(aGmailThread({ threadId: "thread-bbb", subject: "Re: lunch" }));

    expect(first).not.toBe(second);
  });

  it("keeps both the id and the extension when a long subject opens with the thread's own id", () => {
    // Somebody pasting a Gmail permalink into their own subject line. `sanitiseLeaf` searches
    // **backwards** for the token, so the copy it spares is the one the Normalizer appended.
    const leaf = leafOf(
      exportedPath(aGmailThread({ threadId: THREAD_ID, subject: `${THREAD_ID} — ${"вопрос ".repeat(30)}` })),
    );

    expect(leafCarriesStableId(leaf, THREAD_ID)).toBe(true);
    expect(leaf.endsWith(".md")).toBe(true);
  });

  it("keeps two mailboxes apart when they share a thread id, which a bare `gmail/` could not", () => {
    // The reason segment 2 exists: two Gmail Connections in one Vault are structurally permitted, and
    // a thread id is documented unique only *within* a mailbox. Under a bare `gmail/` this pair would
    // hit `manifest_files_vault_id_path_key`.
    const mine = exportedPath(aGmailThread({ threadId: THREAD_ID, mailbox: "alice@example.com" }));
    const theirs = exportedPath(aGmailThread({ threadId: THREAD_ID, mailbox: "alice@work.example" }));

    expect(mine).not.toBe(theirs);
  });
});

// Source-local address seam, shared ProviderObjectId remains the transport/storage bound.
describe("Gmail attachment addresses [attachments04]", () => {
  it("roundtrips exact arbitrary sheet keys including BOM and empty root parts", async () => {
    const { gmailAttachmentAddress, parseGmailAttachmentAddress } = await import("../src/modules/ingestion/sources/gmail/paths.js");
    for (const key of ["", "\uFEFF leading \u0000\u007f/~\r\n", "Ключ".repeat(128)]) {
      const address = gmailAttachmentAddress("m".repeat(128), "", key);
      expect(parseGmailAttachmentAddress(address, "spreadsheet_tab")).toEqual({ messageId: "m".repeat(128), partId: "", key });
      expect(() => parseGmailAttachmentAddress(address, "uploaded_file")).toThrow();
    }
    const maximal = gmailAttachmentAddress("m".repeat(128), "p".repeat(256), "k".repeat(1024));
    expect(Buffer.byteLength(maximal)).toBe(1884);
    for (const bad of ["gs~bQ~cA~_w", "gs~bQ~cA~Zh", "ga~bQ==~cA", "ga~~cA", "ga~bQ~cA~aw"]) {
      expect(() => parseGmailAttachmentAddress(bad, bad.startsWith("gs") ? "spreadsheet_tab" : "uploaded_file")).toThrow();
    }
    expect(() => gmailAttachmentAddress("m".repeat(129), "")).toThrow();
    expect(() => gmailAttachmentAddress("m", "p".repeat(257))).toThrow();
    expect(() => gmailAttachmentAddress("m", "", "k".repeat(1025))).toThrow();
  });
});

it("attachment lists name actual Exporter leaves for hostile/duplicate names and sheets [attachments04]", async () => {
  const { gmailAttachmentVaultPath, gmailAttachmentLeaf } = await import("../src/modules/ingestion/sources/gmail/paths.js");
  for (const filename of ["same.pdf", "../../a`\r\n\u0000.pdf", "Книга".repeat(100) + ".xlsx", ".pdf", ""]) {
    for (const key of [undefined, "", "\uFEFF exact/key "]) {
      const raw = { mailbox: MAILBOX, messageId: "m", partId: "1", filename, key, sheetTitle: key === "" ? "" : "Report", content: "converted text" };
      const placement = gmailAttachmentVaultPath(raw);
      const entity = { stableId: providerObjectId(placement.sourceObjectId), sourceType: "gmail", title: filename, kind: placement.kind, contentAt: undefined, breadcrumbs: [], sourceUrl: undefined, body: undefined, raw };
      const exported = exporter.export(entity, normalizeGmailEntity)[0]!;
      expect(leafOf(exported.object.path)).toBe(gmailAttachmentLeaf(raw));
      expect(exported.object.kind).toBe(key === undefined ? "uploaded_file" : "spreadsheet_tab");
      expect(exported.object.path.endsWith(key === undefined ? ".md" : ".csv")).toBe(true);
    }
  }
});
