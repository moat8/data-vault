import { AccountDeleting } from "../src/modules/billing/access.service.js";
import { describe, expect, it, vi } from "vitest";
import { Logger } from "@nestjs/common";
import { PROVIDER_CONCURRENCY, mapWithBoundedConcurrency } from "../src/modules/ingestion/bounded-concurrency.js";
import {
  BudgetedHttpTransport,
  laneThrottleCounts,
  resetLaneThrottleCounts,
} from "../src/modules/ingestion/budgeted-transport.js";
import { selectRequestBudget } from "../src/modules/ingestion/ingestion.module.js";
import { RedisRequestBudget } from "../src/modules/ingestion/redis-request-budget.js";
import {
  BudgetEmpty,
  BudgetNotDeclared,
  BudgetUnsatisfiable,
  InMemoryRequestBudget,
  budgetForRequest,
  budgetKeyOf,
  connectionScopedBudgetAccount,
  parseBudgetKey,
} from "../src/modules/ingestion/request-budget.js";
import type { RequestBudgetDeclarations } from "../src/modules/ingestion/request-budget.js";
import {
  FetchHttpTransport,
  type HttpRequest,
  HttpResponseError,
  RequestTimedOut,
  toHttpResponse,
} from "../src/modules/ingestion/transport.js";
import { ExponentialBackoffRetryPolicy } from "../src/modules/ingestion/retry-policy.js";
import { SingleFlight } from "../src/modules/ingestion/single-flight.js";
import {
  CredentialRenewalNotBuilt,
  SingleFlightCredentialRenewal,
  UnimplementedCredentialRenewal,
} from "../src/modules/ingestion/credential-renewal.js";
import type { AuthKind } from "../src/modules/ingestion/auth-kind.js";
import { revealSourceSecret } from "../src/modules/connections/source-credential.js";
import { sourceCredentialForTest } from "../src/modules/connections/source-credential.testing.js";
import { vaultScopeForTest } from "../src/platform/db/scope/vault-scope.testing.js";
import type { ConfigService } from "../src/platform/config/config.service.js";
import type { QueueService } from "../src/platform/queue/queue.module.js";

/**
 * **The runtime's four policies — real interfaces, narrow implementations**.
 *
 * Each one is tested for the *property* it exists to hold, not for its numbers: the numbers are the
 * guess a live provider corrects, and asserting on them would be asserting on the guess. What is
 * asserted is that single-flight de-duplicates, that a throttle pauses the **whole bucket**, that a
 * bound is a bound, and that one item's failure does not cost the batch.
 */

/** A renewable declaration, complete enough for `AuthKind` — the renewal cares only that it is one. */
const RENEWABLE_AUTH_KIND = {
  kind: "oauth2-refresh",
  authorizationEndpoint: "https://a",
  tokenEndpoint: "https://t",
  scopes: [],
  oauthClient: { from: "config", key: "example" },
  apiHosts: ["api.test"],
} as const satisfies AuthKind;

const KEY = { quota: "google-drive", providerAccountId: "someone@example.com" };
const DECLARATION = { quota: "google-drive", capacity: 10, refillPerMinute: 60, costPerCall: 1 };

