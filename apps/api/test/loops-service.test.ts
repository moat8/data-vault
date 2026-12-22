import { createHash } from "node:crypto";
import { Logger } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type LifecycleEvent, LoopsService, type TransactionalKind } from "../src/modules/identity/loops.service.js";
import { parseConfig } from "../src/platform/config/config.schema.js";
import type { ConfigService } from "../src/platform/config/config.service.js";
import { RedactingConsoleLogger } from "../src/platform/http/log-redaction.js";
import { logsDuring } from "./support/captured-logs.js";

/**
 * `LoopsService`: off without a key; a new
 * Account's contact upserted with its tips choice and then its Welcome sent as a transactional
 * template; service notices by their template IDs, deduplicated per Account, kind and UTC day by a
 * hashed `Idempotency-Key`; lifecycle events by name; the contact deleted with the Account. Only the
 * address, the notice or event, the subscribed flag and `appUrl` ever leave — never the Account id —
 * and a Loops that is down or refusing never reaches the sign-in, the sweep or the deletion.
 */

const KEY = "loops_test_key";
const NEW_ACCOUNT = { accountId: "0b6f6d0e-5a47-4a53-9d5b-2f1f3f0c9a11", email: "person@example.com" };

const TEMPLATES: Record<TransactionalKind, string> = {
  welcome: "tx_welcome_id",
  reconnect: "tx_reconnect_id",
  updatesStopped: "tx_updates_stopped_id",
  updatesStoppedReminder: "tx_updates_stopped_reminder_id",
  proActive: "tx_pro_active_id",
};
const KINDS = Object.keys(TEMPLATES) as TransactionalKind[];
const EVENTS: readonly LifecycleEvent[] = ["reminder_connect_source", "reminder_add_device", "free_limit_reached"];

const ORIGIN = "https://sandbox.example.test";
/** `PUBLIC_ORIGIN` + `APP_BASE_PATH`: the one link every template is given. */
const APP_URL = "https://sandbox.example.test/app";

const CONFIGURED = {
  PUBLIC_ORIGIN: ORIGIN,
  LOOPS_API_KEY: KEY,
  LOOPS_TX_WELCOME: TEMPLATES.welcome,
  LOOPS_TX_RECONNECT: TEMPLATES.reconnect,
  LOOPS_TX_UPDATES_STOPPED: TEMPLATES.updatesStopped,
  LOOPS_TX_UPDATES_STOPPED_REMINDER: TEMPLATES.updatesStoppedReminder,
  LOOPS_TX_PRO_ACTIVE: TEMPLATES.proActive,
};

const PLAIN_HEADERS = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };

/** The key Loops is given, computed here independently of the service: `<kind>:<accountId>:<UTC day>`. */
const idempotencyKey = (kind: TransactionalKind, accountId: string, day: string) =>
  createHash("sha256").update(`${kind}:${accountId}:${day}`).digest("hex");

function service(env: Record<string, string> = CONFIGURED): LoopsService {
  return new LoopsService({ config: parseConfig(env) } as ConfigService);
}

