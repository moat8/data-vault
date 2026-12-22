import { describe, expect, it } from "vitest";
import { GraphBadDate, GraphIncompleteObject } from "../src/modules/ingestion/sources/microsoft-graph/graph-errors.js";
import { MESSAGE_SELECT, projectOutlookMessage, type WireAttachment, type WireMessage } from "../src/modules/ingestion/sources/outlook-mail/projection.js";

const OWNER = { account: "user1", connectionName: "Outlook Mail 1" };
const wire = (over: Record<string, unknown> = {}): WireMessage =>
  ({
    id: "AAMk1", changeKey: "ck", subject: "Q3", from: { emailAddress: { name: "Ann", address: "ann@x.com" } }, sender: null,
    toRecipients: [], ccRecipients: [], bccRecipients: [], replyTo: [],
    receivedDateTime: "2026-11-03T09:14:07Z", sentDateTime: "2026-11-03T09:14:00Z",
    conversationId: "c1", internetMessageId: "<m@x>", parentFolderId: "f", hasAttachments: false, isDraft: false, webLink: "https://o/x",
    body: { contentType: "text", content: "hi" }, ...over,
  }) as WireMessage;
const project = (over: Record<string, unknown> = {}, att?: readonly WireAttachment[] | "unlisted") => projectOutlookMessage(wire(over), att, "Inbox", OWNER);
const without = (key: string): WireMessage => {
  const { [key]: _gone, ...rest } = wire() as Record<string, unknown>;
  return rest as WireMessage;
};
const incomplete = (w: WireMessage, part: string, att?: readonly WireAttachment[] | "unlisted") =>
  expect(() => projectOutlookMessage(w, att, "Inbox", OWNER)).toThrow(new GraphIncompleteObject(part));

