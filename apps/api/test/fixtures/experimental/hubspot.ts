import type { RouteMap } from "../../support/fake-vendored-provider.js";
import type { ExperimentalFixture } from "./index.js";

/**
 * **HubSpot, from its docs, with invented content** [developers.hubspot.com/docs/api/crm: `contacts`,
 * `companies`, `deals`, `tickets`; `developers.hubspot.com/docs/api-reference/legacy` for
 * `/integrations/v1/me`].
 *
 * ⚠ What the docs could not tell us:
 * - **The body of a refused token.** The docs describe the error envelope generically; this fixture
 *   invents HubSpot's own documented `status`/`category` shape for it.
 * - **Whether `/crm/v3/properties/{type}` ever needs serving here at all.** The fork falls back to a
 *   hard-coded property list on *any* failure fetching it, so this fixture leaves that route
 *   undeclared — a `404` is exactly such a failure, and the fallback list is what the batch reads
 *   below are built against.
 */

const PORTAL_ID = "44556677";

const CONTACT = { id: "10001", properties: { firstname: "Ada", lastname: "Lovelace", email: "ada@acme.example" }, createdAt: "2025-09-01T00:00:00Z", updatedAt: "2025-09-05T00:00:00Z" };
const COMPANY = { id: "20001", properties: { name: "Widget Robotics Inc", domain: "widget-robotics.example" }, createdAt: "2025-09-01T00:00:00Z", updatedAt: "2025-09-05T00:00:00Z" };
const DEAL = { id: "30001", properties: { dealname: "Robotics Expansion Deal", amount: "15000" }, createdAt: "2025-09-01T00:00:00Z", updatedAt: "2025-09-05T00:00:00Z" };
const TICKET = { id: "40001", properties: { subject: "Renewal question", content: "Customer is asking about auto-renewal terms." }, createdAt: "2025-09-01T00:00:00Z", updatedAt: "2025-09-05T00:00:00Z" };

const over = (tickets: readonly (typeof TICKET)[]): RouteMap => ({
  "GET /integrations/v1/me": { body: JSON.stringify({ portalId: Number(PORTAL_ID) }) },
  "GET /crm/v3/objects/contacts": { body: JSON.stringify({ results: [{ id: CONTACT.id }], paging: {} }) },
  "POST /crm/v3/objects/contacts/batch/read": { body: JSON.stringify({ results: [CONTACT] }) },
  "GET /crm/v3/objects/companies": { body: JSON.stringify({ results: [{ id: COMPANY.id }], paging: {} }) },
  "POST /crm/v3/objects/companies/batch/read": { body: JSON.stringify({ results: [COMPANY] }) },
  "GET /crm/v3/objects/deals": { body: JSON.stringify({ results: [{ id: DEAL.id }], paging: {} }) },
  "POST /crm/v3/objects/deals/batch/read": { body: JSON.stringify({ results: [DEAL] }) },
  "GET /crm/v3/objects/tickets": { body: JSON.stringify({ results: tickets.map((ticket) => ({ id: ticket.id })), paging: {} }) },
  "POST /crm/v3/objects/tickets/batch/read": { body: JSON.stringify({ results: tickets }) },
});

export const HUBSPOT_FIXTURE: ExperimentalFixture = {
  routes: over([TICKET]),
  unauthorized: { status: 401, body: JSON.stringify({ status: "error", message: "This oauth token does not exist.", category: "INVALID_AUTHENTICATION" }) },
  account: { account: PORTAL_ID, credentialOwner: null, accountName: null },
  files: [
    { path: "hubspot/HubSpot 1__44556677/contact/Ada Lovelace__10001.md", body: "Ada Lovelace" },
    { path: "hubspot/HubSpot 1__44556677/company/Widget Robotics Inc__20001.md", body: "Widget Robotics Inc" },
    { path: "hubspot/HubSpot 1__44556677/deal/Robotics Expansion Deal__30001.md", body: "Robotics Expansion Deal" },
    { path: "hubspot/HubSpot 1__44556677/ticket/Renewal question__40001.md", body: "Customer is asking about auto-renewal terms." },
  ],
  oneRemoved: { routes: over([]), path: "hubspot/HubSpot 1__44556677/ticket/Renewal question__40001.md" },
};