describe("the request budget", () => {
  it("is keyed by (quota, account), so two Sources over one API share one bucket", () => {
    // Drive and Docs both reach the Drive API, so they must share a
    // bucket; Sheets does not, so it must not. The old key was `google:<vault>` for all of them,
    // which was safe and wrong in the direction that makes a fast API wait for a slow one.
    expect(budgetKeyOf({ quota: "google-drive", providerAccountId: "a@example.com" })).toBe("google-drive:a@example.com");
    expect(budgetKeyOf({ quota: "google-drive", providerAccountId: "b@example.com" })).not.toBe(
      budgetKeyOf({ quota: "google-drive", providerAccountId: "a@example.com" }),
    );
    expect(budgetKeyOf({ quota: "google-sheets", providerAccountId: "a@example.com" })).not.toBe(
      budgetKeyOf({ quota: "google-drive", providerAccountId: "a@example.com" }),
    );
  });

  it("keys the session that discovers the account by the Connection, not by the account", () => {
    // ⚠  Google meters **per user**. A Vault coincided with a Google user only
    // while one Google account was never connected to two Vaults — which sign-in being Google-only
    // makes an ordinary case rather than an adversarial one, and which this product refuses to
    // enforce. Keyed by Vault, those two Vaults held two buckets over one real allowance.
    // And the session whose job is to *discover* the account keys by the Connection instead — one
    // `users.getProfile`, deliberately unpaced against an identity we are in the middle of asking for.
    expect(budgetKeyOf({ quota: "google-gmail", providerAccountId: connectionScopedBudgetAccount("c-1") })).toBe(
      "google-gmail:connection:c-1",
    );
  });

  it("finds a host's declaration case-insensitively, and answers nothing for one it does not cover", () => {
    // The map is written by hand and a URL's host is case-insensitive; a budget missed because of a
    // capital letter would be a call spending from nothing at all.
    const declarations = {
      "WWW.googleapis.com": { quota: "google-drive", capacity: 325_000, refillPerMinute: 325_000, costPerCall: 200 },
      "sheets.googleapis.com": { quota: "google-sheets", capacity: 60, refillPerMinute: 60, costPerCall: 1 },
    };

    expect(budgetForRequest(declarations, "https://www.googleapis.com/drive/v3/files")?.quota).toBe("google-drive");
    expect(budgetForRequest(declarations, "https://sheets.googleapis.com/v4/spreadsheets/x")?.costPerCall).toBe(1);
    expect(budgetForRequest(declarations, "https://gmail.googleapis.com/gmail/v1/users/me/messages")).toBeUndefined();
  });

  it("meters per method when a key carries a path prefix, longest whole segment first", () => {
    // Slack meters `conversations.replies` and `conversations.history`
    // as independent buckets on one hostname, and roughly 100 000 replies calls against roughly
    // 1 000 history calls means the throttle we earn is overwhelmingly a replies throttle — which,
    // under one bucket, stops the census from listing, and a census that cannot list earns no
    // deletion permit.
    const declarations = {
      "slack.com": { quota: "slack-web", capacity: 5, refillPerMinute: 20, costPerCall: 1 },
      "slack.com/api/conversations.history": {
        quota: "slack-conversations-history",
        capacity: 10,
        refillPerMinute: 50,
        costPerCall: 1,
      },
      "slack.com/api/conversations.replies": {
        quota: "slack-conversations-replies",
        capacity: 10,
        refillPerMinute: 50,
        costPerCall: 1,
      },
    };

    expect(budgetForRequest(declarations, "https://slack.com/api/conversations.replies?ts=1")?.quota).toBe(
      "slack-conversations-replies",
    );
    expect(budgetForRequest(declarations, "https://slack.com/api/conversations.history")?.quota).toBe(
      "slack-conversations-history",
    );
    // The bare host is the zero-length prefix and always matches last, so every method nobody named
    // is priced at the catch-all rather than at whichever lane happened to be written first.
    expect(budgetForRequest(declarations, "https://slack.com/api/auth.test")?.quota).toBe("slack-web");
    // ⚠ Whole segments only: a prefix may not claim a longer method name that merely starts with it.
    expect(budgetForRequest(declarations, "https://slack.com/api/conversations.historyExtra")?.quota).toBe("slack-web");
  });

  it("matches the host half case-insensitively and the path half case-sensitively", () => {
    // ⚠ The lookup this replaced lowercased the whole key, which would have been silently wrong the
    // first time a provider used a capital in a path — a call landing in the catch-all with nothing
    // anywhere saying so.
    const declarations = {
      "API.example.com": { quota: "catch-all", capacity: 5, refillPerMinute: 20, costPerCall: 1 },
      "api.example.com/v1/Documents": { quota: "documents", capacity: 5, refillPerMinute: 20, costPerCall: 1 },
    };

    expect(budgetForRequest(declarations, "https://API.EXAMPLE.com/v1/Documents")?.quota).toBe("documents");
    expect(budgetForRequest(declarations, "https://api.example.com/v1/documents")?.quota).toBe("catch-all");
  });

  it("names the lane from the pathname alone — never the query and never the body", () => {
    // A second fact that can disagree with the URL is a second fact to keep in step, which is why a
    // `budgetLane?: string` on the request was refused too.
    const declarations = {
      "api.example.com": { quota: "catch-all", capacity: 5, refillPerMinute: 20, costPerCall: 1 },
      "api.example.com/rpc/expensive": { quota: "expensive", capacity: 5, refillPerMinute: 20, costPerCall: 1 },
    };

    expect(budgetForRequest(declarations, "https://api.example.com/rpc?method=/rpc/expensive")?.quota).toBe("catch-all");
    expect(budgetForRequest(declarations, "https://api.example.com/rpc/expensive?method=cheap")?.quota).toBe("expensive");
  });

  it("takes a key apart into a host and a path, and refuses one that is neither", () => {
    expect(parseBudgetKey("Slack.com")).toEqual({ host: "slack.com", path: "" });
    expect(parseBudgetKey("slack.com/api/conversations.history")).toEqual({
      host: "slack.com",
      path: "/api/conversations.history",
    });
    // A key that is silently repaired is a key nobody checks, so these are refused at the boot
    // rather than trimmed here.
    expect(parseBudgetKey("https://slack.com/api")).toBeUndefined();
    expect(parseBudgetKey("slack.com/api/")).toBeUndefined();
    expect(parseBudgetKey("slack.com//api")).toBeUndefined();
    expect(parseBudgetKey("slack.com/api?page=2")).toBeUndefined();
    expect(parseBudgetKey("")).toBeUndefined();
  });

  it("keeps two APIs' buckets apart, which is what one declaration could not do", async () => {
    // The Drive Source calls Drive (325 000 quota *units* a minute) and Sheets (60 *requests*). A
    // Sheets crawl at its ceiling must not make a Drive call wait, and one bucket made it.
    let now = 0;
    const slept: number[] = [];
    const budget = new InMemoryRequestBudget({
      now: () => now,
      sleep: async (ms) => {
        slept.push(ms);
        now += ms;
      },
    });
    const drive = { quota: "google-drive", capacity: 10, refillPerMinute: 60, costPerCall: 1 };
    const sheets = { quota: "google-sheets", capacity: 1, refillPerMinute: 60, costPerCall: 1 };
    const signal = new AbortController().signal;

    await budget.spend({ quota: "google-sheets", providerAccountId: "a@example.com" }, sheets, signal);
    // Sheets is now empty, and Drive does not notice.
    await budget.spend({ quota: "google-drive", providerAccountId: "a@example.com" }, drive, signal);
    expect(slept).toEqual([]);

    await budget.spend({ quota: "google-sheets", providerAccountId: "a@example.com" }, sheets, signal);
    expect(slept).toEqual([1000]);
  });

  it("spends from the bucket, and waits when it is empty", async () => {
    let now = 0;
    const slept: number[] = [];
    const budget = new InMemoryRequestBudget({
      now: () => now,
      sleep: async (ms) => {
        slept.push(ms);
        now += ms;
      },
    });
    const signal = new AbortController().signal;

    for (let call = 0; call < 10; call += 1) await budget.spend(KEY, DECLARATION, signal);
    expect(slept).toEqual([]);

    // The eleventh has to wait for a refill: one unit at 60/minute is 1 000 ms.
    await budget.spend(KEY, DECLARATION, signal);
    expect(slept).toEqual([1000]);
  });

  it("pauses the whole bucket on a throttle, not just the call that hit the limit", async () => {
    // A provider that says the *account* is over its limit has said something about every Source
    // under it. Continuing to spend from a sibling is how one throttle becomes four.
    let now = 0;
    const slept: number[] = [];
    const budget = new InMemoryRequestBudget({
      now: () => now,
      sleep: async (ms) => {
        slept.push(ms);
        now += ms;
      },
    });

    budget.pause(KEY, 30_000);
    await budget.spend(KEY, DECLARATION, new AbortController().signal);

    expect(slept[0]).toBe(30_000);
  });

  it("never shortens a pause two concurrent throttles set", async () => {
    let now = 0;
    const slept: number[] = [];
    const budget = new InMemoryRequestBudget({
      now: () => now,
      sleep: async (ms) => {
        slept.push(ms);
        now += ms;
      },
    });

    budget.pause(KEY, 60_000);
    budget.pause(KEY, 10_000);
    await budget.spend(KEY, DECLARATION, new AbortController().signal);

    expect(slept[0]).toBe(60_000);
  });

  it("⚠⚠ credits nothing for the time a pause held the bucket", async () => {
    // A `Retry-After` is honoured as a **minimum
    // wait**, and after it the bucket resumes at its declared rate — the hold is not evidence that the
    // provider gave anything back. Slack's is the measurement that forces it: the hint is a per-method
    // constant of 10 or 30 seconds while the method answers again within a second, so a bucket that
    // refilled *through* a 30-second hold would come out of it full and spend a whole burst straight
    // into a meter the provider had just refused.
    let now = 0;
    const slept: number[] = [];
    const budget = new InMemoryRequestBudget({
      now: () => now,
      sleep: async (ms) => {
        slept.push(ms);
        now += ms;
      },
    });
    const signal = new AbortController().signal;

    // Drain the bucket, then hold it for half a minute — thirty units at this declaration's rate.
    for (let call = 0; call < 10; call += 1) await budget.spend(KEY, DECLARATION, signal);
    budget.pause(KEY, 30_000);

    // The pause itself is the only wait; coming out of it the bucket is still empty, so the next call
    // waits a further refill rather than being handed the thirty units the hold "earned".
    await budget.spend(KEY, DECLARATION, signal);
    expect(slept).toEqual([30_000, 1000]);
  });

  it("⚠ refuses at once, never waiting, a spend that may not wait while the bucket is empty or paused", async () => {
    // The webhook's owner-gate check takes a token from the Source's
    // own bucket *without waiting for one*: Telegram is waiting for the webhook's answer.
    let now = 0;
    const slept: number[] = [];
    const budget = new InMemoryRequestBudget({
      now: () => now,
      sleep: async (ms) => {
        slept.push(ms);
        now += ms;
      },
    });
    const signal = new AbortController().signal;

    await expect(budget.spend(KEY, DECLARATION, signal, { wait: false })).resolves.toBeUndefined();
    for (let call = 1; call < 10; call += 1) await budget.spend(KEY, DECLARATION, signal);
    await expect(budget.spend(KEY, DECLARATION, signal, { wait: false })).rejects.toThrow(BudgetEmpty);

    now += 1000;
    await expect(budget.spend(KEY, DECLARATION, signal, { wait: false })).resolves.toBeUndefined();
    budget.pause(KEY, now + 30_000);
    await expect(budget.spend(KEY, DECLARATION, signal, { wait: false })).rejects.toThrow(BudgetEmpty);
    expect(slept).toEqual([]);
  });

  it("refuses a declaration whose call could never be afforded rather than waiting forever", async () => {
    const budget = new InMemoryRequestBudget({ now: () => 0, sleep: async () => undefined });

    await expect(
      budget.spend(KEY, { quota: "google-drive", capacity: 5, refillPerMinute: 0, costPerCall: 5 }, new AbortController().signal),
    ).resolves.toBeUndefined();
    await expect(
      budget.spend(KEY, { quota: "google-drive", capacity: 5, refillPerMinute: 0, costPerCall: 5 }, new AbortController().signal),
    ).rejects.toThrow(BudgetUnsatisfiable);
  });
});

