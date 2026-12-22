import { decodeSlackParent } from "../src/modules/ingestion/sources/slack/paths.js";
import { Logger } from "@nestjs/common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sourceCredentialForTest } from "../src/modules/connections/source-credential.testing.js";
import { Exporter } from "../src/modules/export/exporter.js";
import { tokenAuthorizer } from "../src/modules/ingestion/credential-authorizer.js";
import { CredentialRenewalNotBuilt } from "../src/modules/ingestion/credential-renewal.js";
import { InMemoryReadProgress, type ReadProgressRecord } from "../src/modules/ingestion/read-progress.js";
import {
  type BudgetKey,
  InMemoryRequestBudget,
  type RequestBudget,
  type RequestBudgetDeclaration,
  budgetKeyOf,
} from "../src/modules/ingestion/request-budget.js";
import { ExponentialBackoffRetryPolicy } from "../src/modules/ingestion/retry-policy.js";
import type { SourcePlugin } from "../src/modules/ingestion/source-plugin.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { SourceRuntime } from "../src/modules/ingestion/source-runtime.js";
import { type StoredRead, readObjectsStoring, readStoring } from "./support/stored-read.js";
import { RuntimeSourceSession } from "../src/modules/ingestion/source-session.js";
import { SLACK_SOURCE_TYPE } from "../src/modules/ingestion/sources/slack/config.js";
import { SLACK_DAY_KIND, SLACK_WORKSPACE_KIND } from "../src/modules/ingestion/sources/slack/raw.js";
import { SlackAccountUnidentifiable, SlackTokenIsABot, defineSlackSource, slackSource } from "../src/modules/ingestion/sources/slack/slack.js";
import { FetchHttpTransport } from "../src/modules/ingestion/transport.js";
import { type FakeSlack, startFakeSlack } from "./support/fake-slack.js";

/**
 * **The Slack Source, driven through the real `SourceRuntime` against a fake workspace** — the test
 * that proves the *Source* rather than its pieces (seam 1, the load-bearing one).
 *
 * `slack-read.test.ts` builds the Extractor by hand and proves the census walk; this file registers
 * the **plugin** and hands it to the runtime, so every declaration in `slack.ts` has a caller here and
 * a slot that is wrong fails rather than reads well. Everything between the plugin and the socket is
 * the real thing: the runtime's branch on `enumeration.kind`, its refusal to construct a census from a
 * walk that did not end on its own terms, its body pass, the budgeted transport with the host
 * allowlist and **the eight quota buckets this plugin declares**, and the real `Exporter` with its path
 * rules and its refusals. Only the two things that need a database — the Connection lookup and the
 * credential store — are stood in for.
 *
 * ⚠ **The version *diff* is not proved here, and cannot be.** `#storedVersions` reads
 * `manifest_files.source_version`, this harness has no database, so every census entry compares unequal
 * and **every named day is fetched**. That is the runtime's own declared degradation — *expensive
 * rather than wrong* — and what is proved here instead is the diff's **input**. Where the column is real.
 *
 * ⚠ Read `support/fake-slack.ts`'s header for what a fake workspace can and cannot prove.
 */

const VAULT_ID = "018f5b3c-0000-7000-8000-00000000e41e";
const CONNECTION_ID = "018f5b3c-0000-7000-8000-00000000e41f";
const scope = { vaultId: VAULT_ID } as never;

const TEAM_ID = "T024BE7LD";
/** A fixed clock, so the horizon floor and the day boundary are facts this file can state. */
const NOW = Date.UTC(2026, 2, 5, 11, 30, 0);

let slack: FakeSlack;
let plugin: SourcePlugin;
let runtime: SourceRuntime;
let budget: RecordingBudget;
/** A clock the budget's own pause advances, so a `throttled` bucket unblocks in one hop. */
let clock: number;
let selectedChannels: string[];
let observeProgress: ((record: ReadProgressRecord) => void) | undefined;

/**
 * ⚠⚠ **A budget that records which bucket each spend and each pause landed in.**
 *
 * The eight-lane declaration is bought with one argument — *blast radius* — and that argument is a
 * claim about **which bucket a throttle pauses**: roughly 100 000 replies calls against roughly 1 000
 * history calls means the `429` this Source earns is overwhelmingly a replies one, and under a single
 * bucket the throttle reaction stops the census from **listing**, while *a census that cannot list
 * earns no deletion permit*. A test that only asserted the declaration's shape would prove none of
 * that. This double is what makes the spend and the pause observable, and it delegates every real
 * decision to `InMemoryRequestBudget` so the pacing under test is the shipped one.
 */
