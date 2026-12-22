import { ReceivedStoreUnavailable, StoreDecryptionError } from "../../../connections/received-store.js";
import { UnusableCredential } from "../../credential-authorizer.js";
import type { SourceOutcome } from "../../source-outcome.js";
import { ResponseTooLarge } from "../../transport.js";
import type { ObjectRef } from "../../source-plugin.js";
import { BotApiError } from "./telegram-api.js";
import { TelegramAttachmentPending, TelegramAttachmentTooLarge } from "./download.js";
import { ConverterRefused, ConverterUnavailable } from "../../../../platform/converter/index.js";

/**
 * **Telegram's errors, as the runtime's outcomes**.
 *
 * The classifier branches on **the HTTP status, the method's scope and Telegram's two documented
 * parameters — never on `description`**, which only feeds the reason. It trusts the status over
 * `error_code`, which Telegram calls *"subject to change"*. Every reason reads
 * *Telegram answered <method> <status> (error_code N): <description> [<outcome>]*.
 *
 * ## The rows that decide a connect
 *
 * On the token routes the connect service maps `credentialStale` → `409 token_rejected`,
 * `forbidden` → `409 token_missing_scopes` and anything else → `503 request_failed` with nothing
 * saved. So:
 *
 * - a token outside the signer's safety grammar (`UnusableCredential`, thrown before any network
 *   call), a `401` on any method, a `getMe` that is `404` **at the probe only**
 *   ({@link BotTokenNotAccepted}), and a `getMe` answering for something that is not a bot
 *   ({@link BotTokenIsNotABot}) are `credentialStale`;
 * - a bot with *Allow Groups* off ({@link BotCannotJoinGroups}) is `forbidden`, and its reason is
 *   the sentence the refusal carries;
 * - a `429` is `throttled` with Telegram's retry-after, a `5xx` is `retry`, and everything else —
 *   a transport failure, a timeout, a refused host, an unmapped status — is `fatal`.
 *
 * ⚠ **A `404` is `fatal` everywhere except at the probe's `getMe`**, where it can only mean Telegram
 * did not accept the token path. In a read it is a mistyped method and must stay loud, never a dead
 * token.
 *
 * ## The rows a read adds
 *
 * - **A webhook that is not ours** ({@link WebhookNotOurs}) is `needsReconnect`, its reason naming the
 *   host only.
 * - **A per-group `400` or `403`** — `getChatMember`, `leaveChat` — is `forbidden`, isolated to that
 *   group by the Extractor: never `itemGone`, never `needsReconnect`. A `400` carrying
 *   `migrate_to_chat_id` is that same row, thrown by the per-group calls as {@link ChatMigrated} so its
 *   caller can follow the link.
 * - The store's own errors, below.
 *
 * `test/telegram-classifier.test.ts` holds the whole table, each row also under a description that
 * contradicts it.
 */

/** Per-group methods: their `400`/`403` is one group's, never the bot's. */
const PER_GROUP_METHODS: ReadonlySet<string> = new Set(["getChatMember", "leaveChat"]);

/**
 * ⚠ **The probe's `getMe` answered `404`** — Telegram did not accept the token path. Thrown by
 * `providerAccount` alone, so a `404` anywhere else stays a loud `fatal`. Its message is
 * the Bot API error's own. *Telegram answered getMe 404 …*.
 */
export class BotTokenNotAccepted extends Error {
  constructor(cause: BotApiError) {
    super(cause.message);
    this.name = "BotTokenNotAccepted";
  }
}

/** `getMe` answered for an account that is not a bot. Unreachable in practice; refused all the same. */
export class BotTokenIsNotABot extends Error {
  constructor() {
    super("Telegram answered getMe 200: the account is not a bot, and only a bot token connects");
    this.name = "BotTokenIsNotABot";
  }
}

/**
 * Thrown when `getMe` answers without a usable bot id or username — which no documented answer does,
 * and which must not become an empty `provider_account_id`: the id is the server-wide uniqueness key
 * and the budget account, and the username is in every path and link. Classified `fatal`.
 */
export class TelegramBotUnidentifiable extends Error {
  constructor() {
    super("Telegram answered getMe 200: no positive bot id or no username, so the bot cannot be identified");
    this.name = "TelegramBotUnidentifiable";
  }
}

/**
 * ⚠ **Allow Groups is off for this bot** — it can be added to no group, so it would collect nothing,
 * ever. Its message is the sentence the `token_missing_scopes` refusal carries as
 * `details.missing`, in the plugin's own words, so the route never learns a Telegram setting's name.
 * The repair is `install.ts`'s `missing_grants_repair`, drawn beneath it.
 */
export class BotCannotJoinGroups extends Error {
  constructor() {
    super(ALLOW_GROUPS_OFF);
    this.name = "BotCannotJoinGroups";
  }
}