describe("the budgeted transport", () => {
  const declarations = {
    "www.drive.test": { quota: "test-drive", capacity: 1_000, refillPerMinute: 1_000, costPerCall: 200 },
    "sheets.test": { quota: "test-sheets", capacity: 60, refillPerMinute: 60, costPerCall: 1 },
  };

  function transport(
    spent: { key: string; cost: number }[],
    declared: RequestBudgetDeclarations = declarations,
  ): BudgetedHttpTransport {
    return new BudgetedHttpTransport({
      inner: { send: async () => toHttpResponse(200, {}, new Uint8Array()) },
      budget: {
        spend: async (key, declaration) => {
          spent.push({ key: budgetKeyOf(key), cost: declaration.costPerCall });
        },
        pause: () => undefined,
      },
      budgetIdentity: { kind: "identified", providerAccount: "me@example.com", credentialOwner: null },
      declarations: declared,
      signal: new AbortController().signal,
    });
  }

  it("meters the verified Bitbucket owner across different corpus workspaces", async () => {
    const spent: string[] = [];
    const declarations = { "api.test": { quota: "bitbucket", capacity: 2, refillPerMinute: 10, costPerCall: 1, maxInFlight: 1, subject: "credentialOwner" as const } };
    for (const workspace of ["workspace-a:principal", "workspace-b:principal"]) {
      const transport = new BudgetedHttpTransport({
        inner: { send: async () => toHttpResponse(200, {}, new Uint8Array()) },
        budget: { spend: async (key) => { spent.push(budgetKeyOf(key)); }, pause: () => undefined },
        budgetIdentity: { kind: "identified", providerAccount: workspace, credentialOwner: "principal-uuid" },
        declarations,
        signal: new AbortController().signal,
      });
      await transport.send({ method: "GET", url: "https://api.test/2.0/repositories" });
    }
    expect(spent).toEqual(["bitbucket:principal-uuid", "bitbucket:principal-uuid"]);
  });

  it("fails closed before spending or HTTP without a verified owner; discovery is explicitly scoped", async () => {
    const spent: string[] = [];
    let calls = 0;
    const transportFor = (budgetIdentity: import("../src/modules/ingestion/request-budget.js").BudgetIdentity) => new BudgetedHttpTransport({
      inner: { send: async () => { calls++; return toHttpResponse(200, {}, new Uint8Array()); } },
      budget: { spend: async (key) => { spent.push(budgetKeyOf(key)); }, pause: () => undefined },
      budgetIdentity,
      declarations: { "api.test": { quota: "bitbucket", capacity: 2, refillPerMinute: 10, costPerCall: 1, maxInFlight: 1, subject: "credentialOwner" } },
      signal: new AbortController().signal,
    });
    const request = { method: "GET" as const, url: "https://api.test/2.0/user" };
    await expect(transportFor({ kind: "identified", providerAccount: "workspace", credentialOwner: null }).send(request)).rejects.toMatchObject({ name: "BudgetIdentityUnavailable" });
    expect({ spent, calls }).toEqual({ spent: [], calls: 0 });
    await transportFor({ kind: "discovery", connectionId: "probe-id" }).send(request);
    expect(spent).toEqual(["bitbucket:connection:probe-id"]);
  });

  it("spends against the host it is about to call, not against the read", async () => {
    // The Drive Source calls both of these in one enumeration. A per-read choice
    // would have to pick one ceiling and be wrong about the other by a factor of 5 400.
    const spent: { key: string; cost: number }[] = [];
    const budgeted = transport(spent);

    await budgeted.send({ method: "GET", url: "https://www.drive.test/drive/v3/files" });
    await budgeted.send({ method: "GET", url: "https://sheets.test/v4/spreadsheets/1" });

    expect(spent).toEqual([
      { key: "test-drive:me@example.com", cost: 200 },
      { key: "test-sheets:me@example.com", cost: 1 },
    ]);
  });

  it("spends a lane's project bucket after the account's, from one key every account shares", async () => {
    // Sheets meters 300 a minute per project beside 60 per user; the account's
    // bucket alone let seven readers exhaust the project.
    const spent: { key: string; cost: number }[] = [];
    const budgeted = transport(spent, {
      "sheets.test": { quota: "test-sheets", capacity: 10, refillPerMinute: 40, costPerCall: 1, project: { capacity: 10, refillPerMinute: 240 } },
    });

    await budgeted.send({ method: "GET", url: "https://sheets.test/v4/spreadsheets/1" });

    expect(spent).toEqual([
      { key: "test-sheets:me@example.com", cost: 1 },
      { key: "test-sheets:*project*", cost: 1 },
    ]);
  });

  it("refuses a call whose host it cannot price rather than letting it through unbudgeted", async () => {
    // Unreachable through a registered plugin — the registry holds the budget's hosts against the
    // AuthKind's — and here anyway, because a spend the runtime cannot place is not a spend.
    const spent: { key: string; cost: number }[] = [];

    await expect(transport(spent).send({ method: "GET", url: "https://gmail.test/v1/messages" })).rejects.toThrow(
      BudgetNotDeclared,
    );
    expect(spent).toEqual([]);
  });

  it("puts the read's signal on the request it forwards, which is how cancellation reaches fetch", async () => {
    // ⚠ This decorator is the only layer between an Extractor and `fetch` that holds the read's
    // signal — `SourceRuntime` builds the inner `FetchHttpTransport` from a host list and an
    // authorizer and tells it nothing about lifetimes. Until it forwarded the signal, an aborted
    // read stopped the *waiting* (a budget refill, a signal-aware plugin loop) and never the
    // *calling*.
    const controller = new AbortController();
    const seen: (AbortSignal | undefined)[] = [];
    const budgeted = new BudgetedHttpTransport({
      inner: {
        send: async (request: HttpRequest) => {
          seen.push(request.signal);
          return toHttpResponse(200, {}, new Uint8Array());
        },
      },
      budget: { spend: async () => undefined, pause: () => undefined },
      budgetIdentity: { kind: "identified", providerAccount: "me@example.com", credentialOwner: null },
      declarations,
      signal: controller.signal,
    });

    await budgeted.send({ method: "GET", url: "https://www.drive.test/drive/v3/files" });

    expect(seen[0]).toBe(controller.signal);
  });

  it("asks the bucket not to wait when its session may not wait, and to wait otherwise", async () => {
    const asked: ({ readonly wait?: boolean } | undefined)[] = [];
    const budgeted = (waitForBudget: boolean | undefined) =>
      new BudgetedHttpTransport({
        inner: { send: async () => toHttpResponse(200, {}, new Uint8Array()) },
        budget: {
          spend: async (_key, _declaration, _signal, options) => {
            asked.push(options);
          },
          pause: () => undefined,
        },
        budgetIdentity: { kind: "identified", providerAccount: "me@example.com", credentialOwner: null },
        declarations,
        signal: new AbortController().signal,
        ...(waitForBudget === undefined ? {} : { waitForBudget }),
      });

    await budgeted(false).send({ method: "GET", url: "https://sheets.test/v4/spreadsheets/1" });
    await budgeted(undefined).send({ method: "GET", url: "https://sheets.test/v4/spreadsheets/1" });

    expect(asked).toEqual([{ wait: false }, { wait: true }]);
  });

  it("logs only the host for a private download throttle while preserving its routing error", async () => {
    resetLaneThrottleCounts();
    const request: HttpRequest = { method: "GET", url: "https://files.slack.com/files-pri/TFAKE/FTEST/private-payroll.xlsx?download_token=FAKE_SECRET&expires=123" };
    const error = new HttpResponseError(request, toHttpResponse(429, { "retry-after": "10" }, new Uint8Array()));
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    try {
      const budgeted = new BudgetedHttpTransport({
        inner: { send: async () => { throw error; } },
        budget: { spend: async () => undefined, pause: () => undefined },
        budgetIdentity: { kind: "identified", providerAccount: "fixture-account", credentialOwner: null },
        declarations: { "files.slack.com": { quota: "slack-file-download", capacity: 5, refillPerMinute: 20, costPerCall: 1 } },
        signal: new AbortController().signal,
      });
      await expect(budgeted.send(request)).rejects.toBe(error);
      expect(error).toBeInstanceOf(HttpResponseError);
      expect(error.request.url).toBe(request.url);
      const log = warn.mock.calls.map((args) => args.join(" ")).join("\n");
      expect(log).toContain("files.slack.com answered 429: lane slack-file-download is declared at 20/minute and has now been refused 1 time(s)");
      for (const secret of ["/files-pri/", "TFAKE", "FTEST", "private-payroll", "FAKE_SECRET", "download_token", "expires", "?"]) expect(log).not.toContain(secret);
    } finally { warn.mockRestore(); resetLaneThrottleCounts(); }
  });

  it("counts a 429 against the lane that earned it, so a wrong rate model surfaces as a rate", async () => {
    // Four of Slack's eight lanes are sized at a documented tier rather
    // than a measured rate. A model that is too generous shows up as throttles, and without a count
    // per lane it shows up as *some* throttles somewhere on one hostname — a mystery rather than a
    // number to correct.
    resetLaneThrottleCounts();
    const lanes = {
      "chat.test": { quota: "chat-web", capacity: 5, refillPerMinute: 20, costPerCall: 1 },
      "chat.test/api/conversations.replies": { quota: "chat-replies", capacity: 10, refillPerMinute: 50, costPerCall: 1 },
    };
    const refuse = async (request: HttpRequest): Promise<never> => {
      throw new HttpResponseError(request, toHttpResponse(429, { "retry-after": "10" }, new Uint8Array()));
    };
    const budgeted = new BudgetedHttpTransport({
      inner: { send: refuse },
      budget: { spend: async () => undefined, pause: () => undefined },
      budgetIdentity: { kind: "identified", providerAccount: "me@example.com", credentialOwner: null },
      declarations: lanes,
      signal: new AbortController().signal,
    });

    await expect(budgeted.send({ method: "GET", url: "https://chat.test/api/conversations.replies" })).rejects.toThrow(
      HttpResponseError,
    );
    await expect(budgeted.send({ method: "GET", url: "https://chat.test/api/conversations.replies" })).rejects.toThrow(
      HttpResponseError,
    );
    await expect(budgeted.send({ method: "GET", url: "https://chat.test/api/auth.test" })).rejects.toThrow(HttpResponseError);

    expect(laneThrottleCounts().get("chat-replies")).toBe(2);
    expect(laneThrottleCounts().get("chat-web")).toBe(1);
    resetLaneThrottleCounts();
  });
});

