import type { RouteMap } from "../../support/fake-vendored-provider.js";
import type { ExperimentalFixture } from "./index.js";

/**
 * **Slite, from its docs, with invented content** [developers.slite.com: `reference/me-1`,
 * `reference/list-notes`, `reference/get-note`].
 *
 * ⚠ What the docs could not tell us:
 * - **The HTTP status of a refused key.** The docs do not show an error body; the fork raises through
 *   `raise_for_status` on a non-2xx, so `401` is assumed for the credential-stale path.
 * - **Whether `GET /v1/notes` pages past one call** with `cursor`/`hasNextPage`; one note fits the
 *   fork's single page here.
 */

const ME = { organizationDomain: "acme-corp", organizationName: "Acme Corp", email: "integrations@acme-corp.example" };

const NOTE_ID = "note_launch";
const NOTE_SUMMARY = { id: NOTE_ID, title: "Launch checklist", archivedAt: null };
const NOTE_FULL = {
  id: NOTE_ID,
  title: "Launch checklist",
  content: "All systems green for the launch.",
  parentNoteId: null,
  lastEditedAt: "2025-09-20T09:00:00.000Z",
  updatedAt: "2025-09-20T09:00:00.000Z",
  archivedAt: null,
  reviewState: "Verified",
  owner: { userId: "user_ada" },
  columns: [],
  attributes: [],
  url: "https://slite.com/app/docs/note_launch",
};

function over(notes: readonly (typeof NOTE_SUMMARY)[]): RouteMap {
  return {
    "GET /v1/notes": () => ({ body: JSON.stringify({ notes, hasNextPage: false }) }),
    [`GET /v1/notes/${NOTE_ID}`]: () => ({ body: JSON.stringify(NOTE_FULL) }),
  };
}

const FILES = [{ path: "slite/Slite 1__acme-corp/note/Launch checklist__note_launch.md", body: "All systems green for the launch." }];

export const SLITE_FIXTURE: ExperimentalFixture = {
  routes: { "GET /v1/me": () => ({ body: JSON.stringify(ME) }), ...over([NOTE_SUMMARY]) },
  unauthorized: { status: 401, body: JSON.stringify({ error: "Invalid API key" }) },
  account: { account: ME.organizationDomain, credentialOwner: null, accountName: ME.organizationName },
  files: FILES,
  // The one note, deleted at the provider.
  oneRemoved: { routes: { "GET /v1/me": () => ({ body: JSON.stringify(ME) }), ...over([]) }, path: FILES[0]!.path },
};
