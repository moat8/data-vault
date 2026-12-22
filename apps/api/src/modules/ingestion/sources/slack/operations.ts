import { z } from "zod";
import { MIMEType } from "node:util";
import { ApiError } from "../../../../platform/http/api-error.js";
import { validOperationJson } from "../../../../platform/http/source-operation-body.js";
import { defineSourceOperation, type OperationRequirements, type SourceOperationContext, type SourcePermissionEvidence } from "../../source-operation.js";
import { slackDownloadOrigin, type SlackEndpoints } from "./slack-api.js";
import { observedSlackScopes } from "./install.js";
import { classifySlackError, slackApiErrorFrom } from "./errors.js";

// Local snapshot of the Slack read contract, 2026-11-03; no runtime schema fetch.
const boundedString = (max: number) => z.string().min(1).max(max).refine(value => new TextEncoder().encode(value).length <= max, `Maximum ${max} UTF-8 bytes`);
const id = boundedString(256);
const cursor = boundedString(4096);
const timestamp = boundedString(64).regex(/^[0-9]+\.[0-9]+$/);
const channelTypes = z.union([
  z.tuple([z.literal("public_channel")]), z.tuple([z.literal("private_channel")]),
  z.tuple([z.literal("public_channel"), z.literal("private_channel")]),
  z.tuple([z.literal("private_channel"), z.literal("public_channel")]),
]);
const fileMetadata = z.strictObject({id, name: z.string().nullable(), title: z.string().optional(), mimetype: z.string().optional(), filetype: z.string().optional(), size: z.int().nonnegative().optional(), created: z.int().nonnegative().optional(), mode: z.string().optional(), is_external: z.boolean().optional()});
const fileInput = z.strictObject({channel_id: id, file_id: id});
const FILE_BYTES = 8 * 1024 * 1024;
const downloadResult = z.strictObject({file_id: id, name: z.string().nullable(), media_type: z.string().min(1), byte_length: z.int().min(0).max(FILE_BYTES),
  content_base64: z.base64().max(4 * Math.ceil(FILE_BYTES / 3)).refine(value => Buffer.from(value, "base64").toString("base64") === value),
}).refine(value => Buffer.from(value.content_base64, "base64").byteLength === value.byte_length);
const messageSchema = z.object({type: z.string(), ts: timestamp, text: z.string().optional(), user: id.optional(), subtype: z.string().optional(), thread_ts: timestamp.optional(), reply_count: z.int().nonnegative().optional(), blocks: z.array(z.json()).optional(), attachments: z.array(z.json()).optional(), files: z.array(fileMetadata).optional()}).catchall(z.json());
const windowFields = {oldest: timestamp.optional(), latest: timestamp.optional(), inclusive: z.boolean().optional(), cursor: cursor.optional(), page_size: z.int().min(1).max(15).optional()};
const pageSchema = z.strictObject({next_cursor: cursor.nullable(), has_more: z.boolean(), is_limited: z.boolean()});
const messagesResultSchema = z.strictObject({native: z.strictObject({messages: z.array(messageSchema).max(15)}), page: pageSchema});
const commonChannel = {id, is_im: z.literal(false), is_mpim: z.literal(false)};
export const slackOperationChannelSchema = z.union([
  z.object({...commonChannel, is_channel: z.literal(true), is_group: z.literal(false).optional(), is_private: z.boolean()}).catchall(z.json()),
  z.object({...commonChannel, is_channel: z.literal(false).optional(), is_group: z.literal(true), is_private: z.literal(true)}).catchall(z.json()),
]);
const searchMatch = z.strictObject({ts: timestamp, type: z.string(), text: z.string().optional(), user: id.optional(), username: z.string().optional(), permalink: z.string().optional(), channel: slackOperationChannelSchema, files: z.array(fileMetadata).optional()});
const searchDescription = "Search one native page with legacy Slack search.messages; installation availability is unverified. Query is unchanged; only freshly verified public/private channel matches are returned. Requires search:read AND the target type's read scope. No DM/MPIM, query echo, native totals or automatic page filling.";

const channelRead: OperationRequirements = {any_of: [
  {all: [{kind: "oauth_scope", value: "channels:read"}]},
  {all: [{kind: "oauth_scope", value: "groups:read"}]},
]};
const historyRead: OperationRequirements = {any_of: [
  {all: [{kind: "oauth_scope", value: "channels:read"}, {kind: "oauth_scope", value: "channels:history"}]},
  {all: [{kind: "oauth_scope", value: "groups:read"}, {kind: "oauth_scope", value: "groups:history"}]},
]};
const fileRead: OperationRequirements = {any_of: channelRead.any_of.map(({all}) => ({all: [...all, {kind: "oauth_scope", value: "files:read"}]}))};
const searchRead: OperationRequirements = {any_of: channelRead.any_of.map(({all}) => ({all: [{kind: "oauth_scope", value: "search:read"}, ...all]}))};

