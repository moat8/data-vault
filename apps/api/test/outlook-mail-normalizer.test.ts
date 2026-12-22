import { describe, expect, it } from "vitest";
import type { Entity } from "../src/modules/ingestion/entity.js";
import { providerObjectId } from "../src/modules/ingestion/provider-object-id.js";
import { outlookMailSource } from "../src/modules/ingestion/sources/outlook-mail/outlook-mail.js";
import { renderOutlookMessage } from "../src/modules/ingestion/sources/outlook-mail/normalizer.js";
import type { OutlookMessageRaw } from "../src/modules/ingestion/sources/outlook-mail/raw.js";
import { expectGoldenFile } from "./support/golden.js";

const ID = `AAMkAGI2${"x".repeat(144)}`;
const raw = (over: Partial<OutlookMessageRaw> = {}): OutlookMessageRaw => ({
  account: "user1", connectionName: "Outlook Mail 1", id: ID, subject: "Q3 renewal", folderPath: "Inbox/Clients",
  conversationId: "conv-1", internetMessageId: "<m1@acme.example>", webLink: "https://outlook.office.com/owa/?ItemID=m1",
  receivedAt: "2026-11-03T09:14:07.000Z", sentAt: "2026-11-03T09:14:02.000Z",
  from: { name: "Bob Chen", address: "bob@acme.example" },
  to: [{ name: "", address: "alice@example.com" }], cc: [{ name: "", address: "finance@example.com" }], bcc: [], replyTo: [],
  body: { kind: "text", content: "Hi Alice,\n\nThe renewal is attached.\n" },
  attachments: { state: "listed", items: [{ name: "Renewal-Q3.pdf", contentType: "application/pdf", size: 184320, inline: false }] }, ...over,
});
const entity = (value: OutlookMessageRaw): Entity<OutlookMessageRaw> => ({ stableId: providerObjectId(value.id), sourceType: "outlook_mail", title: value.subject, kind: "message", contentAt: undefined, breadcrumbs: [], sourceUrl: value.webLink, body: undefined, raw: value });

describe("Outlook Mail file [outlook-connector spec §5, plan Task 7]", () => {
  it("renders the three golden messages byte for byte", () => {
    expectGoldenFile("rich-message", outlookMailSource, entity(raw({ bcc: [{ name: "Dan", address: "dan@example.com" }], replyTo: [{ name: "", address: "sales@acme.example" }] })));
    expectGoldenFile("bare-message", outlookMailSource, entity(raw({
      subject: " ", id: `${ID}b`, from: null, to: [], cc: [], folderPath: "Inbox", conversationId: "", internetMessageId: "", webLink: "",
      receivedAt: null, body: { kind: "none", content: "" }, attachments: { state: "none", items: [] },
    })));
    expectGoldenFile("html-message", outlookMailSource, entity(raw({
      subject: "Newsletter \"Q3\"", id: `${ID}h`, body: { kind: "html", content: "<p>Use ```code``` here</p>" },
      attachments: { state: "unlisted", items: [] },
    })));
  });

  it("an html body is a fenced html block", () => {
    const text = renderOutlookMessage(raw({ body: { kind: "html", content: "<p>hi ``` there</p>" }, attachments: { state: "none", items: [] } }));
    expect(text).toContain("````html\n<p>hi ``` there</p>\n````\n");
  });

  it("⚠ a body of 200 000 separate backtick runs renders without throwing", () => {
    const content = `${"`x".repeat(200_000)}\`\`\`\``;
    const text = renderOutlookMessage(raw({ body: { kind: "html", content }, attachments: { state: "none", items: [] } }));
    expect(text).toContain(`\`\`\`\`\`html\n${content}\n\`\`\`\`\`\n`);
  });

  it("no body says so in one line", () => {
    const text = renderOutlookMessage(raw({ body: { kind: "none", content: "" }, attachments: { state: "none", items: [] } }));
    expect(text).toContain("\n\n_(this message has no body)_\n");
  });

  it("Attachments (content is not saved) lists name, type and size; unlisted says attachments exist", () => {
    expect(renderOutlookMessage(raw())).toContain("Attachments (content is not saved): ` Renewal-Q3.pdf ` (` application/pdf `, 184320 bytes)\n");
    const unlisted = renderOutlookMessage(raw({ attachments: { state: "unlisted", items: [] } }));
    expect(unlisted).toContain("Attachments (content is not saved): this message has attachments that are not listed\n");
    expect(renderOutlookMessage(raw({ attachments: { state: "none", items: [] } }))).not.toContain("Attachments");
  });

  it("recipients and attachments are sorted by code unit, never by locale", () => {
    const to = [{ name: "", address: "z@x" }, { name: "Ä", address: "a@x" }, { name: "", address: "b@x" }, { name: "", address: "B@x" }, { name: "", address: "1@x" }];
    const files = ["b.pdf", "B.pdf", "Ä.pdf", "1.pdf"].map((name) => ({ name, contentType: "t", size: 1, inline: false }));
    const input = raw({ to, attachments: { state: "listed", items: files } });
    const text = renderOutlookMessage(input);
    expect(text).toContain("To: 1@x, B@x, b@x, z@x, Ä <a@x>\n");
    expect(text.indexOf("` 1.pdf `")).toBeLessThan(text.indexOf("` B.pdf `"));
    expect(text.indexOf("` B.pdf `")).toBeLessThan(text.indexOf("` b.pdf `"));
    expect(text.indexOf("` b.pdf `")).toBeLessThan(text.indexOf("` Ä.pdf `"));
    expect(input.to[0]!.address).toBe("z@x");
  });

  it("⚠ a name with a line break cannot forge a header line", () => {
    const text = renderOutlookMessage(raw({ from: { name: "Eve\nDate: 1999", address: "eve@x.test" }, to: [{ name: "", address: "a@x.test\r\nBcc: b@x.test" }] }));
    expect(text).toContain("\nFrom: Eve Date: 1999 <eve@x.test>\nTo: a@x.test Bcc: b@x.test\n");
    expect(text).not.toMatch(/^Date: 1999|^Bcc:/m);
  });

  it("the same raw renders the same bytes twice", () => {
    expect(renderOutlookMessage(raw())).toBe(renderOutlookMessage(raw()));
  });
});
