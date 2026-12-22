import type { ExperimentalFixture } from "./index.js";
import type { RouteMap } from "../../support/fake-vendored-provider.js";
import type { Converter } from "../../../src/platform/converter/index.js";
// Invented nested Graph default-drive metadata. Converter stub covers shape only; real formats run separately.
export const GRAPH_ME = { id: "user1", displayName: "Ada" };
export const WORD_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const PPT_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
export const GRAPH_DOCUMENT_CONVERTER: Converter = { convert: async () => ({ kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "Converted fixture text" }] }) };
export function officeRoutes(kind: "word" | "powerpoint", present = true): RouteMap {
  const ext = kind === "word" ? "docx" : "pptx";
  const mime = kind === "word" ? WORD_MIME : PPT_MIME;
  const json = (value: unknown) => ({ body: JSON.stringify(value) });
  const doc = (id: string) => ({ id, name: `${id}.${ext}`, size: 4, file: { mimeType: mime }, webUrl: `https://example.test/${id}`, description: "Office description" });
  return { "GET /v1.0/me": json(GRAPH_ME), "GET /v1.0/me/drive": json({ id: "drive1" }),
    "GET /v1.0/me/drive/root/children": json({ value: present ? [{ id: "F+", name: "Nested", folder: {} }] : [] }),
    "GET /v1.0/me/drive/items/F%2B/children": json({ value: [{ id: "G=", name: "Deep", folder: {} }] }),
    "GET /v1.0/me/drive/items/G%3D/children": (req) => json(new URL(req.path, "https://graph.microsoft.com").searchParams.has("$skiptoken") ? { value: [doc("final")] } : { value: [doc("first")], "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/drive/items/G%3D/children?$skiptoken=final" }),
    "GET /v1.0/me/drive/items/first/content": { headers: { "content-type": mime }, body: "FAKE" }, "GET /v1.0/me/drive/items/final/content": { headers: { "content-type": mime }, body: "FAKE" },
  };
}
export const WORD_FIXTURE: ExperimentalFixture = {
  converter: GRAPH_DOCUMENT_CONVERTER, account: { account: "user1", accountName: "Ada", credentialOwner: null }, unauthorized: { status: 401, body: "{}" }, routes: officeRoutes("word"),
  files: [ { path: "word/Word 1__user1/document/first.docx__provider_v1.ZG9jdW1lbnQ.ZHJpdmUx.Zmlyc3Q.md", body: "Converted fixture text" }, { path: "word/Word 1__user1/document/final.docx__provider_v1.ZG9jdW1lbnQ.ZHJpdmUx.ZmluYWw.md", body: "Converted fixture text" } ],
  oneRemoved: { routes: { ...officeRoutes("word"), "GET /v1.0/me/drive/items/G%3D/children": { body: JSON.stringify({ value: [{ id: "first", name: "first.docx", file: { mimeType: WORD_MIME } }] }) } }, path: "word/Word 1__user1/document/final.docx__provider_v1.ZG9jdW1lbnQ.ZHJpdmUx.ZmluYWw.md" },
  empty: { routes: officeRoutes("word", false), fileCount: 0 },
};
