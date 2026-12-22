import type { ExperimentalFixture } from "./index.js";
import type { RouteMap } from "../../support/fake-vendored-provider.js";
export const PIPEDRIVE_RECORDS: Readonly<Record<string, Record<string, unknown>>> = {
  persons: { id: 1, name: "Ada", emails: [{ value: "ada@example.test", primary: true }], phones: [{ value: "123", primary: true }], org_id: 2, owner_id: 17, custom_fields: { memo: "person custom prose" } },
  organizations: { id: 2, name: "Analytical", address: "London", owner_id: 17, custom_fields: { memo: "organization custom prose" } },
  deals: { id: 3, title: "Engine", person_id: 1, org_id: 2, owner_id: 17, value: 42, currency: "GBP", custom_fields: { memo: "deal custom prose" } },
  activities: { id: 4, subject: "Discuss", owner_id: 17, person_id: 1, org_id: 2, deal_id: 3, note: "<b>Activity fixture prose</b>", done: false },
  products: { id: 5, name: "Machine", owner_id: 17, category: 7, description: "Product fixture prose", prices: [{ currency: "GBP", price: 42 }], custom_fields: { memo: "product custom prose" } },
  leads: { id: "lead-6", title: "Lead", value: { amount: 1, currency: "GBP" }, owner_id: 17, organization_id: 2, memo: "lead custom prose" },
  notes: { id: 7, content: "<script>alert('inert')</script><p>Note fixture prose</p>", person_id: 1, org_id: 2, deal_id: 3 },
};
export function pipedriveRoutes(includeNote = true, empty = false): RouteMap {
  const routes: Record<string, RouteMap[string]> = { "GET /v1/users/me": { body: JSON.stringify({ success: true, data: { id: 17, company_id: 99, name: "Ada", company_domain: "fixture" } }) } };
  for (const [endpoint, record] of Object.entries(PIPEDRIVE_RECORDS)) {
    const v2 = !["leads", "notes"].includes(endpoint);
    routes[`GET ${v2 ? "/api/v2" : "/v1"}/${endpoint}`] = { body: JSON.stringify({ success: true, data: empty || !includeNote && endpoint === "notes" ? [] : [record], additional_data: v2 ? { next_cursor: null } : { pagination: { more_items_in_collection: false } } }) };
  }
  return routes;
}
export const PIPEDRIVE_FIXTURE: ExperimentalFixture = { routes: pipedriveRoutes(), config: {}, account: { account: "99:17", accountName: "Ada", credentialOwner: null }, unauthorized: { status: 401, body: "{}" },
  files: [
    { path: "pipedrive/Pipedrive 1__99_17/person/Ada__person_1.md", body: "person custom prose" },
    { path: "pipedrive/Pipedrive 1__99_17/organization/Analytical__organization_2.md", body: "organization custom prose" },
    { path: "pipedrive/Pipedrive 1__99_17/deal/Engine__deal_3.md", body: "deal custom prose" },
    { path: "pipedrive/Pipedrive 1__99_17/activity/Discuss__activity_4.md", body: "Activity fixture prose" },
    { path: "pipedrive/Pipedrive 1__99_17/product/Machine__product_5.md", body: "Product fixture prose" },
    { path: "pipedrive/Pipedrive 1__99_17/lead/Lead__lead_lead-6.md", body: "lead custom prose" },
    { path: "pipedrive/Pipedrive 1__99_17/note/Note 7__note_7.md", body: "Note fixture prose" },
  ], oneRemoved: { routes: pipedriveRoutes(false), path: "pipedrive/Pipedrive 1__99_17/note/Note 7__note_7.md" }, empty: { routes: pipedriveRoutes(true, true), fileCount: 0 } };
