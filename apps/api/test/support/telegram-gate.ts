import { createPairingLinkResponseSchema } from "@moat8/contract";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import type { TestAccountFixture } from "./account-fixture.js";
import type { FakeBot, FakeTelegram } from "./fake-telegram.js";
import { TEST_PUBLIC_ORIGIN } from "./sign-in.js";

/**
 * **The owner gate from outside, for end-to-end files**: the
 * updates Telegram sends when someone adds the bot or changes a member, and the Owner linking their
 * account through the Dashboard and a private `/start`, as `integration/telegram-pairing.test.ts` does
 * it. Every person and chat a caller passes is synthetic.
 */

/** A person as Telegram names one in an update. */
export interface TelegramPerson {
  readonly id: number;
  readonly is_bot: boolean;
  readonly first_name: string;
  readonly last_name?: string;
  readonly username?: string;
}

export interface TelegramGroupChat {
  readonly id: number;
  readonly type: string;
  readonly title: string;
}

type Status = "creator" | "administrator" | "member" | "left" | "kicked";

/** Telegram's `date`: Unix seconds. */
const at = (iso: string): number => Date.parse(iso) / 1000;

/**
 * **The bot's own membership changes** — `my_chat_member`, performed by `by`: an add is `left` →
 * `member`, a removal `member` → `kicked`.
 */
export function botMembership(input: {
  readonly chat: TelegramGroupChat;
  readonly bot: FakeBot;
  readonly by: TelegramPerson;
  readonly date: string;
  readonly from?: Status;
  readonly to?: Status;
}): Record<string, unknown> {
  const self = { id: input.bot.id, is_bot: true, first_name: input.bot.firstName, username: input.bot.username };
  return {
    my_chat_member: {
      chat: input.chat,
      from: input.by,
      date: at(input.date),
      old_chat_member: { status: input.from ?? "left", user: self },
      new_chat_member: { status: input.to ?? "member", user: self },
    },
  };
}

/** **A member's membership changes** — `chat_member`, which Telegram sends to an admin bot only. */
export function memberUpdate(input: {
  readonly chat: TelegramGroupChat;
  readonly member: TelegramPerson;
  readonly by: TelegramPerson;
  readonly date: string;
  readonly from: Status;
  readonly to: Status;
}): Record<string, unknown> {
  return {
    chat_member: {
      chat: input.chat,
      from: input.by,
      date: at(input.date),
      old_chat_member: { status: input.from, user: input.member },
      new_chat_member: { status: input.to, user: input.member },
    },
  };
}

/**
 * **The two service messages that say a basic group became a supergroup**  — the old chat's `migrate_to_chat_id`, sent by whoever converted it, and the new chat's
 * `migrate_from_chat_id`, sent by a bot account on the supergroup's behalf (`sender_chat` = the supergroup),
 * the new chat's message 1 unless told otherwise. One `date` for both, as the live run saw.
 */
export function migrationPair(input: {
  readonly old: TelegramGroupChat;
  readonly supergroup: TelegramGroupChat;
  readonly by: TelegramPerson;
  readonly date: string;
  /** The old chat's own message id for its half; the new chat's is `newMessageId`, 1 by default. */
  readonly oldMessageId: number;
  readonly newMessageId?: number;
}): { readonly migrateTo: Record<string, unknown>; readonly migrateFrom: Record<string, unknown> } {
  const date = at(input.date);
  return {
    migrateTo: {
      message: { message_id: input.oldMessageId, date, chat: input.old, from: input.by, migrate_to_chat_id: input.supergroup.id },
    },
    migrateFrom: {
      message: {
        message_id: input.newMessageId ?? 1,
        date,
        chat: input.supergroup,
        from: GROUP_ANONYMOUS_BOT,
        sender_chat: input.supergroup,
        migrate_from_chat_id: input.old.id,
      },
    },
  };
}

/** Telegram's placeholder sender for a message a chat sends on its own behalf. */
const GROUP_ANONYMOUS_BOT: TelegramPerson = { id: 1_087_968_824, is_bot: true, first_name: "Group", username: "GroupAnonymousBot" };

/**
 * **The membership updates a conversion brings with it**. the bot shown as gone from the old chat.
 */
