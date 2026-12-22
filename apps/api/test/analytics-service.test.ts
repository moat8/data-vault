import { Logger } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AnalyticsObjections, AnalyticsService } from "../src/platform/analytics/analytics.js";
import { parseConfig } from "../src/platform/config/config.schema.js";
import type { ConfigService } from "../src/platform/config/config.service.js";

/**
 * `AnalyticsService`: off means nothing happens, on means only the catalogue leaves,
 * and neither a malformed event nor a PostHog that is down ever reaches the caller. An Account that
 * has objected has nothing sent at all.
 *
 * `fetch` is stubbed globally — the service's one way out — so every assertion about what was sent
 * is an assertion about the exact body PostHog would have received.
 */

const KEY = "phc_testtesttesttesttest";
const ACCOUNT = "0b6f6d0e-5a47-4a53-9d5b-2f1f3f0c9a11";
const OTHER_ACCOUNT = "7d0c1b52-3f7e-4f7b-8a53-1c2d3e4f5a6b";
const GMAIL = { source_type: "gmail", experimental: false } as const;
const GMAIL_CONNECT = { ...GMAIL, purpose: "connect" } as const;

/** The `accounts` column as a set the test edits, with every question it was asked kept. */
function objections(...objected: string[]): AnalyticsObjections & { objected: Set<string>; asked: string[][] } {
  const set = new Set(objected);
  const asked: string[][] = [];
  return {
    objected: set,
    asked,
    objectedAmong: async (ids) => {
      asked.push([...ids]);
      return new Set(ids.filter((id) => set.has(id)));
    },
  };
}

function service(
  env: Record<string, string> = { POSTHOG_KEY: KEY },
  check: AnalyticsObjections = objections(),
): AnalyticsService {
  return new AnalyticsService({ config: parseConfig(env) } as ConfigService, check);
}

interface SentBody {
  readonly api_key: string;
  readonly batch: readonly {
    readonly event: string;
    readonly distinct_id: string;
    readonly uuid: string;
    readonly timestamp: string;
    readonly properties: Record<string, unknown>;
  }[];
}

/** Answers in order; the last answer repeats. A `null` answer never settles. */
function stubFetch(...answers: (Response | Error | null)[]): { sent: SentBody[]; urls: string[] } {
  const sent: SentBody[] = [];
  const urls: string[] = [];
  let call = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: { body: string }) => {
      urls.push(url);
      sent.push(JSON.parse(init.body) as SentBody);
      const answer = answers.length === 0 ? new Response(null, { status: 200 }) : answers[Math.min(call++, answers.length - 1)];
      if (answer === null) return new Promise<never>(() => undefined);
      if (answer instanceof Error) throw answer;
      return answer;
    }),
  );
  return { sent, urls };
}

const ok = () => new Response(null, { status: 200 });
const events = (sent: SentBody[]) => sent.flatMap((body) => body.batch.map((event) => event.event));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("AnalyticsService, unconfigured", () => {
  it("does nothing at all — no queue, no timer, no request", async () => {
    vi.useFakeTimers();
    const { sent } = stubFetch();
    const analytics = service({});
    analytics.capture("source_clicked", { accountId: ACCOUNT }, GMAIL);
    expect(vi.getTimerCount()).toBe(0);
    await analytics.flush();
    await analytics.onApplicationShutdown();
    expect(sent).toHaveLength(0);
  });
});

