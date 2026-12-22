import { describe, expect, it } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import type { Entity } from "../src/modules/ingestion/entity.js";
import { providerObjectId } from "../src/modules/ingestion/provider-object-id.js";
import { gmailSource } from "../src/modules/ingestion/sources/gmail/gmail.js";
import { gmailThreadUrl, normalizeGmailEntity } from "../src/modules/ingestion/sources/gmail/normalizer.js";
import { gmailVaultPath } from "../src/modules/ingestion/sources/gmail/paths.js";
import { GMAIL_THREAD_KIND, type GmailThreadRaw } from "../src/modules/ingestion/sources/gmail/raw.js";
import { aGmailMessage, aGmailThread } from "./support/gmail-thread.js";
import { expectGoldenFile } from "./support/golden.js";

/**
 * **What a Gmail thread's `.md` holds**.
 *
 * The first test is the ticket's worked file reproduced byte for byte — now a golden file,
 * `test/golden/gmail/worked-thread.md` and its `.path`, held through the real Exporter  — and it is the one that matters: every other assertion here is about a case
 * the worked file could not show. **nothing enters a thread's `.md`, or its path, that can change
 * while the Connection lives**. A field that fails it does not merely look
 * untidy: it makes the file silently stale from the next relabelling onwards, and nothing downstream
 * can tell.
 */

const THREAD_ID = "1839a2f0c4b5d6e7";
const MAILBOX = "alice@example.com";

const exporter = new Exporter();

const gmailEntity = (thread: GmailThreadRaw): Entity<GmailThreadRaw> => ({
  stableId: providerObjectId(gmailVaultPath(thread).sourceObjectId),
  sourceType: "gmail",
  title: thread.subject,
  kind: GMAIL_THREAD_KIND,
  contentAt: thread.receivedAt,
  breadcrumbs: [],
  sourceUrl: gmailThreadUrl(thread.mailbox, thread.threadId),
  body: undefined,
  raw: thread,
});

function renderedFile(thread: GmailThreadRaw): string {
  const files = normalizeGmailEntity(gmailEntity(thread));
  expect(files).toHaveLength(1);
  const content = files[0]?.content;
  if (content === undefined) throw new Error("this thread rendered no bytes");
  return Buffer.from(content).toString("utf8");
}

/** In the order it prints them. */
const workedThread = (): GmailThreadRaw =>
  aGmailThread({
    threadId: THREAD_ID,
    mailbox: MAILBOX,
    subject: "Q3 renewal — Acme",
    messages: [
      aGmailMessage({
        messageId: "msg-1",
        internalDate: new Date("2026-06-02T09:14:07.000Z"),
        from: "Bob Chen <bob@acme.example>",
        to: "alice@example.com",
        cc: "finance@example.com",
        body: {
          kind: "text",
          text: "Hi Alice — the renewal quote is attached. Same terms as last year, with the\nseat count trued up to 240.",
        },
        attachments: [{ filename: "Renewal-Q3.pdf", mimeType: "application/pdf", sizeBytes: 184_320 }],
      }),
      aGmailMessage({
        messageId: "msg-2",
        internalDate: new Date("2026-06-03T11:02:55.000Z"),
        from: "Alice Ruiz <alice@example.com>",
        to: "bob@acme.example",
        body: {
          kind: "html",
          html: '<div dir="ltr">Thanks Bob — <b>approved</b> on our side. Looping in finance.</div>',
        },
      }),
      aGmailMessage({
        messageId: "msg-3",
        internalDate: new Date("2026-06-04T16:41:22.000Z"),
        from: "Bob Chen <bob@acme.example>",
        to: "alice@example.com",
        body: { kind: "empty" },
        attachments: [{ filename: "signed-order-form.pdf", mimeType: "application/pdf", sizeBytes: 91_204 }],
      }),
    ],
  });

// ── The worked file ──────────────────────────────────────────────────────────────────────────────

