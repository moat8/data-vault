import { telegramInstructions } from "./instructions.js";
import type { Converter } from "../../../../platform/converter/index.js";
import { TELEGRAM_WEBHOOK_PATH } from "@moat8/contract";
import type { RequestBudgetDeclarations } from "../../request-budget.js";
import { type ProviderAccount, type SourcePlugin, defineSourcePlugin, pushEndpointUrl } from "../../source-plugin.js";
import type { SourceSession } from "../../source-session.js";
import { type BotUser, BotApiError, TELEGRAM_ENDPOINTS, type TelegramEndpoints, callBotApi } from "./telegram-api.js";
import { TELEGRAM_SOURCE_TYPE, telegramConfigSchema } from "./config.js";
import { telegramDelivery } from "./delivery.js";
import { BotCannotJoinGroups, BotTokenIsNotABot, BotTokenNotAccepted, classifyTelegramError } from "./errors.js";
import { telegramExtractor } from "./extractor.js";
import { identifiedBot, judgePrivacyMode } from "./health.js";
import { BOTFATHER_URL, TELEGRAM_INSTALL, TELEGRAM_NOTICES } from "./install.js";
import { type TelegramGroupCalls, telegramGroupCalls } from "./membership.js";
import { normalizeTelegramEntity } from "./normalizer.js";
import { TELEGRAM_GROUP_LIST_WORDS } from "./group-list.js";
import { TELEGRAM_PAIRING_WORDS } from "./pairing.js";
import type { TelegramRaw } from "./raw.js";

/**
 * **Telegram: group chats a bot the person owns is in, pushed to us rather than read**. What each slot **is** lives in the
 * module beside it; what is written here is the declaration and the reason it takes that value.
 *
 * ## What is structurally new here
 *
 * 1. **The first push Source.** Telegram delivers each group message to our webhook once, and a bot
 *    cannot read history or fetch a message again — so the enumeration is `pushOnly`, carrying the
 *    delivery the connect path registers, and what the server does not keep on arrival is gone.
 * 2. **The token belongs in the path.** `telegramPairing` signs by rewriting the request path to the
 *    Bot API's token form; this plugin addresses the tokenless URL and never holds the token.
 * 3. **One bot, one Connection, server-wide.** A bot delivers to one webhook, so the connect path
 *    refuses a bot already connected in another Vault; that rule is the Connections
 *    module's, written for any push Source, and nothing here enforces it.
 *
 * 4. **The Extractor reads our database, not the provider.** The webhook stores each message sealed
 *    (`connections/telegram-webhook.service.ts`); a read renders the days that changed from that
 *    store, through the session's received-content adapter.
 *
 * ## ⚠ What this build does not do yet
 *
 * The connect half, the first path from a delivered message to a day file on a Device, guide metadata that maps the bot's groups, the health pair that opens every
 * read with its privacy notice, pairing by a one-time link  and the owner gate's
 * waiting groups and free signals  and a stranger's group checked at once by
 * the webhook, left only on proof, and
 * the read's gate pass with the switch that governs it  are built: the owner
 * gate is whole.
 */

/**
 * ⚠ **The disconnect note, the spec's words verbatim**.
 *
 * The dialog keeps its generic first sentence — the files are deleted, and go from your computers on
 * their next sync — and this replaces the two clauses that are false here: nothing can be downloaded
 * again, and the disconnect does change something in Telegram (our webhook, when it is still ours).
 * It says the bot stays in its groups, because the disconnect never calls `leaveChat`. Provisional
 * until the owner's final copy pass, like the rest of the spec's *Copy*.
 */
export const TELEGRAM_DISCONNECT_NOTE =
  "Moat8 also deletes every message it has kept from this bot's groups. Telegram will not send them again, so " +
  "connecting this bot later starts from nothing. Copy the folder from your computer first if you want to keep " +
  "it. The bot stays in your groups — remove it there if you no longer want it. If its delivery still points at " +
  "Moat8, Moat8 removes it; nothing else changes in Telegram.";

/**
 * ⚠ **The repair note, the spec's words verbatim**. Shown under the card's *reconnect needed* line and in the repair panel. A revoked token's webhook is gone, and what is posted
 * until the new token is pasted is lost, not kept for a day. Provisional until the owner's copy pass.
 */
export const TELEGRAM_REPAIR_NOTE = "Messages sent to your groups are being lost until you paste the bot's new token.";

// Re-exported so everything about this Source is reachable from the file that names it.
export type { TelegramRaw } from "./raw.js";
export { TELEGRAM_ENDPOINTS } from "./telegram-api.js";
export { TELEGRAM_SOURCE_TYPE, telegramConfigSchema } from "./config.js";
// Defined in `errors.ts` so the classifier can name it without an import cycle.
export { TelegramBotUnidentifiable } from "./errors.js";