function invalidResponse() {return new ApiError(503, "provider_unavailable", "Invalid Slack response");}
function notFound() {return new ApiError(404, "not_found", "Slack target is unavailable");}
function requireScopes(context: SourceOperationContext, scopes: readonly string[]): void {
  if (!context.grantedScopes || scopes.some(scope => !context.grantedScopes!.includes(scope))) {
    throw new ApiError(403, context.grantedScopes === null ? "provider_permissions_unknown" : "provider_permissions_missing", "Slack permission required");
  }
}

function nextCursor(body: Record<string, unknown>): string | null {
  if (body.response_metadata === undefined) return null;
  const metadata = z.object({next_cursor: z.string().max(4096).optional()}).catchall(z.json()).safeParse(body.response_metadata);
  if (!metadata.success) throw invalidResponse();
  const value = metadata.data.next_cursor;
  if (value && !cursor.safeParse(value).success) throw invalidResponse();
  return value === undefined || value === "" ? null : value;
}

function projectFile(file: unknown): z.input<typeof fileMetadata> {
  if (!file || typeof file !== "object" || Array.isArray(file)) throw invalidResponse();
  const projection = Object.fromEntries(Object.keys(fileMetadata.shape).filter(field => Object.hasOwn(file, field)).map(field => [field, (file as Record<string, unknown>)[field]]));
  if (!Object.hasOwn(projection, "name")) projection.name = null;
  const parsed = fileMetadata.safeParse(projection);
  if (!parsed.success) throw invalidResponse();
  return parsed.data;
}

function projectFiles(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(projectFiles);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => {
    if (key !== "files") return [key, projectFiles(child)];
    if (!Array.isArray(child)) throw invalidResponse();
    return [key, child.map(projectFile)];
  }));
}

function messages(body: Record<string, unknown>, limit: number): z.input<typeof messageSchema>[] {
  if (!Array.isArray(body.messages) || body.messages.length > limit) throw invalidResponse();
  return body.messages.map(raw => {
    const projected = projectFiles(raw);
    if (!messageSchema.safeParse(projected).success) throw invalidResponse();
    return projected as z.input<typeof messageSchema>;
  });
}

function page(body: Record<string, unknown>): z.input<typeof pageSchema> {
  const next = nextCursor(body);
  if ((body.has_more !== undefined && typeof body.has_more !== "boolean") || (body.is_limited !== undefined && typeof body.is_limited !== "boolean")) throw invalidResponse();
  return {next_cursor: next, has_more: (body.has_more as boolean | undefined) ?? next !== null, is_limited: body.is_limited === true};
}

async function verifiedChannel(context: SourceOperationContext, endpoints: SlackEndpoints, channelId: string, includeNumMembers = false) {
  const body = await request(context, endpoints, "conversations.info", {channel: channelId, include_num_members: includeNumMembers, include_locale: false});
  const channel = slackOperationChannelSchema.safeParse(body.channel);
  if (!channel.success) throw notFound();
  if (channel.data.id !== channelId) throw invalidResponse();
  requireScopes(context, [channel.data.is_private ? "groups:read" : "channels:read"]);
  return body.channel as z.input<typeof slackOperationChannelSchema>;
}

async function historyChannel(context: SourceOperationContext, endpoints: SlackEndpoints, channelId: string) {
  const channel = await verifiedChannel(context, endpoints, channelId);
  requireScopes(context, [channel.is_private ? "groups:history" : "channels:history"]);
}

async function verifiedFile(context: SourceOperationContext, endpoints: SlackEndpoints, input: {channel_id: string; file_id: string}) {
  const channel = await verifiedChannel(context, endpoints, input.channel_id);
  requireScopes(context, ["files:read"]);
  const body = await request(context, endpoints, "files.info", {file: input.file_id, limit: 1});
  const file = z.object({id}).catchall(z.json()).safeParse(body.file);
  if (!file.success || file.data.id !== input.file_id) throw invalidResponse();
  const list = file.data[channel.is_private ? "groups" : "channels"];
  const shares = z.object({public: z.record(z.string(), z.json()).optional(), private: z.record(z.string(), z.json()).optional()}).catchall(z.json()).safeParse(file.data.shares);
  const entries = shares.success ? shares.data[channel.is_private ? "private" : "public"]?.[input.channel_id] : undefined;
  const shared = (Array.isArray(list) && list.includes(input.channel_id)) ||
    z.array(z.object({ts: timestamp}).catchall(z.json())).min(1).safeParse(entries).success;
  if (!shared) throw notFound();
  return file.data;
}