class RecordingBudget implements RequestBudget {
  readonly spends: string[] = [];
  readonly pauses: string[] = [];
  readonly #inner: InMemoryRequestBudget;

  constructor(inner: InMemoryRequestBudget) {
    this.#inner = inner;
  }

  async spend(key: BudgetKey, declaration: RequestBudgetDeclaration, signal: AbortSignal): Promise<void> {
    this.spends.push(budgetKeyOf(key));
    await this.#inner.spend(key, declaration, signal);
  }

  pause(key: BudgetKey, untilMs: number): void {
    this.pauses.push(budgetKeyOf(key));
    this.#inner.pause(key, untilMs);
  }
}

function seedWorkspace(): void {
  slack.addChannel({ id: "C-ALERTS", name: "eng-alerts" });
  slack.addChannel({ id: "C-SOCIAL", name: "social", isPrivate: true });

  slack.addMember({ id: "U-DANA", displayName: "Dana Whitfield", realName: "Dana Whitfield" });
  slack.addUsergroup({ id: "S-ONCALL", handle: "eng-oncall" });

  slack.post({
    channelId: "C-ALERTS",
    ts: "1772617412.918329",
    user: "U-DANA",
    text: "the deploy is out — <!subteam^S-ONCALL> see <https://x.dev/pr/9|PR 9>",
  });
  slack.post({ channelId: "C-ALERTS", ts: "1772643731.000200", user: "U-MARCUS", text: "rolled back" });
  slack.post({ channelId: "C-SOCIAL", ts: "1772625600.000000", user: "U-PRIYA", text: "lunch?" });
}

