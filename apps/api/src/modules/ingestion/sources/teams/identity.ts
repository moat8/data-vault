import {providerObjectId, requireProviderObjectId, type ProviderObjectId} from "../../provider-object-id.js";

const MESSAGE_PREFIX = "teams-message-v1:";
export type TeamsMessageScope = "chat" | "channel";

/** Graph message IDs are unique inside one chat/channel, not across a Connection. */
export function teamsMessageId(scope: TeamsMessageScope, container: string, message: string): ProviderObjectId {
  // Message first: long container IDs must not hide the changing message ID in the leaf token.
  return providerObjectId(MESSAGE_PREFIX + JSON.stringify([scope, requireProviderObjectId(message), requireProviderObjectId(container)]));
}

export function isTeamsMessageId(value: string): boolean {
  if (!value.startsWith(MESSAGE_PREFIX)) return false;
  try {
    const parts: unknown = JSON.parse(value.slice(MESSAGE_PREFIX.length));
    return Array.isArray(parts) && parts.length === 3 && (parts[0] === "chat" || parts[0] === "channel") &&
      typeof parts[1] === "string" && typeof parts[2] === "string" && teamsMessageId(parts[0], parts[2], parts[1]) === value;
  } catch { return false; }
}

export class TeamsLegacyIdentity extends Error {
  constructor() {
    super("Teams has saved messages without a chat/channel identity; migrate those identities before reading with the native Source");
    this.name = "TeamsLegacyIdentity";
  }
}