describe("AnalyticsService, configured", () => {
  it("sends one batch to /batch/ with the project key, under the Account id, with a person profile", async () => {
    const { sent, urls } = stubFetch();
    const analytics = service();
    analytics.capture("connect_started", { accountId: ACCOUNT }, GMAIL_CONNECT);
    await analytics.flush();

    expect(urls).toEqual(["https://eu.i.posthog.com/batch/"]);
    expect(sent[0]?.api_key).toBe(KEY);
    const [event] = sent[0]?.batch ?? [];
    expect(event?.event).toBe("connect_started");
    expect(event?.distinct_id).toBe(ACCOUNT);
    expect(event?.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(event?.properties).toEqual({ source_type: "gmail", experimental: false, purpose: "connect", $lib: "moat8-api", $geoip_disable: true });
  });

  it("honours POSTHOG_HOST", async () => {
    const { urls } = stubFetch();
    const analytics = service({ POSTHOG_KEY: KEY, POSTHOG_HOST: "http://localhost:4318/" });
    analytics.capture("connect_started", { accountId: ACCOUNT }, GMAIL_CONNECT);
    await analytics.flush();
    expect(urls).toEqual(["http://localhost:4318/batch/"]);
  });

  it("gives an anonymous event a throwaway id and no person profile", async () => {
    const { sent } = stubFetch();
    const analytics = service();
    analytics.capture("source_clicked", "anonymous", GMAIL);
    analytics.capture("source_clicked", "anonymous", GMAIL);
    await analytics.flush();

    const [first, second] = sent[0]?.batch ?? [];
    expect(first?.distinct_id).toMatch(/^anon-/);
    expect(first?.distinct_id).not.toBe(second?.distinct_id);
    expect(first?.properties.$process_person_profile).toBe(false);
  });

  it("drops invalid properties without printing their keys or values", async () => {
    const { sent } = stubFetch();
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const analytics = service();
    // A property the catalogue does not name — the shape a careless call site would produce.
    analytics.capture("connect_started", { accountId: ACCOUNT }, { ...GMAIL_CONNECT, "private-document-title": "a@b.c" } as never);
    await analytics.flush();

    expect(sent).toHaveLength(0);
    const logged = warn.mock.calls.map((call) => String(call[0])).join("\n");
    expect(logged).toContain("connect_started dropped");
    expect(logged).not.toContain("private-document-title");
    expect(logged).not.toContain("a@b.c");
  });

  it("drops unknown event names without logging the supplied name", async () => {
    const { sent } = stubFetch();
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const analytics = service();
    for (const event of ["private-document-event", "constructor", "__proto__"]) {
      analytics.capture(event as never, { accountId: ACCOUNT }, GMAIL as never);
    }
    await analytics.flush();

    expect(sent).toHaveLength(0);
    expect(warn).toHaveBeenCalledExactlyOnceWith("analytics: unknown event dropped — it does not match the catalogue");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private-document-event");
  });

  it("gives a once-only milestone a stable, well-formed uuid, per Account", async () => {
    const { sent } = stubFetch();
    const analytics = service();
    const at = new Date("2026-09-26T10:00:00Z");
    analytics.capture("connect_succeeded", { accountId: ACCOUNT }, GMAIL_CONNECT, { at, onceKey: "connection-1" });
    analytics.capture("connect_succeeded", { accountId: ACCOUNT }, GMAIL_CONNECT, { at, onceKey: "connection-1" });
    analytics.capture("connect_succeeded", { accountId: OTHER_ACCOUNT }, GMAIL_CONNECT, { at, onceKey: "connection-1" });
    await analytics.flush();

    const [first, second, other] = sent[0]?.batch ?? [];
    expect(first?.uuid).toBe(second?.uuid);
    expect(first?.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(other?.uuid).not.toBe(first?.uuid);
    expect(first?.timestamp).toBe(at.toISOString());
  });

  it("flushes on its own once twenty events are waiting, and on the timer before that", async () => {
    vi.useFakeTimers();
    const { sent } = stubFetch();
    const analytics = service();
    analytics.capture("connect_started", { accountId: ACCOUNT }, GMAIL_CONNECT);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent).toHaveLength(1);

    for (let i = 0; i < 20; i += 1) analytics.capture("connect_started", { accountId: ACCOUNT }, GMAIL_CONNECT);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.batch).toHaveLength(20);
  });
});

