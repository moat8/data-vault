import type { Entity } from "../../entity.js";
import { providerObjectId } from "../../provider-object-id.js";
import type { TeamsItem, TeamsMessage } from "./teams-api.js";
import {teamsMessageId} from "./identity.js";

export interface TeamsRaw {
  readonly account: string;
  readonly connectionName: string;
  readonly kind: "user" | "team" | "channel" | "chat" | "message";
  readonly item: TeamsItem | TeamsMessage;
  readonly parents: readonly { readonly id: string; readonly title: string }[];
}
export function teamsEntity(raw: TeamsRaw): Entity<TeamsRaw> {
  const item = raw.item;
  const timestamp = item.updatedAt ?? item.createdAt;
  const container = raw.parents.at(-1);
  if (raw.kind === "message" && (!container || (raw.parents.length !== 1 && raw.parents.length !== 2))) throw new Error("Teams message has no unambiguous container");
  const stableId = raw.kind === "message" ? teamsMessageId(raw.parents.length === 1 ? "chat" : "channel", container!.id, item.id) : providerObjectId(item.id);
  return {stableId, sourceType: "teams", kind: raw.kind, title: item.title,
    contentAt: timestamp === undefined ? undefined : new Date(timestamp), sourceUrl: item.url,
    breadcrumbs: raw.parents.map((parent) => parent.title), body: "body" in item ? item.body : undefined, raw};
}