describe("projectOutlookMessage", () => {
  it("MESSAGE_SELECT lists exactly the spec fields", () => {
    expect(MESSAGE_SELECT).toBe("id,changeKey,subject,from,sender,toRecipients,ccRecipients,bccRecipients,replyTo,receivedDateTime,sentDateTime,conversationId,internetMessageId,parentFolderId,hasAttachments,isDraft,webLink,body");
  });

  it("people are name and address, blank parts kept as empty strings", () => {
    const raw = project({ toRecipients: [{ emailAddress: { name: "Bob", address: "b@x.com" } }, { emailAddress: { address: "c@x.com" } }, { emailAddress: { name: null } }, { emailAddress: { name: "N", address: null } }] });
    expect(raw.to).toEqual([{ name: "Bob", address: "b@x.com" }, { name: "", address: "c@x.com" }, { name: "", address: "" }, { name: "N", address: "" }]);
    expect(raw.from).toEqual({ name: "Ann", address: "ann@x.com" });
    expect(raw).toMatchObject({ account: "user1", connectionName: "Outlook Mail 1", id: "AAMk1", folderPath: "Inbox" });
  });

  it("⚠ a receivedDateTime that is absent, no date or year 10000 falls back to sentDateTime; with neither it is GraphBadDate", () => {
    const sent = "2026-11-03T09:14:00.000Z";
    for (const received of [undefined, null, "garbage", "+010000-01-01T00:00:00Z", "-000001-01-01T00:00:00Z"]) {
      expect(project({ receivedDateTime: received })).toMatchObject({ receivedAt: null, sentAt: sent });
    }
    expect(project()).toMatchObject({ receivedAt: "2026-11-03T09:14:07.000Z", sentAt: sent });
    expect(project({ receivedDateTime: "0000-01-01T00:00:00Z" }).receivedAt).toBe("0000-01-01T00:00:00.000Z");
    expect(() => project({ receivedDateTime: null, sentDateTime: "+010000-01-01T00:00:00Z" })).toThrow(new GraphBadDate("receivedDateTime"));
    expect(() => project({ receivedDateTime: undefined, sentDateTime: undefined })).toThrow(GraphBadDate);
  });

  it("⚠ a recipients field that is not an array is GraphIncompleteObject naming it", () => {
    for (const f of ["toRecipients", "ccRecipients", "bccRecipients", "replyTo"]) {
      incomplete(wire({ [f]: "a@x.com" }), f);
      incomplete(wire({ [f]: { a: 1 } }), f);
    }
  });

  it("⚠ toRecipients, ccRecipients, bccRecipients or replyTo absent or null is GraphIncompleteObject naming the field; [] is a confirmed empty list", () => {
    for (const f of ["toRecipients", "ccRecipients", "bccRecipients", "replyTo"]) {
      incomplete(without(f), f);
      incomplete(wire({ [f]: null }), f);
    }
    expect(project()).toMatchObject({ to: [], cc: [], bcc: [], replyTo: [] });
  });

  it("⚠ a recipient that is not an object, has no emailAddress object, or a non-string name or address is GraphIncompleteObject naming the list", () => {
    for (const f of ["toRecipients", "ccRecipients", "bccRecipients", "replyTo"]) {
      for (const bad of ["a@x.com", 42, null, {}, { emailAddress: "x" }, { emailAddress: null }, { emailAddress: { address: 5 } }, { emailAddress: { name: {} } }]) {
        incomplete(wire({ [f]: [bad] }), f);
      }
    }
  });

  it("⚠ a from that is not an object is GraphIncompleteObject(\"from\")", () => {
    for (const bad of ["x", 1, {}, { emailAddress: "x" }, { emailAddress: { address: 5 } }]) incomplete(wire({ from: bad }), "from");
    expect(project({ from: { emailAddress: {} } }).from).toEqual({ name: "", address: "" });
  });

  it("from null or absent is a message without a sender", () => {
    expect(project({ from: null }).from).toBeNull();
    expect(projectOutlookMessage(without("from"), undefined, "Inbox", OWNER).from).toBeNull();
  });

  it("⚠ body absent or null, body.content absent or not a string, or hasAttachments absent or not a boolean is GraphIncompleteObject naming the part; content \"\" is an empty body and hasAttachments false is no attachments", () => {
    incomplete(without("body"), "body");
    incomplete(wire({ body: null }), "body");
    incomplete(wire({ body: { contentType: "text" } }), "body.content");
    incomplete(wire({ body: { contentType: "text", content: 5 } }), "body.content");
    incomplete(wire({ body: { contentType: "rtf", content: "x" } }), "body");
    incomplete(without("hasAttachments"), "hasAttachments");
    incomplete(wire({ hasAttachments: "false" }), "hasAttachments");
    incomplete(wire({ id: "" }), "id");
    incomplete(without("id"), "id");
    const raw = project({ body: { contentType: "text", content: "" } });
    expect(raw.body).toEqual({ kind: "none", content: "" });
    expect(raw.attachments).toEqual({ state: "none", items: [] });
  });

  it("⚠ subject, conversationId, internetMessageId or webLink absent is GraphIncompleteObject naming it; null prints as empty", () => {
    for (const f of ["subject", "conversationId", "internetMessageId", "webLink"]) {
      incomplete(without(f), f);
      expect(project({ [f]: null })).toMatchObject({ [f]: "" });
    }
  });

  it("⚠ a listed attachment without a string name or a whole size ≥ 0 is GraphIncompleteObject", () => {
    const ok = { name: "a.pdf", contentType: "application/pdf", size: 10, isInline: false };
    const bad = (over: Record<string, unknown>, part: string) => incomplete(wire({ hasAttachments: true }), part, [{ ...ok, ...over }]);
    bad({ name: undefined }, "attachments.name");
    bad({ name: 3 }, "attachments.name");
    bad({ size: undefined }, "attachments.size");
    bad({ size: -1 }, "attachments.size");
    bad({ size: 1.5 }, "attachments.size");
    bad({ contentType: 7 }, "attachments.contentType");
    bad({ isInline: "no" }, "attachments.isInline");
    expect(project({ hasAttachments: true }, [{ ...ok, contentType: null }]).attachments.items[0]!.contentType).toBe("");
  });

  it("⚠ an html body is kept as html, a text body as text, an empty one as none", () => {
    expect(project({ body: { contentType: "html", content: "<p>x</p>" } }).body).toEqual({ kind: "html", content: "<p>x</p>" });
    expect(project({ body: { contentType: "text", content: "x" } }).body).toEqual({ kind: "text", content: "x" });
    expect(project({ body: { contentType: "html", content: "" } }).body).toEqual({ kind: "none", content: "" });
  });

  it("attachments: none, listed with sizes, unlisted", () => {
    expect(project().attachments).toEqual({ state: "none", items: [] });
    const items = [{ id: "1", name: "a.pdf", contentType: "application/pdf", size: 10, isInline: false }, { name: "b.png", contentType: "image/png", size: 0, isInline: true }];
    expect(project({ hasAttachments: true }, items).attachments).toEqual({
      state: "listed",
      items: [{ name: "a.pdf", contentType: "application/pdf", size: 10, inline: false }, { name: "b.png", contentType: "image/png", size: 0, inline: true }],
    });
    expect(project({ hasAttachments: true }, "unlisted").attachments).toEqual({ state: "unlisted", items: [] });
  });

  it("a blank subject stays blank here — the renderer names it", () => {
    expect(project({ subject: "   " }).subject).toBe("   ");
    expect(project({ subject: "" }).subject).toBe("");
  });
});
