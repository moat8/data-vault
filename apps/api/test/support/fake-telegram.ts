import { randomBytes } from "node:crypto";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { TelegramEndpoints } from "../../src/modules/ingestion/sources/telegram/telegram-api.js";
import { listenOnEphemeralPort } from "./ephemeral-server.js";

/**
 * **Telegram's Bot API, in memory** — what the Telegram plugin is driven through in every test, in
 * the shape `fake-slack.ts` establishes. Ported from the prototype's `fakeTelegramApi()` (`Moat8-Data-Vault/tests/telegram.test.js`),
 * which checked the token in the path, logged every call and scripted answers; this keeps those three
 * and grows the rest.
 *
 * ## What it is proof of, because the plugin does the real work against it
 *
 * - ⚠⚠ **The token travels in the path, and only there.** Only `POST /bot<token>/<method>` is served:
 *   an off-shape path answers `404 Not Found`, a well-shaped path with a token no bot holds answers
 *   `401 Unauthorized`, and nothing is read from a header. A plugin that put the token anywhere else
 *   fails here the way it would fail against Telegram.
 * - **The call log never records a bot token.** `calls` holds the bot, the method and the
 *   parameters; {@link FakeTelegram.sawTokenInPath} is the one accessor that answers *did this token
 *   travel*, so a scan for leaks elsewhere can prove it was not blind. ⚠ The parameters include
 *   `setWebhook`'s `secret_token`. the **webhook** secret, kept on purpose, because it is what a test
 *   hashes to prove the server stored only its SHA-256, and what the webhook half will present.
 * - **Several bots, with mutable flags**. *Allow Groups*, privacy mode, even `is_bot`. so an unlisted call fails loudly. Served: `getMe`, `getWebhookInfo`, `setWebhook`,
 *   `deleteWebhook`, and the owner gate's two per-group calls: `getChatMember`, answered
 *   from **scripted members** ({@link FakeTelegram.setMember}; anyone not scripted is `left`, as
 *   Telegram answers for a user who is not in the chat), and `leaveChat`, which answers `true`. A chat
 *   that **became a supergroup** ({@link FakeTelegram.migrateChat}) answers either call on its old id
 *   with Telegram's `400` carrying `parameters.migrate_to_chat_id`.
 * - **Scripted failures**, consumed one per call and optionally narrowed to a method: a status, a
 *   throttle with `retry_after`, an nginx-style HTML `502`, a `200` whose `ok` is false, and a
 *   dropped socket (undici's `fetch failed`); or every call failing until reset.
 *
 * ## The webhook half: Telegram delivering to us
 *
 * A bot keeps a queue of **pending updates**, as Telegram does: {@link FakeTelegram.post} creates one
 * (with a fresh `update_id`), whether or not a webhook is set — so an update the bot received before
 * the token was pasted is waiting when the webhook arrives. {@link FakeTelegram.deliverPending} is
 * Telegram's delivery attempt: it posts each pending update, oldest first, to the **registered** URL
 * with the **registered** secret in `X-Telegram-Bot-Api-Secret-Token`, and an update leaves the queue
 * only on a `2xx` answer — anything else keeps it pending, as Telegram keeps retrying. Delivery is
 * explicit rather than on a timer, so a test decides when "Telegram retries".
 *
 * - **The update filter is the registered one**: an update whose type is outside the bot's
 *   `allowed_updates` is never created (Telegram's own default, with no list, leaves out
 *   `chat_member`). A `setWebhook` with `drop_pending_updates: true`, a `deleteWebhook` with it, and
 *   a revoke empty the queue.
 * - **The registered URL is on the server's public origin**, which no test can listen on. A test
 *   routes it with {@link FakeTelegram.routeWebhooks} — that origin, this local server — and the
 *   path, the secret and the body are delivered exactly as registered.
 * - `getWebhookInfo`'s `pending_update_count` is the queue's length, and a delivery answered with
 *   anything but a `2xx` sets its `last_error_date` and `last_error_message` (the sentence is ours: the
 *   real one is not documented).
 * - **An update created under a previous holder's list** is queued by
 *   {@link FakeTelegram.postUnderPreviousList} whatever the current filter says: Telegram applies a new
 *   `allowed_updates` only to updates created after it, so a type outside our list can still arrive.
 * - **Parallel delivery**: {@link FakeTelegram.deliverPendingConcurrently} posts every pending update
 *   at once, as Telegram does with up to `max_connections` (40) connections — out of order.
 * - **A method in our answer is a call**: a `2xx` answer whose body is `{method, …}` is logged as a call of that method, with
 *   the rest of the body as its parameters and `via: "webhook-response"` — the bot's private reply is recorded exactly as Telegram would act on it. It is not executed further.
 * - **Bytes Telegram would never send** — not JSON, a body over the ceiling — go through
 *   {@link FakeTelegram.deliverRaw}, to the registered URL with the registered secret, so a test of
 *   the webhook's answer to them is not also a test of a missing secret.
 *
 * ## ⚠ What it cannot prove.
 *
 * Telegram's retry cadence and head-of-line behaviour; its real limits and `retry_after` values;
 * whether the HTTP status always equals `error_code` (every error body here carries one equal to the
 * status, which is observed, not documented); **`setWebhook`'s HTTPS and port rules** (this fake
 * records any URL it is given — the connect path's own origin check is what refuses a bad one); and
 * the exact `description` strings.
 */