describe("which bucket the module binds", () => {
  // E1 refused a boot failure. and asked for this test in its place. a code-level misconfiguration is a test's job, not a startup refusal's.
  const queueStub = (configured: boolean, onClient: () => void): QueueService =>
    ({
      isConfigured: configured,
      get client() {
        onClient();
        return undefined as never;
      },
    }) as unknown as QueueService;

  const configStub = { config: { queuePrefix: "moat8" } } as unknown as ConfigService;

  it("selects the shared bucket whenever a Redis is configured", () => {
    expect(selectRequestBudget(configStub, queueStub(true, () => undefined))).toBeInstanceOf(RedisRequestBudget);
  });

  it("falls back to the heap only when there is no Redis at all, which is development", () => {
    expect(selectRequestBudget(configStub, queueStub(false, () => undefined))).toBeInstanceOf(InMemoryRequestBudget);
  });

  it("does not open the connection while binding, because a boot must touch no infrastructure", () => {
    // L0a's criterion — `GET /health` answers `200` and touches nothing — has to survive every layer
    // that adds infrastructure, and a DI factory that connected would be the layer that broke it.
    let opened = 0;
    selectRequestBudget(
      configStub,
      queueStub(true, () => {
        opened += 1;
      }),
    );

    expect(opened).toBe(0);
  });
});

