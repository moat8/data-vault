import { describe, expect, it } from "vitest";
import { defineExperimentalSource } from "../src/modules/ingestion/vendored/experimental-source.js";
import { TODOIST } from "../src/modules/ingestion/sources/todoist/todoist.js";
import { BudgetedHttpTransport } from "../src/modules/ingestion/budgeted-transport.js";
import { budgetKeyOf } from "../src/modules/ingestion/request-budget.js";
import { toHttpResponse } from "../src/modules/ingestion/transport.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";

const fork = { backendDir: "/unused" };
const budget = { $connection: { quota: "freshdesk", capacity: 3, refillPerMinute: 30, costPerCall: 3, maxInFlight: 1 } };

describe("experimental row budgets", () => {
  it("registers a finite-region OAuth row with one sealed-origin budget", () => {
    const plugin = defineExperimentalSource({ ...TODOIST, authKind: {
      kind: "oauth2-refresh", apiHosts: [], oauthClient: { from: "connection" }, scopes: ["read"],
      authorizationEndpoint: "https://accounts.zoho.com/oauth/v2/auth", tokenEndpoint: "https://accounts.zoho.eu/oauth/v2/token",
      regionOrigins: { eu: { authorizationEndpoint: "https://accounts.zoho.com/oauth/v2/auth", tokenEndpoint: "https://accounts.zoho.eu/oauth/v2/token", apiOrigins: { production: "https://www.zohoapis.eu" }, callbackLocation: "eu", accountsServer: "https://accounts.zoho.eu" } },
    }, budget: { $connection: { quota: "zoho", capacity: 2, refillPerMinute: 10, costPerCall: 1, maxInFlight: 1 } } }, fork);
    expect(() => new SourceRegistry().register(plugin)).not.toThrow();
  });
  it("debits every tenant request at the declared three-credit Freshdesk price", async () => {
    const spent: { key: string; cost: number }[] = [];
    for (const connection of ["one", "two"]) {
      const transport = new BudgetedHttpTransport({
        inner: { send: async () => toHttpResponse(200, {}, new Uint8Array()) },
        budget: { spend: async (key, declaration) => { spent.push({ key: budgetKeyOf(key), cost: declaration.costPerCall }); }, pause: () => undefined },
        budgetIdentity: { kind: "identified", providerAccount: "https://acme.freshdesk.com", credentialOwner: connection },
        declarations: { "acme.freshdesk.com": budget.$connection },
        signal: new AbortController().signal,
      });
      for (const path of ["/api/v2/agents/me", "/api/v2/tickets?include=description"]) await transport.send({ method: "GET", url: `https://acme.freshdesk.com${path}` });
    }
    expect(spent).toEqual(Array(4).fill({ key: "freshdesk:https://acme.freshdesk.com", cost: 3 }));
  });

  it("uses one graph-files bucket for the same Graph account across Source keys", async () => {
    const spent: string[] = [];
    if (TODOIST.authKind.kind === "directConn" || TODOIST.authKind.kind === "telegramPairing") throw new Error("the fixture must use HTTP OAuth");
    for (const sourceType of ["onedrive", "word", "powerpoint", "sharepoint"]) {
      const plugin = defineExperimentalSource({ ...TODOIST, sourceType, authKind: { ...TODOIST.authKind, apiHosts: ["graph.microsoft.com"] }, budget: {
        "graph.microsoft.com": { quota: "graph-files", capacity: 5, refillPerMinute: 60, costPerCall: 1, maxInFlight: 1 },
      } }, fork);
      const transport = new BudgetedHttpTransport({
        inner: { send: async () => toHttpResponse(200, {}, new Uint8Array()) },
        budget: { spend: async (key) => { spent.push(budgetKeyOf(key)); }, pause: () => undefined },
        budgetIdentity: { kind: "identified", providerAccount: "graph-account-id", credentialOwner: null },
        declarations: plugin.budget,
        signal: new AbortController().signal,
      });
      await transport.send({ method: "GET", url: "https://graph.microsoft.com/v1.0/me/drive/root/children" });
    }
    expect(spent).toEqual(["graph-files:graph-account-id", "graph-files:graph-account-id", "graph-files:graph-account-id", "graph-files:graph-account-id"]);
  });
  it("refuses both budget spellings rather than silently overriding either", () => {
    expect(() => defineExperimentalSource({ ...TODOIST, budget, lane: { capacity: 5, refillPerMinute: 60 } }, fork)).toThrow(/budget.*lane/);
  });
  it("preserves an explicit tenant budget, including quota, cost and concurrency", () => {
    const plugin = defineExperimentalSource({ ...TODOIST, authKind: { kind: "apiKey", header: "authorization", apiHosts: [], personSuppliedOrigin: true }, budget }, fork);
    expect(plugin.budget).toEqual(budget);
    expect(() => new SourceRegistry().register(plugin)).not.toThrow();
  });
});