/** One answer per call, in order; the last one repeats. A fresh `Response` each time. */
function stubFetch(...answers: (number | Error)[]) {
  let call = 0;
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => {
    const answer = answers[Math.min(call++, answers.length - 1)]!;
    if (answer instanceof Error) throw answer;
    return new Response(null, { status: answer });
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

type Call = { url: string; method: string | undefined; headers: Record<string, string>; body: unknown };
const callsOf = (fetch: ReturnType<typeof stubFetch>): Call[] =>
  fetch.mock.calls.map(([url, init]) => ({
    url,
    method: init.method,
    headers: init.headers as Record<string, string>,
    body: JSON.parse(init.body as string),
  }));

const silenceWarnings = () => vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("LoopsService config", () => {
  it("reads one transactional ID per notice, and none when unset", () => {
    expect(parseConfig(CONFIGURED).loopsTransactional).toEqual(TEMPLATES);
    expect(parseConfig({ LOOPS_TX_RECONNECT: "only_this" }).loopsTransactional).toEqual({ reconnect: "only_this" });
    expect(parseConfig({}).loopsTransactional).toEqual({});
  });
});

describe("LoopsService appUrl", () => {
  it("gives every notice and event the app's address, from PUBLIC_ORIGIN and the app base path", async () => {
    // One Loops team serves dev and prod: the link is ours to give, never the template's.
    const origins = [
      ["https://vault.example.test", "https://vault.example.test/app"],
      ["https://vault.example.test/", "https://vault.example.test/app"],
      ["https://sandbox.example.test", "https://sandbox.example.test/app"],
    ] as const;

    for (const [origin, appUrl] of origins) {
      const fetch = stubFetch(200);
      const loops = service({ ...CONFIGURED, PUBLIC_ORIGIN: origin });

      await loops.notice("reconnect", { ...NEW_ACCOUNT, now: new Date() });
      await loops.event("reminder_add_device", NEW_ACCOUNT);

      const [notice, event] = callsOf(fetch);
      expect(notice?.body).toEqual({ transactionalId: TEMPLATES.reconnect, email: NEW_ACCOUNT.email, dataVariables: { appUrl } });
      expect(event?.body).toEqual({ email: NEW_ACCOUNT.email, eventName: "reminder_add_device", eventProperties: { appUrl } });
    }
  });

  it("without PUBLIC_ORIGIN sends no notice or event, having no link to give, but still keeps the contact", async () => {
    const fetch = stubFetch(200);
    const warn = silenceWarnings();
    const { PUBLIC_ORIGIN: _origin, ...noOrigin } = CONFIGURED;
    const loops = service(noOrigin);

    expect(await loops.notice("reconnect", { ...NEW_ACCOUNT, now: new Date() })).toBe(false);
    expect(await loops.event("free_limit_reached", NEW_ACCOUNT)).toBe(false);
    await loops.signedUp({ ...NEW_ACCOUNT, tipsOptedOut: false });
    await loops.deleted(NEW_ACCOUNT);

    expect(callsOf(fetch).map((call) => call.url)).toEqual([
      "https://app.loops.so/api/v1/contacts/update",
      "https://app.loops.so/api/v1/contacts/delete",
    ]);
    expect(warn).toHaveBeenCalledTimes(3);
    for (const [message] of warn.mock.calls) {
      expect(JSON.stringify(message)).toContain("PUBLIC_ORIGIN");
      expect(JSON.stringify(message)).toContain(NEW_ACCOUNT.accountId);
      expect(JSON.stringify(message)).not.toContain(NEW_ACCOUNT.email);
    }
  });
});

describe("LoopsService without LOOPS_API_KEY", () => {
  it("sends nothing and says nothing, on every call", async () => {
    const fetch = stubFetch(200);
    const warn = silenceWarnings();
    const off = service({});

    await off.signedUp({ ...NEW_ACCOUNT, tipsOptedOut: false });
    expect(await off.notice("welcome", { ...NEW_ACCOUNT, now: new Date() })).toBe(false);
    expect(await off.event("reminder_add_device", NEW_ACCOUNT)).toBe(false);
    expect(await off.subscriptionStarted(NEW_ACCOUNT)).toBe(false);
    await off.deleted(NEW_ACCOUNT);

    expect(fetch).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(off.isConfigured).toBe(false);
    expect(service().isConfigured).toBe(true);
  });

  it("sends nothing even with template IDs configured", async () => {
    const fetch = stubFetch(200);
    const { LOOPS_API_KEY: _key, ...templatesOnly } = CONFIGURED;

    expect(await service(templatesOnly).notice("reconnect", { ...NEW_ACCOUNT, now: new Date() })).toBe(false);

    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("LoopsService.signedUp", () => {
  it("upserts the contact subscribed, then sends the Welcome template — and no signup event", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-22T23:30:00.000Z"));
    const fetch = stubFetch(200);

    await service().signedUp({ ...NEW_ACCOUNT, tipsOptedOut: false });

    expect(callsOf(fetch)).toEqual([
      {
        url: "https://app.loops.so/api/v1/contacts/update",
        method: "PUT",
        headers: PLAIN_HEADERS,
        body: { email: NEW_ACCOUNT.email, subscribed: true },
      },
      {
        url: "https://app.loops.so/api/v1/transactional",
        method: "POST",
        headers: { ...PLAIN_HEADERS, "idempotency-key": idempotencyKey("welcome", NEW_ACCOUNT.accountId, "2026-10-22") },
        body: { transactionalId: TEMPLATES.welcome, email: NEW_ACCOUNT.email, dataVariables: { appUrl: APP_URL } },
      },
    ]);
    expect(fetch.mock.calls.some(([url]) => url.includes("/events/"))).toBe(false);
  });

  it("upserts an opted-out Account's contact as unsubscribed, and still sends the Welcome", async () => {
    const fetch = stubFetch(200);

    await service().signedUp({ ...NEW_ACCOUNT, tipsOptedOut: true });

    const [upsert, welcome] = callsOf(fetch);
    expect(upsert?.body).toEqual({ email: NEW_ACCOUNT.email, subscribed: false });
    expect(welcome?.url).toBe("https://app.loops.so/api/v1/transactional");
    expect(welcome?.body).toEqual({ transactionalId: TEMPLATES.welcome, email: NEW_ACCOUNT.email, dataVariables: { appUrl: APP_URL } });
  });

  it("sends the Welcome when the contact upsert is refused or cannot reach Loops", async () => {
    const warn = silenceWarnings();

    for (const failure of [500, new Error("connect ECONNREFUSED")]) {
      warn.mockClear();
      const fetch = stubFetch(failure, 200);

      await expect(service().signedUp({ ...NEW_ACCOUNT, tipsOptedOut: false })).resolves.toBeUndefined();

      expect(callsOf(fetch).map((call) => call.url)).toEqual([
        "https://app.loops.so/api/v1/contacts/update",
        "https://app.loops.so/api/v1/transactional",
      ]);
      expect(warn).toHaveBeenCalledOnce();
      expect(JSON.stringify(warn.mock.calls[0]?.[0])).toContain(NEW_ACCOUNT.accountId);
      expect(JSON.stringify(warn.mock.calls[0]?.[0])).not.toContain(NEW_ACCOUNT.email);
    }
  });

  it("resolves, and logs without the address, when both calls fail", async () => {
    stubFetch(new Error("connect ECONNREFUSED"));
    const warn = silenceWarnings();

    await expect(service().signedUp({ ...NEW_ACCOUNT, tipsOptedOut: false })).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledTimes(2);
    for (const [message] of warn.mock.calls) {
      expect(JSON.stringify(message)).toContain(NEW_ACCOUNT.accountId);
      expect(JSON.stringify(message)).not.toContain(NEW_ACCOUNT.email);
    }
  });

  it("still upserts the contact when no Welcome template is configured, and warns about the Welcome", async () => {
    const fetch = stubFetch(200);
    const warn = silenceWarnings();

    await service({ LOOPS_API_KEY: KEY }).signedUp({ ...NEW_ACCOUNT, tipsOptedOut: false });

    expect(callsOf(fetch).map((call) => call.url)).toEqual(["https://app.loops.so/api/v1/contacts/update"]);
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls[0]?.[0])).toContain("welcome");
  });
});

describe("LoopsService.notice", () => {
  it("sends each kind's template by its ID, keyed by a hash of kind, Account and UTC day", async () => {
    // 23:59 UTC is already the next day east of Greenwich: the day in the key is UTC's.
    const now = new Date("2026-10-22T23:59:59.000Z");

    for (const kind of KINDS) {
      const fetch = stubFetch(200);

      expect(await service().notice(kind, { ...NEW_ACCOUNT, now })).toBe(true);

      expect(callsOf(fetch)).toEqual([
        {
          url: "https://app.loops.so/api/v1/transactional",
          method: "POST",
          headers: { ...PLAIN_HEADERS, "idempotency-key": idempotencyKey(kind, NEW_ACCOUNT.accountId, "2026-10-22") },
          body: { transactionalId: TEMPLATES[kind], email: NEW_ACCOUNT.email, dataVariables: { appUrl: APP_URL } },
        },
      ]);
    }
  });

  it("gives the same key for the same day and a new one the next", async () => {
    const fetch = stubFetch(200);
    const keyOf = (index: number) => (fetch.mock.calls[index]?.[1].headers as Record<string, string>)["idempotency-key"];

    await service().notice("reconnect", { ...NEW_ACCOUNT, now: new Date("2026-10-22T00:00:00.000Z") });
    await service().notice("reconnect", { ...NEW_ACCOUNT, now: new Date("2026-10-22T23:59:59.999Z") });
    await service().notice("reconnect", { ...NEW_ACCOUNT, now: new Date("2026-10-23T00:00:00.000Z") });
    await service().notice("updatesStopped", { ...NEW_ACCOUNT, now: new Date("2026-10-23T00:00:00.000Z") });

    expect(keyOf(0)).toMatch(/^[0-9a-f]{64}$/);
    expect(keyOf(1)).toBe(keyOf(0));
    expect(keyOf(2)).not.toBe(keyOf(0));
    expect(keyOf(3)).not.toBe(keyOf(2));
  });

  it("counts a 409 — the key already used today — as delivered", async () => {
    stubFetch(409);
    const warn = silenceWarnings();

    expect(await service().notice("updatesStoppedReminder", { ...NEW_ACCOUNT, now: new Date() })).toBe(true);

    expect(warn).not.toHaveBeenCalled();
  });

  it("never rejects on a date it cannot key: answers false and warns, sending nothing", async () => {
    const fetch = stubFetch(200);
    const warn = silenceWarnings();

    await expect(service().notice("updatesStopped", { ...NEW_ACCOUNT, now: new Date(Number.NaN) })).resolves.toBe(false);

    expect(fetch).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls[0]?.[0])).toContain(NEW_ACCOUNT.accountId);
    expect(JSON.stringify(warn.mock.calls[0]?.[0])).not.toContain(NEW_ACCOUNT.email);
  });

  it("answers false, and logs the Account id but not the address, on a 5xx, a timeout or no answer", async () => {
    const warn = silenceWarnings();
    const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");

    for (const failure of [500, 503, timeout, new Error("connect ECONNREFUSED")]) {
      warn.mockClear();
      const fetch = stubFetch(failure);

      expect(await service().notice("reconnect", { ...NEW_ACCOUNT, now: new Date() })).toBe(false);

      expect(fetch.mock.calls[0]?.[1].signal).toBeInstanceOf(AbortSignal);
      expect(warn).toHaveBeenCalledOnce();
      expect(JSON.stringify(warn.mock.calls[0]?.[0])).toContain(NEW_ACCOUNT.accountId);
      expect(JSON.stringify(warn.mock.calls[0]?.[0])).not.toContain(NEW_ACCOUNT.email);
    }
  });

  it("answers false and warns, sending nothing, for a kind with no configured template", async () => {
    const fetch = stubFetch(200);
    const warn = silenceWarnings();

    expect(await service({ LOOPS_API_KEY: KEY }).notice("reconnect", { ...NEW_ACCOUNT, now: new Date() })).toBe(false);

    expect(fetch).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls[0]?.[0])).toContain("reconnect");
    expect(JSON.stringify(warn.mock.calls[0]?.[0])).toContain(NEW_ACCOUNT.accountId);
    expect(JSON.stringify(warn.mock.calls[0]?.[0])).not.toContain(NEW_ACCOUNT.email);
  });
});