describe("the simultaneity semaphore beside the budget", () => {
  // ⚠ **Two counters, one key, and neither subsumes the other.** `spend` bounds an *average*: it
  // debits and returns, and tracks nothing in flight, so a full bucket lets `capacity / costPerCall`
  // callers depart in the same instant. Gmail meters simultaneity separately — a per-user
  // *concurrent* request limit whose number is published nowhere and whose breach is a 429
  // [`gmail-api-facts.md` §7] — which no value of `capacity` can express. These tests assert the
  // *bound* and never the number, which is the runtime policy `PROVIDER_CONCURRENCY` names.
  const declarations = {
    "www.drive.test": { quota: "test-drive", capacity: 1_000, refillPerMinute: 4_000, costPerCall: 200 },
  };

  const unpaced = { spend: async () => undefined, pause: () => undefined };
  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
  const call = (transport: BudgetedHttpTransport): Promise<unknown> =>
    transport.send({ method: "GET", url: "https://www.drive.test/drive/v3/files" });

  it("shares one in-flight slot across Bitbucket workspaces of one owner, keeping other owners separate", async () => {
    const entered: string[] = [];
    const held: (() => void)[] = [];
    const forIdentity = (workspace: string, owner: string) => new BudgetedHttpTransport({
      inner: { send: async () => {
        entered.push(workspace);
        await new Promise<void>((resolve) => held.push(resolve));
        return toHttpResponse(200, {}, new Uint8Array());
      } },
      budget: unpaced,
      budgetIdentity: { kind: "identified", providerAccount: workspace, credentialOwner: owner },
      declarations: { "www.drive.test": { quota: "bitbucket-owner-concurrency", capacity: 2, refillPerMinute: 10, costPerCall: 1, maxInFlight: 1, subject: "credentialOwner" } },
      signal: new AbortController().signal,
    });
    const sends = [call(forIdentity("workspace-a", "owner-a")), call(forIdentity("workspace-b", "owner-a")), call(forIdentity("workspace-c", "owner-b"))];
    await tick();
    expect(entered).toEqual(["workspace-a", "workspace-c"]);
    held.shift()!();
    await tick();
    expect(entered).toEqual(["workspace-a", "workspace-c", "workspace-b"]);
    while (held.length) held.shift()!();
    await Promise.all(sends);
  });

  it("bounds requests in flight per (quota, account), not per transport and not per process", async () => {
    // Per **key**, because that is the meter: one person's two Vaults are one account to Google, and
    // two accounts are two allowances. Per key and not per transport, because every session builds
    // its own — a per-instance bound would let four sessions on one account be four times the bound.
    const held: (() => void)[] = [];
    const seen = new Map<string, { now: number; peak: number }>();
    const transportFor = (account: string): BudgetedHttpTransport =>
      new BudgetedHttpTransport({
        inner: {
          send: async () => {
            const counts = seen.get(account) ?? { now: 0, peak: 0 };
            seen.set(account, counts);
            counts.now += 1;
            counts.peak = Math.max(counts.peak, counts.now);
            await new Promise<void>((resolve) => held.push(resolve));
            counts.now -= 1;
            return toHttpResponse(200, {}, new Uint8Array());
          },
        },
        budget: unpaced,
        budgetIdentity: { kind: "identified", providerAccount: account, credentialOwner: null },
        declarations,
        signal: new AbortController().signal,
      });

    const one = transportFor("one@example.test");
    const two = transportFor("two@example.test");
    const sends = [
      ...Array.from({ length: 8 }, () => call(one)),
      ...Array.from({ length: 8 }, () => call(two)),
    ];

    await tick();
    expect(seen.get("one@example.test")?.peak).toBe(PROVIDER_CONCURRENCY);
    expect(seen.get("two@example.test")?.peak).toBe(PROVIDER_CONCURRENCY);

    while (held.length > 0) {
      (held.shift() as () => void)();
      await tick();
    }
    await Promise.all(sends);
  });

  it("holds a lane's declared maxInFlight slots, and leaves the other lanes on its host at the default", async () => {
    // A lane may declare fewer calls in flight; the semaphore for its
    // `(quota, account)` holds that many. It can only lower simultaneity, and only for its own quota:
    // the light lane beside it on the same host keeps `PROVIDER_CONCURRENCY`.
    const held: (() => void)[] = [];
    const seen = new Map<string, { now: number; peak: number }>();
    const transport = new BudgetedHttpTransport({
      inner: {
        send: async (request) => {
          const lane = request.url.includes("/recordings/") ? "heavy" : "light";
          const counts = seen.get(lane) ?? { now: 0, peak: 0 };
          seen.set(lane, counts);
          counts.now += 1;
          counts.peak = Math.max(counts.peak, counts.now);
          await new Promise<void>((resolve) => held.push(resolve));
          counts.now -= 1;
          return toHttpResponse(200, {}, new Uint8Array());
        },
      },
      budget: unpaced,
      budgetIdentity: { kind: "identified", providerAccount: "lanes@example.test", credentialOwner: null },
      declarations: {
        "api.fathom.test": { quota: "test-fathom", capacity: 10, refillPerMinute: 48, costPerCall: 1 },
        "api.fathom.test/external/v1/recordings": {
          quota: "test-fathom-heavy",
          capacity: 1,
          refillPerMinute: 8,
          costPerCall: 1,
          maxInFlight: 1,
        },
      },
      signal: new AbortController().signal,
    });

    const sends = [
      ...Array.from({ length: 4 }, (_, n) =>
        transport.send({ method: "GET", url: `https://api.fathom.test/external/v1/recordings/${n}/transcript` }),
      ),
      ...Array.from({ length: 8 }, () => transport.send({ method: "GET", url: "https://api.fathom.test/external/v1/meetings" })),
    ];

    await tick();
    expect(seen.get("heavy")?.peak).toBe(1);
    expect(seen.get("light")?.peak).toBe(PROVIDER_CONCURRENCY);

    while (held.length > 0) {
      (held.shift() as () => void)();
      await tick();
    }
    await Promise.all(sends);
    expect(seen.get("heavy")?.peak).toBe(1);
  });

  it("makes a lane with fewer slots take its slot before it spends, so a paid call cannot wait in line", async () => {
    // The body pass runs `PROVIDER_CONCURRENCY` callers and a lane
    // of one has one slot, so three callers are always queued. Spend-then-slot would let them pay for
    // tokens and then wait behind a slow call, and land bunched later: a window could then see more
    // than `capacity + refill` calls, which is the whole of the heavy lane's arithmetic. Slot first,
    // a call lands the moment its token is spent.
    const events: string[] = [];
    const held: (() => void)[] = [];
    const transport = new BudgetedHttpTransport({
      inner: {
        send: async (request) => {
          events.push(`sent ${request.url.slice(-1)}`);
          await new Promise<void>((resolve) => held.push(resolve));
          return toHttpResponse(200, {}, new Uint8Array());
        },
      },
      budget: {
        spend: async () => {
          events.push("spent");
        },
        pause: () => undefined,
      },
      budgetIdentity: { kind: "identified", providerAccount: "one-at-a-time@example.test", credentialOwner: null },
      declarations: {
        "api.fathom.test": { quota: "test-fathom", capacity: 10, refillPerMinute: 48, costPerCall: 1 },
        "api.fathom.test/external/v1/recordings": {
          quota: "test-fathom-heavy-order",
          capacity: 1,
          refillPerMinute: 8,
          costPerCall: 1,
          maxInFlight: 1,
        },
      },
      signal: new AbortController().signal,
    });

    const sends = [1, 2, 3, 4].map((n) =>
      transport.send({ method: "GET", url: `https://api.fathom.test/external/v1/recordings/${n}` }),
    );
    await tick();
    // One caller has paid and is on the wire; the other three have paid nothing.
    expect(events).toEqual(["spent", "sent 1"]);

    while (held.length > 0) {
      (held.shift() as () => void)();
      await tick();
    }
    await Promise.all(sends);
    expect(events).toEqual(["spent", "sent 1", "spent", "sent 2", "spent", "sent 3", "spent", "sent 4"]);
  });

  it("gives the slot back when the spend it was held for fails, or a lane of one would be shut for good", async () => {
    // Slot first means a cancelled or failed budget wait happens while holding the slot; without the
    // release, one aborted spend would leave a one-slot lane with no slot at all.
    let spends = 0;
    const transport = new BudgetedHttpTransport({
      inner: { send: async () => toHttpResponse(200, {}, new Uint8Array()) },
      budget: {
        spend: async () => {
          spends += 1;
          if (spends === 1) throw new Error("the bucket did not answer");
        },
        pause: () => undefined,
      },
      budgetIdentity: { kind: "identified", providerAccount: "one-at-a-time-release@example.test", credentialOwner: null },
      declarations: {
        "api.fathom.test": {
          quota: "test-fathom-heavy-release",
          capacity: 1,
          refillPerMinute: 8,
          costPerCall: 1,
          maxInFlight: 1,
        },
      },
      signal: new AbortController().signal,
    });
    const call = (): Promise<unknown> => transport.send({ method: "GET", url: "https://api.fathom.test/x" });

    await expect(call()).rejects.toThrow("the bucket did not answer");
    await expect(call()).resolves.toBeDefined();
  });

  it("releases the slot when a request throws, or a failing read would retire the bound one call at a time", async () => {
    // The `finally`. Without it, a Connection erroring on every call would make `PROVIDER_CONCURRENCY`
    // requests and then hang forever — a read that looks like a hang rather than a failure.
    let calls = 0;
    const budgeted = new BudgetedHttpTransport({
      inner: {
        send: async () => {
          calls += 1;
          throw new Error("the socket went away");
        },
      },
      budget: unpaced,
      budgetIdentity: { kind: "identified", providerAccount: "unlucky@example.test", credentialOwner: null },
      declarations,
      signal: new AbortController().signal,
    });

    for (let attempt = 0; attempt < PROVIDER_CONCURRENCY + 2; attempt += 1) {
      await expect(call(budgeted)).rejects.toThrow("the socket went away");
    }

    expect(calls).toBe(PROVIDER_CONCURRENCY + 2);
  });

  it("does not hold a slot while waiting on the budget, which would make it a queue rather than a bound", async () => {
    // Acquired **after** `spend`, deliberately. At Gmail's paced 2.5 calls a second, four callers
    // asleep on the bucket would occupy every slot and the meter this exists for would never be
    // observed at all.
    const order: string[] = [];
    let releaseBudget = (): void => {};
    const budgeted = new BudgetedHttpTransport({
      inner: {
        send: async () => {
          order.push("sent");
          return toHttpResponse(200, {}, new Uint8Array());
        },
      },
      budget: {
        spend: async () => {
          order.push("spent");
          await new Promise<void>((resolve) => {
            releaseBudget = resolve;
          });
        },
        pause: () => undefined,
      },
      budgetIdentity: { kind: "identified", providerAccount: "paced@example.test", credentialOwner: null },
      declarations,
      signal: new AbortController().signal,
    });

    const sending = call(budgeted);
    await tick();
    expect(order).toEqual(["spent"]);

    releaseBudget();
    await sending;
    expect(order).toEqual(["spent", "sent"]);
  });
});