/**
 * The first half of the spec's *Allow Groups* sentence [Further Notes, *Refusals and notices*]; the
 * second half — how to fix it in @BotFather — is the guide's `missing_grants_repair`. Split so the
 * connect screen reads the whole sentence once: *Missing:* this, then the repair.
 */
export const ALLOW_GROUPS_OFF = "Allow Groups is off for this bot, so it cannot be added to any group.";

/**
 * ⚠⚠ **Telegram delivers this bot's updates somewhere that is not exactly this server's webhook** —
 * found by the health pair that opens every read, from `getWebhookInfo`. Classified `needsReconnect`: nothing renders, the cursor is kept, and the repair is a
 * person pasting the token again, which re-registers the webhook with a fresh secret. **A read never
 * calls `setWebhook` or `deleteWebhook`** — a re-set would mint a webhook credential behind the Owner's
 * back.
 *
 * Empty is what a `getUpdates` poller, a `/revoke` and the prototype's disconnect all leave; anything
 * else is another service, or this server under an old public origin.
 *
 * ⚠ **The message names the host and nothing else.** It is the stored reason and a log line, and a
 * webhook's path or query can be another service's secret; a registered value that is not a URL at
 * all is not repeated.
 */
export class WebhookNotOurs extends Error {
  constructor(registered: string | null) {
    super(
      registered === null
        ? "Telegram answered getWebhookInfo 200: no webhook is set for this bot, so nothing is delivered to this server"
        : `Telegram answered getWebhookInfo 200: this bot delivers to ${hostOf(registered)}, not to this server's webhook`,
    );
    this.name = "WebhookNotOurs";
  }
}

/** The host of a registered webhook URL, or a fixed phrase when it does not parse — never the rest of it. */
function hostOf(url: string): string {
  try {
    const host = new URL(url).host;
    return host === "" ? "an address with no host" : host;
  } catch {
    return "an address that is not a URL";
  }
}

/**
 * ⚠ **The chat became a supergroup** — a per-group call (`getChatMember`, `leaveChat`) answered `400`
 * with `parameters.migrate_to_chat_id`. Thrown by those calls
 * (`membership.ts`) in place of the {@link BotApiError}, so a caller follows the link it names — records
 * it, and repeats the call once on the new id when the link names the same group — rather than reading
 * a parameter off a generic error. Classified as the row it is: a per-group `forbidden`, never
 * `itemGone`. Its message is the Bot API error's own.
 */
export class ChatMigrated extends Error {
  readonly migrateToChatId: number;

  constructor(cause: BotApiError, migrateToChatId: number) {
    super(cause.message);
    this.name = "ChatMigrated";
    this.migrateToChatId = migrateToChatId;
  }
}

/**
 * **`getChatMember` answered with a membership that does not read** — no status, one Telegram does not
 * document, or `restricted` without `is_member`. It is
 * never proof of anything, so it is one group's error — `forbidden`, like any other per-group answer
 * that decides nothing — and a first check that meets it leaves the group `pending / check_failed`.
 */
export class ChatMemberUnreadable extends Error {
  constructor() {
    super("Telegram answered getChatMember 200 with a membership that does not read");
    this.name = "ChatMemberUnreadable";
  }
}

/**
 * **An addressed object the store has nothing for** — a day with no message, or a README with no group
 * to map. It can only mean an invariant broke: *no rendered row is deleted except by
 * disconnect*, and the disconnect takes the Manifest rows with it. Classified `fatal`: the preparation
 * logs it on every miss, and the Device keeps its copy. Never `itemGone` — an addressed skip says
 * nothing, and the Device would ask again for ever in silence.
 */
export class DayNotInStore extends Error {
  constructor(ref: ObjectRef) {
    super(`the Telegram store has no message for ${ref.kind} ${ref.sourceObjectId}`);
    this.name = "DayNotInStore";
  }
}

/**
 * **An address that is not one of Telegram's two objects** — neither a day's `<key>:<date>` nor this
 * bot's own README. Only our own renders write a Telegram Manifest
 * row, so this is a bug of ours, and `fatal` is as loud as {@link DayNotInStore}.
 */
export class NotATelegramObject extends Error {
  constructor(ref: ObjectRef) {
    super(`${ref.kind} ${ref.sourceObjectId} is not the address of a Telegram day or README`);
    this.name = "NotATelegramObject";
  }
}

/**
 * ⚠⚠ **The stored cursor is ahead of the store** — above the horizon the change set just answered, or
 * not a decimal at all. Classified `cursorInvalid`:
 * the runtime discards the cursor, writes `cursor_reset`, and re-invokes the read in full once, which
 * re-renders every day (over bounded passes) with identical bytes.
 *
 * In a healthy cluster the horizon never goes backwards, so this happens only when the transaction-id
 * counter restarted: **a logical restore into a new cluster** (`pg_upgrade` keeps the counter; a dump
 * and restore does not). Without the guard every write after such a restore would sit below the
 * cursor and never render. The row side of a restore is the operator's (spec, *Operator notes*).
 *
 * A value that is not a transaction id — not a decimal, or past the 64-bit range no horizon can reach —
 * is not repeated: the message is a stored reason and a log line.
 */