beforeEach(async () => {
  slack = await startFakeSlack();
  slack.teamId = TEAM_ID;
  slack.listPageSize = 200;
  slack.historyPageSize = 999;
  clock = 0;
  selectedChannels = [];
  observeProgress = undefined;

  const registry = new SourceRegistry();
  // The endpoint parameter is what makes this possible at all, and `apiHosts` and all eight budget
  // keys come from the same value — so the plugin under test is allowlisted and budgeted for the fake
  // workspace with no second edit [`slack.ts`].
  plugin = defineSlackSource(slack.endpoints, () => NOW, { async convert() {
    return { kind: "converted", artifacts: [{ key: "", title: "", ext: "md", text: "converted report" }] };
  } }) as SourcePlugin;
  registry.register(plugin);

  const connections = {
    find: async () => ({
      id: CONNECTION_ID,
      vaultId: VAULT_ID,
      sourceType: SLACK_SOURCE_TYPE,
      displayName: "Northwind Labs",
      config: { selection: selectedChannels, horizonDays: 30 },
      state: "active",
      // ⚠ The team id, and the read fails loudly without it: a Slack path is rooted at
      // `slack/<workspace>__<T…>/` and a read may not invent one.
      providerAccountId: TEAM_ID,
      credentialOwnerId: "U02D4NAQ7",
      connectedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
    markNeedsReconnect: async () => undefined as never,
  };
  const credentials = {
    open: async () =>
      sourceCredentialForTest({ connectionId: CONNECTION_ID, secret: JSON.stringify({ accessToken: "xoxp-a-user-token" }) }),
  };
  const renewal = {
    renew: async () => {
      throw new CredentialRenewalNotBuilt("apiKey");
    },
  };

  budget = new RecordingBudget(
    new InMemoryRequestBudget({
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    }),
  );

  const progress = new InMemoryReadProgress();
  const publish = progress.publish.bind(progress);
  vi.spyOn(progress, "publish").mockImplementation(async (vaultId, connectionId, record) => {
    observeProgress?.(record); await publish(vaultId, connectionId, record);
  });
  runtime = new SourceRuntime(
    registry,
    connections as never,
    credentials as never,
    new Exporter(),
    budget,
    // ⚠ `maxDelayMs` is clamped to a handful of milliseconds so the *ladder* is real and the wait is
    // not: Slack's retry hint is a per-method constant of 10 or 30 **seconds** and the fake serves the
    // measured values, which a test may not sit through. The bucket's own pause still uses the hint
    // in full, and the budget's injected `sleep` advances the clock rather than the wall.
    new ExponentialBackoffRetryPolicy({ maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 5, random: () => 0 }),
    renewal as never,
    progress,
    undefined, undefined, undefined, undefined,
    { firstPortionMs: 0, portionEveryMs: 0 },
  );

  seedWorkspace();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await slack?.close();
});

const read = (options: { readonly forceFull?: boolean } = {}): Promise<StoredRead> =>
  readStoring(runtime, scope, { connectionId: CONNECTION_ID, boundedPolicy: { archiveFloor: "2025-03-05" }, ...options });

const pathsOf = (outcome: StoredRead): string[] => outcome.files.map((file) => file.object.path).sort();

it("re-reads a live day when oversized neighboring-day placeholders exhaust the retained render budget", async () => {
  const channel = "C06RENDERBOUND"; selectedChannels.push(channel);
  slack.addChannel({ id: channel, name: "render bound" });
  slack.addMember({ id: "U06HUGE", displayName: "A".repeat(2 * 1024 * 1024) });
  slack.post({ channelId: channel, ts: "1772704800.000003", user: "U06HUGE", text: "X".repeat(7 * 1024 * 1024) });
  slack.post({ channelId: channel, ts: "1772704800.000002", user: "U-DANA", text: "still today" });
  slack.post({ channelId: channel, ts: "1772704800.000001", user: "U-DANA", text: "also today" });
  const yesterdayText = "Y".repeat(6 * 1024 * 1024);
  slack.post({ channelId: channel, ts: "1772618400.000000", user: "U-DANA", text: yesterdayText });
  const outcome = await read();
  expect(outcome.enumeration.result.outcome).toBe("completed");
  const exactYesterday = slack.requests.filter((request) => {
    const [method, query] = request.split("?"); const params = new URLSearchParams(query);
    return method === "conversations.history" && params.get("channel") === channel && params.has("latest") && params.get("oldest") === "1772582400.000000";
  });
  expect(exactYesterday).toHaveLength(1);
  const yesterday = outcome.files.find((file) => file.object.sourceObjectId === `${channel}:2026-03-04` && file.content);
  expect(new TextDecoder().decode(yesterday?.content)).toContain(yesterdayText);
  expect(outcome.files.find((file) => file.object.sourceObjectId === `${channel}:2026-03-05`)?.object.unretrievable?.code).toBe("too_large");
});

describe("representative replies load through HTTP and Runtime", () => {
  it("walks 1000 census replies pages, streams the body pass, and records wall time separately from budget pacing", async () => {
    const beforeFixture = process.memoryUsage();
    const channel = "C06LOAD";
    selectedChannels.push(channel);
    slack.addChannel({ id: channel, name: "load" });
    slack.historyPageSize = 1;
    for (let thread = 0; thread < 20; thread++) {
      const root = `${Math.floor(NOW / 1000) - 86400 - thread * 100}.000000`;
      slack.post({ channelId: channel, ts: root, text: `root ${thread}` });
      for (let reply = 1; reply < 50; reply++) slack.post({ channelId: channel,
        ts: `${Number(root) + reply}.000000`, threadTs: root, text: `reply ${reply} ${"body ".repeat(100)}` });
    }
    const baseline = process.memoryUsage();
    const peak = { ...baseline };
    let samples = 0;
    const sample = () => {
      const value = process.memoryUsage(); samples++;
      for (const key of Object.keys(peak) as (keyof typeof peak)[]) peak[key] = Math.max(peak[key], value[key]);
    };
    slack.requests.length = 0;
    const started = performance.now();
    let firstStoreMs: number | undefined; let firstPortionMs: number | undefined; let censusAndDiffMs: number | undefined;
    let censusRequests = 0; let stored = 0; let bytes = 0;
    observeProgress = (record) => { if (record.phase === "fetching" && censusAndDiffMs === undefined) {
      censusAndDiffMs = performance.now() - started; censusRequests = record.requests;
    } };
    const timer = setInterval(sample, 50);
    try {
      const result = await runtime.read(scope, { connectionId: CONNECTION_ID, boundedPolicy: { archiveFloor: "2025-03-05" },
        store: async (file) => {
          firstStoreMs ??= performance.now() - started;
          stored++; bytes += file.content?.byteLength ?? 0; sample();
        },
        landPortion: async () => { firstPortionMs ??= performance.now() - started; return true; },
      });
      expect(result.enumeration.result.outcome).toBe("completed");
      expect(result.bodyFetchTruncated).toBe(false);
      expect(result.connectionBroken).toBe(false);
      expect(result.skipped).toEqual([]);
      expect(stored).toBe(21);
      expect(slack.requests.filter((request) => request.startsWith("conversations.replies"))).toHaveLength(2000);
      expect(slack.requests.filter((request) => request.startsWith("conversations.history"))).toHaveLength(20);
      expect(firstPortionMs).toBeDefined();
      process.stdout.write(`Slack06 replies load ${JSON.stringify({ threads: 20, messagesPerThread: 50,
        censusRepliesPages: 1000, bodyRepliesPages: 1000, censusRequests, totalProviderRequests: slack.requests.length,
        censusAndDiffMs, firstStoreMs, firstPortionMs, passWallMs: performance.now() - started,
        virtualBudgetMs: clock, stored, deliveredBytesDiscarded: bytes, beforeFixture, baseline, peak, samples,
        sampling: "same-process fake included; 50ms and store boundaries; no forced GC; first store includes roster export; portion thresholds zero" })}\n`);
    } finally { clearInterval(timer); }
  }, 120_000);
});

/** Authoritative identities from completed bounded scopes, never the untouched archive tail. */
const censusOf = (outcome: StoredRead): readonly { sourceObjectId: string }[] | undefined => {
  const result = outcome.enumeration.result;
  if (result.outcome !== "completed") return undefined;
  return result.census ?? result.boundedCensus?.scopes.flatMap((scope) => scope.parents);
};

/** A session built exactly as the connect flow builds one, for the two slots that take one. */
const connectSession = (): RuntimeSourceSession =>
  new RuntimeSourceSession({
    sourceType: SLACK_SOURCE_TYPE,
    connectionId: CONNECTION_ID,
    cursor: undefined,
    mode: "full",
    signal: new AbortController().signal,
    http: new FetchHttpTransport({ allowedHosts: [slack.host], authorize: tokenAuthorizer(slackSource.authKind, "xoxp-a-user-token") }),
  });

// ── The first read ───────────────────────────────────────────────────────────────────────────────

describe("a first read of a workspace nobody has read before", () => {
  it("censuses the workspace and lands one file per channel per UTC day, plus the roster", async () => {
    const outcome = await read();

    expect(outcome.enumeration.result.outcome).toBe("completed");
    // ⚠ The roster sits one level above the channels it explains, beside them rather than inside one.
    expect(pathsOf(outcome)).toEqual([
      "slack/Northwind Labs__T024BE7LD/eng-alerts__C-ALERTS/days/2026/03/C-ALERTS_2026-03-04.md",
      "slack/Northwind Labs__T024BE7LD/social__C-SOCIAL/days/2026/03/C-SOCIAL_2026-03-04.md",
    ]);
    expect(outcome.files.filter((file) => file.object.kind === SLACK_DAY_KIND)).toHaveLength(2);
    expect(outcome.files.filter((file) => file.object.kind === SLACK_WORKSPACE_KIND)).toHaveLength(0);
  });

  it("⚠⚠ earns the deletion permit by naming the corpus, and names exactly what it lands", async () => {
    const outcome = await read();

    // The native permit covers completely scanned scopes; fetched objects remain incremental.
    expect(outcome.enumeration.result.coverage).toBe("incremental");
    expect(censusOf(outcome)?.map((entry) => entry.sourceObjectId).sort()).toEqual([
      "C-ALERTS:2026-03-04",
      "C-SOCIAL:2026-03-04",
    ]);
  });

  it("renders the day file the Normalizer promises, through the real Exporter", async () => {
    const outcome = await read();
    const rendered = Buffer.from(
      outcome.files.find((file) => file.object.path.includes("C-ALERTS"))?.content ?? new Uint8Array(),
    ).toString("utf8");

    expect(rendered).toContain("moat8_kind: slackDay");
    expect(rendered).toContain('moat8_source_object_id: "C-ALERTS:2026-03-04"');
    expect(rendered).toContain("# 2026-03-04 · C-ALERTS");
    expect(rendered).toContain("ts: 1772617412.918329");
    // The author is a name
    // with its immutable id beside it, and every mention in the body is a word rather than an id.
    expect(rendered).toContain("## 09:43:32Z  Dana Whitfield (U-DANA)");
    expect(rendered).toContain("the deploy is out — @eng-oncall see [PR 9](https://x.dev/pr/9)");
    expect(rendered).not.toContain("<@U-DANA>");
    // ⚠ The channel's name is in the path and in no file's bytes.
    expect(rendered).not.toContain("eng-alerts");
  });

  it("names a day it could not read as nothing at all, rather than as an empty file", async () => {
    slack.addChannel({ id: "C-QUIET", name: "quiet" });
    const outcome = await read();

    expect(pathsOf(outcome).some((path) => path.includes("C-QUIET"))).toBe(false);
  });
});

// ── The budget, which is why there are eight declarations ────────────────────────────────────────

describe("the eight budget lanes [spec §9.1]", () => {
  it("spends each method against its own quota, chosen from the URL and never from a call site", async () => {
    await read();

    // A call site names nothing — the URL names the bucket [`request-budget.ts`, `budgetForRequest`].
    expect(new Set(budget.spends)).toEqual(
      new Set([
        `slack-auth-test:${TEAM_ID}`,
        `slack-conversations-list:${TEAM_ID}`,
        `slack-users-list:${TEAM_ID}`,
        `slack-usergroups-list:${TEAM_ID}`,
        `slack-conversations-history:${TEAM_ID}`,
      ]),
    );
  });

  it("⚠ never spends from the bare-host catch-all for a method it declared a lane for", async () => {
    await read();
    // The catch-all is where every typo lands, which is why it is the *pessimistic* lane — and a spend
    // arriving there for a declared method means a prefix stopped matching.
    expect(budget.spends).not.toContain(`slack-web:${TEAM_ID}`);
  });

  it("⚠⚠ pauses only the lane that was throttled, which is the whole blast-radius argument", async () => {
    // Under one bucket a `conversations.history` throttle would stop `conversations.list` too — and a
    // census that cannot list earns no deletion permit. The throttle reaction routes by the same rule
    // as the spend, so a `429` on one method cannot reach a bucket nothing spends from.
    slack.meter("conversations.history", 0);

    await read().catch(() => undefined);

    expect(slack.throttles("conversations.history")).toBeGreaterThan(0);
    expect(new Set(budget.pauses)).toEqual(new Set([`slack-conversations-history:${TEAM_ID}`]));
  });
});

// ── Slack's own envelope ─────────────────────────────────────────────────────────────────────────

describe("a failure that arrives as an HTTP 200", () => {
  it("⚠⚠ is a failure, not an empty listing", async () => {
    // The one thing this Source's whole error handling rests on: `transport.ts` throws at `status >=
    // 300`, so a `{"ok": false}` body is an ordinary `200`. A plugin that read `.channels` off it
    // would see `undefined`, treat it as an empty listing, and produce a **complete census over an
    // empty corpus** — which earns the deletion permit and empties the Connection. So the property
    // asserted is not *an error was raised* but the one that matters: **no census was constructed.**
    slack.failNext({ whenMethodIs: "conversations.list", slug: "missing_scope" });

    const outcome = await read();

    expect(censusOf(outcome)).toBeUndefined();
    expect(outcome.files).toEqual([]);
  });

  it("⚠ treats a per-channel refusal as one channel's problem and finishes the pass", async () => {
    slack.addChannel({ id: "C-LOCKED", name: "locked", unreadable: true });
    const outcome = await read();

    // The census still landed the readable channels. (`not_in_channel` is a lost channel, `itemGone`:
    // it costs the pass nothing — `slack-read.test.ts` holds that half.)
    expect(pathsOf(outcome).length).toBeGreaterThan(0);
    expect(outcome.enumeration.result.outcome).toBe("completed");
  });
});

// ── The tenth slot ───────────────────────────────────────────────────────────────────────────────

describe("providerAccount", () => {
  it("answers the team id and the token owner from one auth.test", async () => {
    expect(await plugin.providerAccount(connectSession())).toEqual({
      account: TEAM_ID,
      credentialOwner: "U02D4NAQ7",
      accountName: "Northwind Labs",
      grantedScopes: ["channels:history", "channels:read", "groups:history", "groups:read", "users:read", "usergroups:read", "files:read"],
    });
  });

  it("takes the team id verbatim, whatever prefix it carries", async () => {
    // An org-wide install reporting an `E…` meters per enterprise and roots one path segment —
    // pessimistic, therefore safe.
    slack.teamId = "E0BMZLVC406";
    expect((await plugin.providerAccount(connectSession())).account).toBe("E0BMZLVC406");
  });

  it("⚠⚠ refuses a bot token on Slack's own answer, not on a string prefix", async () => {
    // A bot reads a completely different corpus — the channels the *app* was invited to — so accepting
    // one would build a Vault that is silently not the person's Slack.
    slack.botId = "B0BQCFG4L4T";
    await expect(plugin.providerAccount(connectSession())).rejects.toThrow(SlackTokenIsABot);
  });

  it("refuses an identity with no team id or no user id rather than storing an empty one", async () => {
    slack.userId = "";
    await expect(plugin.providerAccount(connectSession())).rejects.toThrow(SlackAccountUnidentifiable);
  });
});

// ── The declarations ─────────────────────────────────────────────────────────────────────────────

describe("what the plugin declares [spec §1]", () => {
  it("is a census Source with no enumerate, addressed by object", () => {
    expect(plugin.enumeration).toEqual({ kind: "census", bounded: { decodeParent: decodeSlackParent } });
    expect(plugin.prepare).toBe("byObject");
    expect(plugin.extractor.enumerate).toBeUndefined();
  });

  it("declares the read interval the fourteenth slot exists for", () => {
    // Every shipped Source before this one declares the zero pair, because each holds a cheaper gate
    // than a clock. Slack holds none: there is no quiescence probe, so every pass is a full census.
    expect(plugin.minReadInterval).toEqual({ floorMs: 900_000, passMultiple: 20 });
    expect(plugin.longReads).toBe(true);
  });

  it("is connected by pasting a token, with no grant page to send anybody to", () => {
    expect(plugin.authKind.kind).toBe("apiKey");
    expect(plugin.authKind).toMatchObject({ header: "authorization", scheme: "Bearer" });
  });
});


describe("Slack runtime file download quota", () => {
  it("pauses only the CDN lane on original HTTP 429, while files.info stays in the API lane", async () => {
    const warnings = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    slack.addFile({ id: "F-THROTTLE", name: "report.pdf", mimetype: "application/pdf", mode: "hosted", is_external: false,
      url_private_download: `${slack.endpoints.slackFileDownloadOrigin}/F-THROTTLE?private-route=secret` },
      Buffer.from("private bytes"), 429, { "retry-after": "2" });
    const result = await readObjectsStoring(runtime, scope, CONNECTION_ID, [{ sourceObjectId: "file:Ri1USFJPVFRMRQ", kind: "uploaded_file" }]);
    expect(result.files).toEqual([]);
    expect(budget.pauses.length).toBeGreaterThan(0);
    expect(new Set(budget.pauses)).toEqual(new Set([`slack-file-download:${TEAM_ID}`]));
    expect(budget.spends.some((key) => key === `slack-web:${TEAM_ID}`)).toBe(true);
    expect(budget.spends.some((key) => key === `slack-file-download:${TEAM_ID}`)).toBe(true);
    expect(slack.requests.filter((request) => request.startsWith("files.info"))).toHaveLength(3);
    expect(slack.downloads).toHaveLength(3);
    expect(JSON.stringify(warnings.mock.calls)).not.toMatch(/private-route|secret|xoxp-a-user-token|F-THROTTLE/);
  });
});


describe("Slack runtime addressed document restoration", () => {
  it("lands only the requested unversioned document with its original extension in the readable name", async () => {
    slack.addFile({ id: "F-PDF", name: "report.pdf", mimetype: "application/pdf", mode: "hosted", is_external: false }, Buffer.from("private bytes"));
    const result = await readObjectsStoring(runtime, scope, CONNECTION_ID, [{ sourceObjectId: "file:Ri1QREY", kind: "uploaded_file" }]);
    expect(result.files).toHaveLength(1);
    expect(result.files[0]!.object).toMatchObject({ sourceObjectId: "file:Ri1QREY", kind: "uploaded_file",
      path: "slack/Northwind Labs__T024BE7LD/attachments/report.pdf__file_Ri1QREY.md" });
    expect(result.files[0]!.object.version).toBeUndefined();
    expect(Buffer.from(result.files[0]!.content!).toString()).toBe("converted report");
    expect(slack.downloads[0]!.authorization).toBe("Bearer xoxp-a-user-token");
  });
});