/** One bot the fake serves. Every flag is mutable, so a test can change a bot between two calls. */
export interface FakeBot {
  readonly id: number;
  username: string;
  firstName: string;
  isBot: boolean;
  canJoinGroups: boolean;
  canReadAllGroupMessages: boolean;
  /** The token that works now. `revoke` replaces it. */
  token: string;
}

/** Where a bot delivers, as the last `setWebhook` (or a test) left it. `url` is empty when nowhere. */
export interface FakeWebhook {
  url: string;
  secretToken: string | undefined;
  allowedUpdates: readonly string[] | undefined;
  maxConnections: number | undefined;
  dropPendingUpdates: boolean | undefined;
  /**
   * When a delivery was last answered with anything but a `2xx`, in Unix seconds, and Telegram's
   * sentence about it — what `getWebhookInfo` reports as `last_error_date` and `last_error_message`.
   */
  lastErrorDate: number | undefined;
  lastErrorMessage: string | undefined;
}

/**
 * One call, as the log keeps it: never the bot token (the webhook secret is a parameter, see the
 * header). `botId` is `null` for a path no bot's token matched. `via` says where it came from: a request
 * to the Bot API, or a method in the body of our webhook's answer.
 */
export interface FakeTelegramCall {
  readonly botId: number | null;
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly via: "http" | "webhook-response";
}

type ScriptedFailure =
  | { readonly kind: "status"; readonly status: number; readonly description: string; readonly parameters?: object }
  | { readonly kind: "html"; readonly status: number }
  | { readonly kind: "okFalse" }
  | { readonly kind: "dropAfterApply" }
  | { readonly kind: "malformedAfterApply" }
  | { readonly kind: "drop" }
  | { readonly kind: "body"; readonly body: unknown }
  | { readonly kind: "redirect"; readonly location: string };


