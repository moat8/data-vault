import { describe, expect, it } from "vitest";
import {
  type PrivateMessage,
  addToGroupLink,
  mintPairingCode,
  pairedAccountDocument,
  pairingAttemptOf,
  pairingLink,
  privateReply,
  readPairedAccount,
} from "../src/modules/ingestion/sources/telegram/pairing.js";

/**
 * **The pairing code, its link and what counts as a match**.
 *
 * The code is the one secret the Owner hands to Telegram, so the rules about it are pinned here as a
 * table: its shape, the link it rides in, and every text shape the webhook must **not** take for a
 * pairing attempt — the prototype matched a plaintext code with `includes()`, and the first sender won
 * forever. The whole flow, from the page to the fake's delivery, is `integration/telegram-pairing.test.ts`.
 */

const BOT = "Northwind_Ledger_bot";
const CODE = "AbCdEfGhIjKlMnOpQrStUvWxYz0123-_";

/** A synthetic person. */
const SENDER = { id: 5_550_000_901, isBot: false, firstName: "Ilse", lastName: "Marchetti", username: "imarchetti" } as const;

const privateText = (text: string | null, overrides: Partial<PrivateMessage> = {}): PrivateMessage => ({
  chatId: SENDER.id,
  from: SENDER,
  text,
  forwarded: false,
  viaBot: false,
  ...overrides,
});

describe("the code and its link [spec §4.1]", () => {
  it("is 32 characters of base64url, from 24 random bytes, and never the same twice", () => {
    const codes = Array.from({ length: 50 }, () => mintPairingCode());
    for (const code of codes) {
      expect(code).toMatch(/^[A-Za-z0-9_-]{32}$/);
      expect(Buffer.from(code, "base64url")).toHaveLength(24);
    }
    expect(new Set(codes).size).toBe(codes.length);
  });

  it("rides in the bot's t.me start link, and the add-to-group link carries no payload at all", () => {
    expect(pairingLink(BOT, CODE)).toBe(`https://t.me/${BOT}?start=${CODE}`);
    // No value: "When omitted … no start parameter is sent" [Telegram, *Links*], so nothing is posted.
    expect(addToGroupLink(BOT)).toBe(`https://t.me/${BOT}?startgroup`);
  });
});

describe("what counts as a pairing attempt [spec §4.1, *What counts as a match*]", () => {
  it("takes /start and exactly the code, optionally addressed to this bot in any case", () => {
    expect(pairingAttemptOf(privateText(`/start ${CODE}`), BOT)).toBe(CODE);
    expect(pairingAttemptOf(privateText(`/start@${BOT} ${CODE}`), BOT)).toBe(CODE);
    expect(pairingAttemptOf(privateText(`/start@${BOT.toUpperCase()} ${CODE}`), BOT)).toBe(CODE);
    expect(pairingAttemptOf(privateText(`/start@${BOT.toLowerCase()} ${CODE}`), BOT)).toBe(CODE);
  });

  it("is not a pairing attempt in any other shape", () => {
    const shapes: readonly [string, PrivateMessage][] = [
      ["a code one short", privateText(`/start ${CODE.slice(1)}`)],
      ["a code one long", privateText(`/start ${CODE}A`)],
      ["a code with a character off the alphabet", privateText(`/start ${CODE.slice(1)}=`)],
      ["text after the code", privateText(`/start ${CODE} please`)],
      ["a newline after the code", privateText(`/start ${CODE}\n`)],
      ["text before the command", privateText(`hi /start ${CODE}`)],
      ["two spaces", privateText(`/start  ${CODE}`)],
      ["a tab", privateText(`/start\t${CODE}`)],
      ["no command", privateText(CODE)],
      ["the code inside another text — the prototype's includes()", privateText(`my code is ${CODE} thanks`)],
      ["the command in capitals", privateText(`/START ${CODE}`)],
      ["another bot's address", privateText(`/start@Someone_Else_bot ${CODE}`)],
      ["no text at all", privateText(null)],
      ["forwarded", privateText(`/start ${CODE}`, { forwarded: true })],
      ["sent via a bot", privateText(`/start ${CODE}`, { viaBot: true })],
      ["sent by a bot", privateText(`/start ${CODE}`, { from: { ...SENDER, isBot: true } })],
      ["with no sender", privateText(`/start ${CODE}`, { from: null })],
    ];
    for (const [what, message] of shapes) expect(pairingAttemptOf(message, BOT), what).toBeNull();
  });
});

