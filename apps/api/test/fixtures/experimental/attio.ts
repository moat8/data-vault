import type { RouteMap } from "../../support/fake-vendored-provider.js";
import type { ExperimentalFixture } from "./index.js";

/**
 * **Attio, from its docs, with invented content** [docs.attio.com/rest-api/endpoint-reference:
 * `meta/identify`, `objects/list`, `lists/list`, `records/query`, `notes/list`].
 *
 * ⚠ What the docs could not tell us:
 * - **The HTTP status of a refused token.** The fork's `raise_for_status` reads a plain status line;
 *   `401` is the fixture's assumption.
 * - **Whether any listing pages past one call** with offset/limit; one object, no lists, one record
 *   and one note fit the fork's single page of each here.
 */

const SELF = { active: true, workspace_id: "ws-acme01", workspace_name: "Acme Workspace" };

const OBJECT = { id: { object_id: "obj-companies" }, singular_noun: "Company", plural_noun: "Companies", api_slug: "companies", icon: null, created_at: "2025-08-01T00:00:00.000Z" };
const RECORD = {
  id: { record_id: "rec-acme" },
  created_at: "2025-09-01T00:00:00.000Z",
  updated_at: "2025-09-10T00:00:00.000Z",
  values: { name: [{ value: "Acme Corp" }] },
};
const NOTE = {
  id: { note_id: "note-renewal" },
  title: "Renewal call",
  content: "Discussed renewal terms with Acme.",
  created_at: "2025-09-11T00:00:00.000Z",
  updated_at: "2025-09-11T00:00:00.000Z",
  format: "plaintext",
  author: { type: "workspace-member", id: "member-ada" },
};

function over(includeNote: boolean): RouteMap {
  return {
    "GET /v2/objects": () => ({ body: JSON.stringify({ data: [OBJECT] }) }),
    "GET /v2/lists": () => ({ body: JSON.stringify({ data: [] }) }),
    "POST /v2/objects/companies/records/query": () => ({ body: JSON.stringify({ data: [RECORD] }) }),
    "GET /v2/notes": () => ({ body: JSON.stringify({ data: includeNote ? [NOTE] : [] }) }),
  };
}

const FILES = [
  { path: "attio/Attio 1__ws-acme01/note/Renewal call__note-renewal.md", body: "Discussed renewal terms with Acme." },
  { path: "attio/Attio 1__ws-acme01/object/Company__obj-companies.md", body: "Company" },
  { path: "attio/Attio 1__ws-acme01/record/Acme Corp__rec-acme.md", body: "Acme Corp" },
];

export const ATTIO_FIXTURE: ExperimentalFixture = {
  routes: { "GET /v2/self": () => ({ body: JSON.stringify(SELF) }), ...over(true) },
  unauthorized: { status: 401, body: JSON.stringify({ status_code: 401, type: "authentication_error", message: "The token is invalid" }) },
  account: { account: SELF.workspace_id, credentialOwner: null, accountName: SELF.workspace_name },
  files: FILES,
  // The note, deleted at the provider.
  oneRemoved: { routes: { "GET /v2/self": () => ({ body: JSON.stringify(SELF) }), ...over(false) }, path: FILES[0]!.path },
};
