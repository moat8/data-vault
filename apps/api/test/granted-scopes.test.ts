import { describe, expect, it } from "vitest";
import { type AuthKind, missingGrantedScopes } from "../src/modules/ingestion/auth-kind.js";

/** The callback's granular-consent check, as each provider states what its token response carries. */

const PLAIN: AuthKind = {
  kind: "oauth2-refresh",
  authorizationEndpoint: "https://login.test/authorize",
  tokenEndpoint: "https://login.test/token",
  scopes: ["offline_access", "User.Read", "Mail.Read"],
  oauthClient: { from: "config", key: "microsoft" },
  apiHosts: ["graph.microsoft.com"],
};
const GRAPH: AuthKind = { ...PLAIN, scopeResource: "https://graph.microsoft.com/" };

const REQUESTED = ["offline_access", "User.Read", "Mail.Read"];
const split = (scopes: string): string[] => scopes.split(" ");

describe("missingGrantedScopes", () => {
  it("a Microsoft grant that names its scopes as Graph URLs and leaves out offline_access covers the request", () => {
    const granted = split("https://graph.microsoft.com/User.Read https://graph.microsoft.com/Mail.Read");
    expect(missingGrantedScopes(GRAPH, REQUESTED, granted)).toEqual([]);
  });

  it("a Microsoft grant in short names with the OIDC scopes covers the request", () => {
    expect(missingGrantedScopes(GRAPH, REQUESTED, split("Mail.Read User.Read profile openid email"))).toEqual([]);
  });

  it("a Microsoft grant matches scopes in any letter case", () => {
    const granted = split("https://graph.microsoft.com/mail.read https://GRAPH.microsoft.com/user.read");
    expect(missingGrantedScopes(GRAPH, REQUESTED, granted)).toEqual([]);
  });

  it("⚠ a Microsoft grant without Mail.Read is insufficient", () => {
    expect(missingGrantedScopes(GRAPH, REQUESTED, split("https://graph.microsoft.com/User.Read"))).toEqual(["Mail.Read"]);
  });

  it("⚠ another resource's Mail.Read does not cover Graph's", () => {
    expect(missingGrantedScopes(GRAPH, REQUESTED, split("https://outlook.office.com/Mail.Read User.Read"))).toEqual(["Mail.Read"]);
  });

  it("⚠ a provider that declares no scopeResource keeps the exact check", () => {
    const requested = ["offline_access", "read:jira-work"];
    expect(missingGrantedScopes(PLAIN, requested, ["read:jira-work"])).toEqual(["offline_access"]);
    expect(missingGrantedScopes(PLAIN, ["read:jira-work"], ["READ:JIRA-WORK"])).toEqual(["read:jira-work"]);
  });

  it.each([
    "https://graph.microsoft.com/https://graph.microsoft.com/Mail.Read User.Read",
    "xhttps://graph.microsoft.com/Mail.Read User.Read",
    "https://graph.microsoft.com/Mail.Read.Shared User.Read",
  ])("⚠ only the declared prefix, once, at the start, is stripped: %s", (granted) => {
    expect(missingGrantedScopes(GRAPH, REQUESTED, split(granted))).toEqual(["Mail.Read"]);
  });

  it("a request written in URL form is covered by the short names", () => {
    const requested = ["offline_access", "https://graph.microsoft.com/User.Read", "https://graph.microsoft.com/Mail.Read"];
    expect(missingGrantedScopes(GRAPH, requested, split("User.Read Mail.Read"))).toEqual([]);
  });
});
