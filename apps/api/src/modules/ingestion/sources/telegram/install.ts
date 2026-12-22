import type { SourceInstallGuideWire } from "@moat8/contract";
import { ALLOW_GROUPS_OFF } from "./errors.js";

/**
 * **The bot a person creates for themselves in @BotFather, and the words they read while doing it**.
 *
 * There is no Moat8 bot. The person creates **their own** in @BotFather — Telegram's bot for making
 * bots — and pastes the token it answers with, so the bot is theirs to rename, revoke or delete.
 *
 * ## Why the words are here and not in `apps/web/src/copy.ts`
 *
 * `apps/web/test/copy.test.ts` bans *token* and every digit, and these sentences cannot avoid either:
 * they quote @BotFather's own commands and settings. They are the plugin's, served by the catalog, and
 * the connect screen learns no Telegram word.
 *
 * ## ⚠ Where the spec's copy went, and why it is arranged this way
 *
 * The spec's copy was written for a guide shape that also had a permission table with a footnote, a
 * footnote under the token field, a name field and a list of disclosures. Slack's merged changes
 * removed those fields from the contract before Telegram was built (`9bd778a`, `d534973`), so:
 *
 * - **the permission table and its footnote** (*What the bot needs from BotFather …*) are the note
 *   under step 4, the last step that touches a BotFather setting;
 * - **the token footnote** (*Moat8 stores the token encrypted …*) is the note under step 2, the step
 *   that tells the person to copy the token;
 * - **the link to @BotFather** is drawn in step 1, on the link label the spec gave it, because a
 *   guide's link is drawn only inside a step;
 * - **the field hint** is step 2's first sentence, the one line that says what the token looks like;
 * - **the *Allow Groups* refusal sentence** is split at its full stop: its first half is the
 *   refusal's `details.missing` ({@link ALLOW_GROUPS_OFF}) and its second is `missing_grants_repair`,
 *   so the screen reads it whole, once;
 * - ⚠ **the five disclosures** are promises to users. Nothing from before the bot joins, an outage over a day
 *   lost for good, deletions kept, kept on our server until disconnect. The fifth — what the bot does
 *   in Telegram — is `read_only_note`, on the catalog card;
 * - **the name field is not served**: the contract no longer carries one, and the Connection is named
 *   after the bot's username, as Slack's is named after its workspace.
 *
 *  The
 * provider settings and the disclosures above are preserved; account linking is optional unless
 * the person enables the owner-only group setting.
 */

/** @BotFather, where every step happens and where a bot is managed after it is connected. */
export const BOTFATHER_URL = "https://t.me/BotFather";

const TELEGRAM_INSTALL_STEPS: SourceInstallGuideWire["steps"] = [
  {
    text: 'Open @BotFather in Telegram and press Start. Send /newbot, then follow its prompts to choose a name and a username ending in "bot".',
    link: "Open @BotFather",
    warning: null,
    note: null,
    copyable: null,
  },
  {
    text: "Copy the bot token from BotFather's reply. It is a long line with a colon in it. Keep it for the Bot token field on this page.",
    link: null,
    warning: null,
    note: {
      text:
        "Moat8 stores the token encrypted and uses it only to act as this bot with Telegram. If it leaks, send " +
        "/revoke to @BotFather and paste the new token on the bot's page here — nothing collected so far is lost.",
      copyable: null,
    },
    copyable: null,
  },
  {
    text: "In @BotFather, send /setprivacy, choose your new bot, and pick Disable.",
    link: null,
    // ⚠ The one failure in this flow that looks like ours and is not: a bot with privacy mode on
    // connects, receives only commands, and produces files that are nearly empty [spec story 3].
    warning: {
      title: "Turn off Group Privacy to collect the conversation",
      body:
        "With privacy mode on, a bot in a group gets only commands and replies to itself — not the conversation. " +
        "If you already added the bot to a group, remove it and add it again after this step: Telegram applies the " +
        "change only when the bot joins.",
    },
    note: null,
    copyable: null,
  },
  {
    text: "Leave Allow Groups on. It is on for new bots. If you turned it off, send /setjoingroups to @BotFather, choose your bot, and pick Enable.",
    link: null,
    warning: null,
    note: {
      text:
        "These settings let the bot join groups and receive their messages. You do not need to make it a group admin.",
      copyable: null,
    },
    copyable: null,
  },
  {
    text: "Paste the token into the Bot token field on this page and select Connect. Moat8 opens your bot's page.",
    link: null,
    warning: null,
    note: null,
    copyable: null,
  },
  {
    text:
      "On the bot's page, select Add to a group, choose a group in Telegram, and send a new message there. " +
      "With Moat8 running on your computer, the group's files will arrive in your Vault's telegram folder.",
    link: null,
    warning: null,
    // ⚠ Promises to users, read before the paste.
    note: {
      text:
        "Moat8 collects only what is posted after the bot joins a group. If Moat8 can't receive messages for more " +
        "than a day, Telegram discards them for good. Messages deleted in a group stay in your files. Moat8 keeps " +
        "the messages on its server, encrypted, until you disconnect the bot.",
      copyable: null,
    },
    copyable: null,
  },
];

/** **The whole guide, as the connect screen renders it**. */
export const TELEGRAM_INSTALL: SourceInstallGuideWire = {
  heading: "Connect your Telegram groups",
  lede:
    "Create your own bot in Telegram, connect it here, then add it to a group. " +
    "Moat8 collects new group messages from the moment the bot joins, not the group's earlier history.",
  app_url: BOTFATHER_URL,
  steps: TELEGRAM_INSTALL_STEPS,
  missing_grants_repair: "In @BotFather send /setjoingroups, choose the bot, pick Enable, then connect again.",
  credential_label: "Bot token",
  credential_hint: "Paste this bot's token from @BotFather. It is a long line with a colon in it.",
  // ⚠ Not *read-only*: the bot writes to Telegram — its own delivery, one reply to a private message,
  // and a leave — so the derived *"only reads"* sentence would be a false promise [spec story 9].
  read_only_note:
    "Moat8 only collects: the bot never posts in your groups. It does three things in Telegram — points its own " +
    "delivery at Moat8, replies to messages sent to it in a private chat, and may leave a group you are not in.",
};

/** The one notice this Source raises: the bot's privacy mode is on. */
export const PRIVACY_MODE_ON = "privacy_mode_on";

/**
 * **The notices' words, as the bot's page shows them**, verbatim. Here beside the guide for the guide's reason: they quote
 * @BotFather's commands, which `apps/web` may not type.
 *
 * `privacy_mode_on` is raised by `getMe` at the connect probe and at the top of every read, whenever
 * `can_read_all_group_messages` is not true — so it disappears by itself at the first read after
 * privacy mode is off. A notice, never a refusal: a bot with privacy on connects, and sees only
 * commands and replies to itself until the person fixes it.
 */
export const TELEGRAM_NOTICES = {
  [PRIVACY_MODE_ON]: {
    title: "The bot sees only commands in your groups",
    body:
      "Privacy mode is on for this bot. In @BotFather send /setprivacy, choose the bot and pick Disable, then " +
      "remove the bot from each group and add it again. Until then Moat8 receives only commands and replies to the bot.",
  },
};
