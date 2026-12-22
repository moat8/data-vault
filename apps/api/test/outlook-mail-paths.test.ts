import { describe, expect, it } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import { stableIdToken } from "../src/modules/export/path-rules.js";
import type { Entity } from "../src/modules/ingestion/entity.js";
import { providerObjectId } from "../src/modules/ingestion/provider-object-id.js";
import { normalizeOutlookMessageEntity } from "../src/modules/ingestion/sources/outlook-mail/normalizer.js";
import { outlookMessagePath } from "../src/modules/ingestion/sources/outlook-mail/paths.js";
import type { OutlookMessageRaw } from "../src/modules/ingestion/sources/outlook-mail/raw.js";
import { outlookMessageVersion } from "../src/modules/ingestion/sources/outlook-mail/version.js";

const ID = `AAMkAGI2${"x".repeat(144)}`;
const raw = (over: Partial<OutlookMessageRaw> = {}): OutlookMessageRaw => ({
  account: "user1", connectionName: "Outlook Mail 1", id: ID, subject: "Q3 renewal", folderPath: "Inbox", conversationId: "c", internetMessageId: "<m@x>", webLink: "https://o/x",
  receivedAt: "2026-11-03T09:14:07.000Z", sentAt: "2026-11-03T09:14:00.000Z", from: null, to: [], cc: [], bcc: [], replyTo: [], body: { kind: "none", content: "" }, attachments: { state: "none", items: [] }, ...over,
});
const exported = (value: OutlookMessageRaw) => {
  const entity: Entity<OutlookMessageRaw> = { stableId: providerObjectId(value.id), sourceType: "outlook_mail", title: value.subject, kind: "message", contentAt: undefined, breadcrumbs: [], sourceUrl: value.webLink, body: undefined, raw: value };
  return new Exporter().export(entity, normalizeOutlookMessageEntity)[0]!.object.path;
};

describe("Outlook Mail paths [outlook-connector spec §5, plan Task 5]", () => {
  it("lands a message under the account and the UTC month with the id token", () => {
    expect(ID).toHaveLength(152);
    expect(outlookMessagePath(raw())).toEqual(["outlook_mail", "Outlook Mail 1__user1", "2026", "11", `Q3 renewal__${stableIdToken(ID)}.md`]);
    expect(exported(raw()).startsWith(`outlook_mail/Outlook Mail 1__user1/2026/11/Q3 renewal__`)).toBe(true);
  });

  it.each(["a/b", "..", "🦄", "x".repeat(300), "   ", ""])("⚠ keeps the id token through subjects with /, .., emoji, 300 chars and blank (%#)", (subject) => {
    const path = exported(raw({ subject }));
    expect(path).toContain(stableIdToken(ID));
    expect(path.endsWith(".md")).toBe(true);
  });

  it("renders a blank subject as (no subject)", () => {
    expect(outlookMessagePath(raw({ subject: "  " })).at(-1)).toBe(`(no subject)__${stableIdToken(ID)}.md`);
  });

  it("the month is the UTC month of receivedAt, of sentAt when there is none", () => {
    expect(outlookMessagePath(raw({ receivedAt: "2026-10-31T23:30:00.000Z" })).slice(2, 4)).toEqual(["2026", "10"]);
    expect(outlookMessagePath(raw({ receivedAt: "2026-12-31T23:30:00.000-02:00" })).slice(2, 4)).toEqual(["2027", "01"]);
    expect(outlookMessagePath(raw({ receivedAt: null, sentAt: "2025-01-01T00:00:00.000Z" })).slice(2, 4)).toEqual(["2025", "01"]);
  });
});

describe("Outlook Mail version", () => {
  it("moves when changeKey or the folder path moves, and only then", () => {
    const v = outlookMessageVersion("ck1", "Inbox");
    expect(outlookMessageVersion("ck1", "Inbox")).toBe(v);
    expect(outlookMessageVersion("ck2", "Inbox")).not.toBe(v);
    expect(outlookMessageVersion("ck1", "Archive")).not.toBe(v);
  });
});
