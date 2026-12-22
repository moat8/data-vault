import { describe, expect, it } from "vitest";
import { FRESHDESK } from "../src/modules/ingestion/sources/freshdesk/freshdesk.js";
import { ZENDESK } from "../src/modules/ingestion/sources/zendesk/zendesk.js";
import { SALESFORCE } from "../src/modules/ingestion/sources/salesforce/salesforce.js";
import { ZOHO_CRM } from "../src/modules/ingestion/sources/zoho-crm/zoho-crm.js";
import { SERVICENOW } from "../src/modules/ingestion/sources/servicenow/servicenow.js";
import { toHttpResponse } from "../src/modules/ingestion/transport.js";
import { captureOAuthBinding, validateOAuthTokenOrigins } from "../src/modules/ingestion/oauth-binding.js";
function session(origin: string, answers: unknown[]) {
  const calls: string[] = [];
  return {
    calls,
    session: {
      origin,
      http: () => ({ send: async (request: {
          url: string;
        }) => {
          calls.push(request.url);
          return toHttpResponse(200, {}, Buffer.from(JSON.stringify(answers.shift())));
        } })
    } as never
  };
}
describe("sealed tenant identity", () => {
  it("Freshdesk identifies tenant and exact agent", async () => {
    const s = session("https://acme.freshdesk.com", [
      { id: 17 }
    ]);
    expect(await FRESHDESK.providerAccount(s.session)).toMatchObject({
      account: "https://acme.freshdesk.com",
      credentialOwner: "17"
    });
  });
  it.each([
    null,
    0,
    "",
    {},
    -1
  ])("Freshdesk refuses missing/bad agent %s", async (id) => {
    const s = session("https://acme.freshdesk.com", [
      { id }
    ]);
    await expect(FRESHDESK.providerAccount(s.session)).rejects.toThrow();
  });
  it.each(["end-user", null])("Zendesk refuses anonymous/nonagent200 %s", async (role) => {
    const s = session("https://acme.zendesk.com", [
      {
        user: {
          id: 17,
          role
        }
      }
    ]);
    await expect(ZENDESK.providerAccount(s.session)).rejects.toThrow();
  });
  it("Salesforce refresh omitted id still authenticates org and principal", async () => {
    const s = session("https://acme.my.salesforce.com", [
      {
        organization_id: "00D000000000001",
        user_id: "005000000000001"
      }
    ]);
    expect(await SALESFORCE.providerAccount(s.session, {})).toMatchObject({
      account: "00D000000000001",
      credentialOwner: "005000000000001"
    });
    expect(s.calls).toEqual(["https://acme.my.salesforce.com/services/oauth2/userinfo"]);
  });
  it("Salesforce refuses foreign token identity without fetching it", async () => {
    const s = session("https://acme.my.salesforce.com", [
      {}
    ]);
    await expect(SALESFORCE.providerAccount(s.session, { id: "https://attacker.test/id/00D000000000001/005000000000001" })).rejects.toThrow();
    expect(s.calls).toEqual([]);
  });
  it("Salesforce initial token needs id while renewal may omit it", () => {
    const auth = SALESFORCE.authKind;
    if (auth.kind !== "oauth2-refresh") {
      throw Error();
    }
    const binding = captureOAuthBinding(auth, {
      origin: "https://acme.my.salesforce.com",
      config: {}
    });
    expect(() => validateOAuthTokenOrigins(auth, binding, { instance_url: binding!.apiOrigin }, true)).toThrow();
    expect(() => validateOAuthTokenOrigins(auth, binding, {}, false)).not.toThrow();
  });
  it("Zoho validates environment and namespaces organization", async () => {
    const s = session("https://sandbox.zohoapis.eu", [
      { org: [
          {
            id: "123456789012345678",
            type: "sandbox"
          }
        ] },
      { users: [
          { id: "234567890123456789" }
        ] }
    ]);
    expect(await ZOHO_CRM.providerAccount(s.session, {}, {
      region: "eu",
      environment: "sandbox"
    })).toMatchObject({
      account: "eu:sandbox:123456789012345678",
      credentialOwner: "234567890123456789"
    });
  });
  it("Zoho refuses wrong environment", async () => {
    const s = session("https://sandbox.zohoapis.eu", [
      { org: [
          {
            id: "1",
            type: "production"
          }
        ] }
    ]);
    await expect(ZOHO_CRM.providerAccount(s.session, {}, {
      region: "eu",
      environment: "sandbox"
    })).rejects.toThrow();
  });
  it("ServiceNow proves table access and disallows repair", async () => {
    const s = session("https://acme.service-now.com", [
      { result: [] }
    ]);
    expect(await SERVICENOW.providerAccount(s.session)).toMatchObject({
      account: "https://acme.service-now.com",
      credentialOwner: null
    });
    expect(SERVICENOW.display.repairable).toBe(false);
  });
});
it("Freshdesk actual lane prices both Connections on one tenant at three credits and waits", async () => {
  const { BudgetedHttpTransport } = await import("../src/modules/ingestion/budgeted-transport.js");
  const { InMemoryRequestBudget } = await import("../src/modules/ingestion/request-budget.js");
  const declaration = FRESHDESK.budget!.$connection!;
  let now = 0;
  const sleeps: number[] = [];
  const budget = new InMemoryRequestBudget({
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    }
  });
  for (const owner of ["17", "18"]) {
    const transport = new BudgetedHttpTransport({
      inner: { send: async () => toHttpResponse(200, {}, new Uint8Array()) },
      budget,
      budgetIdentity: {
        kind: "identified",
        providerAccount: "https://acme.freshdesk.com",
        credentialOwner: owner
      },
      declarations: { "acme.freshdesk.com": declaration },
      signal: new AbortController().signal
    });
    await transport.send({
      method: "GET",
      url: "https://acme.freshdesk.com/api/v2/tickets?include=description"
    });
  }
  expect(declaration).toMatchObject({
    capacity: 3,
    refillPerMinute: 30,
    costPerCall: 3,
    maxInFlight: 1
  });
  expect(sleeps).toEqual([6000]);
});
it("every retained Zoho region/environment binds and probes its exact namespace", async () => {
  const { ZOHO_OAUTH_REGIONS } = await import("../src/modules/ingestion/sources/zoho-crm/oauth-regions.js");
  for (const [region, declaration] of Object.entries(ZOHO_OAUTH_REGIONS))
    for (const [environment, origin] of Object.entries(declaration.apiOrigins)) {
      const auth = ZOHO_CRM.authKind;
      if (auth.kind !== "oauth2-refresh") {
        throw Error();
      }
      const binding = captureOAuthBinding(auth, {
        config: {
          region,
          environment
        }
      });
      expect(binding?.apiOrigin).toBe(origin);
      const s = session(origin, [
        { org: [
            {
              id: "123456789012345678",
              type: environment
            }
          ] },
        { users: [
            { id: "234567890123456789" }
          ] }
      ]);
      expect(await ZOHO_CRM.providerAccount(s.session, {}, {
        region,
        environment
      })).toMatchObject({
        account: `${region}:${environment}:123456789012345678`,
        credentialOwner: "234567890123456789"
      });
    }
});
it("Salesforce token identity cannot impersonate a different observed principal", async () => {
  const s = session("https://acme.my.salesforce.com", [
    {
      organization_id: "00D000000000001",
      user_id: "005000000000002"
    }
  ]);
  await expect(SALESFORCE.providerAccount(s.session, { id: "https://login.salesforce.com/id/00D000000000001/005000000000001" })).rejects.toThrow("does not match");
});