/**
 * **One bare-host declaration**: quota
 * `telegram-bot-api`, burst 20, refill 600 a minute (ten a second, a third of Telegram's documented
 * send ceiling), cost 1, no lanes.
 *
 * Telegram meters per bot, and one bot is one Connection server-wide, so the bucket keyed by the bot
 * id is exactly Telegram's own meter. Expected load: two calls per read plus the gate's due checks;
 * three at connect. Telegram's `retry_after` is the backstop, taken verbatim.
 */
function telegramBudget(endpoints: TelegramEndpoints): RequestBudgetDeclarations {
  return {
    [new URL(endpoints.botApiBaseUrl).host]: {
      quota: "telegram-bot-api",
      capacity: 20,
      refillPerMinute: 600,
      costPerCall: 1,
    },
  };
}

/**
 * ⚠ **Where the plugin keeps its owner-gate calls**. a member of the Telegram plugin's own value that is
 * **no slot of the port**. Why on the value at all: the webhook's gate check must call the Bot
 * API **the registered plugin was built against**, and the endpoints live only in the plugin's closure —
 * a second copy, typed into the webhook, would be a second place they could disagree. A symbol, so no
 * other key can collide with it and a copy of the value (`{...plugin }`) keeps it. Rejected: a sixth
 * member on the Source-agnostic push delivery, and deriving the endpoints
 * from `apiHosts` (a host carries no scheme).
 */
const GROUP_CALLS = Symbol("telegram.groupCalls");

/** The Telegram plugin: the port's slots, and its owner-gate calls beside them. */
export type TelegramSourcePlugin = SourcePlugin<typeof telegramConfigSchema, TelegramRaw> & {
  readonly [GROUP_CALLS]: TelegramGroupCalls;
};

/**
 * **The owner gate's two calls of a registered plugin**, bound to its endpoints  —
 * `undefined` for any plugin that is not Telegram's.
 */
export function telegramGroupCallsOf(plugin: SourcePlugin): TelegramGroupCalls | undefined {
  return (plugin as Partial<Pick<TelegramSourcePlugin, typeof GROUP_CALLS>>)[GROUP_CALLS];
}

/**
 * **The plugin, built against a set of endpoints** — the Bot API's, or a test's fake Bot API. An Extractor nailed to `api.telegram.org`
 * cannot be driven by anything short of a live bot. `apiHosts` and the budget key are derived from the
 * same value, so the transport's allowlist and the bucket cannot be pointed at two places.
 */
