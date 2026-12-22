/** Invented provider corpus; no live-account claim. */
import type { ExperimentalFixture } from "./index.js";
import type { RouteMap } from "../../support/fake-vendored-provider.js";
import { captureOAuthBinding } from "../../../src/modules/ingestion/oauth-binding.js";
import { SERVICENOW } from "../../../src/modules/ingestion/sources/servicenow/servicenow.js";
export const ORIGIN = "https://moat8-fixture.service-now.com";
function over(include: boolean): RouteMap {
  return {
    "GET /api/now/table/incident": { body: "{\"result\": [{\"sys_id\": {\"value\": \"00000000000000000000000000000001\", \"display_value\": \"00000000000000000000000000000001\"}, \"number\": \"INC0001\", \"name\": \"INC0001\", \"description\": \"Description prose\", \"text\": \"<p>Knowledge prose</p>\", \"assigned_to\": {\"value\": \"private-reference\", \"display_value\": \"Assigned Agent\"}}]}" },
    "GET /api/now/table/kb_knowledge": { body: "{\"result\": [{\"sys_id\": {\"value\": \"00000000000000000000000000000002\", \"display_value\": \"00000000000000000000000000000002\"}, \"number\": \"KB0001\", \"name\": \"KB0001\", \"description\": \"Description prose\", \"text\": \"<p>Knowledge prose</p>\", \"assigned_to\": {\"value\": \"private-reference\", \"display_value\": \"Assigned Agent\"}}]}" },
    "GET /api/now/table/change_request": { body: "{\"result\": [{\"sys_id\": {\"value\": \"00000000000000000000000000000003\", \"display_value\": \"00000000000000000000000000000003\"}, \"number\": \"CHG0001\", \"name\": \"CHG0001\", \"description\": \"Description prose\", \"text\": \"<p>Knowledge prose</p>\", \"assigned_to\": {\"value\": \"private-reference\", \"display_value\": \"Assigned Agent\"}}]}" },
    "GET /api/now/table/problem": { body: "{\"result\": [{\"sys_id\": {\"value\": \"00000000000000000000000000000004\", \"display_value\": \"00000000000000000000000000000004\"}, \"number\": \"PRB0001\", \"name\": \"PRB0001\", \"description\": \"Description prose\", \"text\": \"<p>Knowledge prose</p>\", \"assigned_to\": {\"value\": \"private-reference\", \"display_value\": \"Assigned Agent\"}}]}" },
    "GET /api/now/table/sc_cat_item": { body: "{\"result\": [{\"sys_id\": {\"value\": \"00000000000000000000000000000005\", \"display_value\": \"00000000000000000000000000000005\"}, \"number\": \"Catalog\", \"name\": \"Catalog\", \"description\": \"Description prose\", \"text\": \"<p>Knowledge prose</p>\", \"assigned_to\": {\"value\": \"private-reference\", \"display_value\": \"Assigned Agent\"}}]}" }
  };
}
export const SERVICENOW_FIXTURE: ExperimentalFixture = {
  ...{
    origin: "https://moat8-fixture.service-now.com",
    config: {},
    tokenFields: {},
    unauthorized: {
      status: 401,
      body: "{\"error\":\"invalid_token\"}"
    },
    account: {
      account: "https://moat8-fixture.service-now.com",
      credentialOwner: null,
      accountName: "moat8-fixture.service-now.com"
    },
    files: [
      {
        path: "servicenow/ServiceNow 1__https___moat8-fixture.service-now.com/incident/INC0001__00000000000000000000000000000001.md",
        body: "Description prose"
      },
      {
        path: "servicenow/ServiceNow 1__https___moat8-fixture.service-now.com/knowledgearticle/KB0001__00000000000000000000000000000002.md",
        body: "Knowledge prose"
      },
      {
        path: "servicenow/ServiceNow 1__https___moat8-fixture.service-now.com/changerequest/CHG0001__00000000000000000000000000000003.md",
        body: "Description prose"
      },
      {
        path: "servicenow/ServiceNow 1__https___moat8-fixture.service-now.com/problem/PRB0001__00000000000000000000000000000004.md",
        body: "Description prose"
      },
      {
        path: "servicenow/ServiceNow 1__https___moat8-fixture.service-now.com/catalogitem/Catalog__00000000000000000000000000000005.md",
        body: "Description prose"
      }
    ],
    empty: {
      routes: {
        "GET /api/now/table/incident": { body: "{\"result\":[]}" },
        "GET /api/now/table/kb_knowledge": { body: "{\"result\":[]}" },
        "GET /api/now/table/change_request": { body: "{\"result\":[]}" },
        "GET /api/now/table/problem": { body: "{\"result\":[]}" },
        "GET /api/now/table/sc_cat_item": { body: "{\"result\":[]}" }
      },
      fileCount: 0
    }
  },
  routes: over(true),
  oneRemoved: {
    routes: {
      "GET /api/now/table/incident": { body: "{\"result\":[]}" },
      "GET /api/now/table/kb_knowledge": { body: "{\"result\": [{\"sys_id\": {\"value\": \"00000000000000000000000000000002\", \"display_value\": \"00000000000000000000000000000002\"}, \"number\": \"KB0001\", \"name\": \"KB0001\", \"description\": \"Description prose\", \"text\": \"<p>Knowledge prose</p>\", \"assigned_to\": {\"value\": \"private-reference\", \"display_value\": \"Assigned Agent\"}}]}" },
      "GET /api/now/table/change_request": { body: "{\"result\": [{\"sys_id\": {\"value\": \"00000000000000000000000000000003\", \"display_value\": \"00000000000000000000000000000003\"}, \"number\": \"CHG0001\", \"name\": \"CHG0001\", \"description\": \"Description prose\", \"text\": \"<p>Knowledge prose</p>\", \"assigned_to\": {\"value\": \"private-reference\", \"display_value\": \"Assigned Agent\"}}]}" },
      "GET /api/now/table/problem": { body: "{\"result\": [{\"sys_id\": {\"value\": \"00000000000000000000000000000004\", \"display_value\": \"00000000000000000000000000000004\"}, \"number\": \"PRB0001\", \"name\": \"PRB0001\", \"description\": \"Description prose\", \"text\": \"<p>Knowledge prose</p>\", \"assigned_to\": {\"value\": \"private-reference\", \"display_value\": \"Assigned Agent\"}}]}" },
      "GET /api/now/table/sc_cat_item": { body: "{\"result\": [{\"sys_id\": {\"value\": \"00000000000000000000000000000005\", \"display_value\": \"00000000000000000000000000000005\"}, \"number\": \"Catalog\", \"name\": \"Catalog\", \"description\": \"Description prose\", \"text\": \"<p>Knowledge prose</p>\", \"assigned_to\": {\"value\": \"private-reference\", \"display_value\": \"Assigned Agent\"}}]}" }
    },
    path: "servicenow/ServiceNow 1__https___moat8-fixture.service-now.com/incident/INC0001__00000000000000000000000000000001.md"
  },
  binding: captureOAuthBinding(SERVICENOW.authKind as Extract<typeof SERVICENOW.authKind, {
    kind: "oauth2-refresh";
  }>, {
    origin: ORIGIN,
    config: {}
  })
};
