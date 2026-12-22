import type { AuthKind } from "../../auth-kind.js";
import type { ProviderAccount } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { GraphApi } from "./graph-api.js";

/**
 * **What both Outlook Sources share about who they are and how fast they go**
 * — block G owns this file, except `outlookAuthKind`, which the scaffold already finishes.
 */

export const GRAPH_API_HOST = "graph.microsoft.com";
export const GRAPH_BASE_URL = `https://${GRAPH_API_HOST}/v1.0`;

/**
 * **One lane for both Sources**. Boot teeth: `40 ≥ 4 × 1`; `40 × 4 = 160 ≤ 600`. The four-at-a-time cap
 * holds per process, not across the system (plan, Global Constraints).
 */
export const OUTLOOK_BUDGET = { quota: "graph-outlook", capacity: 40, refillPerMinute: 600, costPerCall: 1 } as const;

/** `oauth2-refresh` on the `common` endpoints (work and personal accounts), our own client `microsoft`. */
export function outlookAuthKind(permission: "Mail.Read" | "Calendars.Read"): AuthKind {
  return {
    kind: "oauth2-refresh",
    authorizationEndpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    tokenEndpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    scopes: ["offline_access", "User.Read", permission],
    // Microsoft's token response lists Graph scopes as URLs and never echoes `offline_access`.
    scopeResource: "https://graph.microsoft.com/",
    oauthClient: { from: "config", key: "microsoft" },
    extraAuthorizeParameters: { prompt: "select_account" },
    // One field for two account types; ⏳ confirm where a person revokes the grant.
    permissionsUrl: "https://myapps.microsoft.com",
    apiHosts: [GRAPH_API_HOST],
  };
}

/** Thrown when `/me` will not say whose grant this is — the connect then fails as `provider_error`. */
export class GraphAccountUnidentifiable extends Error {
  constructor() {
    super("Microsoft Graph's /me returned no id — a Connection cannot be identified");
    this.name = "GraphAccountUnidentifiable";
  }
}

/** `GET /me`: `account = id`, `accountName` the first non-blank of `displayName`, `userPrincipalName`, `mail`. */
export async function graphAccount(session: SourceSession): Promise<ProviderAccount> {
  const me = await new GraphApi(session).get<{ id?: unknown; displayName?: unknown; userPrincipalName?: unknown; mail?: unknown }>("/me");
  const account = typeof me.id === "string" ? me.id.trim() : "";
  if (account === "") throw new GraphAccountUnidentifiable();
  return { account, credentialOwner: null, accountName: firstName([me.displayName, me.userPrincipalName, me.mail]) };
}

const MAX_NAME_LENGTH = 1024;

function firstName(candidates: readonly unknown[]): string | null {
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    // eslint-disable-next-line no-control-regex
    const name = candidate.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
    if (name !== "") return name.slice(0, MAX_NAME_LENGTH);
  }
  return null;
}