export class StoreCursorAhead extends Error {
  static aheadOf(cursor: string, horizon: string): StoreCursorAhead {
    return new StoreCursorAhead(
      `the stored cursor ${cursor} is ahead of the store's horizon ${horizon} — a restore into a new cluster?`,
    );
  }

  static notATransactionId(): StoreCursorAhead {
    return new StoreCursorAhead("the stored cursor is not a decimal transaction id");
  }

  private constructor(message: string) {
    super(message);
    this.name = "StoreCursorAhead";
  }
}

/** *Telegram answered <method> <status> …. */
function reasonOf(error: Error, outcome: SourceOutcome["kind"]): string {
  return `${error.message} [${outcome}]`;
}

export function classifyTelegramError(error: unknown): SourceOutcome {
  if (error instanceof TelegramAttachmentTooLarge) return { kind: "unretrievable", code: "too_large", reason: error.message };
  if (error instanceof TelegramAttachmentPending || error instanceof ConverterUnavailable) return { kind: "retry", reason: error.message };
  if (error instanceof ConverterRefused) return { kind: "unretrievable", code: "refused_by_source", reason: error.message };
  if (error instanceof BotTokenNotAccepted || error instanceof BotTokenIsNotABot) {
    return { kind: "credentialStale", reason: reasonOf(error, "credentialStale") };
  }
  if (error instanceof TelegramBotUnidentifiable) return { kind: "fatal", reason: reasonOf(error, "fatal") };
  // The read's health pair found the bot delivering elsewhere, or nowhere.
  if (error instanceof WebhookNotOurs) return { kind: "needsReconnect", reason: reasonOf(error, "needsReconnect") };
  // Deliberately: this reason is the refusal's `details.missing`.
  if (error instanceof BotCannotJoinGroups) return { kind: "forbidden", reason: error.message };
  // One group's chat became a supergroup: that group's answer, and never the bot's.
  if (error instanceof ChatMigrated || error instanceof ChatMemberUnreadable) {
    return { kind: "forbidden", reason: reasonOf(error, "forbidden") };
  }
  // The signer refused the token's shape before any request was made. Its message names
  // the grammar and never the token.
  if (error instanceof UnusableCredential) return { kind: "credentialStale", reason: error.message };
  // The registry's boot tooth: an oversized response is one object's content that will never fit.
  if (error instanceof ResponseTooLarge) return { kind: "unretrievable", reason: error.message, code: "too_large" };

  // Our own store. A data key that will not open fails every read of the
  // Connection until someone looks, so `fatal`, with no detail about why; a database that could not
  // be read is the ladder's, with its SQLSTATE and nothing a statement quoted; an addressed day the
  // store does not hold means an invariant broke, and says so on every miss.
  if (error instanceof StoreDecryptionError) {
    return { kind: "fatal", reason: "the stored archive could not be opened [fatal]" };
  }
  if (error instanceof ReceivedStoreUnavailable) return { kind: "retry", reason: reasonOf(error, "retry") };
  // A cursor the store cannot have handed out: the runtime's one full re-render.
  if (error instanceof StoreCursorAhead) return { kind: "cursorInvalid", reason: reasonOf(error, "cursorInvalid") };
  if (error instanceof DayNotInStore || error instanceof NotATelegramObject) {
    return { kind: "fatal", reason: reasonOf(error, "fatal") };
  }

  if (error instanceof BotApiError) {
    const { status } = error;
    if (status === 401) return { kind: "credentialStale", reason: reasonOf(error, "credentialStale") };
    if (status === 429) {
      const seconds = error.retryAfterSeconds;
      return {
        kind: "throttled",
        reason: reasonOf(error, "throttled"),
        ...(seconds !== undefined && seconds > 0 ? { retryAfterMs: seconds * 1000 } : {}),
      };
    }
    if (status >= 500) return { kind: "retry", reason: reasonOf(error, "retry") };
    if (error.method === "getFile" || error.method === "downloadFile") return { kind: "retry", reason: reasonOf(error, "retry") };
    if ((status === 400 || status === 403) && PER_GROUP_METHODS.has(error.method)) {
      return { kind: "forbidden", reason: reasonOf(error, "forbidden") };
    }
    // `400`/`403` on a bot-wide method, `404` (a mistyped method; the probe wraps its own), `409`, any
    // other status, and a `2xx` whose `ok` was not true: nothing we can act on but loudly.
    return { kind: "fatal", reason: reasonOf(error, "fatal") };
  }

  // A transport failure, a timeout's abort, a refused destination, an undeclared budget: Calendar's
  // rule — what we did not recognise is `fatal`, the honest answer the runtime can act on.
  return { kind: "fatal", reason: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
}
