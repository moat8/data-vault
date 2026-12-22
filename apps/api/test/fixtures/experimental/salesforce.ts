/** Invented provider corpus; no live-account claim. */
import type { ExperimentalFixture } from "./index.js";
import type { RouteMap } from "../../support/fake-vendored-provider.js";
import { captureOAuthBinding } from "../../../src/modules/ingestion/oauth-binding.js";
import { SALESFORCE } from "../../../src/modules/ingestion/sources/salesforce/salesforce.js";
export const ORIGIN = "https://moat8-fixture.my.salesforce.com";
const RECORDS: Record<string, unknown> = {
  Account: {
    Id: "001000000000001",
    Name: "Account",
    Description: "Account prose"
  },
  Contact: {
    Id: "003000000000001",
    Name: "Contact",
    Description: "Contact prose"
  },
  Opportunity: {
    Id: "006000000000001",
    Name: "Opportunity",
    Description: "Opportunity prose"
  }
};
function over(include: boolean): RouteMap {
  return {
    "GET /services/oauth2/userinfo": { body: "{\"organization_id\": \"00D000000000001\", \"user_id\": \"005000000000001\"}" },
    "GET /services/data/v58.0/sobjects/Account/describe": { body: "{\"fields\": [{\"name\": \"Id\", \"queryable\": true}, {\"name\": \"Name\", \"queryable\": true}, {\"name\": \"Description\", \"queryable\": true}, {\"name\": \"CreatedDate\", \"queryable\": true}, {\"name\": \"LastModifiedDate\", \"queryable\": true}]}" },
    "GET /services/data/v58.0/sobjects/Contact/describe": { body: "{\"fields\": [{\"name\": \"Id\", \"queryable\": true}, {\"name\": \"Name\", \"queryable\": true}, {\"name\": \"Description\", \"queryable\": true}, {\"name\": \"CreatedDate\", \"queryable\": true}, {\"name\": \"LastModifiedDate\", \"queryable\": true}]}" },
    "GET /services/data/v58.0/sobjects/Opportunity/describe": { body: "{\"fields\": [{\"name\": \"Id\", \"queryable\": true}, {\"name\": \"Name\", \"queryable\": true}, {\"name\": \"Description\", \"queryable\": true}, {\"name\": \"CreatedDate\", \"queryable\": true}, {\"name\": \"LastModifiedDate\", \"queryable\": true}]}" },
    "GET /services/data/v58.0/query": request => {
      const q = new URL(request.path, ORIGIN).searchParams.get("q") ?? "";
      const object = q.split(" FROM ")[1];
      return { body: JSON.stringify({
          records: include && object && RECORDS[object] ? [RECORDS[object]] : [],
          done: true
        }) };
    }
  };
}
export const SALESFORCE_FIXTURE: ExperimentalFixture = {
  ...{
    origin: "https://moat8-fixture.my.salesforce.com",
    config: {},
    tokenFields: {
      id: "https://login.salesforce.com/id/00D000000000001/005000000000001",
      instance_url: "https://moat8-fixture.my.salesforce.com"
    },
    unauthorized: {
      status: 401,
      body: "{\"error\":\"invalid_token\"}"
    },
    account: {
      account: "00D000000000001",
      credentialOwner: "005000000000001",
      accountName: "moat8-fixture.my.salesforce.com"
    },
    files: [
      {
        path: "salesforce/Salesforce 1__00D000000000001/account/Account__001000000000001.md",
        body: "Account prose"
      },
      {
        path: "salesforce/Salesforce 1__00D000000000001/contact/Contact__003000000000001.md",
        body: "Contact prose"
      },
      {
        path: "salesforce/Salesforce 1__00D000000000001/opportunity/Opportunity__006000000000001.md",
        body: "Opportunity prose"
      }
    ],
    empty: {
      routes: over(false),
      fileCount: 0
    }
  },
  routes: over(true),
  oneRemoved: {
    routes: over(false),
    path: "salesforce/Salesforce 1__00D000000000001/account/Account__001000000000001.md"
  },
  binding: captureOAuthBinding(SALESFORCE.authKind as Extract<typeof SALESFORCE.authKind, {
    kind: "oauth2-refresh";
  }>, {
    origin: ORIGIN,
    config: {}
  })
};
