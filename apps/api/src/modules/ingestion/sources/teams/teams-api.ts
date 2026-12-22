import type { SourceSession } from "../../source-session.js";
import { requireProviderObjectId } from "../../provider-object-id.js";

export type TeamsJson = null | boolean | number | string | readonly TeamsJson[] | { readonly [key: string]: TeamsJson };
export interface TeamsItem {
  readonly id: string;
  readonly title: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly url?: string;
  readonly fields: Readonly<Record<string, TeamsJson>>;
}
export interface TeamsMessage extends TeamsItem {
  readonly body: string;
  readonly media: "text" | "html";
}
export class TeamsResponseInvalid extends Error {
  constructor(part: string) { super(`Teams returned an invalid ${part} response`); this.name = "TeamsResponseInvalid"; }
}
export class TeamsReadLimit extends Error {
  constructor() { super("Teams read reached its time limit"); this.name = "TeamsReadLimit"; }
}
export const TEAMS_API_ORIGIN = "https://graph.microsoft.com";

/** Provider operations only. Signing, retries, budget and cancellation belong to SourceSession. */
export class TeamsApi {
  constructor(readonly session: SourceSession, readonly origin = TEAMS_API_ORIGIN, readonly beforeRead: () => void = () => {}) {}

  async account(): Promise<string> {
    return idOf(objectOf(await this.json(new URL("/v1.0/me", this.origin)), "account").id);
  }
  users(): AsyncIterable<readonly TeamsItem[]> {
    return this.pages("/v1.0/users", 100, (row) => item(row, text(row.displayName) ?? "Unknown User",
      ["displayName", "userPrincipalName", "mail", "jobTitle", "department", "officeLocation"], "https://teams.microsoft.com/"),
      "id,displayName,userPrincipalName,mail,jobTitle,department,officeLocation");
  }
  teams(): AsyncIterable<readonly TeamsItem[]> {
    return this.pages("/v1.0/me/joinedTeams", undefined, (row) => item(row, text(row.displayName) ?? "Unknown Team",
      ["description", "visibility", "isArchived", "classification", "specialization", "internalId"], "https://teams.microsoft.com/"));
  }
  channels(team: string): AsyncIterable<readonly TeamsItem[]> {
    return this.pages(`/v1.0/teams/${segment(team)}/channels`, undefined, (row) => item(row, text(row.displayName) ?? "Unknown Channel",
      ["description", "email", "membershipType", "isArchived", "isFavoriteByDefault"], `https://teams.microsoft.com/l/channel/${segment(idOf(row.id))}`));
  }
  chats(): AsyncIterable<readonly TeamsItem[]> {
    return this.pages("/v1.0/me/chats", 50, (row) => item(row, text(row.topic) || `${text(row.chatType) ?? "oneOnOne"} chat`,
      ["topic", "chatType"], `https://teams.microsoft.com/l/chat/${segment(idOf(row.id))}`));
  }
  channelMessages(team: string, channel: string): AsyncIterable<readonly TeamsMessage[]> {
    return this.pages(`/v1.0/teams/${segment(team)}/channels/${segment(channel)}/messages`, 50, message);
  }
  chatMessages(chat: string): AsyncIterable<readonly TeamsMessage[]> {
    return this.pages(`/v1.0/chats/${segment(chat)}/messages`, 50, message);
  }

