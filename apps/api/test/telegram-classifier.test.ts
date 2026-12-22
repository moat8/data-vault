import { describe, expect, it } from "vitest";
import { ReceivedStoreUnavailable, StoreDecryptionError } from "../src/modules/connections/received-store.js";
import { UnusableCredential } from "../src/modules/ingestion/credential-authorizer.js";
import { BudgetNotDeclared } from "../src/modules/ingestion/request-budget.js";
import type { SourceOutcome } from "../src/modules/ingestion/source-outcome.js";
import {
  ALLOW_GROUPS_OFF,
  BotCannotJoinGroups,
  BotTokenIsNotABot,
  BotTokenNotAccepted,
  ChatMemberUnreadable,
  ChatMigrated,
  DayNotInStore,
  StoreCursorAhead,
  WebhookNotOurs,
  classifyTelegramError,
} from "../src/modules/ingestion/sources/telegram/errors.js";
import { BotApiError } from "../src/modules/ingestion/sources/telegram/telegram-api.js";
import { DestinationNotAllowed, ResponseTooLarge, TransportFailure } from "../src/modules/ingestion/transport.js";

/**
 * **The Bot API error classifier, row by row**. Every row of the spec's table is here, and each is asked twice: once with
 * Telegram's own words, and once with a description that says the opposite — because the classifier
 * branches on the HTTP status, the method's scope and the parameters, and **never on the
 * description**. A row whose outcome moved with its words would be a classifier reading prose.
 *
 * The rows a connect reads are also in `telegram-plugin.test.ts`; this file is the whole table.
 */

const BOT_WIDE = ["getMe", "getWebhookInfo", "setWebhook", "deleteWebhook"] as const;
const PER_GROUP = ["getChatMember", "leaveChat"] as const;
const EVERY_METHOD = [...BOT_WIDE, ...PER_GROUP] as const;

/** Descriptions that claim some other row's outcome — a dead token, a throttle, a missing chat. */
const CONTRADICTIONS = [
  "Unauthorized",
  "Too Many Requests: retry after 30",
  "Bad Request: chat not found",
  "Forbidden: bot was kicked from the group chat",
  "Internal Server Error",
  "Not Found",
];

const answered = (
  method: string,
  status: number,
  extra: { readonly description?: string; readonly retryAfterSeconds?: number; readonly migrateToChatId?: number } = {},
): BotApiError =>
  new BotApiError({ method, status, errorCode: status, description: extra.description ?? "as Telegram says it", ...extra });

/** The outcome for this status and method, under Telegram's words and under every contradicting one. */
function outcomesOf(
  method: string,
  status: number,
  extra: { readonly retryAfterSeconds?: number; readonly migrateToChatId?: number } = {},
): SourceOutcome["kind"][] {
  return [undefined, ...CONTRADICTIONS].map(
    (description) => classifyTelegramError(answered(method, status, { ...extra, ...(description ? { description } : {}) })).kind,
  );
}

const only = (kind: SourceOutcome["kind"]): SourceOutcome["kind"][] => Array(CONTRADICTIONS.length + 1).fill(kind);

