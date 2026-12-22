/** Invented provider corpus; no live-account claim. */
import type { ExperimentalFixture } from "./index.js";
import type { RouteMap } from "../../support/fake-vendored-provider.js";
import { captureOAuthBinding } from "../../../src/modules/ingestion/oauth-binding.js";
import { ZOHO_CRM } from "../../../src/modules/ingestion/sources/zoho-crm/zoho-crm.js";
export const ORIGIN = "https://www.zohoapis.eu";
function over(include: boolean): RouteMap {
  return {
    "GET /crm/v8/org": { body: "{\"org\": [{\"id\": \"123456789012345678\", \"type\": \"production\", \"company_name\": \"Fixture CRM\"}]}" },
    "GET /crm/v8/users": { body: "{\"users\": [{\"id\": \"234567890123456789\"}]}" },
    "GET /crm/v8/Accounts": { body: "{\"data\": [{\"id\": \"1\", \"Account_Name\": \"Account\", \"Last_Name\": \"Account\", \"Description\": \"Account prose\"}], \"info\": {\"more_records\": false}}" },
    "GET /crm/v8/Contacts": { body: "{\"data\": [{\"id\": \"2\", \"Full_Name\": \"Contact\", \"Last_Name\": \"Contact\", \"Description\": \"Contact prose\"}], \"info\": {\"more_records\": false}}" },
    "GET /crm/v8/Deals": { body: "{\"data\": [{\"id\": \"3\", \"Deal_Name\": \"Deal\", \"Last_Name\": \"Deal\", \"Description\": \"Deal prose\"}], \"info\": {\"more_records\": false}}" },
    "GET /crm/v8/Leads": { body: "{\"data\": [{\"id\": \"4\", \"Full_Name\": \"Lead\", \"Last_Name\": \"Lead\", \"Description\": \"Lead prose\"}], \"info\": {\"more_records\": false}}" },
    "GET /crm/v8/Products": { body: "{\"data\": [{\"id\": \"5\", \"Product_Name\": \"Product\", \"Last_Name\": \"Product\", \"Description\": \"Product prose\"}], \"info\": {\"more_records\": false}}" },
    "GET /crm/v8/Quotes": { body: "{\"data\": [{\"id\": \"6\", \"Subject\": \"Quote\", \"Last_Name\": \"Quote\", \"Description\": \"Quote prose\"}], \"info\": {\"more_records\": false}}" },
    "GET /crm/v8/Sales_Orders": { body: "{\"data\": [{\"id\": \"7\", \"Subject\": \"Salesorder\", \"Last_Name\": \"Salesorder\", \"Description\": \"Salesorder prose\"}], \"info\": {\"more_records\": false}}" },
    "GET /crm/v8/Invoices": { body: "{\"data\": [{\"id\": \"8\", \"Subject\": \"Invoice\", \"Last_Name\": \"Invoice\", \"Description\": \"Invoice prose\"}], \"info\": {\"more_records\": false}}" }
  };
}
export const ZOHO_CRM_FIXTURE: ExperimentalFixture = {
  ...{
    origin: "https://www.zohoapis.eu",
    config: {
      region: "eu",
      environment: "production"
    },
    tokenFields: { api_domain: "https://www.zohoapis.eu" },
    unauthorized: {
      status: 401,
      body: "{\"error\":\"invalid_token\"}"
    },
    account: {
      account: "eu:production:123456789012345678",
      credentialOwner: "234567890123456789",
      accountName: "Fixture CRM"
    },
    files: [
      {
        path: "zoho_crm/Zoho CRM 1__eu_production_123456789012345678/account/Account__1.md",
        body: "Account prose"
      },
      {
        path: "zoho_crm/Zoho CRM 1__eu_production_123456789012345678/contact/Contact__2.md",
        body: "Contact prose"
      },
      {
        path: "zoho_crm/Zoho CRM 1__eu_production_123456789012345678/deal/Deal__3.md",
        body: "Deal prose"
      },
      {
        path: "zoho_crm/Zoho CRM 1__eu_production_123456789012345678/lead/Lead__4.md",
        body: "Lead prose"
      },
      {
        path: "zoho_crm/Zoho CRM 1__eu_production_123456789012345678/product/Product__5.md",
        body: "Product prose"
      },
      {
        path: "zoho_crm/Zoho CRM 1__eu_production_123456789012345678/quote/Quote__6.md",
        body: "Quote prose"
      },
      {
        path: "zoho_crm/Zoho CRM 1__eu_production_123456789012345678/salesorder/Salesorder__7.md",
        body: "Salesorder prose"
      },
      {
        path: "zoho_crm/Zoho CRM 1__eu_production_123456789012345678/invoice/Invoice__8.md",
        body: "Invoice prose"
      }
    ],
    empty: {
      routes: {
        "GET /crm/v8/Accounts": { status: 204 },
        "GET /crm/v8/Contacts": { status: 204 },
        "GET /crm/v8/Deals": { status: 204 },
        "GET /crm/v8/Leads": { status: 204 },
        "GET /crm/v8/Products": { status: 204 },
        "GET /crm/v8/Quotes": { status: 204 },
        "GET /crm/v8/Sales_Orders": { status: 204 },
        "GET /crm/v8/Invoices": { status: 204 },
        "GET /crm/v8/org": { body: "{\"org\": [{\"id\": \"123456789012345678\", \"type\": \"production\", \"company_name\": \"Fixture CRM\"}]}" },
        "GET /crm/v8/users": { body: "{\"users\": [{\"id\": \"234567890123456789\"}]}" }
      },
      fileCount: 0
    }
  },
  routes: over(true),
  oneRemoved: {
    routes: {
      "GET /crm/v8/org": { body: "{\"org\": [{\"id\": \"123456789012345678\", \"type\": \"production\", \"company_name\": \"Fixture CRM\"}]}" },
      "GET /crm/v8/users": { body: "{\"users\": [{\"id\": \"234567890123456789\"}]}" },
      "GET /crm/v8/Accounts": { status: 204 },
      "GET /crm/v8/Contacts": { body: "{\"data\": [{\"id\": \"2\", \"Full_Name\": \"Contact\", \"Last_Name\": \"Contact\", \"Description\": \"Contact prose\"}], \"info\": {\"more_records\": false}}" },
      "GET /crm/v8/Deals": { body: "{\"data\": [{\"id\": \"3\", \"Deal_Name\": \"Deal\", \"Last_Name\": \"Deal\", \"Description\": \"Deal prose\"}], \"info\": {\"more_records\": false}}" },
      "GET /crm/v8/Leads": { body: "{\"data\": [{\"id\": \"4\", \"Full_Name\": \"Lead\", \"Last_Name\": \"Lead\", \"Description\": \"Lead prose\"}], \"info\": {\"more_records\": false}}" },
      "GET /crm/v8/Products": { body: "{\"data\": [{\"id\": \"5\", \"Product_Name\": \"Product\", \"Last_Name\": \"Product\", \"Description\": \"Product prose\"}], \"info\": {\"more_records\": false}}" },
      "GET /crm/v8/Quotes": { body: "{\"data\": [{\"id\": \"6\", \"Subject\": \"Quote\", \"Last_Name\": \"Quote\", \"Description\": \"Quote prose\"}], \"info\": {\"more_records\": false}}" },
      "GET /crm/v8/Sales_Orders": { body: "{\"data\": [{\"id\": \"7\", \"Subject\": \"Salesorder\", \"Last_Name\": \"Salesorder\", \"Description\": \"Salesorder prose\"}], \"info\": {\"more_records\": false}}" },
      "GET /crm/v8/Invoices": { body: "{\"data\": [{\"id\": \"8\", \"Subject\": \"Invoice\", \"Last_Name\": \"Invoice\", \"Description\": \"Invoice prose\"}], \"info\": {\"more_records\": false}}" }
    },
    path: "zoho_crm/Zoho CRM 1__eu_production_123456789012345678/account/Account__1.md"
  },
  binding: captureOAuthBinding(ZOHO_CRM.authKind as Extract<typeof ZOHO_CRM.authKind, {
    kind: "oauth2-refresh";
  }>, {
    config: {
      region: "eu",
      environment: "production"
    }
  })
};