  private async *pages<T>(pathname: string, top: number | undefined, decode: (row: Record<string, unknown>) => T, select?: string): AsyncGenerator<readonly T[]> {
    let url: URL | undefined = new URL(pathname, this.origin);
    if (top !== undefined) url.searchParams.set("$top", String(top));
    if (select !== undefined) url.searchParams.set("$select", select);
    const visited = new Set<string>();
    while (url) {
      if (visited.has(url.href)) throw new TeamsResponseInvalid("repeated pagination");
      visited.add(url.href);
      const body = objectOf(await this.json(url), "listing");
      if (!Array.isArray(body.value)) throw new TeamsResponseInvalid("listing values");
      // Validate the continuation before exposing the page as a complete result.
      const next = body["@odata.nextLink"];
      let following: URL | undefined;
      if (next !== undefined && next !== null) {
        if (typeof next !== "string" || next.length > 8192) throw new TeamsResponseInvalid("pagination");
        try { following = new URL(next); } catch { throw new TeamsResponseInvalid("pagination URL"); }
        if (following.origin !== new URL(this.origin).origin || !sameCollection(following.pathname, pathname) || following.username || following.password || following.hash)
          throw new TeamsResponseInvalid("pagination destination");
      }
      yield body.value.map((value) => decode(objectOf(value, "item")));
      url = following;
    }
  }
  private async json(url: URL): Promise<unknown> {
    this.beforeRead();
    this.session.signal.throwIfAborted();
    const response = await this.session.http().send({method: "GET", url: url.href, headers: {accept: "application/json"}});
    try { return response.json(); } catch { throw new TeamsResponseInvalid("JSON"); }
  }
}

export function idOf(value: unknown): string {
  try { return requireProviderObjectId(value); } catch { throw new TeamsResponseInvalid("identity"); }
}
function segment(value: string): string { return encodeURIComponent(idOf(value)); }
function sameCollection(a: string, b: string): boolean {
  try { return JSON.stringify(a.split("/").map(decodeURIComponent)) === JSON.stringify(b.split("/").map(decodeURIComponent)); }
  catch { return false; }
}
function objectOf(value: unknown, part: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TeamsResponseInvalid(part);
  return value as Record<string, unknown>;
}
function text(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== "string") throw new TeamsResponseInvalid("text");
  return value;
}
function date(value: unknown): string | undefined {
  const valueText = text(value);
  if (valueText === undefined) return undefined;
  if (!Number.isFinite(new Date(valueText).getTime())) throw new TeamsResponseInvalid("date");
  return new Date(valueText).toISOString();
}
function permalink(value: unknown, fallback: string): string {
  const candidate = text(value);
  if (!candidate) return fallback;
  try { const url = new URL(candidate); if (url.protocol === "https:" && !url.username && !url.password && !/[\u0000-\u001f\u007f]/.test(candidate)) return candidate; } catch { /* No untrusted URL becomes an active link. */ }
  return fallback;
}
function fields(row: Record<string, unknown>, names: readonly string[]): Readonly<Record<string, TeamsJson>> {
  const clean = (value: unknown): TeamsJson => {
    if (value === null || typeof value === "string" || typeof value === "boolean") return value;
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (Array.isArray(value)) return value.map(clean);
    if (typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !["contentUrl", "thumbnailUrl", "@microsoft.graph.downloadUrl"].includes(key)).map(([key, child]) => [key, clean(child)]));
    throw new TeamsResponseInvalid("metadata");
  };
  return Object.fromEntries(names.filter((name) => row[name] !== undefined && row[name] !== null).map((name) => [name, clean(row[name])]));
}
function item(row: Record<string, unknown>, title: string, names: readonly string[], fallback: string): TeamsItem {
  return {id: idOf(row.id), title: title || idOf(row.id), createdAt: date(row.createdDateTime),
    updatedAt: date(row.lastModifiedDateTime ?? row.lastUpdatedDateTime), url: permalink(row.webUrl, fallback), fields: fields(row, names)};
}
function message(row: Record<string, unknown>): TeamsMessage {
  const body = row.body == null ? {} : objectOf(row.body, "message body");
  const content = text(body.content) ?? "";
  const media = text(body.contentType) ?? "text";
  if (media !== "text" && media !== "html") throw new TeamsResponseInvalid("body content type");
  // Match the fork's subject-or-preview naming policy so existing leaves remain stable.
  const preview = Array.from(content);
  const title = text(row.subject) || (content ? (preview.length > 50 ? preview.slice(0, 50).join("") + "..." : content) : `Message ${idOf(row.id)}`);
  return {...item(row, title, ["replyToId", "messageType", "subject", "from", "lastEditedDateTime", "deletedDateTime", "importance", "mentions", "attachments", "reactions"], "https://teams.microsoft.com/"), body: content, media};
}