export interface FakeTelegram {
  /** Register/rotate a synthetic file; existing hold/failure controls accept getFile/downloadFile. */
  setFile(botId: number, fileId: string, input: { uniqueId: string; bytes: Uint8Array; path?: string; reportedSize?: number; mime?: string }): void;
  replyNext(method: string, body: unknown): void;
  redirectNext(location: string): void;
  readonly endpoints: TelegramEndpoints;
  /** `127.0.0.1:<port>` — what the plugin's `apiHosts` and budget key hold. */
  readonly host: string;
  /** Every call, in order. Never a bot token. */
  readonly calls: readonly FakeTelegramCall[];
  /** Adds a bot and answers it; its token is `<id>:<34 random characters>`. */
  addBot(input: {
    readonly id: number;
    readonly username: string;
    readonly firstName?: string;
    readonly canJoinGroups?: boolean;
    readonly canReadAllGroupMessages?: boolean;
  }): FakeBot;
  bot(id: number): FakeBot;
  /** Where a bot delivers now. */
  webhook(id: number): FakeWebhook;
  /** Another service takes the bot's delivery, as a foreign `setWebhook` would. */
  takeWebhook(id: number, url: string, secretToken?: string): void;
  /** No delivery at all — a poller, or the prototype's disconnect. */
  clearWebhook(id: number): void;
  /** `/revoke` in @BotFather: a new token, the old one `401`s, and the webhook is removed. */
  revoke(id: number): string;
  /** The calls one method received, in order. */
  callsTo(method: string): readonly FakeTelegramCall[];
  /** The next call (to `method`, if given) answers this status with Telegram's error body. */
  failNext(input: { readonly status: number; readonly description?: string; readonly parameters?: object; readonly method?: string }): void;
  /** The next call answers `429` with `parameters.retry_after`. */
  throttle(input: { readonly retryAfter: number; readonly method?: string }): void;
  /** The next call answers an nginx-style HTML page with this status. */
  htmlError(status: number, method?: string): void;
  /** The next call answers `200` with `ok: false`. */
  okFalseOn200(method?: string): void;
  /** The next call's socket is destroyed before any answer. */
  dropConnection(method?: string): void;
  /** Apply a webhook mutation, then lose its response: the caller cannot infer the outcome. */
  loseWebhookResponse(method: "setWebhook" | "deleteWebhook"): void;
  malformWebhookResponse(method: "setWebhook" | "deleteWebhook"): void;
  /**
   * **Every call from now on answers this status**, whatever its method or token, until
   * {@link FakeTelegram.resetCalls} — Telegram down for good, so a path that claims to make no call
   * cannot pass by making one that happened to succeed.
   */
  failEveryCall(status: number): void;
  /**
   * The next call to `method` is held after it is logged and before it is answered or applied, until
   * `release()`. `reached` settles when that call arrives — so a test can hold one connect's
   * `setWebhook` open inside its transaction and race a second connect against it.
   */
  holdNext(method: string): { readonly reached: Promise<void>; release(): void };
  /**
   * **Who is in a chat, as `getChatMember` answers it** — `status`, and `is_member` beside `restricted`.
   * Anyone never scripted is `left`.
   */
  setMember(chatId: number, userId: number, member: { readonly status: string; readonly is_member?: boolean }): void;
  /**
   * **A group became a supergroup**: a per-group call on the old id answers `400` naming the new one, and
   * the old chat's scripted members are the supergroup's too — members move with the group.
   */
  migrateChat(oldChatId: number, newChatId: number): void;
  /** Whether any request's path carried this token — the one place the fake admits it saw one. */
  sawTokenInPath(token: string): boolean;
  /**
   * **Telegram creates an update for this bot** — `{message: …}`, `{edited_message: …}` and so on,
   * without the `update_id`, which the fake mints. Answers the `update_id`, or `undefined` when the
   * bot's update filter would never have created it.
   */
  post(botId: number, update: Readonly<Record<string, unknown>>): number | undefined;
  /**
   * **An update created while another holder's `allowed_updates` was in force**: queued whatever the
   * bot's current filter says, because a new list applies only to updates created after it [Bot API,
   * *setWebhook*]. Answers the `update_id`.
   */
  postUnderPreviousList(botId: number, update: Readonly<Record<string, unknown>>): number;
  /** What is waiting for the bot, oldest first, as it will be delivered. */
  pending(botId: number): readonly Readonly<Record<string, unknown>>[];
  /**
   * **One delivery attempt of every pending update, oldest first**, to the registered URL with the
   * registered secret. An update leaves the queue only on a `2xx`. Answers each attempt's status, in
   * order; `[]` when nothing was pending or no webhook is set.
   */
  deliverPending(botId: number): Promise<readonly number[]>;
  /**
   * **Every pending update at once**, each on its own connection, as Telegram delivers a backlog — so
   * they race inside the server. Answers each attempt's status, in queue order; an update leaves the
   * queue only on a `2xx`.
   */
  deliverPendingConcurrently(botId: number): Promise<readonly number[]>;
  /**
   * **These exact bytes, to the registered URL with the registered secret** — for bodies Telegram
   * itself would not send. Nothing is queued: answers the status and the body.
   */
  deliverRaw(botId: number, body: string | Uint8Array): Promise<{ readonly status: number; readonly body: string }>;
  /**
   * **Telegram delivers an update it already delivered once, byte for byte** — as it does when our
   * `200` never reached it. Queues the delivered update with its original `update_id` again.
   */
  redeliver(botId: number, updateId: number): void;
  /** Where a registered URL on `publicOrigin` is really delivered: this local server's base URL. */
  routeWebhooks(publicOrigin: string, localBaseUrl: string): void;
  /** Forgets every call and every scripted failure (`failEveryCall` too); bots, webhooks and pending updates stay. */
  resetCalls(): void;
  close(): Promise<void>;
}