describe("LoopsService.event", () => {
  it("sends each lifecycle event with the address and its name only, and says whether Loops took it", async () => {
    for (const name of EVENTS) {
      const fetch = stubFetch(200);

      expect(await service().event(name, NEW_ACCOUNT)).toBe(true);

      expect(callsOf(fetch)).toEqual([
        {
          url: "https://app.loops.so/api/v1/events/send",
          method: "POST",
          headers: PLAIN_HEADERS,
          body: { email: NEW_ACCOUNT.email, eventName: name, eventProperties: { appUrl: APP_URL } },
        },
      ]);
    }
  });

  it("answers false, and logs the Account id but not the address, when Loops refuses or cannot be reached", async () => {
    const warn = silenceWarnings();

    for (const failure of [500, new Error("connect ECONNREFUSED")]) {
      warn.mockClear();
      stubFetch(failure);

      expect(await service().event("free_limit_reached", NEW_ACCOUNT)).toBe(false);

      expect(warn).toHaveBeenCalledOnce();
      expect(JSON.stringify(warn.mock.calls[0]?.[0])).toContain(NEW_ACCOUNT.accountId);
      expect(JSON.stringify(warn.mock.calls[0]?.[0])).not.toContain(NEW_ACCOUNT.email);
    }
  });
});