describe("AnalyticsService, when PostHog fails", () => {
  it("does not print a non-Error thrown by the sender", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", vi.fn(async () => { throw "private-provider-content"; }));
    const analytics = service();
    analytics.capture("source_clicked", { accountId: ACCOUNT }, GMAIL);

    await analytics.flush();

    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ operation: "analytics_failed", stage: "send", kind: "unknown" }));
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private-provider-content");
  });

  it("never lets a network failure reach the caller, and retries the batch once on its own timer", async () => {
    vi.useFakeTimers();
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const { sent } = stubFetch(new Error("connect ECONNREFUSED"), ok());
    const analytics = service();
    analytics.capture("connect_started", { accountId: ACCOUNT }, GMAIL_CONNECT);
    await expect(analytics.flush()).resolves.toBeUndefined();
    expect(sent).toHaveLength(1);

    // Nothing else is captured: the retry does not wait for a next event to carry it.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sent).toHaveLength(2);
    expect(events(sent)).toEqual(["connect_started", "connect_started"]);
  });

  it("retries a 5xx once and then drops it", async () => {
    vi.useFakeTimers();
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const { sent } = stubFetch(new Response(null, { status: 503 }));
    const analytics = service();
    analytics.capture("connect_started", { accountId: ACCOUNT }, GMAIL_CONNECT);
    await analytics.flush();
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(2);
  });

  it("drops, without retrying, a batch PostHog refused as malformed", async () => {
    vi.useFakeTimers();
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const { sent } = stubFetch(new Response(null, { status: 400 }), ok());
    const analytics = service();
    analytics.capture("connect_started", { accountId: ACCOUNT }, GMAIL_CONNECT);
    await analytics.flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(1);
  });

  it("counts events waiting for their retry against the 1 000 cap", async () => {
    vi.useFakeTimers();
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    let down = true;
    const sent: SentBody[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: { body: string }) => {
        sent.push(JSON.parse(init.body) as SentBody);
        if (down) throw new Error("connect ECONNREFUSED");
        return ok();
      }),
    );
    const analytics = service();
    for (let i = 0; i < 1_000; i += 1) analytics.capture("connect_started", { accountId: ACCOUNT }, GMAIL_CONNECT);
    await vi.advanceTimersByTimeAsync(0);
    // All thousand failed and wait for their retry; the queue itself is empty.
    analytics.capture("source_clicked", { accountId: ACCOUNT }, GMAIL);

    down = false;
    sent.length = 0;
    await vi.advanceTimersByTimeAsync(30_000);
    await analytics.flush();
    expect(events(sent)).toHaveLength(1_000);
    expect(events(sent)).not.toContain("source_clicked");
  });

  it("logs an outage again once its interval has passed, not on every failure", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    stubFetch(new Error("connect ECONNREFUSED"));
    const analytics = service();
    const failOnce = async () => {
      analytics.capture("connect_started", { accountId: ACCOUNT }, GMAIL_CONNECT);
      await analytics.flush();
    };

    await failOnce();
    await failOnce();
    expect(warn).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await failOnce();
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe("AnalyticsService, when an Account has objected", () => {
  it("sends none of that Account's events, and everyone else's as before", async () => {
    const { sent } = stubFetch();
    const analytics = service(undefined, objections(ACCOUNT));
    analytics.capture("connect_started", { accountId: ACCOUNT }, GMAIL_CONNECT);
    analytics.capture("connect_started", { accountId: OTHER_ACCOUNT }, GMAIL_CONNECT);
    analytics.capture("source_clicked", "anonymous", GMAIL);
    analytics.capture("signed_in", { accountId: ACCOUNT }, { method: "google", is_new: false });
    await analytics.flush();

    expect(sent).toHaveLength(1);
    expect(sent[0]?.batch.map((event) => event.distinct_id)).toEqual([OTHER_ACCOUNT, expect.stringMatching(/^anon-/)]);
  });

  it("drops what was queued before the objection, when the objection comes before the batch leaves", async () => {
    const { sent } = stubFetch();
    const check = objections();
    const analytics = service(undefined, check);
    analytics.capture("connect_started", { accountId: ACCOUNT }, GMAIL_CONNECT);
    check.objected.add(ACCOUNT);
    await analytics.flush();

    expect(sent).toHaveLength(0);
  });

  it.each(["server", "network"] as const)("keeps dropped events out of a retry after a %s failure, even if the objection is withdrawn", async (failure) => {
    vi.useFakeTimers();
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const { sent } = stubFetch(failure === "server" ? new Response(null, { status: 503 }) : new Error("connect ECONNREFUSED"), ok());
    const check = objections(ACCOUNT);
    const analytics = service(undefined, check);
    analytics.capture("connect_started", { accountId: ACCOUNT }, GMAIL_CONNECT);
    analytics.capture("connect_started", { accountId: OTHER_ACCOUNT }, GMAIL_CONNECT);
    await analytics.flush();

    check.objected.delete(ACCOUNT);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(sent.map((body) => body.batch.map((event) => event.distinct_id))).toEqual([[OTHER_ACCOUNT], [OTHER_ACCOUNT]]);
  });

  it("asks once per batch, each Account once, and never about an anonymous event", async () => {
    stubFetch();
    const check = objections();
    const analytics = service(undefined, check);
    analytics.capture("source_clicked", "anonymous", GMAIL);
    await analytics.flush();
    expect(check.asked).toEqual([]);

    analytics.capture("connect_started", { accountId: ACCOUNT }, GMAIL_CONNECT);
    analytics.capture("connect_succeeded", { accountId: ACCOUNT }, GMAIL_CONNECT);
    analytics.capture("source_clicked", "anonymous", GMAIL);
    await analytics.flush();
    expect(check.asked).toEqual([[ACCOUNT]]);
  });

  it("sends nothing when it cannot tell who objected, and checks again on the one more try", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const { sent } = stubFetch();
    let calls = 0;
    const analytics = service(undefined, {
      objectedAmong: async () => {
        calls += 1;
        if (calls === 1) throw new Error("connection terminated");
        return new Set();
      },
    });
    analytics.capture("connect_started", { accountId: ACCOUNT }, GMAIL_CONNECT);
    await expect(analytics.flush()).resolves.toBeUndefined();
    expect(sent).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ operation: "analytics_failed", stage: "send", kind: "error" }));

    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toBe(2);
    expect(events(sent)).toEqual(["connect_started"]);
  });

  it("drops the batch, unsent, when the one more try cannot tell either", async () => {
    vi.useFakeTimers();
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const { sent } = stubFetch();
    const analytics = service(undefined, {
      objectedAmong: () => Promise.reject(new Error("connection terminated")),
    });
    analytics.capture("connect_started", { accountId: ACCOUNT }, GMAIL_CONNECT);
    await analytics.flush();
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(sent).toHaveLength(0);
  });
});

describe("AnalyticsService, on shutdown", () => {
  it("flushes what is queued, and accepts nothing after it", async () => {
    const { sent } = stubFetch();
    const analytics = service();
    analytics.capture("connect_started", { accountId: ACCOUNT }, GMAIL_CONNECT);
    await analytics.onApplicationShutdown();
    analytics.capture("connect_started", { accountId: ACCOUNT }, GMAIL_CONNECT);
    await analytics.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.batch).toHaveLength(1);
  });

  it("gives up on a PostHog that never answers after five seconds", async () => {
    vi.useFakeTimers();
    stubFetch(null);
    const analytics = service();
    analytics.capture("connect_started", { accountId: ACCOUNT }, GMAIL_CONNECT);
    let done = false;
    void analytics.onApplicationShutdown().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
  });
});
