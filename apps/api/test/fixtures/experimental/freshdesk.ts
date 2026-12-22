/** Invented provider corpus; no live-account claim. */
import type { ExperimentalFixture } from "./index.js";
import type { RouteMap } from "../../support/fake-vendored-provider.js";
import { captureOAuthBinding } from "../../../src/modules/ingestion/oauth-binding.js";
import { FRESHDESK } from "../../../src/modules/ingestion/sources/freshdesk/freshdesk.js";
export const ORIGIN = "https://moat8-fixture.freshdesk.com";
function over(include: boolean): RouteMap {
  return {
    "GET /api/v2/agents/me": { body: "{\"id\": 17}" },
    "GET /api/v2/companies": { body: "[{\"id\": 1, \"name\": \"Company\", \"description\": \"Company prose\"}]" },
    "GET /api/v2/contacts": { body: "[{\"id\": 2, \"name\": \"Contact\", \"description\": \"Contact prose\"}]" },
    "GET /api/v2/tickets": { body: "[{\"id\": 3, \"subject\": \"Historical ticket\", \"description\": \"<p>Historical prose</p>\", \"description_text\": \"Historical prose\", \"created_at\": \"1970-01-02T00:00:00Z\"}]" },
    "GET /api/v2/tickets/3/conversations": { body: "[{\"id\": 4, \"body_text\": \"Conversation prose\", \"body\": \"<p>Conversation prose</p>\"}]" },
    "GET /api/v2/solutions/categories": { body: "[{\"id\": 5, \"name\": \"Category\"}]" },
    "GET /api/v2/solutions/categories/5/folders": { body: "[{\"id\": 6, \"name\": \"Folder\"}]" },
    "GET /api/v2/solutions/folders/6/subfolders": { body: "[]" },
    "GET /api/v2/solutions/folders/6/articles": { body: "[{\"id\": 7, \"title\": \"Solution\", \"description_text\": \"Solution prose\"}]" }
  };
}
export const FRESHDESK_FIXTURE: ExperimentalFixture = {
  ...{
    origin: "https://moat8-fixture.freshdesk.com",
    config: {},
    tokenFields: {},
    unauthorized: {
      status: 401,
      body: "{\"error\":\"invalid_token\"}"
    },
    account: {
      account: "https://moat8-fixture.freshdesk.com",
      credentialOwner: "17",
      accountName: "moat8-fixture.freshdesk.com"
    },
    files: [
      {
        path: "freshdesk/Freshdesk 1__https___moat8-fixture.freshdesk.com/company/Company__1.md",
        body: "Company prose"
      },
      {
        path: "freshdesk/Freshdesk 1__https___moat8-fixture.freshdesk.com/contact/Contact__2.md",
        body: "Contact prose"
      },
      {
        path: "freshdesk/Freshdesk 1__https___moat8-fixture.freshdesk.com/ticket/Historical ticket__3.md",
        body: "Historical prose"
      },
      {
        path: "freshdesk/Freshdesk 1__https___moat8-fixture.freshdesk.com/conversation/Conversation prose__3_4.md",
        body: "Conversation prose"
      },
      {
        path: "freshdesk/Freshdesk 1__https___moat8-fixture.freshdesk.com/solutionarticle/Solution__7.md",
        body: "Solution prose"
      }
    ],
    empty: {
      routes: {
        "GET /api/v2/agents/me": { body: "{\"id\": 17}" },
        "GET /api/v2/companies": { body: "[]" },
        "GET /api/v2/contacts": { body: "[]" },
        "GET /api/v2/tickets": { body: "[]" },
        "GET /api/v2/tickets/3/conversations": { body: "[]" },
        "GET /api/v2/solutions/categories": { body: "[]" },
        "GET /api/v2/solutions/categories/5/folders": { body: "[]" },
        "GET /api/v2/solutions/folders/6/subfolders": { body: "[]" },
        "GET /api/v2/solutions/folders/6/articles": { body: "[]" }
      },
      fileCount: 0
    }
  },
  routes: over(true),
  oneRemoved: {
    routes: {
      "GET /api/v2/agents/me": { body: "{\"id\": 17}" },
      "GET /api/v2/companies": { body: "[]" },
      "GET /api/v2/contacts": { body: "[{\"id\": 2, \"name\": \"Contact\", \"description\": \"Contact prose\"}]" },
      "GET /api/v2/tickets": { body: "[{\"id\": 3, \"subject\": \"Historical ticket\", \"description\": \"<p>Historical prose</p>\", \"description_text\": \"Historical prose\", \"created_at\": \"1970-01-02T00:00:00Z\"}]" },
      "GET /api/v2/tickets/3/conversations": { body: "[{\"id\": 4, \"body_text\": \"Conversation prose\", \"body\": \"<p>Conversation prose</p>\"}]" },
      "GET /api/v2/solutions/categories": { body: "[{\"id\": 5, \"name\": \"Category\"}]" },
      "GET /api/v2/solutions/categories/5/folders": { body: "[{\"id\": 6, \"name\": \"Folder\"}]" },
      "GET /api/v2/solutions/folders/6/subfolders": { body: "[]" },
      "GET /api/v2/solutions/folders/6/articles": { body: "[{\"id\": 7, \"title\": \"Solution\", \"description_text\": \"Solution prose\"}]" }
    },
    path: "freshdesk/Freshdesk 1__https___moat8-fixture.freshdesk.com/company/Company__1.md"
  }
};