describe("what Telegram answered", () => {
  it("401, on any method → credentialStale", () => {
    for (const method of EVERY_METHOD) expect(outcomesOf(method, 401), method).toEqual(only("credentialStale"));
  });

  it("429 → throttled, with retry-after in milliseconds when it is positive and the runtime's default otherwise", () => {
    for (const method of EVERY_METHOD) expect(outcomesOf(method, 429, { retryAfterSeconds: 3 }), method).toEqual(only("throttled"));
    expect(classifyTelegramError(answered("getWebhookInfo", 429, { retryAfterSeconds: 3, description: "Unauthorized" }))).toMatchObject({
      kind: "throttled",
      retryAfterMs: 3000,
    });
    for (const seconds of [undefined, 0, -1]) {
      const outcome = classifyTelegramError(answered("getMe", 429, seconds === undefined ? {} : { retryAfterSeconds: seconds }));
      expect(outcome.kind).toBe("throttled");
      expect(outcome, String(seconds)).not.toHaveProperty("retryAfterMs");
    }
  });

  it("5xx, a JSON body or an HTML one → retry", () => {
    for (const status of [500, 502, 503, 504]) {
      for (const method of EVERY_METHOD) expect(outcomesOf(method, status), `${method} ${status}`).toEqual(only("retry"));
    }
    // A proxy's HTML page carries no Bot API body at all.
    expect(classifyTelegramError(new BotApiError({ method: "getMe", status: 502, description: "(no Bot API body)" })).kind).toBe("retry");
  });

  it("400 with a migration id, on a per-group method → forbidden, never itemGone", () => {
    for (const method of PER_GROUP) {
      expect(outcomesOf(method, 400, { migrateToChatId: -1_001_234_567_890 }), method).toEqual(only("forbidden"));
    }
  });

  it("ChatMigrated — that same answer, as a per-group call names it → forbidden, carrying the new id and Telegram's reason", () => {
    for (const method of PER_GROUP) {
      for (const description of [undefined, ...CONTRADICTIONS]) {
        const migrated = new ChatMigrated(
          answered(method, 400, { migrateToChatId: -1_001_234_567_890, ...(description ? { description } : {}) }),
          -1_001_234_567_890,
        );
        expect(migrated.migrateToChatId).toBe(-1_001_234_567_890);
        expect(classifyTelegramError(migrated), `${method} ${description}`).toEqual({
          kind: "forbidden",
          reason: `Telegram answered ${method} 400 (error_code 400): ${description ?? "as Telegram says it"} [forbidden]`,
        });
      }
    }
  });

  it("any other 400 or 403, on a per-group method → forbidden — never itemGone, never needsReconnect", () => {
    for (const status of [400, 403]) {
      for (const method of PER_GROUP) expect(outcomesOf(method, status), `${method} ${status}`).toEqual(only("forbidden"));
    }
  });

  it("400 or 403, on a bot-wide method → fatal, a migration id included", () => {
    for (const status of [400, 403]) {
      for (const method of BOT_WIDE) {
        expect(outcomesOf(method, status), `${method} ${status}`).toEqual(only("fatal"));
        expect(outcomesOf(method, status, { migrateToChatId: -1_001_234_567_890 }), `${method} ${status}`).toEqual(only("fatal"));
      }
    }
  });

  it("404, on any method → fatal, never a dead token in a read", () => {
    for (const method of EVERY_METHOD) expect(outcomesOf(method, 404), method).toEqual(only("fatal"));
  });

  it("409, any other status of 300 or more, and a 200 whose ok is not true → fatal", () => {
    for (const status of [409, 302, 413, 200]) {
      for (const method of EVERY_METHOD) expect(outcomesOf(method, status), `${method} ${status}`).toEqual(only("fatal"));
    }
  });

  it("trusts the HTTP status over Telegram's error code", () => {
    const disagreeing = new BotApiError({ method: "getMe", status: 502, errorCode: 401, description: "Unauthorized" });
    expect(classifyTelegramError(disagreeing).kind).toBe("retry");
    const other = new BotApiError({ method: "getChatMember", status: 401, errorCode: 400, description: "Bad Request" });
    expect(classifyTelegramError(other).kind).toBe("credentialStale");
  });
});

