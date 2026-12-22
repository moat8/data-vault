import type { ExperimentalFixture } from "./index.js";
import { GRAPH_DOCUMENT_CONVERTER, officeRoutes, PPT_MIME } from "./word.js";
// Invented PPTX metadata using the same documented Graph children shape as Word.
export const POWERPOINT_FIXTURE: ExperimentalFixture = {
  converter: GRAPH_DOCUMENT_CONVERTER, account: { account: "user1", accountName: "Ada", credentialOwner: null }, unauthorized: { status: 401, body: "{}" }, routes: officeRoutes("powerpoint"),
  files: [ { path: "powerpoint/PowerPoint 1__user1/presentation/first.pptx__provider_v1.cHJlc2VudGF0aW9u.ZHJpdmUx.Zmlyc3Q.md", body: "Converted fixture text" }, { path: "powerpoint/PowerPoint 1__user1/presentation/final.pptx__provider_v1.cHJlc2VudGF0aW9u.ZHJpdmUx.ZmluYWw.md", body: "Converted fixture text" } ],
  oneRemoved: { routes: { ...officeRoutes("powerpoint"), "GET /v1.0/me/drive/items/G%3D/children": { body: JSON.stringify({ value: [{ id: "first", name: "first.pptx", file: { mimeType: PPT_MIME } }] }) } }, path: "powerpoint/PowerPoint 1__user1/presentation/final.pptx__provider_v1.cHJlc2VudGF0aW9u.ZHJpdmUx.ZmluYWw.md" },
  empty: { routes: officeRoutes("powerpoint", false), fileCount: 0 },
};