describe("the HTTP adapter's cancellation", () => {
  /**
   * A `fetch` that never settles on its own — only an abort can end it, which is the point.
   *
   * `send` now resolves the destination before it calls `fetch`, so a caller that aborts in the
   * same turn as its `send` has aborted *before* this is reached and there is no event left to hear.
   * A stub that only listened would hang forever on the one arrangement this suite tests.
   */
  function hangingFetch(observed: { signal?: AbortSignal }): typeof fetch {
    return ((_url: string, init: RequestInit) => {
      observed.signal = init.signal ?? undefined;
      return new Promise<Response>((_, reject) => {
        if (init.signal?.aborted === true) {
          reject(new Error("aborted"));
          return;
        }
        init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }) as unknown as typeof fetch;
  }

  it("interrupts a request already in flight when the caller's signal fires", async () => {
    // ⚠ The gap this closes: `send` built its own `AbortController` for the per-request *timeout*
    // and passed only that to `fetch`, so `session.signal` could not stop a request already on the
    // wire — which is why `connect.service.ts`'s browse deadline had to be a `Promise.race` rather
    // than an abort, and is a real gap on the read path too. Without the fix this test hangs until
    // the transport's own 30-second timeout, which is a failure either way.
    const observed: { signal?: AbortSignal } = {};
    const transport = new FetchHttpTransport({
      allowedHosts: ["api.test"],
      authorize: (request) => request,
      // A hanging `fetch` is not a network, so the resolver is stubbed beside it: the
      // transport resolves a name before it calls `fetch`, and `api.test` is registered nowhere.
      resolveImpl: async () => [{ address: "203.0.113.9", family: 4 }],
      fetchImpl: hangingFetch(observed),
    });
    const caller = new AbortController();

    const sending = transport.send({ method: "GET", url: "https://api.test/v1/things", signal: caller.signal });
    caller.abort();

    await expect(sending).rejects.toThrow("aborted");
    // ⚠ And it is never reported as a timeout: a Google classifier retries a timeout, and a read
    // that was cancelled must end rather than go round the ladder again.
    await expect(sending).rejects.not.toBeInstanceOf(RequestTimedOut);
  });

  it("still aborts on its own timeout, so composing the two did not replace one with the other", async () => {
    // `AbortSignal.any` and not a swap: the transport's timeout is the reason the controller exists
    // and it has to survive a caller that never aborts.
    const observed: { signal?: AbortSignal } = {};
    const transport = new FetchHttpTransport({
      allowedHosts: ["api.test"],
      authorize: (request) => request,
      defaultTimeoutMs: 5,
      resolveImpl: async () => [{ address: "203.0.113.9", family: 4 }],
      fetchImpl: hangingFetch(observed),
    });

    // Its own timeout is named as one, so a classifier can retry it.
    const sending = transport.send({ method: "GET", url: "https://api.test/v1/things", signal: new AbortController().signal });
    await expect(sending).rejects.toBeInstanceOf(RequestTimedOut);
    await expect(sending).rejects.toThrow("GET https://api.test timed out after 5 ms");
    expect(observed.signal?.aborted).toBe(true);
  });
});

describe("the retry policy", () => {
  const policy = new ExponentialBackoffRetryPolicy({ maxAttempts: 4, baseDelayMs: 100, random: () => 1 });

  it("stops at the attempt limit", () => {
    expect(policy.next(3, undefined).retry).toBe(true);
    expect(policy.next(4, undefined).retry).toBe(false);
  });

  it("backs off exponentially when the provider said nothing", () => {
    expect(policy.next(1, undefined).delayMs).toBe(100);
    expect(policy.next(2, undefined).delayMs).toBe(200);
    expect(policy.next(3, undefined).delayMs).toBe(400);
  });

  it("honours Retry-After outright, without jittering the only number that is not a guess", () => {
    expect(policy.next(1, 5_000)).toEqual({ retry: true, delayMs: 5_000 });
  });

  it("jitters, because a pulse that fans out must not retry in lockstep", () => {
    // Full jitter: the delay is uniform in [0, ceiling). Without it, one provider hiccup becomes a
    // self-inflicted thundering herd — the shape of the vendor's Gmail 429 storm.
    const jittered = new ExponentialBackoffRetryPolicy({ baseDelayMs: 1_000, random: () => 0.25 });

    expect(jittered.next(3, undefined).delayMs).toBe(1_000);
  });

  it("caps the delay, including one the provider asked for", () => {
    const capped = new ExponentialBackoffRetryPolicy({ maxDelayMs: 2_000, random: () => 1 });

    expect(capped.next(1, 600_000).delayMs).toBe(2_000);
  });
});

describe("single-flight", () => {
  it("runs one operation per key however many callers arrive", async () => {
    // ⚠ A second concurrent refresh can invalidate the first and leave one of the two in-flight
    // reads holding a dead token.
    const flights = new SingleFlight<string>();
    let started = 0;
    let release: (value: string) => void = () => undefined;
    const operation = (): Promise<string> => {
      started += 1;
      return new Promise<string>((resolve) => {
        release = resolve;
      });
    };

    const first = flights.run("connection-1", operation);
    const second = flights.run("connection-1", operation);
    expect(started).toBe(1);
    expect(flights.size).toBe(1);

    release("token");
    expect(await Promise.all([first, second])).toEqual(["token", "token"]);
    expect(flights.size).toBe(0);
  });

  it("keeps different keys apart", async () => {
    const flights = new SingleFlight<string>();
    let started = 0;

    await Promise.all([
      flights.run("a", async () => {
        started += 1;
        return "a";
      }),
      flights.run("b", async () => {
        started += 1;
        return "b";
      }),
    ]);

    expect(started).toBe(2);
  });

  it("shares a failure with everyone waiting, and clears the slot", async () => {
    const flights = new SingleFlight<string>();
    const boom = async (): Promise<string> => {
      throw new Error("the provider said no");
    };

    const first = flights.run("k", boom);
    const second = flights.run("k", boom);

    await expect(first).rejects.toThrow("the provider said no");
    await expect(second).rejects.toThrow("the provider said no");
    expect(flights.size).toBe(0);
  });
});

describe("credential renewal", () => {
  it("is not built, and says so in a way the runtime can act on", async () => {
    // The stand-in, which `IngestionModule` no longer binds. It is still the right behaviour
    // for a Source whose kind cannot be renewed without the user: it throws, and `SourceRuntime`
    // reads that as `needs_reconnect`, which is the *correct* answer rather than a degraded one.
    await expect(
      new UnimplementedCredentialRenewal().renew({
        scope: vaultScopeForTest(),
        connectionId: "c-1",
        episode: new Date("2026-08-11T09:00:00.000Z"),
        authKind: RENEWABLE_AUTH_KIND,
        current: sourceCredentialForTest(),
        probe: async () => undefined,
      }),
    ).rejects.toThrow(CredentialRenewalNotBuilt);
  });

  it("composes single-flight on, so the first live provider gets it without asking", async () => {
    let calls = 0;
    const renewal = new SingleFlightCredentialRenewal({
      renew: async () => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { credential: sourceCredentialForTest() };
      },
    });
    const request = {
      scope: vaultScopeForTest(),
      connectionId: "c-1",
      episode: new Date("2026-08-11T09:00:00.000Z"),
      authKind: RENEWABLE_AUTH_KIND,
      current: sourceCredentialForTest(),
      probe: async () => undefined,
    } as const;

    await Promise.all([renewal.renew(request), renewal.renew(request)]);

    expect(calls).toBe(1);
  });

  it("joins only callers refused the same token, so nobody is handed an answer computed for another's", async () => {
    // Keyed by the Connection alone, a caller holding a token its
    // own read just minted would join a flight started for an older token and be handed its own
    // refused token back.
    const seen: string[] = [];
    const renewal = new SingleFlightCredentialRenewal({
      renew: async (request) => {
        seen.push(revealSourceSecret(request.current));
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { credential: sourceCredentialForTest() };
      },
    });
    const refusing = (accessToken: string) =>
      ({
        scope: vaultScopeForTest(),
        connectionId: "c-1",
        episode: new Date("2026-08-11T09:00:00.000Z"),
        authKind: RENEWABLE_AUTH_KIND,
        current: sourceCredentialForTest({ secret: JSON.stringify({ accessToken }) }),
        probe: async () => undefined,
      }) as const;

    await Promise.all([renewal.renew(refusing("old")), renewal.renew(refusing("old")), renewal.renew(refusing("fresh"))]);

    expect(seen.map((secret) => JSON.parse(secret).accessToken).sort()).toEqual(["fresh", "old"]);
  });
});

describe("bounded concurrency", () => {
  it("never runs more than the bound at once", async () => {
    let inFlight = 0;
    let peak = 0;

    await mapWithBoundedConcurrency([...Array(20).keys()], 3, async (item) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return item;
    });

    expect(peak).toBe(3);
  });

  it("isolates one item's failure, and keeps the results in input order", async () => {
    // What makes `itemGone` and `forbidden` skipping outcomes rather than read-ending ones: an item
    // the user cannot see must not cost them the other 1 799.
    const results = await mapWithBoundedConcurrency(["a", "b", "c"], 2, async (item) => {
      if (item === "b") throw new Error("gone");
      return item.toUpperCase();
    });

    expect(results.map((result) => result.item)).toEqual(["a", "b", "c"]);
    expect(results.map((result) => result.value)).toEqual(["A", undefined, "C"]);
    expect((results[1]?.error as Error).message).toBe("gone");
  });

  it("keeps a slot moving past a slow item: the others flow through the remaining workers", async () => {
    // A sliding window, not batches: one slow body must not hold the
    // other slots idle until it lands.
    let releaseSlow: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const doneBeforeSlow: number[] = [];
    let slowDone = false;

    const running = mapWithBoundedConcurrency([...Array(10).keys()], 4, async (item) => {
      if (item === 0) {
        await slow;
        slowDone = true;
        return item;
      }
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (!slowDone) doneBeforeSlow.push(item);
      if (doneBeforeSlow.length === 9) releaseSlow();
      return item;
    });

    expect((await running).map((result) => result.value)).toEqual([...Array(10).keys()]);
    expect(doneBeforeSlow.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("stops taking new items once the stop condition holds, and lets the in-flight ones finish", async () => {
    const started: number[] = [];
    let stop = false;

    const results = await mapWithBoundedConcurrency(
      [...Array(20).keys()],
      4,
      async (item) => {
        started.push(item);
        // Said while item 1 is in flight: no worker takes another item, and 0 and 1 still finish.
        if (item === 1) stop = true;
        await new Promise((resolve) => setTimeout(resolve, 1));
        return item * 10;
      },
      () => stop,
    );

    expect(started).toEqual([0, 1]);
    // Only what was taken comes back, dense and in input order, each with its own result.
    expect(results.map((result) => result.value)).toEqual([0, 10]);
  });

  it("takes nothing when the stop condition holds from the start", async () => {
    let calls = 0;
    const results = await mapWithBoundedConcurrency(
      [1, 2, 3],
      2,
      async () => {
        calls += 1;
        return 1;
      },
      () => true,
    );
    expect(results).toEqual([]);
    expect(calls).toBe(0);
  });

  it("handles an empty list and refuses a bound below one", async () => {
    expect(await mapWithBoundedConcurrency([], 4, async () => 1)).toEqual([]);
    await expect(mapWithBoundedConcurrency([1], 0, async () => 1)).rejects.toThrow(RangeError);
  });
});


describe("HTTP Account deletion admission", () => {
  it("refuses dispatch after expiry during a budget wait", async () => {
    let eligible = true;
    const refused = new AccountDeleting();
    const send = vi.fn(async () => toHttpResponse(200, {}, new Uint8Array()));
    const transport = new BudgetedHttpTransport({inner: {send}, budget: {
      spend: async () => {eligible = false;}, pause: () => undefined,
    }, budgetIdentity: { kind: "identified", providerAccount: "expired-budget", credentialOwner: null }, declarations: {"api.test": {quota: "test", capacity: 10, refillPerMinute: 60, costPerCall: 1}},
      signal: new AbortController().signal, admit: async () => {if (!eligible) throw refused;},
    });
    await expect(transport.send({method: "GET", url: "https://api.test/page"})).rejects.toBe(refused);
    expect(send).not.toHaveBeenCalled();
  });

  it("lets an admitted response finish but refuses a caller that waited for its semaphore slot", async () => {
    let eligible = true;
    let release!: () => void;
    const held = new Promise<void>(resolve => {release = resolve;});
    const refused = new AccountDeleting();
    const send = vi.fn(async () => {await held; return toHttpResponse(200, {}, new Uint8Array());});
    const transport = new BudgetedHttpTransport({inner: {send}, budget: new InMemoryRequestBudget(),
      budgetIdentity: { kind: "identified", providerAccount: "expired-semaphore", credentialOwner: null }, declarations: {"api.test": {quota: "test", capacity: 10, refillPerMinute: 60, costPerCall: 1, maxInFlight: 1}},
      signal: new AbortController().signal, admit: async () => {if (!eligible) throw refused;},
    });
    const first = transport.send({method: "GET", url: "https://api.test/first"});
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const waiting = transport.send({method: "GET", url: "https://api.test/second"});
    eligible = false;
    release();
    await expect(first).resolves.toMatchObject({status: 200});
    await expect(waiting).rejects.toBe(refused);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
