import { MICROSOFT_ADMIN_CONSENT_START_PATH } from "@moat8/contract";
import type { ProviderAccount } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import type { AuthKind } from "../../auth-kind.js";
import type { DisplayDeclaration } from "../../source-plugin.js";

/**
 * **Teams — Microsoft's first experimental Source**.
 *
 * `oauth2-refresh` against the `organizations` endpoints (work/school accounts only) — Teams has no
 * personal-account meaning. The client is Moat8's shared Entra app (`microsoft`, as Outlook's); without
 * `MICROSOFT_SOURCE_*` the Source is `not_configured`. The native reader uses SourceSession for signing,
 * refresh, budget and cancellation.
 *
 * The `/users` call needs `User.ReadBasic.All`. `ChannelMessage.Read.All` still needs a tenant admin's
 * consent; `Chat.Read` does not — the connect note says so, because a partial grant here is a partial read
 * and must be reported as incomplete.
 */
export const TEAMS_SOURCE_TYPE = "teams";
export const TEAMS_API_HOST = "graph.microsoft.com";

/** Teams' `/me` answered no `id` — an empty identity would match every other one. */
export class TeamsAccountUnidentifiable extends Error {
  constructor() {
    super("Microsoft Graph's /me returned no id — a Connection cannot be identified");
    this.name = "TeamsAccountUnidentifiable";
  }
}

export const TEAMS = {
  sourceType: TEAMS_SOURCE_TYPE,
  display: {
    name: "Teams",
    blurb: "Your Teams channels, chats and messages, saved as text files.",
    // ChannelMessage.Read.All is admin-consent only, so unlike Outlook's note this one is never "may".
    connectNote: {
      text: "Teams needs a work or school account, and your Microsoft 365 administrator must approve Moat8 first. Send them this link.",
      copyablePath: MICROSOFT_ADMIN_CONSENT_START_PATH,
    },
  },
  authKind: {
    kind: "oauth2-refresh",
    authorizationEndpoint: "https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize",
    tokenEndpoint: "https://login.microsoftonline.com/organizations/oauth2/v2.0/token",
    scopes: ["offline_access", "User.Read", "User.ReadBasic.All", "Team.ReadBasic.All", "Channel.ReadBasic.All", "ChannelMessage.Read.All", "Chat.Read"],
    // Microsoft's token response may use Graph URLs and does not echo identity-only scopes.
    scopeResource: "https://graph.microsoft.com/",
    // Outlook's client: one Moat8 Entra app for every Graph Source.
    oauthClient: { from: "config", key: "microsoft" },
    // Where a person reviews or revokes what they granted Moat8, as for Outlook; we revoke nothing.
    permissionsUrl: "https://myapps.microsoft.com",
    apiHosts: [TEAMS_API_HOST],
  },
  providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
    const response = await session.http().send({ method: "GET", url: `https://${TEAMS_API_HOST}/v1.0/me` });
    const me = response.json<{ id?: unknown; displayName?: unknown; userPrincipalName?: unknown; mail?: unknown }>();
    const id = typeof me.id === "string" ? me.id.trim() : "";
    if (id === "") throw new TeamsAccountUnidentifiable();
    const name = [me.displayName, me.userPrincipalName, me.mail].find(
      (value): value is string => typeof value === "string" && value.trim() !== "",
    );
    return { account: id, credentialOwner: null, accountName: name?.trim() ?? null };
  },
} satisfies { sourceType: string; display: DisplayDeclaration; authKind: AuthKind; providerAccount: (session: SourceSession) => Promise<ProviderAccount> };