describe("LoopsService and a 409 without an Idempotency-Key", () => {
  it("is a refusal for an event, a contact upsert and a contact delete: only a keyed notice may count a 409 as taken", async () => {
    const warn = silenceWarnings();

    stubFetch(409);
    expect(await service().event("reminder_connect_source", NEW_ACCOUNT)).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls[0]?.[0])).toContain("event reminder_connect_source");
    expect(JSON.stringify(warn.mock.calls[0]?.[0])).toContain("409");

    warn.mockClear();
    // The upsert's 409 is refused and warned about; the keyed Welcome after it takes its own 409.
    stubFetch(409);
    await service().signedUp({ ...NEW_ACCOUNT, tipsOptedOut: false });
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls[0]?.[0])).toContain("contact upsert");
    expect(JSON.stringify(warn.mock.calls[0]?.[0])).toContain("409");

    warn.mockClear();
    stubFetch(409);
    await service().deleted(NEW_ACCOUNT);
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls[0]?.[0])).toContain("contact delete");
    expect(JSON.stringify(warn.mock.calls[0]?.[0])).toContain("409");

    for (const [message] of warn.mock.calls) expect(JSON.stringify(message)).not.toContain(NEW_ACCOUNT.email);
  });
});

describe("LoopsService.subscriptionStarted", () => {
  it("sends the Pro-active notice, not the subscription_started event, and says whether Loops took it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-22T08:00:00.000Z"));
    const fetch = stubFetch(200);

    expect(await service().subscriptionStarted(NEW_ACCOUNT)).toBe(true);

    expect(callsOf(fetch)).toEqual([
      {
        url: "https://app.loops.so/api/v1/transactional",
        method: "POST",
        headers: { ...PLAIN_HEADERS, "idempotency-key": idempotencyKey("proActive", NEW_ACCOUNT.accountId, "2026-10-22") },
        body: { transactionalId: TEMPLATES.proActive, email: NEW_ACCOUNT.email, dataVariables: { appUrl: APP_URL } },
      },
    ]);
  });

  it("answers true on a 409 and false when Loops refuses, cannot be reached, or the template is not configured", async () => {
    silenceWarnings();

    stubFetch(409);
    expect(await service().subscriptionStarted(NEW_ACCOUNT)).toBe(true);
    stubFetch(500);
    expect(await service().subscriptionStarted(NEW_ACCOUNT)).toBe(false);
    stubFetch(new Error("connect ECONNREFUSED"));
    expect(await service().subscriptionStarted(NEW_ACCOUNT)).toBe(false);
    const fetch = stubFetch(200);
    expect(await service({ LOOPS_API_KEY: KEY }).subscriptionStarted(NEW_ACCOUNT)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("LoopsService.deleted", () => {
  it("deletes the contact by address", async () => {
    const fetch = stubFetch(200);

    await service().deleted(NEW_ACCOUNT);

    expect(callsOf(fetch)).toEqual([
      {
        url: "https://app.loops.so/api/v1/contacts/delete",
        method: "POST",
        headers: PLAIN_HEADERS,
        body: { email: NEW_ACCOUNT.email },
      },
    ]);
  });

  it("resolves and logs, without the address, when the contact delete fails", async () => {
    const warn = silenceWarnings();

    stubFetch(404);
    await expect(service().deleted(NEW_ACCOUNT)).resolves.toBeUndefined();
    stubFetch(new Error("connect ECONNREFUSED"));
    await expect(service().deleted(NEW_ACCOUNT)).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledTimes(2);
    for (const [message] of warn.mock.calls) {
      expect(JSON.stringify(message)).toContain(NEW_ACCOUNT.accountId);
      expect(JSON.stringify(message)).not.toContain(NEW_ACCOUNT.email);
    }
  });
});

describe("LoopsService and the Account id", () => {
  it("keeps nested failure data out of the actual log while retaining safe codes and the Account", async () => {
    const privateData = "private-provider-document customer@example.test password-sentinel";
    const database = Object.assign(new Error(privateData), { code: "42703" });
    stubFetch(new Error(`query params ${privateData}`, { cause: database }));
    const logger = new RedactingConsoleLogger({ json: true, colors: false });
    vi.spyOn(Logger.prototype, "warn").mockImplementation((message: unknown) => logger.warn(message));

    const captured = await logsDuring(() => service().notice("reconnect", { ...NEW_ACCOUNT, now: new Date() }));

    expect(captured.result).toBe(false);
    expect(JSON.parse(captured.logs).message).toMatchObject({
      operation: "loops_request_failed", action: "notice reconnect", account_id: NEW_ACCOUNT.accountId, sqlstate: "42703",
    });
    for (const value of ["private-provider-document", "customer@example.test", "password-sentinel", "query params"]) {
      expect(captured.logs).not.toContain(value);
    }
  });

  it("never puts the Account id, or any field but the allowed ones, in anything sent to Loops", async () => {
    const fetch = stubFetch(200);
    const loops = service();

    await loops.signedUp({ ...NEW_ACCOUNT, tipsOptedOut: true });
    for (const kind of KINDS) await loops.notice(kind, { ...NEW_ACCOUNT, now: new Date() });
    for (const name of EVENTS) await loops.event(name, NEW_ACCOUNT);
    await loops.subscriptionStarted(NEW_ACCOUNT);
    await loops.deleted(NEW_ACCOUNT);

    // The address, the notice or event, the subscribed flag — and `appUrl`, our own address, the same
    // for everybody in an environment and nothing about the person.
    const allowed = new Set(["email", "subscribed", "transactionalId", "eventName", "dataVariables", "eventProperties"]);
    expect(fetch.mock.calls.length).toBe(2 + KINDS.length + EVENTS.length + 1 + 1);
    for (const [url, init] of fetch.mock.calls) {
      expect(url).not.toContain(NEW_ACCOUNT.accountId);
      expect(String(init.body)).not.toContain(NEW_ACCOUNT.accountId);
      expect(JSON.stringify(init.headers)).not.toContain(NEW_ACCOUNT.accountId);
      const body = JSON.parse(init.body as string) as Record<string, unknown>;
      for (const field of Object.keys(body)) expect(allowed).toContain(field);
      for (const nested of [body.dataVariables, body.eventProperties]) {
        if (nested !== undefined) expect(nested).toEqual({ appUrl: APP_URL });
      }
    }
  });
});