export function defineTelegramSource(
  endpoints: TelegramEndpoints = TELEGRAM_ENDPOINTS,
  /**
   * **This server's public origin**, which the read compares Telegram's registered webhook against: the webhook is ours only when it is exactly
   * `<origin>/api/telegram/webhook`, the URL the connect path registered. `SourceCatalog` passes
   * `PUBLIC_ORIGIN`; without one there is no URL of ours, and every read says the webhook is not ours —
   * which is also what an origin change does to every Telegram Connection.
   */
  publicOrigin?: string,
  converter?: Converter,
  /** `DAYS_PER_PASS` (`pass-bound.ts`) unless a test asks for a smaller pass, so a bound shows in a dozen days. */
  options: { readonly daysPerPass?: number } = {},
): TelegramSourcePlugin {
  const base = new URL(endpoints.botApiBaseUrl);
  const ourWebhookUrl = publicOrigin === undefined ? undefined : pushEndpointUrl(TELEGRAM_WEBHOOK_PATH, publicOrigin);
  // ⚠ The signer rewrites the path to `/bot<token>` + the path this plugin addresses, which is the
  // Bot API's form only while the base carries no path of its own. Telegram's
  // cloud and a local Bot API server both have an empty one; anything else is refused here, at boot.
  if (base.pathname !== "/" || base.search !== "" || base.hash !== "") {
    throw new Error(
      `the Telegram Bot API base URL must be an origin with no path, query or fragment — ${base.origin} was given ` +
        "with more, and the token is written in front of the path",
    );
  }

  // The owner gate's calls, once: the read's gate pass and the webhook's check ask with the same pair.
  const groupCalls = telegramGroupCalls(endpoints);
  const plugin = defineSourcePlugin({
    sourceType: TELEGRAM_SOURCE_TYPE,

    /**
     * The name, the one line, and the guide the connect screen renders [spec Further Notes, *Copy*].
     * The blurb says what lands in the Vault and the one limit a person cannot guess: nothing from
     * before the bot joined. The disconnect note is what the dialog says in place of its two generic
     * clauses, which are false for a Source nothing can be fetched from again. The repair
     * note is what *reconnect needed* costs while it lasts. The pairing words are the
     * panel on the bot's page where the Owner links their own Telegram account; the group
     * list's are what that page says around the groups the bot has heard from.
     */
    display: {
      name: "Telegram",
      blurb: "Group chats your bot is in, saved as text files — from the moment it joins.",
      install: TELEGRAM_INSTALL,
      disconnectNote: TELEGRAM_DISCONNECT_NOTE,
      repairNote: TELEGRAM_REPAIR_NOTE,
      pairing: TELEGRAM_PAIRING_WORDS,
      admissions: TELEGRAM_GROUP_LIST_WORDS,
      notices: TELEGRAM_NOTICES,
    },

    /**
     * **A pasted bot token, signed into the path**. `connectVia`
     * answers `pasted_token` for this kind; there are no connect fields; the one host is the Bot
     * API's; and @BotFather is where the person manages the bot, which the disconnect answer names.
     */
    authKind: {
      kind: "telegramPairing",
      apiHosts: [base.host],
      permissionsUrl: BOTFATHER_URL,
    },

    configSchema: telegramConfigSchema,

    /**
     * Ordinary push parent streams walk bounded changed days and attachment debt, then acquire the
     * guide catalog. Addressed day/legacy README repair is provider-free; child repair uses the
     * same Runtime HTTP/Converter boundary as ordinary attachment processing.
     */
    extractor: telegramExtractor({ endpoints, ourWebhookUrl, groupCalls, ...(converter ? { converter } : {}), ...options }),
    /** One markdown file per conversation per UTC day; guide catalogs are separate from provider files. */
    instructions: telegramInstructions,
    normalizer: normalizeTelegramEntity,

    /**
     * ⚠⚠ **`pushOnly`, with its delivery**. Telegram tells us; we never walk — a bot has no
     * history to walk. Absence never grants whole-Connection deletion; accepted edits may retire
     * only their proved occurrence rows, while disconnect purges the entire Connection.
     */
    enumeration: { kind: "pushOnly", delivery: telegramDelivery(endpoints) },

    /** Day repair is provider-free; addressed child repair depends on a current scoped download witness. */
    prepare: "byObject",

    errorClassifier: classifyTelegramError,
    budget: telegramBudget(endpoints),

    /**
     * **One `getMe`, and it answers the bot**.
     *
     * - `account` is the **bot id**, which is also the token's prefix and Telegram's per-bot meter.
     * - `credentialOwner` is `null`: a bot token cannot name the human who holds it. The paired
     *   account is set after the connect and changes on re-pairing, so it is never the
     *   principal — a new token for the same bot must not be refused as another owner's.
     * - `accountName` is the bot's **username**, the same value the Vault path's bot segment carries,
     *   so the Connection is named after what the person will see on disk (as Slack's is named after
     *   its workspace), and the Telegram store keeps it for the bot's links.
     *
     * The refusals, before anything is written: a `404` here means Telegram did not accept the token
     * path; something that is not a bot; a bot with *Allow Groups* off, which could join no group.
     * Privacy mode on is **not** a refusal: it raises `privacy_mode_on`, which the connect writes with
     * the Connection and every read re-judges.
     */
    providerAccount: async (session: SourceSession): Promise<ProviderAccount> => {
      let bot: BotUser;
      try {
        bot = await callBotApi<BotUser>(session, endpoints, "getMe");
      } catch (error) {
        if (error instanceof BotApiError && error.status === 404) throw new BotTokenNotAccepted(error);
        throw error;
      }
      if (bot.is_bot !== true) throw new BotTokenIsNotABot();
      if (bot.can_join_groups !== true) throw new BotCannotJoinGroups();
      const { id, username } = identifiedBot(bot);
      judgePrivacyMode(session, bot);
      return { account: String(id), credentialOwner: null, accountName: username };
    },

    /** `null`: a bot cannot list the groups it is in, so there is nothing to pick from. */
    selection: null,

    /**
     * **A five-minute floor, no multiple**. A read renders what
     * changed in our own store, so its cost does not grow with the archive; the floor bounds how often
     * today's file is rewritten, which is what *new messages appear within about five minutes of a
     * sync* promises.
     */
    minReadInterval: { floorMs: 300_000, passMultiple: 0 },
    longReads: false,
    experimental: false,
  });
  return { ...plugin, [GROUP_CALLS]: groupCalls };
}

/**
 * **The plugin as declared, against Telegram's own Bot API** — what the catalog, the registry's teeth
 * and the declaration tests read.
 *
 * ⚠ **It is not the registered one.** `SourceCatalog` holds the only `register` call, and registers
 * `defineTelegramSource(TELEGRAM_ENDPOINTS, PUBLIC_ORIGIN)`, because a read needs this server's webhook
 * URL to tell whether the webhook is ours, and the origin is configuration. Registering this
 * constant would make every read answer that the webhook is not ours.
 */
export const telegramSource = defineTelegramSource();