describe("what the plugin found", () => {
  it("a webhook that is not ours → needsReconnect, its reason naming only the host", () => {
    const foreign = classifyTelegramError(new WebhookNotOurs("https://relay.example.net:8443/hooks/a-path-that-is-a-secret?k=v"));
    expect(foreign.kind).toBe("needsReconnect");
    expect(foreign.reason).toContain("relay.example.net");
    expect(foreign.reason).not.toContain("a-path-that-is-a-secret");
    expect(foreign.reason).not.toContain("k=v");
    expect(foreign.reason).toMatch(/\[needsReconnect\]$/);

    const none = classifyTelegramError(new WebhookNotOurs(null));
    expect(none.kind).toBe("needsReconnect");
    expect(none.reason).toMatch(/no webhook is set/);

    // Not a URL at all: nothing of it is repeated.
    const garbled = classifyTelegramError(new WebhookNotOurs("not a url but a secret"));
    expect(garbled.kind).toBe("needsReconnect");
    expect(garbled.reason).not.toContain("secret");
  });

  it("the probe's 404 on getMe, a non-bot and a token outside the grammar → credentialStale", () => {
    expect(classifyTelegramError(new BotTokenNotAccepted(answered("getMe", 404))).kind).toBe("credentialStale");
    expect(classifyTelegramError(new BotTokenIsNotABot()).kind).toBe("credentialStale");
    expect(classifyTelegramError(new UnusableCredential("telegramPairing", "not shaped like a Bot API token")).kind).toBe(
      "credentialStale",
    );
  });

  it("Allow Groups off at the probe → forbidden, with the plugin's sentence", () => {
    expect(classifyTelegramError(new BotCannotJoinGroups())).toEqual({ kind: "forbidden", reason: ALLOW_GROUPS_OFF });
  });

  it("a getChatMember answer that does not read → forbidden: one group's, and never proof", () => {
    expect(classifyTelegramError(new ChatMemberUnreadable())).toEqual({
      kind: "forbidden",
      reason: "Telegram answered getChatMember 200 with a membership that does not read [forbidden]",
    });
  });

  it("a response too large → unretrievable", () => {
    expect(classifyTelegramError(new ResponseTooLarge(1024)).kind).toBe("unretrievable");
  });

  it("the store: a key that will not open → fatal, a database that did not answer → retry, a day it lacks → fatal", () => {
    expect(classifyTelegramError(new StoreDecryptionError("01920000-0000-7000-8000-000000000022"))).toEqual({
      kind: "fatal",
      reason: "the stored archive could not be opened [fatal]",
    });
    const unavailable = classifyTelegramError(new ReceivedStoreUnavailable("57P01"));
    expect(unavailable.kind).toBe("retry");
    expect(unavailable.reason).toContain("57P01");
    expect(classifyTelegramError(new DayNotInStore({ kind: "telegramDay", sourceObjectId: "4012345678:2026-03-04" })).kind).toBe(
      "fatal",
    );
  });

  it("a stored cursor ahead of the store's horizon, or not a decimal → cursorInvalid, the runtime's one full re-render", () => {
    // The reason is the stored `cursor_reset` and a log line: the two numbers
    // when there are two, and never a stored value that is not one.
    expect(classifyTelegramError(StoreCursorAhead.aheadOf("99999999999", "4242"))).toEqual({
      kind: "cursorInvalid",
      reason:
        "the stored cursor 99999999999 is ahead of the store's horizon 4242 — a restore into a new cluster? [cursorInvalid]",
    });
    const garbled = classifyTelegramError(StoreCursorAhead.notATransactionId());
    expect(garbled).toEqual({
      kind: "cursorInvalid",
      reason: "the stored cursor is not a decimal transaction id [cursorInvalid]",
    });
  });

  it("anything else — a transport failure, a timeout, a refused host, an undeclared budget → fatal", () => {
    const timeout = new Error("The operation was aborted due to timeout");
    timeout.name = "TimeoutError";
    for (const error of [
      new TransportFailure({ method: "POST", url: "https://api.telegram.org/getMe" }, new TypeError("fetch failed")),
      timeout,
      new DestinationNotAllowed("elsewhere.example", ["api.telegram.org"]),
      new BudgetNotDeclared("api.telegram.org", []),
      new Error("anything at all"),
      "not even an Error",
    ]) {
      expect(classifyTelegramError(error).kind, String(error)).toBe("fatal");
    }
  });
});

describe("every reason", () => {
  it("reads Telegram answered <method> <status> (error_code N): <description> [<outcome>]", () => {
    expect(classifyTelegramError(answered("getWebhookInfo", 502, { description: "Bad Gateway" })).reason).toBe(
      "Telegram answered getWebhookInfo 502 (error_code 502): Bad Gateway [retry]",
    );
    expect(classifyTelegramError(answered("getChatMember", 403, { description: "Forbidden: bot was kicked" })).reason).toBe(
      "Telegram answered getChatMember 403 (error_code 403): Forbidden: bot was kicked [forbidden]",
    );
    // The description is Telegram's, truncated: a reason reaches a log line.
    const long = classifyTelegramError(answered("getMe", 500, { description: "x".repeat(500) })).reason;
    expect(long).toBe(`Telegram answered getMe 500 (error_code 500): ${"x".repeat(200)} [retry]`);
  });
});