describe("the worked thread file", () => {
  it("⚠⚠ renders byte for byte as the ticket prints it, at the path the scheme decided", () => {
    // The committed golden: `test/golden/gmail/worked-thread.md` and `.path`.
    expectGoldenFile("worked-thread", gmailSource, gmailEntity(workedThread()));
  });

  it("lands as the `email_thread` kind, which the golden cannot say", () => {
    const exported = exporter.export(gmailEntity(workedThread()), normalizeGmailEntity);
    expect(exported[0]?.object.kind).toBe("email_thread");
  });
});

// ── The purity law ───────────────────────────────────────────────────────────────────────────────

describe("the purity law, as an invariant a test can hold", () => {
  it("⚠⚠ renders identical bytes when only the labels moved — a relabelling must move no file", () => {
    const archived = workedThread();
    const relabelled: GmailThreadRaw = {
      ...archived,
      messages: archived.messages.map((message) => ({ ...message, labelIds: ["STARRED", "IMPORTANT"] })),
    };

    // `moat8_labels` and read state were deleted for exactly this: a label is mutable, the census
    // version is a digest of the *message ids*, so a rendered label would be silently stale from the
    // next relabelling onwards — and *a file that quietly disagrees with Gmail is worse than a file
    // that does not claim to know*.
    expect(renderedFile(relabelled)).toBe(renderedFile(archived));
  });

  it("renders identical bytes for the same message *set* in a different order", () => {
    const forwards = workedThread();
    const backwards: GmailThreadRaw = { ...forwards, messages: [...forwards.messages].reverse() };

    // Gmail documents **no** order for a thread's `messages`, so the file's order is a function of the
    // set rather than of the care the Extractor took.
    expect(renderedFile(backwards)).toBe(renderedFile(forwards));
  });

});

// ── One message's body ───────────────────────────────────────────────────────────────────────────

describe("one message's body", () => {
  it("⚠ lengthens the fence past the longest backtick run in the body", () => {
    // Marketing HTML carries pasted markdown and `<code>` blocks. A three-backtick fence around a body
    // containing ``` closes early and puts every message *below* it outside the block — which is the
    // multi-message file's version of the swallowing failure fencing exists to prevent.
    const file = renderedFile(
      aGmailThread({
        messages: [aGmailMessage({ body: { kind: "html", html: "<pre>```\nnot a fence\n```</pre>" } })],
      }),
    );

    expect(file).toContain("````html\n<pre>```\nnot a fence\n```</pre>\n````");
  });

  it("omits `Cc` when absent rather than rendering it empty, and omits `To` on the same rule", () => {
    const file = renderedFile(
      aGmailThread({
        messages: [aGmailMessage({ to: undefined, cc: undefined, from: "list-bot@example.test" })],
      }),
    );

    expect(file).toContain("## From: list-bot@example.test\nDate: 2026-06-02T09:14:07.000Z\n\n");
    expect(file).not.toContain("Cc:");
    expect(file).not.toContain("To:");
  });

  it("escapes a subject that would otherwise break the front matter", () => {
    // A backslash or a newline. All three arrive in real mail.
    const file = renderedFile(aGmailThread({ subject: 'Re: "quoted" \\ back\nslash' }));

    expect(file).toContain('moat8_title: "Re: \\"quoted\\" \\\\ back\\nslash"');
  });
});

// ── Attachments, and the row they do not become ──────────────────────────────────────────────────

describe("attachments are named and never fetched", () => {
  it("names each attachment with its type and size, on one line at the end of its message", () => {
    const file = renderedFile(
      aGmailThread({
        messages: [
          aGmailMessage({
            attachments: [
              { filename: "Renewal-Q3.pdf", mimeType: "application/pdf", sizeBytes: 184_320 },
              { filename: "notes.txt", mimeType: "text/plain", sizeBytes: 12 },
            ],
          }),
        ],
      }),
    );

    expect(file).toContain("Attachments: ` Renewal-Q3.pdf ` (` application/pdf `, 184320 bytes), ` notes.txt ` (` text/plain `, 12 bytes)");
  });

});

