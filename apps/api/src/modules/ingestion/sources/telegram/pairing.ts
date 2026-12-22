import { createHash, randomBytes } from "node:crypto";
import type { SourcePairingWordsWire } from "@moat8/contract";
import { z } from "zod";
import { personName } from "./document.js";

/**
 * ⚠⚠ **Pairing: how the Owner proves the bot is theirs, with a one-time link**.
 *
 * The prototype printed a plaintext code, matched it anywhere in any message with `includes()`, and
 * let the first sender win forever. Here:
 *
 * - **the code** is 24 random bytes, base64url — 32 characters, 192 bits, inside Telegram's 64-character
 *   `start` payload — minted on demand by the pairing route, stored **only as its SHA-256** on the bot
 *   row with a fifteen-minute expiry, and never returned by any read;
 * - **the link** is the bot's `t.me` address with `?start=<code>`, so pressing *Start* in Telegram sends
 *   exactly `/start <code>` to the bot, and the page draws it as a QR code too;
 * - **a match** is a private message from a person (not a bot, not forwarded, not via a bot) whose whole
 *   text is `/start`, optionally addressed to this bot, one space and exactly the code. Anything else is
 *   not a pairing attempt. there is no substring match, and the code is compared only as a hash, in
 *   the database, where one conditional write burns it (`telegram-store.repository.ts`);
 * - **the bot answers every private message exactly once**, in the webhook's own HTTP answer. the answer is the only thing
 *   a receiving path may say back).
 *
 * Pure: no database, no clock beyond the random bytes, no Telegram call. The webhook and the pairing
 * route bring the rows.
 */

/** How long a minted link works. Minting again overwrites, so one link is live at a time. */
export const PAIRING_CODE_TTL_MS = 15 * 60_000;

/** 24 random bytes, base64url: 32 characters of `[A-Za-z0-9_-]`. The plaintext leaves only in the link. */
export function mintPairingCode(): string {
  return randomBytes(24).toString("base64url");
}

/**
 * **The only form a code is ever kept or compared in**: its SHA-256, hex. The route stores it; the
 * webhook hashes what a `/start` offers and the database compares the two.
 */
export function pairingCodeSha256(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}

/** The bot's start link carrying the code — what *Create link* answers, and the QR code draws. */
export function pairingLink(botUsername: string, code: string): string {
  return `https://t.me/${botUsername}?start=${code}`;
}

/**
 * **The bot's add-to-group link, with an empty start-group parameter**. With no value Telegram sends no start command at all, so adding the bot this way posts
 * nothing in the group — better than a public payload.
 */
export function addToGroupLink(botUsername: string): string {
  return `https://t.me/${botUsername}?startgroup`;
}

/** A person, as a private message names its sender. */
export interface PrivateSender {
  readonly id: number;
  readonly isBot: boolean;
  readonly firstName: string;
  readonly lastName: string | null;
  readonly username: string | null;
}

/**
 * **A message someone sent the bot in a private chat** — read by `update.ts`, answered here, and
 * **never stored**: nothing from a private chat reaches a row, except the paired account a
 * matching `/start` records.
 */
export interface PrivateMessage {
  /** The private chat — the chat the one reply goes to. */
  readonly chatId: number;
  /** `null` when Telegram named no sender, which a private chat should never do. */
  readonly from: PrivateSender | null;
  /** The message's text, or `null` for a photo, a sticker, anything without one. */
  readonly text: string | null;
  /** Whether it carries a forward origin. */
  readonly forwarded: boolean;
  /** Whether it was sent through an inline bot (`via_bot`). */
  readonly viaBot: boolean;
}

/** `/start`, optionally `@<a username>`, one space, then exactly 32 code characters — and nothing else. */
const START_WITH_CODE = /^\/start(?:@([A-Za-z0-9_]+))? ([A-Za-z0-9_-]{32})$/;

/** Any `/start` command, addressed or not, with or without a payload. */
const ANY_START = /^\/start(?:@[A-Za-z0-9_]+)?(?:\s|$)/;

/**
 * **The code a private message offers, or `null` when it is not a pairing attempt**. Every
 * condition is required; the username is compared case-insensitively, the command and the code are not.
 */
export function pairingAttemptOf(message: PrivateMessage, botUsername: string): string | null {
  if (message.from === null || message.from.isBot || message.forwarded || message.viaBot || message.text === null) {
    return null;
  }
  const match = START_WITH_CODE.exec(message.text);
  if (!match) return null;
  const [, addressedTo, code] = match;
  if (addressedTo !== undefined && addressedTo.toLowerCase() !== botUsername.toLowerCase()) return null;
  return code ?? null;
}

/**
 * ⚠ **The bot's four private replies, the spec's words verbatim**. Provisional until the owner's copy pass, like the rest
 * of the spec's *Copy*. Sent with no parse mode, so a first name needs no escaping.
 *
 * One sentence covers every failed code — unknown, expired, used, superseded — because a different
 * answer for each would tell a guesser which codes exist.
 */
