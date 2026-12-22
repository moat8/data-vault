import type { MigrationLink } from "../../../connections/received-store.js";
import type { TelegramLeaveOutcome } from "../../../connections/telegram-store.table.js";
import type { SourceSession } from "../../source-session.js";
import { MEMBER_STATUSES, type MemberStatus, type Membership } from "./admission.js";
import { migrationLink } from "./document.js";
import { ChatMemberUnreadable, ChatMigrated } from "./errors.js";
import { BotApiError, type TelegramEndpoints, callBotApi } from "./telegram-api.js";

/**
 * **The owner gate's two Bot API calls: is the paired account in this group, and leave it**.
 *
 * And the only two calls that can follow a delivery. The webhook's gate check makes them for a first
 * verdict, and the read's gate pass for re-checks, retries and owed leaves —
 * both through {@link TelegramGroupCalls}, built against the plugin's own endpoints (`telegram.ts`).
 *
 * Each call times out after **five seconds**. A `400` that names a supergroup the chat became is thrown as
 * {@link ChatMigrated}, so the caller can follow the link; every other failure is thrown as the Bot API
 * client threw it, for the classifier to name.
 */

/** How long one gate call may take. */
export const GATE_CALL_TIMEOUT_MS = 5_000;

/** Telegram's per-group calls, bound to one set of Bot API endpoints. */
export interface TelegramGroupCalls {
  /**
   * **`getChatMember`**: the user's membership of the chat, read by {@link readChatMember}. An answer that
   * does not read — which can never be proof of anything — throws {@link ChatMemberUnreadable}.
   */
  getChatMember(session: SourceSession, chatId: number, userId: number): Promise<Membership>;
  /** **`leaveChat`**: the bot leaves the chat. */
  leaveChat(session: SourceSession, chatId: number): Promise<void>;
}

export function telegramGroupCalls(endpoints: TelegramEndpoints): TelegramGroupCalls {
  return {
    async getChatMember(session, chatId, userId) {
      const result = await perGroup(() =>
        callBotApi<unknown>(
          session,
          endpoints,
          "getChatMember",
          { chat_id: chatId, user_id: userId },
          { timeoutMs: GATE_CALL_TIMEOUT_MS },
        ),
      );
      const membership = readChatMember(result);
      if (membership === null) throw new ChatMemberUnreadable();
      return membership;
    },
    async leaveChat(session, chatId) {
      await perGroup(() =>
        callBotApi<true>(session, endpoints, "leaveChat", { chat_id: chatId }, { timeoutMs: GATE_CALL_TIMEOUT_MS }),
      );
    },
  };
}

/**
 * What a per-group call came to once a `ChatMigrated` was followed: answered (on the chat id it was
 * answered for); failed; or **moved away** — the new id names another group, a split, so the
 * call was not repeated and the old chat no longer exists. A new group that never rendered is folded by
 * the link instead, and the call is repeated on the new id.
 */
export type Followed<T> =
  | { readonly kind: "answered"; readonly value: T; readonly chatId: number }
  | { readonly kind: "failed"; readonly error: unknown }
  | { readonly kind: "movedAway"; readonly error: ChatMigrated };

/**
 * ⚠ **A per-group call, following a `ChatMigrated` once**  — the one rule
 * the webhook's check and the read's gate pass both follow, for `getChatMember` and `leaveChat` alike: the
 * call is made on `chatId`; a `ChatMigrated` answer's link — the chat id the call used, and the one the
 * answer names — is recorded (`link`, answering whether the new id names the same group — or `undefined`
 * when the call must not be repeated, because the caller has no call left to spend); and only when it
 * names the same group is the call made once more, on the new id. Nothing Telegram answers is thrown; a
 * failure of `link` itself — ours — is.
 */
export async function followingMigration<T>(
  chatId: number,
  call: (chatId: number) => Promise<T>,
  link: (migrated: MigratedChat) => Promise<{ readonly sameGroup: boolean } | undefined>,
): Promise<Followed<T>> {
  try {
    return { kind: "answered", value: await call(chatId), chatId };
  } catch (error) {
    if (!(error instanceof ChatMigrated)) return { kind: "failed", error };
    const linked = await link({ oldChatId: chatId, newChatId: error.migrateToChatId });
    if (linked === undefined) return { kind: "failed", error };
    if (!linked.sameGroup) return { kind: "movedAway", error };
    try {
      return { kind: "answered", value: await call(error.migrateToChatId), chatId: error.migrateToChatId };
    } catch (repeated) {
      return { kind: "failed", error: repeated };
    }
  }
}

/** A chat a per-group call was made on, and the supergroup Telegram answered it became. */
export interface MigratedChat {
  readonly oldChatId: number;
  readonly newChatId: number;
}

/**
 * **The link a `ChatMigrated` answer names**, as the store's one link method takes it: no date,
 * so it carries no bot status; its record dated by our clock.
 */
export function chatMigratedLink(migrated: MigratedChat): MigrationLink {
  return migrationLink({ ...migrated, linkedBy: "api_error", at: null }, new Date());
}

/** A per-group call, with the one answer that names a new chat id turned into {@link ChatMigrated}. */
async function perGroup<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof BotApiError && error.status === 400 && error.migrateToChatId !== undefined) {
      throw new ChatMigrated(error, error.migrateToChatId);
    }
    throw error;
  }
}

/**
 * ⚠⚠ **What a `ChatMember` says, and only what it says**: its
 * `status`, and — beside `restricted` only — whether the user is still a member. **`null` is an ambiguous
 * answer**: no status, one Telegram does not document, or `restricted` without a boolean `is_member`.
 * An ambiguous answer is never proof, so it can never refuse a group, nor make the bot leave one.
 */
export function readChatMember(result: unknown): Membership | null {
  if (typeof result !== "object" || result === null) return null;
  const { status, is_member: isMember } = result as { readonly status?: unknown; readonly is_member?: unknown };
  if (typeof status !== "string" || !(MEMBER_STATUSES as readonly string[]).includes(status)) return null;
  const known = status as MemberStatus;
  if (known !== "restricted") return { status: known };
  return typeof isMember === "boolean" ? { status: known, isMember } : null;
}

/**
 * **How a `leaveChat` went**: `left` when Telegram said so
 * (`undefined` — no error) and when it answered `403`, which means the bot is already out; `failed` for
 * anything else, owed again by the read at most hourly while the bot is present. A {@link ChatMigrated} is
 * not an outcome: the caller follows it once and asks this about the repeat.
 */
export function leaveOutcomeOf(error: unknown): TelegramLeaveOutcome {
  if (error === undefined) return "left";
  return error instanceof BotApiError && error.status === 403 ? "left" : "failed";
}