function downloadUrl(file: Record<string, unknown>, endpoints: SlackEndpoints): string {
  if (file.is_external !== false || file.mode === "external" || (file.external_type !== undefined && file.external_type !== "")) throw notFound();
  const value = file.url_private_download ?? file.url_private;
  if (typeof value !== "string" || !/^https?:\/\/[^/?#\\@]+(?:[/?]|$)/i.test(value) || /[\s\\#]/.test(value)) throw notFound();
  let url: URL;
  try {url = new URL(value);} catch {throw notFound();}
  if (url.origin !== slackDownloadOrigin(endpoints) || url.username || url.password) throw notFound();
  return url.toString();
}

function mediaType(value: string | undefined): string {
  if (value && !/[\x00-\x1f\x7f]/.test(value)) {
    try {const mime = new MIMEType(value); if (mime.type !== "*" && mime.subtype !== "*") return value;} catch { /* Invalid provider hints use the binary default. */ }
  }
  return "application/octet-stream";
}

async function request(context: SourceOperationContext, endpoints: SlackEndpoints, method: "conversations.list" | "conversations.info" | "conversations.history" | "conversations.replies" | "files.info" | "search.messages", query: Record<string, string | boolean | number | undefined>): Promise<Record<string, unknown>> {
  const url = new URL(`${endpoints.slackApiBaseUrl}/${method}`);
  for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, String(value));
  const response = await context.read({method: "GET", url: url.toString()});
  return checkedBody(response.json(), method);
}

function checkedBody(body: unknown, method: string): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body) || !validOperationJson(body)) throw invalidResponse();
  const record = body as Record<string, unknown>;
  if (record.ok === false) {
    const error = slackApiErrorFrom(method, 200, body)!;
    if (classifySlackError(error).kind === "credentialStale") throw error;
    if (record.error === "missing_scope") throw new ApiError(403, "provider_permissions_missing", "Slack permission required");
    if (["channel_not_found", "not_in_channel", "thread_not_found", "file_not_found", "access_denied", "channel_is_limited_access"].includes(String(record.error))) throw notFound();
    throw new ApiError(503, "provider_unavailable", "Slack read could not complete");
  }
  if (record.ok !== true) throw invalidResponse();
  return record;
}

