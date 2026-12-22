import type { SourceSession } from "../../source-session.js";
import { HttpResponseError } from "../../transport.js";

/**
 * **The Bot API client: one function, and every failure becomes one error**.
 *
 * A thin wrapper over `session.http()` and nothing more: no retry (the runtime's), no budget (the
 * transport's), no interpretation (`errors.ts`'s). What it owns is the shape of a Bot API call — a
 * JSON `POST` to `<base>/<method>` answered by `{ok, result}` — and the one conversion every caller
 * needs: a transport `HttpResponseError`, a `2xx` whose `ok` is not true, and a `2xx` that does not
 * parse are all a {@link BotApiError}, which is what the classifier reads.
 *
 * ## ⚠ It addresses the tokenless URL, and never holds or prints one
 *
 * The Bot API wants the token in the path (`/bot<token>/getMe`). The plugin never holds the token —
 * the session hides it — so this file addresses `https://api.telegram.org/getMe` and the
 * `telegramPairing` signer in `credential-authorizer.ts`, the only place under `src/` that writes the
 * token's path prefix, rewrites the path on the way out. The budget, its `429` line, the transport's
 * errors and every classifier therefore see only the tokenless URL.
 *
 * ## The two Telegram answers this file reads, and nothing it guesses
 *
 * `description` is kept (truncated to 200 characters) only so a reason can quote it; nothing
 * branches on it. `parameters.retry_after` and `parameters.migrate_to_chat_id` are the two documented
 * machine-readable parameters, and they are what a classifier may branch on besides the status.
 */

/** Where the Bot API lives. A local Bot API server has another base; the path must stay empty. */
export interface TelegramEndpoints {
  readonly botApiBaseUrl: string;
}

export const TELEGRAM_ENDPOINTS: TelegramEndpoints = { botApiBaseUrl: "https://api.telegram.org" };

/**
 * How much of a Telegram `description` a reason may quote — and of any sentence of Telegram's we keep.
 * Bounded, because it reaches a log line or a row.
 */
export const DESCRIPTION_LIMIT = 200;

/**
 * ⚠ **A Bot API call that did not succeed** — the one error `errors.ts` classifies, carrying what
 * Telegram said and nothing about the request beyond its method.
 *
 * `status` is the HTTP status, which the classifier trusts over `errorCode` (Telegram documents the
 * latter as *"subject to change"*). `description` is Telegram's own words, truncated, or a fixed
 * phrase when the body was not Bot API JSON (an HTML `502` from a proxy).
 */
export class BotApiError extends Error {
  readonly providerRejected: boolean;
  readonly method: string;
  readonly status: number;
  readonly errorCode: number | undefined;
  readonly description: string;
  readonly retryAfterSeconds: number | undefined;
  readonly migrateToChatId: number | undefined;

  constructor(input: {
    readonly providerRejected?: boolean;
    readonly method: string;
    readonly status: number;
    readonly errorCode?: number | undefined;
    readonly description: string;
    readonly retryAfterSeconds?: number | undefined;
    readonly migrateToChatId?: number | undefined;
  }) {
    const description = input.description.slice(0, DESCRIPTION_LIMIT);
    super(
      `Telegram answered ${input.method} ${input.status}` +
        `${input.errorCode === undefined ? "" : ` (error_code ${input.errorCode})`}: ${description}`,
    );
    this.name = "BotApiError";
    this.providerRejected = input.providerRejected === true;
    this.method = input.method;
    this.status = input.status;
    this.errorCode = input.errorCode;
    this.description = description;
    this.retryAfterSeconds = input.retryAfterSeconds;
    this.migrateToChatId = input.migrateToChatId;
  }
}

/** The Bot API's envelope. Every field optional: a body is parsed, never trusted. */
interface BotApiEnvelope {
  readonly ok?: unknown;
  readonly result?: unknown;
  readonly error_code?: unknown;
  readonly description?: unknown;
  readonly parameters?: { readonly retry_after?: unknown; readonly migrate_to_chat_id?: unknown };
}

/** What `getMe` answers — the fields the connect probe and a read's health check use. */
export interface BotUser {
  readonly id: number;
  readonly is_bot: boolean;
  readonly first_name: string;
  readonly username?: string;
  readonly can_join_groups?: boolean;
  readonly can_read_all_group_messages?: boolean;
}

/** What `getWebhookInfo` answers. `url` is empty when no webhook is set. */
export interface BotWebhookInfo {
  readonly url: string;
  readonly pending_update_count?: number;
  readonly last_error_date?: number;
  readonly last_error_message?: string;
}

function envelopeOf(text: string): BotApiEnvelope | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null ? (parsed as BotApiEnvelope) : undefined;
  } catch {
    return undefined;
  }
}

function integerOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

function errorFromEnvelope(method: string, status: number, envelope: BotApiEnvelope | undefined): BotApiError {
  return new BotApiError({
    method,
    providerRejected: envelope?.ok === false && envelope.result === undefined && Number.isInteger(envelope.error_code)
      && Number(envelope.error_code) >= 400 && Number(envelope.error_code) < 500 && envelope.error_code !== 408,
    status,
    errorCode: integerOrUndefined(envelope?.error_code),
    description: typeof envelope?.description === "string" ? envelope.description : "(no Bot API body)",
    retryAfterSeconds: integerOrUndefined(envelope?.parameters?.retry_after),
    migrateToChatId: integerOrUndefined(envelope?.parameters?.migrate_to_chat_id),
  });
}

/**
 * **One Bot API call.** `POST <base>/<method>` with a JSON body; answers `result` or throws a
 * {@link BotApiError}. Transport failures that are not a response at all (a dropped socket, a timeout,
 * a refused host) pass through as the transport threw them — the classifier names each.
 */
export async function callBotApi<T>(
  session: SourceSession,
  endpoints: TelegramEndpoints,
  method: string,
  params: Readonly<Record<string, unknown>> = {},
  options: { readonly timeoutMs?: number } = {},
): Promise<T> {
  let text: string;
  let status: number;
  try {
    const response = await session.http().send({
      method: "POST",
      url: `${endpoints.botApiBaseUrl}/${method}`,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(params),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });
    text = response.text();
    status = response.status;
  } catch (error) {
    // A status the transport refused (≥ 300) still carries Telegram's own body, which is where the
    // error code and the two parameters are — so it is read, not discarded.
    if (error instanceof HttpResponseError) {
      throw errorFromEnvelope(method, error.response.status, envelopeOf(error.response.text()));
    }
    throw error;
  }

  const envelope = envelopeOf(text);
  // ⚠ A `2xx` is not success until the body says so: `ok` not true, or a body that is not the
  // envelope at all, must never read as an answer.
  if (envelope === undefined || envelope.ok !== true) throw errorFromEnvelope(method, status, envelope);
  return envelope.result as T;
}
