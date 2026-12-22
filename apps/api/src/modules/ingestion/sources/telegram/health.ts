import type { SourceSession } from "../../source-session.js";
import { TelegramBotUnidentifiable, WebhookNotOurs } from "./errors.js";
import { PRIVACY_MODE_ON } from "./install.js";
import {
  type BotUser,
  type BotWebhookInfo,
  DESCRIPTION_LIMIT,
  type TelegramEndpoints,
  callBotApi,
} from "./telegram-api.js";

/**
 * ⚠⚠ **The health pair: the two calls every read opens with**.
 *
 * Rendering reads our own store and asks Telegram nothing, so a dead token or a webhook taken away
 * would never be noticed by the work a read does. So a read asks on purpose, before it renders:
 *
 * 1. **`getWebhookInfo`**. A `401` is the token dead (`credentialStale`, not renewable, so the
 *    Connection is `needs_reconnect` on the first one). A URL that is not **exactly** this server's
 *    webhook URL — empty, another service's, or this server's under an old public origin — is
 *    {@link WebhookNotOurs}, `needsReconnect`, its reason naming the host only.
 * 2. **`getMe`**, only once the webhook is ours: the username (which every path is built from), and
 *    the two flags.
 * 3. **The facts are recorded** on the bot row, in one short write, and **`privacy_mode_on` is raised
 *    when the privacy flag is not true** — so the notice clears itself at the first read after privacy
 *    mode is turned off, when this read lands and its notices replace the stored ones.
 *
 * Any other failure fails the read: the health pair is **not** isolated, because rendering anyway would
 * silence the only call that notices a dead token. Either way nothing renders and the cursor is kept,
 * and the webhook goes on storing whatever Telegram still delivers.
 *
 * ⚠ **A read never calls `setWebhook` or `deleteWebhook`**, not even to repair our own stale webhook: a
 * re-set mints a webhook secret, which only a person pasting the token may cause.
 */
export async function checkBotHealth(
  session: SourceSession,
  endpoints: TelegramEndpoints,
  ourWebhookUrl: string | undefined,
): Promise<void> {
  const webhook = await callBotApi<BotWebhookInfo>(session, endpoints, "getWebhookInfo");
  const registered = typeof webhook.url === "string" && webhook.url !== "" ? webhook.url : null;
  // Exactly, as a string: `setWebhook` is only ever given `ourWebhookUrl`, byte for byte. With no public
  // origin configured there is no URL of ours, and whatever Telegram holds is not it.
  if (registered === null || ourWebhookUrl === undefined || registered !== ourWebhookUrl) {
    throw new WebhookNotOurs(registered);
  }

  const me = await callBotApi<BotUser>(session, endpoints, "getMe");
  const bot = identifiedBot(me);

  await session.received().recordBotHealth({
    botUsername: bot.username,
    canReadAllGroupMessages: booleanOrNull(me.can_read_all_group_messages),
    canJoinGroups: booleanOrNull(me.can_join_groups),
    pendingUpdateCount: integerOrNull(webhook.pending_update_count),
    lastWebhookErrorAt: dateOrNull(webhook.last_error_date),
    // Clipped as a description is: Telegram's sentence, bounded, because it is stored and may be shown.
    lastWebhookErrorMessage:
      typeof webhook.last_error_message === "string" ? webhook.last_error_message.slice(0, DESCRIPTION_LIMIT) : null,
  });
  judgePrivacyMode(session, me);
}

/**
 * **The bot's id and username from a `getMe` answer** — or {@link TelegramBotUnidentifiable}, which no
 * documented answer produces and which must not become an empty account or path segment. The connect
 * probe and every read identify the bot by this one rule.
 */
export function identifiedBot(me: BotUser): { readonly id: number; readonly username: string } {
  if (!Number.isSafeInteger(me.id) || me.id <= 0 || typeof me.username !== "string" || me.username === "") {
    throw new TelegramBotUnidentifiable();
  }
  return { id: me.id, username: me.username };
}

/**
 * **Privacy mode on is a notice, never a refusal**: raised whenever `getMe`
 * does not say the bot reads every group message — by the connect probe and by every read alike, so the
 * two cannot judge the same bot differently.
 */
export function judgePrivacyMode(session: SourceSession, me: BotUser): void {
  if (me.can_read_all_group_messages !== true) session.raiseNotice(PRIVACY_MODE_ON);
}

function booleanOrNull(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function integerOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Telegram's `date`: Unix seconds. Zero and anything else unusable is no date at all. */
function dateOrNull(value: unknown): Date | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? new Date(value * 1000) : null;
}