export const PRIVATE_REPLIES = {
  paired: (firstName: string): string =>
    `Done — this bot now belongs to ${firstName}'s Moat8 Data Vault. Add it to a group you are in and Moat8 will collect that group. The bot never posts in your groups.`,
  alreadyLinked: "You're already linked to this bot's Moat8 Data Vault. Add it to a group you are in to collect it.",
  linkDidNotWork:
    "This link didn't work — it may have expired or already been used. Open a new one on the bot's page in Moat8. This bot works only for its owner.",
  notKept: "This bot only collects group chats for its owner's Moat8 Data Vault. Messages sent to it here are not kept.",
} as const;

/**
 * **The pairing panel's words**, served on the
 * catalog row as `pairing` so the web client types none of them.
 * The linked line keeps the name as one placeholder and a second form for an account without a username.
 *
 * The switch's label and its two sentences — the warning before turning it off, the note once it is on —
 * are the spec's verbatim.
 */
export const TELEGRAM_PAIRING_WORDS: SourcePairingWordsWire = {
  prompt:
    "To collect only groups you are in, select Link your Telegram account, open the generated link or scan its QR code, " +
    "and press Start in Telegram. Return here to enable Collect only groups I'm in.",
  linked: "Linked to {name} (@{username}), since {paired_at}",
  linked_without_username: "Linked to {name}, since {paired_at}",
  create_link: "Link your Telegram account",
  link_again: "Link a different account",
  add_to_group: "Add to a group",
  gate_switch: "Collect only groups I'm in",
  gate_off_warning:
    "Anyone who can add the bot to a group will be able to put that group's messages into your Vault. Groups the " +
    "bot has already refused or stopped stay that way until someone adds it again.",
  gate_on_note:
    "Groups collected so far are checked against your linked account at the next sync. Groups you are not in stop " +
    "being collected.",
  linking_optional:
    "Select Add to a group, choose a group in Telegram, and send a new message there. " +
    "Run Moat8 on your computer to receive the group's files in your Vault. " +
    "Linking your Telegram account is optional while Collect only groups I'm in is off.",
};

/** What the webhook answers Telegram with: one `sendMessage` to the chat that just wrote. */
export interface SendMessageAnswer {
  readonly method: "sendMessage";
  readonly chat_id: number;
  readonly text: string;
  readonly link_preview_options: { readonly is_disabled: true };
}

/**
 * **The one reply to a private message, in the spec's order**: the burn matched; the sender
 * is already the paired account (which also answers Telegram retrying a `/start` whose first answer was
 * lost); any other `/start…`; anything else.
 *
 * `burned` and `senderIsPaired` are the database's answers, asked in that order by the webhook — the
 * second after the first, so a retry that waited behind its own first delivery sees the account it
 * recorded. The name in the first sentence is the sender's own, from the message, never stored data.
 */
export function privateReply(
  outcome: { readonly burned: boolean; readonly senderIsPaired: boolean },
  message: PrivateMessage,
): SendMessageAnswer {
  const text =
    outcome.burned && message.from !== null
      ? PRIVATE_REPLIES.paired(message.from.firstName)
      : outcome.senderIsPaired
        ? PRIVATE_REPLIES.alreadyLinked
        : message.text !== null && ANY_START.test(message.text)
          ? PRIVATE_REPLIES.linkDidNotWork
          : PRIVATE_REPLIES.notKept;
  return { method: "sendMessage", chat_id: message.chatId, text, link_preview_options: { is_disabled: true } };
}

/** The paired account as the store seals it, versioned `v: 1`. */
const sealedPairedAccountSchema = z.object({
  v: z.literal(1),
  user_id: z.number().int().positive(),
  first_name: z.string(),
  last_name: z.string().optional(),
  username: z.string().optional(),
});

/**
 * **The paired account's document**: the sender's user id and names, and nothing else. Sealed by the
 * store under the Connection's data key; only the pairing time is plaintext.
 */
export function pairedAccountDocument(sender: PrivateSender): string {
  return JSON.stringify({
    v: 1,
    user_id: sender.id,
    first_name: sender.firstName,
    ...(sender.lastName === null ? {} : { last_name: sender.lastName }),
    ...(sender.username === null ? {} : { username: sender.username }),
  });
}

/** The paired account, as the pairing panel and the webhook read it. */
export interface PairedAccount {
  readonly userId: number;
  /** First and last name, as a day file names a sender. */
  readonly name: string;
  readonly username: string | null;
}

/**
 * The paired account from its opened document — or `null` when there is none, it would not open, or
 * this version cannot read it. A document that cannot be read is treated as no paired account: nothing
 * is matched against it, and the panel offers to link again.
 */
export function readPairedAccount(document: string | null): PairedAccount | null {
  if (document === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(document);
  } catch {
    return null;
  }
  const parsed = sealedPairedAccountSchema.safeParse(value);
  if (!parsed.success) return null;
  return {
    userId: parsed.data.user_id,
    name: personName(parsed.data.first_name, parsed.data.last_name),
    username: parsed.data.username ?? null,
  };
}