/** As far as this fake serves it today. */
const SERVED_METHODS: ReadonlySet<string> = new Set([
  "getFile", "downloadFile",
  "getMe",
  "getWebhookInfo",
  "setWebhook",
  "deleteWebhook",
  "getChatMember",
  "leaveChat",
]);

/**
 * What Telegram delivers when no `allowed_updates` list was ever given: every type but `chat_member`
 * and the reactions [Bot API, *setWebhook*]. The ones a group bot meets are enough here.
 */
const DEFAULT_UPDATE_TYPES: readonly string[] = [
  "message",
  "edited_message",
  "channel_post",
  "edited_channel_post",
  "my_chat_member",
  "callback_query",
];

const TOKEN_ALPHABET ="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";

function mintToken(id: number): string {
  const bytes = randomBytes(34);
  return `${id}:${[...bytes].map((byte) => TOKEN_ALPHABET[byte % TOKEN_ALPHABET.length]).join("")}`;
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      raw += chunk;
    });
    request.on("end", () => resolve(raw));
    request.on("error", reject);
  });
}

export async function startFakeTelegram(): Promise<FakeTelegram> {
  const files = new Map<string, { uniqueId: string; bytes: Uint8Array; path: string; reportedSize: number; mime?: string }>();
  let nextFilePath = 0;
  const bots = new Map<number, FakeBot>();
  const webhooks = new Map<number, FakeWebhook>();
  const calls: FakeTelegramCall[] = [];
  const failures: { readonly method: string | undefined; readonly failure: ScriptedFailure }[] = [];
  const tokensSeen = new Set<string>();
  const holds: { readonly method: string; readonly arrived: () => void; readonly released: Promise<void> }[] = [];
  const queues = new Map<number, Record<string, unknown>[]>();
  const routes = new Map<string, string>();
  /** Every update a webhook accepted, so `redeliver` can send one again byte for byte. */
  const delivered: Record<string, unknown>[] = [];
  let nextUpdateId = 900_000_000;
  /** Scripted members, by chat id and then user id — what `getChatMember` answers. */
  const members = new Map<number, Map<number, { readonly status: string; readonly is_member?: boolean }>>();
  /** A migrated chat's old id → its supergroup's id. */
  const migrations = new Map<number, number>();

  const queueOf = (id: number): Record<string, unknown>[] => {
    let queue = queues.get(id);
    if (!queue) {
      queue = [];
      queues.set(id, queue);
    }
    return queue;
  };

  const emptyWebhook = (): FakeWebhook => ({
    url: "",
    secretToken: undefined,
    allowedUpdates: undefined,
    maxConnections: undefined,
    dropPendingUpdates: undefined,
    lastErrorDate: undefined,
    lastErrorMessage: undefined,
  });
  const webhookOf = (id: number): FakeWebhook => {
    let webhook = webhooks.get(id);
    if (!webhook) {
      webhook = emptyWebhook();
      webhooks.set(id, webhook);
    }
    return webhook;
  };

  const respond = (response: ServerResponse, status: number, body: unknown): void => {
    response.statusCode = status;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(body));
  };
  const refuse = (response: ServerResponse, status: number, description: string, parameters?: object): void =>
    respond(response, status, {
      ok: false,
      error_code: status,
      description,
      ...(parameters === undefined ? {} : { parameters }),
    });

  /** Set by `failEveryCall`: every call answers this until `resetCalls`. */
  let everyCallFails: ScriptedFailure | undefined;

  const takeFailure = (method: string): ScriptedFailure | undefined => {
    if (everyCallFails !== undefined) return everyCallFails;
    const index = failures.findIndex((entry) => entry.method === undefined || entry.method === method);
    if (index < 0) return undefined;
    const [taken] = failures.splice(index, 1);
    return taken?.failure;
  };

  const answer = (bot: FakeBot, method: string, params: Record<string, unknown>, response: ServerResponse, responseFault?: "dropAfterApply" | "malformedAfterApply"): void => {
    switch (method) {
      case "getFile": {
        const file = files.get(`${bot.id}:${String(params.file_id)}`);
        return file ? respond(response, 200, { ok: true, result: { file_id: params.file_id,
          file_unique_id: file.uniqueId, file_path: file.path, file_size: file.reportedSize } })
          : refuse(response, 400, "Bad Request: file unavailable");
      }
      case "downloadFile": {
        const file = [...files.entries()].find(([key, file]) => key.startsWith(`${bot.id}:`) && file.path === params.path)?.[1];
        if (!file) return refuse(response, 404, "Not Found");
        response.setHeader("content-type", file.mime ?? "application/octet-stream");
        response.end(file.bytes);
        return;
      }
      case "getMe":
        return respond(response, 200, {
          ok: true,
          result: {
            id: bot.id,
            is_bot: bot.isBot,
            first_name: bot.firstName,
            username: bot.username,
            can_join_groups: bot.canJoinGroups,
            can_read_all_group_messages: bot.canReadAllGroupMessages,
            supports_inline_queries: false,
          },
        });
      case "getWebhookInfo": {
        const webhook = webhookOf(bot.id);
        return respond(response, 200, {
          ok: true,
          result: {
            url: webhook.url,
            has_custom_certificate: false,
            pending_update_count: queueOf(bot.id).length,
            max_connections: webhook.maxConnections ?? 40,
            ...(webhook.allowedUpdates === undefined ? {} : { allowed_updates: webhook.allowedUpdates }),
            ...(webhook.lastErrorDate === undefined ? {} : { last_error_date: webhook.lastErrorDate }),
            ...(webhook.lastErrorMessage === undefined ? {} : { last_error_message: webhook.lastErrorMessage }),
          },
        });
      }
      case "setWebhook": {
        if (typeof params.url !== "string") return refuse(response, 400, "Bad Request: bad webhook: URL is empty");
        webhooks.set(bot.id, {
          ...emptyWebhook(),
          url: params.url,
          secretToken: typeof params.secret_token === "string" ? params.secret_token : undefined,
          allowedUpdates: Array.isArray(params.allowed_updates) ? (params.allowed_updates as string[]) : undefined,
          maxConnections: typeof params.max_connections === "number" ? params.max_connections : undefined,
          dropPendingUpdates: typeof params.drop_pending_updates === "boolean" ? params.drop_pending_updates : undefined,
        });
        if (params.drop_pending_updates === true) queueOf(bot.id).length = 0;
        if (responseFault === "dropAfterApply") {response.destroy(); return;}
        if (responseFault === "malformedAfterApply") return respond(response, 200, "incomplete");
        return respond(response, 200, { ok: true, result: true, description: "Webhook was set" });
      }
      case "deleteWebhook":
        webhooks.set(bot.id, emptyWebhook());
        if (params.drop_pending_updates === true) queueOf(bot.id).length = 0;
        if (responseFault === "dropAfterApply") {response.destroy(); return;}
        if (responseFault === "malformedAfterApply") return respond(response, 200, "incomplete");
        return respond(response, 200, { ok: true, result: true, description: "Webhook was deleted" });
      case "getChatMember":
      case "leaveChat": {
        const chatId = params.chat_id;
        if (typeof chatId !== "number") return refuse(response, 400, "Bad Request: chat not found");
        const migratedTo = migrations.get(chatId);
        if (migratedTo !== undefined) {
          return refuse(response, 400, "Bad Request: group chat was upgraded to a supergroup chat", {
            migrate_to_chat_id: migratedTo,
          });
        }
        if (method === "leaveChat") return respond(response, 200, { ok: true, result: true });
        const userId = params.user_id;
        if (typeof userId !== "number") return refuse(response, 400, "Bad Request: invalid user_id specified");
        const member = members.get(chatId)?.get(userId) ?? { status: "left" };
        return respond(response, 200, {
          ok: true,
          result: { ...member, user: { id: userId, is_bot: false, first_name: "Member" } },
        });
      }
      default:
        return refuse(response, 404, "Not Found");
    }
  };

  const server: Server = createServer((request, response) => {
    void (async () => {
      const raw = await readBody(request);
      const binary = /^\/file\/bot([^/]+)\/(.+)$/.exec(request.url ?? "");
      const match = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(request.url ?? "");
      if ((request.method !== "POST" || !match) && (request.method !== "GET" || !binary)) return refuse(response, 404, "Not Found");
      const token = (binary ?? match)?.[1] ?? "";
      const method = binary ? "downloadFile" : match?.[2] ?? "";
      tokensSeen.add(token);

      let params: Record<string, unknown> = {};
      try {
        params = raw === "" ? {} : (JSON.parse(raw) as Record<string, unknown>);
      } catch {
        return refuse(response, 400, "Bad Request: can't parse JSON");
      }
      if (binary) params.path = binary[2];

      const bot = [...bots.values()].find((candidate) => candidate.token === token);
      calls.push({ botId: bot?.id ?? null, method, params: binary ? {} : params, via: "http" });

      const holdIndex = holds.findIndex((hold) => hold.method === method);
      if (holdIndex >= 0) {
        const [hold] = holds.splice(holdIndex, 1);
        hold?.arrived();
        await hold?.released;
      }

      const failure = takeFailure(method);
      if (failure?.kind === "body") return respond(response, 200, failure.body);
      if (failure?.kind === "redirect") {
        response.writeHead(302, { location: failure.location }); response.end(); return;
      }
      if (failure?.kind === "drop") {
        request.socket.destroy();
        return;
      }
      if (failure?.kind === "status") return refuse(response, failure.status, failure.description, failure.parameters);
      if (failure?.kind === "html") {
        response.statusCode = failure.status;
        response.setHeader("content-type", "text/html");
        response.end(`<html><head><title>${failure.status} Bad Gateway</title></head><body>nginx</body></html>`);
        return;
      }

      if (!bot) return refuse(response, 401, "Unauthorized");
      if (!SERVED_METHODS.has(method)) return refuse(response, 404, "Not Found");
      if (failure?.kind === "okFalse") return respond(response, 200, { ok: false, description: "scripted" });
      return answer(bot, method, params, response, failure?.kind === "dropAfterApply" || failure?.kind === "malformedAfterApply" ? failure.kind : undefined);
    })();
  });

  /** Telegram creating one update for a bot: a fresh `update_id`, at the back of its queue. */
  const enqueue = (botId: number, update: Readonly<Record<string, unknown>>): number => {
    if (!bots.has(botId)) throw new Error(`the fake Telegram has no bot ${botId}`);
    nextUpdateId += 1;
    queueOf(botId).push({ update_id: nextUpdateId, ...update });
    return nextUpdateId;
  };

  /** One POST to where the bot's webhook is registered, as registered, via the test's route. */
  const postToWebhook = (botId: number, body: string | Uint8Array): Promise<Response> => {
    const webhook = webhookOf(botId);
    if (webhook.url === "") throw new Error(`bot ${botId} has no webhook to deliver to`);
    const registered = new URL(webhook.url);
    const base = routes.get(registered.origin);
    if (base === undefined) {
      throw new Error(`no route for ${registered.origin} — call routeWebhooks(publicOrigin, localBaseUrl) first`);
    }
    return fetch(`${base}${registered.pathname}${registered.search}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(webhook.secretToken === undefined ? {} : { "x-telegram-bot-api-secret-token": webhook.secretToken }),
      },
      body,
    });
  };

  /** A method in a `2xx` answer's body, logged as Telegram would act on it. */
  const recordAnswer = (botId: number, body: string): void => {
    if (body === "") return;
    let answer: unknown;
    try {
      answer = JSON.parse(body);
    } catch {
      return;
    }
    if (typeof answer !== "object" || answer === null || Array.isArray(answer)) return;
    const { method, ...params } = answer as Record<string, unknown>;
    if (typeof method === "string") calls.push({ botId, method, params, via: "webhook-response" });
  };

  /** One delivery attempt of one pending update; it leaves the queue only on a `2xx`. */
  const deliverOne = async (botId: number, update: Record<string, unknown>): Promise<number> => {
    const response = await postToWebhook(botId, JSON.stringify(update));
    const body = await response.text();
    if (response.status >= 200 && response.status < 300) {
      recordAnswer(botId, body);
      const queue = queueOf(botId);
      const at = queue.indexOf(update);
      if (at >= 0) queue.splice(at, 1);
      delivered.push(update);
    } else {
      // What Telegram reports about a refused delivery; the wording is ours.
      const webhook = webhookOf(botId);
      webhook.lastErrorDate = Math.floor(Date.now() / 1000);
      webhook.lastErrorMessage = `Wrong response from the webhook: ${response.status} ${response.statusText}`;
    }
    return response.status;
  };

  const listener = await listenOnEphemeralPort(server, "the fake Telegram Bot API");
  const host = new URL(listener.url).host;

  return {
    setFile(botId, fileId, input) {
      files.set(`${botId}:${fileId}`, { uniqueId: input.uniqueId, bytes: input.bytes,
        path: input.path ?? `documents/file_${++nextFilePath}.bin`, reportedSize: input.reportedSize ?? input.bytes.byteLength, mime: input.mime });
    },
    replyNext(method, body) { failures.push({ method, failure: { kind: "body", body } }); },
    redirectNext(location) { failures.push({ method: "downloadFile", failure: { kind: "redirect", location } }); },
    endpoints: { botApiBaseUrl: listener.url },
    host,
    calls,
    addBot(input) {
      const bot: FakeBot = {
        id: input.id,
        username: input.username,
        firstName: input.firstName ?? input.username,
        isBot: true,
        canJoinGroups: input.canJoinGroups ?? true,
        canReadAllGroupMessages: input.canReadAllGroupMessages ?? true,
        token: mintToken(input.id),
      };
      bots.set(bot.id, bot);
      return bot;
    },
    bot(id) {
      const bot = bots.get(id);
      if (!bot) throw new Error(`the fake Telegram has no bot ${id}`);
      return bot;
    },
    webhook: (id) => ({ ...webhookOf(id) }),
    takeWebhook(id, url, secretToken) {
      webhooks.set(id, { ...emptyWebhook(), url, secretToken });
    },
    clearWebhook(id) {
      webhooks.set(id, emptyWebhook());
    },
    revoke(id) {
      const bot = bots.get(id);
      if (!bot) throw new Error(`the fake Telegram has no bot ${id}`);
      bot.token = mintToken(id);
      webhooks.set(id, emptyWebhook());
      queueOf(id).length = 0;
      return bot.token;
    },
    post(botId, update) {
      const [type] = Object.keys(update);
      if (type === undefined) throw new Error("an update names its type: {message: …}, {edited_message: …}, …");
      const subscribed = webhookOf(botId).allowedUpdates ?? DEFAULT_UPDATE_TYPES;
      if (!subscribed.includes(type)) return undefined;
      return enqueue(botId, update);
    },
    postUnderPreviousList: (botId, update) => enqueue(botId, update),
    pending: (botId) => queueOf(botId).map((update) => ({ ...update })),
    async deliverPending(botId) {
      if (webhookOf(botId).url === "") return [];
      const statuses: number[] = [];
      // A snapshot: what is delivered now is what was pending when the attempt began, oldest first.
      for (const update of [...queueOf(botId)]) statuses.push(await deliverOne(botId, update));
      return statuses;
    },
    async deliverPendingConcurrently(botId) {
      if (webhookOf(botId).url === "") return [];
      return Promise.all([...queueOf(botId)].map((update) => deliverOne(botId, update)));
    },
    async deliverRaw(botId, body) {
      const response = await postToWebhook(botId, body);
      const answer = await response.text();
      if (response.status >= 200 && response.status < 300) recordAnswer(botId, answer);
      return { status: response.status, body: answer };
    },
    redeliver(botId, updateId) {
      const update = delivered.find((candidate) => candidate.update_id === updateId);
      if (!update) throw new Error(`the fake Telegram never delivered update ${updateId}`);
      queueOf(botId).push({ ...update });
    },
    routeWebhooks(publicOrigin, localBaseUrl) {
      routes.set(new URL(publicOrigin).origin, localBaseUrl.replace(/\/$/, ""));
    },
    callsTo: (method) => calls.filter((call) => call.method === method),
    failNext(input) {
      failures.push({
        method: input.method,
        failure: {
          kind: "status",
          status: input.status,
          description: input.description ?? `scripted ${input.status}`,
          ...(input.parameters === undefined ? {} : { parameters: input.parameters }),
        },
      });
    },
    throttle(input) {
      failures.push({
        method: input.method,
        failure: {
          kind: "status",
          status: 429,
          description: `Too Many Requests: retry after ${input.retryAfter}`,
          parameters: { retry_after: input.retryAfter },
        },
      });
    },
    htmlError(status, method) {
      failures.push({ method, failure: { kind: "html", status } });
    },
    okFalseOn200(method) {
      failures.push({ method, failure: { kind: "okFalse" } });
    },
    dropConnection(method) {
      failures.push({ method, failure: { kind: "drop" } });
    },
    loseWebhookResponse(method) {
      failures.push({method, failure: {kind: "dropAfterApply"}});
    },
    malformWebhookResponse(method) {
      failures.push({method, failure: {kind: "malformedAfterApply"}});
    },
    failEveryCall(status) {
      everyCallFails = { kind: "status", status, description: `scripted ${status}` };
    },
    holdNext(method) {
      let arrived = (): void => undefined;
      let release = (): void => undefined;
      const reached = new Promise<void>((resolve) => {
        arrived = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      holds.push({ method, arrived, released });
      return { reached, release };
    },
    setMember(chatId, userId, member) {
      let chat = members.get(chatId);
      if (!chat) {
        chat = new Map();
        members.set(chatId, chat);
      }
      chat.set(userId, member);
    },
    migrateChat(oldChatId, newChatId) {
      migrations.set(oldChatId, newChatId);
      // Members move with the group: the supergroup answers as the
      // old chat did, for everyone scripted there and not scripted in the supergroup since.
      const moved = members.get(oldChatId);
      if (moved === undefined) return;
      const into = members.get(newChatId) ?? new Map<number, { readonly status: string; readonly is_member?: boolean }>();
      for (const [userId, member] of moved) if (!into.has(userId)) into.set(userId, member);
      members.set(newChatId, into);
    },
    sawTokenInPath: (token) => tokensSeen.has(token),
    resetCalls() {
      calls.length = 0;
      failures.length = 0;
      everyCallFails = undefined;
      holds.length = 0;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