// ── The withheld arm ─────────────────────────────────────────────────────────────────────────────

describe("a conversation Gmail would not hand over", () => {
  it("⚠⚠ lands as the `unretrievable` arm, at the very path its content would have had", () => {
    const oversized: GmailThreadRaw = {
      ...workedThread(),
      contentWithheld: { code: "too_large", detail: "the response exceeded 32 MiB" },
      messages: workedThread().messages.map((message) => ({ ...message, body: { kind: "empty" as const } })),
    };

    const files = normalizeGmailEntity({
      stableId: providerObjectId(THREAD_ID),
      sourceType: "gmail",
      title: oversized.subject,
      kind: GMAIL_THREAD_KIND,
      contentAt: oversized.receivedAt,
      breadcrumbs: [],
      sourceUrl: undefined,
      body: undefined,
      raw: oversized,
    });

    expect(files).toHaveLength(1);
    // The branch is on `contentWithheld` and never on the bodies: every message of a `format=metadata`
    // re-request has an `empty` body, and rendering the empty-body sentence for each of them would say
    // *this conversation is empty* about the largest conversation in the mailbox.
    expect(files[0]?.content).toBeUndefined();
    expect(files[0]?.unretrievable).toEqual({ code: "too_large", detail: "the response exceeded 32 MiB" });
    expect(files[0]?.segments.join("/")).toBe("gmail/alice@example.com/2026/06/Q3 renewal — Acme__1839a2f0c4b5d6e7.md");
  });
});

it("lists exact successful names and safe original pending names without fabricated artifacts [attachments04]", () => {
  const thread = aGmailThread({ messages: [aGmailMessage({ attachments: [
    { filename: "source.xlsx", mimeType: "application/vnd.ms-excel", sizeBytes: 3, files: ["source — A__sheet-a.csv", "source — B__sheet-b.csv"] },
    { filename: "bad`\r\n\u0000\u007f.pdf", mimeType: "application/pdf", sizeBytes: 1, pendingReason: "retry`\r\n\u0001" },
  ] })] });
  const file = renderedFile(thread);
  expect(file).toContain('Attachments: ` source — A__sheet-a.csv `, ` source — B__sheet-b.csv `');
  expect(file).not.toContain("source.xlsx (");
  expect(file).not.toContain("source.xlsx.md");
  expect(file).toContain("`` bad`\\r\\n\\u0000\\u007f.pdf `` (`` retry`\\r\\n\\u0001 ``)");
});

it("lists the literal Exporter leaf containing backticks inside a longer code delimiter [attachments04]", async () => {
  const { gmailAttachmentVaultPath } = await import("../src/modules/ingestion/sources/gmail/paths.js");
  const raw = { mailbox: MAILBOX, messageId: "m", partId: "p", filename: "report```plan.pdf", content: "converted" };
  const placement = gmailAttachmentVaultPath(raw);
  const child = exporter.export({ ...gmailEntity(aGmailThread()), stableId: providerObjectId(placement.sourceObjectId), kind: placement.kind, raw }, normalizeGmailEntity)[0]!;
  const leaf = child.object.path.split("/").at(-1)!;
  const file = renderedFile(aGmailThread({ messages: [aGmailMessage({ attachments: [{ filename: raw.filename, mimeType: "application/pdf", sizeBytes: 1, files: [leaf] }] })] }));
  expect(file).toContain(`Attachments: \`\`\`\` ${leaf} \`\`\`\``);
  expect(file).not.toContain("\\u0060");
});

it("formats hostile metadata with many backtick runs without unbounded argument expansion [attachments04]", () => {
  const thread = aGmailThread({ messages: [aGmailMessage({ attachments: [{ filename: "x.pdf", mimeType: "application/pdf", sizeBytes: 1, pendingReason: "`a".repeat(200_000) }] })] });
  expect(() => renderedFile(thread)).not.toThrow();
});