export function slackOperations(endpoints: SlackEndpoints) {
  const permissionProbe = async (context: SourceOperationContext): Promise<SourcePermissionEvidence> => {
    const response = await context.read({method: "GET", url: `${endpoints.slackApiBaseUrl}/auth.test`});
    const body = checkedBody(response.json(), "auth.test");
    const identity = z.object({team_id: id, user_id: id, bot_id: z.never().optional()}).catchall(z.json()).safeParse(body);
    if (!identity.success) throw invalidResponse();
    return {providerAccountId: identity.data.team_id, providerOwnerId: identity.data.user_id, grantedScopes: observedSlackScopes(response.headers["x-oauth-scopes"])};
  };
  return {
    "messages.search": defineSourceOperation({
      description: searchDescription,
      effect: "read",
      inputSchema: z.strictObject({query: boundedString(8192), page: z.int().min(1).max(100).optional(), page_size: z.int().min(1).max(10).optional(), sort: z.enum(["score", "timestamp"]).optional(), sort_dir: z.enum(["asc", "desc"]).optional()}).describe(searchDescription),
      resultSchema: z.strictObject({native: z.strictObject({matches: z.array(searchMatch).max(10)}), page: z.strictObject({page: z.int().min(1).max(100), next_page: z.int().min(1).max(100).nullable()})}),
      requirements: searchRead,
      permissionProbe,
      permissionUpgrade: {family: "slack-search", description: "Search Slack channel messages", flow: "manual",
        instructions: "In the existing Slack app, open OAuth & Permissions → User Token Scopes and add search:read. Keep all seven synchronization scopes: channels:read, channels:history, groups:read, groups:history, users:read, usergroups:read, files:read. Reinstall the app to the same workspace and authorize as the same user, then copy the new User OAuth Token here to replace the existing token through reconnect. Do not create a bot or use a Bot User OAuth Token. An administrator may need to approve this; admin policy cannot be bypassed. Search uses legacy search.messages; availability for your installation is unverified. Search permission is optional for synchronization.",
        profiles: [{id: "search", description: "Allow legacy message search (search:read); keep synchronization permissions", requested_scopes: ["search:read"], requirements: searchRead}]},
      execute: async (input, context) => {
        const currentPage = input.page ?? 1;
        const count = input.page_size ?? 10;
        const body = await request(context, endpoints, "search.messages", {query: input.query, highlight: false, count, page: currentPage, sort: input.sort ?? "score", sort_dir: input.sort_dir ?? "desc"});
        const messages = z.object({matches: z.array(z.object({channel: z.object({id}).catchall(z.json())}).catchall(z.json())).max(count), paging: z.object({page: z.int().min(1), pages: z.int().nonnegative()}).catchall(z.json())}).catchall(z.json()).safeParse(body.messages);
        if (!messages.success || messages.data.paging.page !== currentPage) throw invalidResponse();
        const channels = new Map<string, z.input<typeof slackOperationChannelSchema> | null>();
        for (const match of messages.data.matches) {
          if (channels.has(match.channel.id)) continue;
          try {channels.set(match.channel.id, await verifiedChannel(context, endpoints, match.channel.id));}
          catch (error) {
            // Only inaccessible targets are filtered; auth, lifecycle, transport and budget failures abort.
            if (!(error instanceof ApiError) || !["not_found", "provider_permissions_missing"].includes((error.getResponse() as {error: string}).error)) throw error;
            channels.set(match.channel.id, null);
          }
        }
        const matches = messages.data.matches.flatMap(match => {
          const channel = channels.get(match.channel.id);
          if (!channel) return [];
          const projection = Object.fromEntries(Object.keys(searchMatch.shape).filter(key => key !== "channel" && Object.hasOwn(match, key)).map(key => [key, match[key]]));
          const projected = {...projectFiles(projection) as object, channel};
          // Zod reconstruction drops native __proto__ keys; validate without replacing the projection.
          if (!searchMatch.safeParse(projected).success) throw invalidResponse();
          return [projected as z.input<typeof searchMatch>];
        });
        return {native: {matches}, page: {page: currentPage, next_page: currentPage < messages.data.paging.pages && currentPage < 100 ? currentPage + 1 : null}};
      },
    }),
    "files.get": defineSourceOperation({
      description: "Read whitelisted Slack file metadata only after fresh public/private channel type and sharing proof. Requires files:read AND the verified channel type's read scope; no DM/MPIM, comments, shares or private URLs.",
      effect: "read",
      inputSchema: fileInput,
      resultSchema: z.strictObject({file: fileMetadata}),
      requirements: fileRead,
      permissionProbe,
      execute: async (input, context) => ({file: projectFile(await verifiedFile(context, endpoints, input))}),
    }),
    "files.download": defineSourceOperation({
      description: "Download original Slack bytes after fresh public/private channel and sharing proof. Requires files:read AND that type's read scope. Provider-selected files.slack.com HTTPS URL only; complete HTTP 200 without Content-Range. No external files, redirects, range, retry or conversion. Decoded stream capped at 8 MiB; canonical base64 and MIME/filename are JSON data.",
      effect: "read",
      inputSchema: fileInput,
      resultSchema: downloadResult,
      requirements: fileRead,
      permissionProbe,
      execute: async (input, context) => {
        const file = await verifiedFile(context, endpoints, input);
        const metadata = projectFile(file);
        if (metadata.size !== undefined && metadata.size > FILE_BYTES) throw invalidResponse();
        const response = await context.read({method: "GET", url: downloadUrl(file, endpoints), maxResponseBytes: FILE_BYTES});
        if (response.status !== 200 || response.headers["content-range"] !== undefined) throw invalidResponse();
        return {file_id: input.file_id, name: metadata.name, media_type: mediaType(response.headers["content-type"]), byte_length: response.body.byteLength, content_base64: Buffer.from(response.body).toString("base64")};
      },
    }),
    "channels.list": defineSourceOperation({
      description: "Read one Slack channel page, public/private only. Each requested type requires its read scope (both by default); empty pages may have a cursor. No automatic pagination.",
      effect: "read",
      inputSchema: z.strictObject({channel_types: channelTypes.optional(), exclude_archived: z.boolean().optional(), cursor: cursor.optional(), page_size: z.int().min(1).max(100).optional()}),
      resultSchema: z.strictObject({native: z.strictObject({channels: z.array(slackOperationChannelSchema).max(100)}), page: z.strictObject({next_cursor: cursor.nullable()})}),
      requirements: channelRead,
      permissionProbe,
      execute: async (input, context) => {
        const types: readonly ("public_channel" | "private_channel")[] = input.channel_types ?? ["public_channel", "private_channel"];
        requireScopes(context, types.map(type => type === "public_channel" ? "channels:read" : "groups:read"));
        const body = await request(context, endpoints, "conversations.list", {types: types.join(","), exclude_archived: input.exclude_archived ?? false, cursor: input.cursor, limit: input.page_size ?? 100});
        if (!Array.isArray(body.channels) || body.channels.length > (input.page_size ?? 100)) throw invalidResponse();
        const channels = body.channels.filter((value): value is z.input<typeof slackOperationChannelSchema> => {
          const verified = slackOperationChannelSchema.safeParse(value);
          return verified.success && types.includes(verified.data.is_private ? "private_channel" : "public_channel");
        });
        return {native: {channels}, page: {next_cursor: nextCursor(body)}};
      },
    }),
    "channels.get": defineSourceOperation({
      description: "Read one verified public/private Slack channel with this user token. Requires the target type's read scope and provider access; no DM/MPIM.",
      effect: "read",
      inputSchema: z.strictObject({channel_id: id, include_num_members: z.boolean().optional()}),
      resultSchema: z.strictObject({native: z.strictObject({channel: slackOperationChannelSchema})}),
      requirements: channelRead,
      permissionProbe,
      execute: async (input, context) => {
        return {native: {channel: await verifiedChannel(context, endpoints, input.channel_id, input.include_num_members)}};
      },
    }),
    "messages.history": defineSourceOperation({
      description: "Read one native history page after public/private channel verification. Requires that type's read AND history scopes. Default/max page size 15; native cursor/time window, has_more and is_limited do not promise complete history.",
      effect: "read",
      inputSchema: z.strictObject({channel_id: id, ...windowFields}),
      resultSchema: messagesResultSchema,
      requirements: historyRead,
      permissionProbe,
      execute: async (input, context) => {
        await historyChannel(context, endpoints, input.channel_id);
        const body = await request(context, endpoints, "conversations.history", {channel: input.channel_id, oldest: input.oldest, latest: input.latest, inclusive: input.inclusive ?? false, cursor: input.cursor, limit: input.page_size ?? 15, include_all_metadata: false});
        return {native: {messages: messages(body, input.page_size ?? 15)}, page: page(body)};
      },
    }),
    "messages.get": defineSourceOperation({
      description: "Read only the exact Slack timestamp string. Supply thread_ts for a reply; no scan, numeric conversion, adjacent-message substitution or Vault path lookup. Requires the verified channel type's read AND history scopes.",
      effect: "read",
      inputSchema: z.strictObject({channel_id: id, ts: timestamp, thread_ts: timestamp.optional()}),
      resultSchema: z.strictObject({native: z.strictObject({message: messageSchema})}),
      requirements: historyRead,
      permissionProbe,
      execute: async (input, context) => {
        await historyChannel(context, endpoints, input.channel_id);
        const body = input.thread_ts === undefined
          ? await request(context, endpoints, "conversations.history", {channel: input.channel_id, oldest: input.ts, inclusive: true, limit: 1, include_all_metadata: false})
          : await request(context, endpoints, "conversations.replies", {channel: input.channel_id, ts: input.thread_ts, oldest: input.ts, latest: input.ts, inclusive: true, limit: 2});
        const exact = messages(body, input.thread_ts === undefined ? 1 : 2).find(message => message.ts === input.ts);
        if (!exact) throw notFound();
        return {native: {message: exact}};
      },
    }),
    "threads.replies": defineSourceOperation({
      description: "Read one native replies page after public/private channel verification. A parent-only page is valid. Default/max page size 15; native continuation and limited-history flags retained. Requires the target type's read AND history scopes.",
      effect: "read",
      inputSchema: z.strictObject({channel_id: id, thread_ts: timestamp, ...windowFields}),
      resultSchema: messagesResultSchema,
      requirements: historyRead,
      permissionProbe,
      execute: async (input, context) => {
        await historyChannel(context, endpoints, input.channel_id);
        const body = await request(context, endpoints, "conversations.replies", {channel: input.channel_id, ts: input.thread_ts, oldest: input.oldest, latest: input.latest, inclusive: input.inclusive ?? false, cursor: input.cursor, limit: input.page_size ?? 15});
        return {native: {messages: messages(body, input.page_size ?? 15)}, page: page(body)};
      },
    }),
  };
}