describe("the bot's one reply to a private message [spec §4.2, Further Notes *Copy*]", () => {
  const sendMessage = (text: string) => ({
    method: "sendMessage",
    chat_id: SENDER.id,
    text,
    link_preview_options: { is_disabled: true },
  });

  it("confirms a burned code by the sender's own first name", () => {
    expect(privateReply({ burned: true, senderIsPaired: true }, privateText(`/start ${CODE}`))).toEqual(
      sendMessage(
        "Done — this bot now belongs to Ilse's Moat8 Data Vault. Add it to a group you are in and Moat8 will collect that group. The bot never posts in your groups.",
      ),
    );
  });

  it("tells the paired account it is already linked, whatever it sent", () => {
    for (const text of [`/start ${CODE}`, "/start", "hello", null]) {
      expect(privateReply({ burned: false, senderIsPaired: true }, privateText(text)), String(text)).toEqual(
        sendMessage("You're already linked to this bot's Moat8 Data Vault. Add it to a group you are in to collect it."),
      );
    }
  });

  it("answers any other /start with the one sentence for every failed link", () => {
    for (const text of [`/start ${CODE}`, "/start", `/start@${BOT}`, "/start hello", `/start@Someone_Else_bot ${CODE}`]) {
      expect(privateReply({ burned: false, senderIsPaired: false }, privateText(text)), text).toEqual(
        sendMessage(
          "This link didn't work — it may have expired or already been used. Open a new one on the bot's page in Moat8. This bot works only for its owner.",
        ),
      );
    }
  });

  it("answers anything else with what the bot is for", () => {
    for (const text of ["hello", "/help", "/started", ` /start ${CODE}`, null]) {
      expect(privateReply({ burned: false, senderIsPaired: false }, privateText(text)), String(text)).toEqual(
        sendMessage("This bot only collects group chats for its owner's Moat8 Data Vault. Messages sent to it here are not kept."),
      );
    }
  });

  it("uses no parse mode, so a first name that looks like markup is sent as it is", () => {
    const reply = privateReply(
      { burned: true, senderIsPaired: true },
      privateText(`/start ${CODE}`, { from: { ...SENDER, firstName: "*Ilse*_<b>" } }),
    );
    expect(reply).not.toHaveProperty("parse_mode");
    expect(reply.text).toContain("*Ilse*_<b>'s Moat8 Data Vault");
  });
});

describe("the paired account's document [spec §4.1]", () => {
  it("keeps the user id and the names, and reads back the name the page shows", () => {
    const document = pairedAccountDocument(SENDER);
    expect(JSON.parse(document)).toEqual({
      v: 1,
      user_id: SENDER.id,
      first_name: "Ilse",
      last_name: "Marchetti",
      username: "imarchetti",
    });
    expect(readPairedAccount(document)).toEqual({ userId: SENDER.id, name: "Ilse Marchetti", username: "imarchetti" });
  });

  it("leaves out the names a person does not have", () => {
    const document = pairedAccountDocument({ id: 5_550_000_902, isBot: false, firstName: "Ilse", lastName: null, username: null });
    expect(JSON.parse(document)).toEqual({ v: 1, user_id: 5_550_000_902, first_name: "Ilse" });
    expect(readPairedAccount(document)).toEqual({ userId: 5_550_000_902, name: "Ilse", username: null });
  });

  it("reads nothing from a document that would not open or that this version does not know", () => {
    expect(readPairedAccount(null)).toBeNull();
    expect(readPairedAccount("{not json")).toBeNull();
    expect(readPairedAccount(JSON.stringify({ v: 2, user_id: 1, first_name: "x" }))).toBeNull();
  });
});
