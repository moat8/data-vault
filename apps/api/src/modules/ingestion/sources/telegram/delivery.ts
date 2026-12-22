import { TELEGRAM_WEBHOOK_PATH } from "@moat8/contract";
import type { PushDelivery } from "../../source-plugin.js";
import { PushRegistrationRejected } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { BotApiError, type BotWebhookInfo, type TelegramEndpoints, callBotApi } from "./telegram-api.js";

/**
 * **How Telegram is pointed at this server** — the `pushOnly` arm's delivery.
 *
 * Three provider calls and two constants. Every write that points a bot here happens through
 * {@link register}, which the connect path calls outside SQL transactions with sealed recovery; a read never
 * calls it, so a webhook that is not ours is repaired only by a person pasting the token. The
 * one write that points it away is `unregister`, which only a committed disconnect calls.
 */

/**
 * ⚠ **The update types Telegram delivers, passed explicitly on every `setWebhook`**.
 *
 * Explicitly, because Telegram keeps a previous holder's list across `deleteWebhook`, so
 * an omitted list would inherit whatever the last service asked for. A release that changes it ships
 * its own re-registration step (spec Further Notes, *Operator notes*).
 */
export const TELEGRAM_ALLOWED_UPDATES = ["message", "edited_message", "my_chat_member", "chat_member"] as const;

/**
 * The ports Telegram's `setWebhook` accepts, and only over HTTPS [Bot API, *setWebhook*]. `""` is the
 * `URL` API's spelling of `https:`'s default port, 443.
 */
const WEBHOOK_PORTS: ReadonlySet<string> = new Set(["", "443", "80", "88", "8443"]);

/** How long one registration request may take before its outcome requires recovery. */
const SET_WEBHOOK_TIMEOUT_MS = 10_000;

/** How long a disconnect's `deleteWebhook` may take; the caller bounds both of its calls at ten seconds. */
const DELETE_WEBHOOK_TIMEOUT_MS = 5_000;

export function telegramDelivery(endpoints: TelegramEndpoints): PushDelivery {
  return {
    endpointPath: TELEGRAM_WEBHOOK_PATH,
    acceptsOrigin: (origin: URL): boolean => origin.protocol === "https:" && WEBHOOK_PORTS.has(origin.port),
    /** One `getWebhookInfo`: the URL Telegram delivers to now, or `null` when it delivers nowhere. */
    registeredEndpoint: async (session: SourceSession): Promise<string | null> => {
      const info = await callBotApi<BotWebhookInfo>(session, endpoints, "getWebhookInfo");
      if (typeof info?.url !== "string") throw new Error("Telegram webhook location was not confirmed");
      return info.url !== "" ? info.url : null;
    },
    /**
     * One `setWebhook`. So Telegram's default of forty stands.
     */
    register: async (session: SourceSession, to: { readonly endpoint: string; readonly secret: string }) => {
      try {
      const confirmed = await callBotApi<true>(
        session,
        endpoints,
        "setWebhook",
        {
          url: to.endpoint,
          secret_token: to.secret,
          allowed_updates: TELEGRAM_ALLOWED_UPDATES,
          drop_pending_updates: false,
        },
        { timeoutMs: SET_WEBHOOK_TIMEOUT_MS },
      );
      if (confirmed !== true) throw new Error("Telegram registration was not confirmed");
      } catch (cause) {
        if (cause instanceof BotApiError && cause.providerRejected && cause.status < 500 && cause.status !== 408 && cause.errorCode !== 408) throw new PushRegistrationRejected(cause);
        throw cause;
      }
    },
    /**
     * One `deleteWebhook`. `drop_pending_updates: true`, because
     * what Telegram queued was on its way to an archive the disconnect has just deleted, and it must not
     * land in whatever holds the bot next; only what is queued at this moment is dropped. The caller
     * decides *whether* — only after the disconnect commits, and only when the webhook is ours.
     */
    unregister: async (session: SourceSession, options) => {
      const confirmed = await callBotApi<true>(
        session,
        endpoints,
        "deleteWebhook",
        { drop_pending_updates: options?.preservePendingUpdates !== true },
        { timeoutMs: DELETE_WEBHOOK_TIMEOUT_MS },
      );
      if (confirmed !== true) throw new Error("Telegram unregistration was not confirmed");
    },
  };
}
