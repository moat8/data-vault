import type { AuthKind } from "../auth-kind.js";
import type { DisplayDeclaration, ProviderAccount } from "../source-plugin.js";
import type { SourceSession } from "../source-session.js";
import { requireProviderObjectId } from "../provider-object-id.js";

type Permission = "Files.Read" | "Notes.Read" | "Mail.Read" | "Sites.Read.All";

/** The six new Graph rows use the same confidential BYOC flow and current-user identity. */
export function graphReadOnlyAuth(permission: Permission, authority: "common" | "organizations" = "common"): AuthKind {
  return {
    kind: "oauth2-refresh", oauthClient: { from: "connection" },
    authorizationEndpoint: `https://login.microsoftonline.com/${authority}/oauth2/v2.0/authorize`,
    tokenEndpoint: `https://login.microsoftonline.com/${authority}/oauth2/v2.0/token`,
    scopes: ["User.Read", permission, "offline_access"],
    permissionsUrl: "https://entra.microsoft.com/", apiHosts: ["graph.microsoft.com"],
  };
}

export const GRAPH_FILES_BUDGET = {
  "graph.microsoft.com": { quota: "graph-files", capacity: 5, refillPerMinute: 60, costPerCall: 1, maxInFlight: 1 },
} as const;

export async function graphReadOnlyAccount(session: SourceSession): Promise<ProviderAccount> {
  const response = await session.http().send({ method: "GET", url: "https://graph.microsoft.com/v1.0/me", headers: { Accept: "application/json" } });
  const me = response.json<{ id?: unknown; displayName?: unknown; userPrincipalName?: unknown; mail?: unknown }>();
  const account = requireProviderObjectId(me.id);
  const name = [me.displayName, me.userPrincipalName, me.mail].find((value): value is string => typeof value === "string" && value.trim() !== "" && value.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(value));
  return { account, credentialOwner: null, accountName: name?.trim() ?? null };
}

export function graphReadOnlyInstall(name: string, permission: Permission, corpus: string): DisplayDeclaration["install"] {
  return {
    heading: "Register your own Microsoft Entra app",
    lede: `${name} connects through an app you register in Microsoft Entra. ${corpus}`,
    app_url: "https://entra.microsoft.com/",
    steps: [
      { text: permission === "Sites.Read.All" ? "Create an app registration for work or school accounts." : "Create an app registration with account types appropriate for your Microsoft account.", link: "Microsoft Entra admin center", warning: null, note: null, copyable: null },
      { text: "Set its Web redirect URI to the one shown below and add these delegated Microsoft Graph permissions.", link: null, warning: null, note: null, copyable: `User.Read ${permission} offline_access` },
      { text: "Create a client secret, then enter the client ID and the secret's Value below.", link: null, warning: null, note: null, copyable: null },
    ],
    missing_grants_repair: "Grant the declared delegated scopes, obtain any required administrator consent, then reconnect.",
    credential_label: "Client secret", credential_hint: "Use the secret's Value, shown once when you create it.",
    read_only_note: "Reads the declared content. Nothing in Microsoft 365 is changed.",
  };
}