export function migrationNoise(input: {
  readonly old: TelegramGroupChat;
  readonly supergroup: TelegramGroupChat;
  readonly bot: FakeBot;
  readonly by: TelegramPerson;
  readonly date: string;
}): { readonly addedToSupergroup: Record<string, unknown>; readonly goneFromOldChat: Record<string, unknown> } {
  return {
    addedToSupergroup: botMembership({ chat: input.supergroup, bot: input.bot, by: input.by, date: input.date, to: "administrator" }),
    goneFromOldChat: botMembership({ chat: input.old, bot: input.bot, by: input.by, date: input.date, from: "member", to: "left" }),
  };
}

/**
 * **The Owner links their Telegram account** — *Create link* on the bot's page, then the fake delivering
 * the `/start` that pressing *Start* sends. Throws unless the link was minted and the webhook said so.
 */
export async function pairAccount(input: {
  readonly baseUrl: string;
  readonly fixture: TestAccountFixture;
  readonly connectionId: string;
  readonly telegram: FakeTelegram;
  readonly bot: FakeBot;
  readonly account: TelegramPerson;
}): Promise<void> {
  const { fixture } = input;
  const headers: Record<string, string> = {
    origin: TEST_PUBLIC_ORIGIN,
    cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
  };
  if (fixture.browser.vault) headers["x-moat8-vault"] = fixture.browser.vault;
  if (fixture.browser.csrf) headers[CSRF_HEADER] = fixture.browser.csrf;
  const response = await fetch(`${input.baseUrl}/api/dashboard/connections/${input.connectionId}/pairing`, {
    method: "POST",
    headers,
  });
  if (response.status !== 201) throw new Error(`Create link answered ${response.status}`);
  const code = /\?start=([A-Za-z0-9_-]{32})$/.exec(createPairingLinkResponseSchema.parse(await response.json()).link)?.[1];
  if (code === undefined) throw new Error("Create link answered no start link");

  input.telegram.post(input.bot.id, {
    message: {
      message_id: 1,
      date: at("2026-03-04T08:00:00Z"),
      chat: { id: input.account.id, type: "private", first_name: input.account.first_name },
      from: input.account,
      text: `/start ${code}`,
    },
  });
  const statuses = await input.telegram.deliverPending(input.bot.id);
  if (statuses.some((status) => status !== 200)) throw new Error(`the /start was answered ${statuses.join(", ")}`);
}

/**
 * **The Owner flips the switch *Collect only groups I'm in*** — the pairing `PUT` on the bot's page, the
 * one door that writes it. Answers the route's response, whatever it is: step-up gated in both
 * directions, so a caller whose session is not fresh gets the refusal to assert on.
 */
export function switchGate(input: {
  readonly baseUrl: string;
  readonly fixture: TestAccountFixture;
  readonly connectionId: string;
  readonly on: boolean;
}): Promise<Response> {
  const { fixture } = input;
  const headers: Record<string, string> = {
    origin: TEST_PUBLIC_ORIGIN,
    cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
    "content-type": "application/json",
  };
  if (fixture.browser.vault) headers["x-moat8-vault"] = fixture.browser.vault;
  if (fixture.browser.csrf) headers[CSRF_HEADER] = fixture.browser.csrf;
  return fetch(`${input.baseUrl}/api/dashboard/connections/${input.connectionId}/pairing`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ gate_on: input.on }),
  });
}

/**
 * ⚠ **Arranged time: every migration wait of this Vault's groups is over**  — for the
 * files whose subject is not a migration, called before each read. A group first heard from under a
 * supergroup id waits ten minutes for a link that would fold it into the group it continues, its messages
 * held meanwhile even when it is collected; ten minutes cannot pass in a test, so its deadline is moved
 * into the past, and **the read's own gate pass ends the wait** and releases what it held — the product's
 * door, never a verdict or a release written here.
 */
export async function migrationWaitsOver(
  schema: { query(text: string, values?: readonly unknown[]): Promise<unknown> },
  vaultId: string,
): Promise<void> {
  await schema.query(
    `update telegram_groups g set link_wait_until = now() - interval '1 second'
       from connections c
      where c.id = g.connection_id and c.vault_id = $1 and g.link_wait_until is not null`,
    [vaultId],
  );
}

/**
 * **The switch turned off, through its route**.
 * Throws unless the route said so.
 */
export async function collectEveryGroup(input: {
  readonly baseUrl: string;
  readonly fixture: TestAccountFixture;
  readonly connectionId: string;
}): Promise<void> {
  const response = await switchGate({ ...input, on: false });
  if (response.status !== 200) throw new Error(`turning the switch off answered ${response.status}`);
}
