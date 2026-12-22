import type { RouteMap } from "../../support/fake-vendored-provider.js";
import type { ExperimentalFixture } from "./index.js";

/**
 * **Intercom, from its docs, with invented content**.
 *
 * ⚠ What the docs could not tell us:
 * - **The body of a refused token.** The docs name `401` generically; this fixture invents Intercom's
 *   own documented error-list envelope for it.
 * - **Whether a ticket's `ticket_parts` always arrives inline from search**, or only from a per-ticket
 *   fetch. This fixture answers the search with `ticket_parts` already attached, which the fork reads
 *   first and never falls back past.
 */

const ME = { type: "admin", id: "70010", name: "Grace Hopper", email: "grace@acme.example", app: { type: "app", id_code: "abc123xyz", name: "Acme Support" } };

const CONVERSATION = {
  id: "500001",
  created_at: 1737000000,
  updated_at: 1737003600,
  state: "open",
  source: { subject: "Export keeps failing", body: "My export keeps failing on step three." },
};

const PART = { id: "600001", part_type: "comment", body: "Can you share the export log", created_at: 1737000100, author: { id: "admin-70010", type: "admin", name: "Grace Hopper", email: "grace@acme.example" } };

const TICKET = {
  id: "700001",
  default_title: "Export failure",
  default_description: "Customer cannot export their data.",
  created_at: 1737000200,
  updated_at: 1737003700,
  ticket_parts: [{ body: "Investigating the export failure." }],
};

const over = (tickets: readonly (typeof TICKET)[]): RouteMap => ({
  "GET /me": { body: JSON.stringify(ME) },
  "GET /conversations": { body: JSON.stringify({ conversations: [CONVERSATION], pages: {} }) },
  [`GET /conversations/${CONVERSATION.id}`]: { body: JSON.stringify({ conversation_parts: [PART] }) },
  "POST /tickets/search": { body: JSON.stringify({ tickets, pages: {} }) },
});

export const INTERCOM_FIXTURE: ExperimentalFixture = {
  routes: over([TICKET]),
  unauthorized: { status: 401, body: JSON.stringify({ type: "error.list", errors: [{ code: "unauthorized", message: "Access Token Invalid" }] }) },
  account: { account: "abc123xyz", credentialOwner: null, accountName: "Acme Support" },
  files: [
    { path: "intercom/Intercom 1__abc123xyz/conversation/Export keeps failing__500001.md", body: "My export keeps failing on step three." },
    { path: "intercom/Intercom 1__abc123xyz/conversationmessage/Can you share the export log__600001.md", body: "Can you share the export log" },
    { path: "intercom/Intercom 1__abc123xyz/ticket/Export failure__700001.md", body: "Customer cannot export their data." },
  ],
  oneRemoved: { routes: over([]), path: "intercom/Intercom 1__abc123xyz/ticket/Export failure__700001.md" },
};
