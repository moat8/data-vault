import { describe, expect, it } from "vitest";
import { z } from "zod";
import { PROVIDER_CONCURRENCY } from "../src/modules/ingestion/bounded-concurrency.js";
import { type RequestBudgetDeclaration, maxInFlightOf } from "../src/modules/ingestion/request-budget.js";
import type { SourceOutcome } from "../src/modules/ingestion/source-outcome.js";
import type { SourcePlugin } from "../src/modules/ingestion/source-plugin.js";
import {
  DuplicateSourceType,
  InvalidSourcePlugin,
  NoSuchSource,
  SourceRegistry,
} from "../src/modules/ingestion/source-registry.js";
import { gmailSource } from "../src/modules/ingestion/sources/gmail/gmail.js";
import { googleCalendarSource } from "../src/modules/ingestion/sources/google-calendar/google-calendar.js";
import { fathomSource } from "../src/modules/ingestion/sources/fathom/fathom.js";
import { firefliesSource } from "../src/modules/ingestion/sources/fireflies/fireflies.js";
import { slackSource } from "../src/modules/ingestion/sources/slack/slack.js";
import { defineJiraSource } from "../src/modules/ingestion/sources/jira/jira.js";
import { defineNotionSource } from "../src/modules/ingestion/sources/notion/notion.js";
import { postgresSource } from "../src/modules/ingestion/sources/postgres/postgres.js";
import { telegramSource } from "../src/modules/ingestion/sources/telegram/telegram.js";
import { tldvSource } from "../src/modules/ingestion/sources/tldv/tldv.js";
import { googleDriveSource } from "../src/modules/ingestion/sources/google-drive/google-drive.js";
import { ResponseTooLarge } from "../src/modules/ingestion/transport.js";
import { aTestPlugin, A_PUSH_DELIVERY, A_PUSH_SOURCE } from "./support/source-plugin.js";
import { EXPERIMENTAL_SOURCES, experimentalSources } from "../src/modules/ingestion/vendored/experimental-source.js";

/**
 * **The registry** — the only definition of what a Source is.
 *
 * The fourteen-slot requirement is the compiler's and is proved in
 * `source-plugin-type-invariants.test.ts`. What is left for here is the handful of checks a *type*
 * cannot make, and the fact that they happen at **registration** rather than at the first read.
 */

describe("registering a Source", () => {

  it("validates instruction declarations at startup without rendering", () => {
    const registry = new SourceRegistry();
    const render = (): string => { throw new Error("render must be on demand"); };
    expect(() => registry.register(aTestPlugin({ instructions: { directory: "test-source", render } }))).not.toThrow();
    expect(() => new SourceRegistry().register(aTestPlugin({ instructions: { directory: "../escape", render } })))
      .toThrow(InvalidSourcePlugin);
    expect(() => registry.register(aTestPlugin({ sourceType: "second", instructions: { directory: "test-source", render } })))
      .toThrow(InvalidSourcePlugin);
  });

  it("rejects incomplete catalog visibility declarations without rendering or projecting", () => {
    const render = (): string => { throw new Error("must not render on startup"); };
    expect(() => new SourceRegistry().register(aTestPlugin({ instructions: { directory: "test-source", render,
      catalogVisibility: { pathDepth: 0, kinds: ["item"], memberPath: (path) => path }, projectCatalog: () => undefined,
    } }))).toThrow(InvalidSourcePlugin);
    expect(() => new SourceRegistry().register(aTestPlugin({ instructions: { directory: "test-source", render,
      catalogVisibility: { pathDepth: 3, kinds: [], memberPath: (path) => path }, projectCatalog: () => undefined,
    } }))).toThrow(InvalidSourcePlugin);
  });

  it("fails closed on a Connection pointing at a Source this build does not have", () => {
    expect(() => new SourceRegistry().require("gmail")).toThrow(NoSuchSource);
  });

  it("refuses two plugins claiming one catalog key", () => {
    const registry = new SourceRegistry();
    registry.register(aTestPlugin());

    expect(() => registry.register(aTestPlugin())).toThrow(DuplicateSourceType);
  });

  it("refuses a budget whose first call could never be afforded", () => {
    const registry = new SourceRegistry();

    expect(() =>
      registry.register(
        aTestPlugin({ budget: { "api.test": { quota: "q", capacity: 1, refillPerMinute: 60, costPerCall: 5 } } }),
      ),
    ).toThrow(/the first request would wait forever/);
    expect(() =>
      registry.register(
        aTestPlugin({ budget: { "api.test": { quota: "q", capacity: 0, refillPerMinute: 60, costPerCall: 1 } } }),
      ),
    ).toThrow(InvalidSourcePlugin);
  });

  it("refuses unknown quota subjects and disagreements within or across Sources", () => {
    const lane = { quota: "bitbucket", capacity: 2, refillPerMinute: 10, costPerCall: 1, maxInFlight: 1 };
    const registry = new SourceRegistry();
    registry.register(aTestPlugin({ budget: { "api.test": { ...lane, subject: "credentialOwner" } } }));
    expect(() => registry.register(aTestPlugin({ sourceType: "other", budget: { "api.test": lane } }))).toThrow(/subject/);
    expect(() => new SourceRegistry().register(aTestPlugin({ budget: {
      "api.test": lane, "api.test/users": { ...lane, subject: "credentialOwner" },
    } }))).toThrow(/subject/);
    expect(() => new SourceRegistry().register(aTestPlugin({ budget: { "api.test": { ...lane, subject: "workspace" as never } } }))).toThrow(/subject/);
  });

  it("refuses a budget that names no quota", () => {
    // The key is `(quota, account)` and not `(source, account)`, because two Sources can draw on
    // one quota — Drive and Docs both reach the Drive API.
    const registry = new SourceRegistry();

    expect(() =>
      registry.register(
        aTestPlugin({ budget: { "api.test": { quota: "  ", capacity: 10, refillPerMinute: 10, costPerCall: 1 } } }),
      ),
    ).toThrow(/names no quota/);
  });

  it("refuses a host the Source may reach and did not budget for", () => {
    // The `budget` slot is a map keyed by API host, and the hosts it covers must be
    // the hosts the `AuthKind` allows. A gap is not visible until the request that needs it.
    const registry = new SourceRegistry();

    expect(() =>
      registry.register(
        aTestPlugin({
          authKind: { kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: ["api.test", "sheets.test"] },
        }),
      ),
    ).toThrow(/may reach sheets.test and declares no budget/);
  });

  it("takes a person-supplied origin only with no static hosts and exactly one $connection budget", () => {
    // The host is sealed per Connection, so there is none to list;
    // the Runtime keys the one `$connection` budget by the sealed origin's host.
    const lane = { quota: "q", capacity: 4, refillPerMinute: 60, costPerCall: 1, maxInFlight: 1 };
    const origin = (apiHosts: readonly string[], budget: SourcePlugin["budget"]) => () =>
      new SourceRegistry().register(
        aTestPlugin({ authKind: { kind: "apiKey", header: "x-api-key", apiHosts, personSuppliedOrigin: true }, budget }),
      );

    expect(origin([], { $connection: lane })).not.toThrow();
    expect(origin(["api.test"], { $connection: lane })).toThrow(/person-supplied origin/);
    expect(origin([], { "api.test": lane })).toThrow(/person-supplied origin/);
    expect(origin([], { $connection: lane, "api.test": lane })).toThrow(/person-supplied origin/);
  });

  it("refuses a budget for a host the Source may not reach", () => {
    // The other direction, and it catches the likelier mistake: a typo in a host name, which would
    // otherwise sit in the plugin as a declaration that is never spent against.
    const registry = new SourceRegistry();

    expect(() =>
      registry.register(
        aTestPlugin({
          budget: {
            "api.test": { quota: "q", capacity: 10, refillPerMinute: 100, costPerCall: 1 },
            "api.typo": { quota: "q", capacity: 10, refillPerMinute: 100, costPerCall: 1 },
          },
        }),
      ),
    ).toThrow(/api.typo, which its AuthKind does not list/);
  });

  it("takes a budget keyed per method, and holds the *host half* of each key against the AuthKind", () => {
    // A key is a host or a host with a path prefix. `apiHosts` has
    // nothing to say about paths — a prefix narrows a lane within a host the Source may already
    // reach — so both directions of the agreement read the host half and nothing else.
    const registry = new SourceRegistry();
    const lanes = {
      "api.test": { quota: "q-web", capacity: 5, refillPerMinute: 20, costPerCall: 1 },
      "api.test/v1/conversations.replies": { quota: "q-replies", capacity: 10, refillPerMinute: 50, costPerCall: 1 },
    };

    expect(() => registry.register(aTestPlugin({ budget: lanes }))).not.toThrow();
    expect(() =>
      new SourceRegistry().register(
        aTestPlugin({
          budget: { ...lanes, "api.typo/v1/method": { quota: "q", capacity: 5, refillPerMinute: 20, costPerCall: 1 } },
        }),
      ),
    ).toThrow(/api.typo, which its AuthKind does not list/);
  });

  it("refuses a budget key that is neither a host nor a host with a path prefix", () => {
    // The lookup skips a key it cannot parse and falls through to the bare host, so an unparseable
    // key is a declaration that is never spent from and never complains.
    const registry = new SourceRegistry();
    const bad = (key: string): (() => void) =>
      () =>
        new SourceRegistry().register(
          aTestPlugin({
            budget: {
              "api.test": { quota: "q", capacity: 5, refillPerMinute: 20, costPerCall: 1 },
              [key]: { quota: "q2", capacity: 5, refillPerMinute: 20, costPerCall: 1 },
            },
          }),
        );

    expect(bad("https://api.test/v1")).toThrow(/is neither a host nor a host with a path prefix/);
    expect(bad("api.test/v1/")).toThrow(InvalidSourcePlugin);
    expect(bad("api.test/v1/method?page=2")).toThrow(InvalidSourcePlugin);
    expect(registry.list()).toEqual([]);
  });

  it("refuses a host budgeted only by path prefix — the bare host is where every typo lands", () => {
    // ⚠  A mis-spelled prefix cannot fail a boot: nothing at registration can know
    // which paths a Source will call, so it simply never matches and its calls are priced at the
    // bare host instead. That makes the bare host mandatory — a host budgeted only by lanes leaves
    // every method nobody named with no declaration at all, which is `BudgetNotDeclared` at read
    // time — and it makes the bare host the lane that must stay pessimistic.
    expect(() =>
      new SourceRegistry().register(
        aTestPlugin({
          budget: { "api.test/v1/method": { quota: "q", capacity: 5, refillPerMinute: 20, costPerCall: 1 } },
        }),
      ),
    ).toThrow(/only by path prefix and never bare/);
  });

  it("refuses two keys that are one lane once the host half is lowercased", () => {
    // Which of the two a spend landed in would be whichever `Object.entries` yielded last, and the
    // other would be a declaration nobody could ever reach.
    expect(() =>
      new SourceRegistry().register(
        aTestPlugin({
          budget: {
            "api.test": { quota: "q", capacity: 5, refillPerMinute: 20, costPerCall: 1 },
            "API.test": { quota: "q2", capacity: 5, refillPerMinute: 20, costPerCall: 1 },
          },
        }),
      ),
    ).toThrow(/which are one lane/);

    // And the path half is case-*sensitive*, so these two are two lanes and both are reachable.
    expect(() =>
      new SourceRegistry().register(
        aTestPlugin({
          budget: {
            "api.test": { quota: "q", capacity: 5, refillPerMinute: 20, costPerCall: 1 },
            "api.test/v1/Documents": { quota: "q2", capacity: 5, refillPerMinute: 20, costPerCall: 1 },
            "api.test/v1/documents": { quota: "q3", capacity: 5, refillPerMinute: 20, costPerCall: 1 },
          },
        }),
      ),
    ).not.toThrow();
  });

  it("takes two hosts with two quotas, which is the shape Drive needs", () => {
    // Drive calls Drive (325 000 quota *units* a minute) and Sheets (60 *requests* a minute) — a
    // 5 400× difference in incompatible currencies, which one declaration could not express. Four seconds of refill, floored at ten calls.
    const registry = new SourceRegistry();

    expect(() =>
      registry.register(
        aTestPlugin({
          authKind: { kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: ["api.test", "sheets.test"] },
          budget: {
            "api.test": { quota: "test-drive", capacity: 20_000, refillPerMinute: 325_000, costPerCall: 200 },
            "sheets.test": { quota: "test-sheets", capacity: 10, refillPerMinute: 60, costPerCall: 1 },
          },
        }),
      ),
    ).not.toThrow();
  });

  it("refuses a bucket that holds a whole minute's allowance, which is a burst nobody paces", () => {
    // The fourth tooth, and the one a plugin author would otherwise have to remember:
    // `refillPerMinute` bounds the *average*, `capacity` is what can be spent before any of it
    // refills, and `#refill` seeds a missing bucket at exactly `capacity` — so `capacity ==
    // refillPerMinute` hands a full minute's worth to every process start, every deploy and every
    // crash-loop. That is the prototype's observed shape (thousands of requests through, then 226
    // refusals in one window) reproduced by construction rather than by accident.
    const registry = new SourceRegistry();
    const budgeted = (capacity: number) => ({
      budget: { "api.test": { quota: "q", capacity, refillPerMinute: 6_000, costPerCall: 40 } },
    });

    expect(() => registry.register(aTestPlugin(budgeted(6_000)))).toThrow(
      /holds 6000 units against a refill of 6000 a minute/,
    );
    // The refusal names the number to type, because it is read by whoever is holding the pager —
    // ⚠ and it names the **enforced** floor separately from the house rule. It used to say only
    // *"never below ten calls' worth"*, which nothing checked: a refusal that recommends a bound the
    // code does not hold is a refusal that will be believed.
    expect(() => registry.register(aTestPlugin(budgeted(6_000)))).toThrow(
      /about four seconds of refill \(400\); the enforced floor is the 4 calls this runtime keeps in flight \(160\) and the house rule is ten calls' worth \(400\)/,
    );
    // Gmail's declared shape: 400 units, ten `threads.get`, four seconds.
    expect(() => registry.register(aTestPlugin(budgeted(400)))).not.toThrow();
    // A lane's project bucket is spent on every call, so it answers to the same teeth.
    expect(() =>
      new SourceRegistry().register(
        aTestPlugin({
          budget: {
            "api.test": { quota: "q", capacity: 400, refillPerMinute: 6_000, costPerCall: 40, project: { capacity: 6_000, refillPerMinute: 6_000 } },
          },
        }),
      ),
    ).toThrow(/api\.test \(project\) holds 6000 units against a refill of 6000 a minute/);
  });

  it("⚠⚠ refuses a bucket that cannot hold the calls the runtime keeps in flight", () => {
    // **The fifth tooth, and the bound the design actually rests on** [added 2026-08-07]. The other
    // four floor `capacity` at *one* call and cap it at a quarter of a minute; between them sat a
    // declaration that passes all four and is a lie about how fast the Source runs.
    //
    // `{capacity: 40, refillPerMinute: 6000, costPerCall: 40}` is one call's worth. The body pass
    // runs `PROVIDER_CONCURRENCY` fetches at once and each spends `costPerCall` from **one** bucket,
    // so the second, third and fourth block on a refill metered per *minute*: an effective
    // concurrency of **one**, with nothing anywhere reporting that the semaphore's number and the
    // bucket's disagree — a Gmail backfill measured in days where the code says hours.
    const registry = new SourceRegistry();
    const budgeted = (capacity: number) => ({
      budget: { "api.test": { quota: "q", capacity, refillPerMinute: 6_000, costPerCall: 40 } },
    });

    expect(() => registry.register(aTestPlugin(budgeted(40)))).toThrow(InvalidSourcePlugin);
    expect(() => registry.register(aTestPlugin(budgeted(40)))).toThrow(
      /runs 4 provider calls at once \(PROVIDER_CONCURRENCY\)/,
    );
    // The refusal names the number to type, and it is the semaphore's own: 4 × 40.
    expect(() => registry.register(aTestPlugin(budgeted(40)))).toThrow(/Raise capacity to at least 160/);
    // One unit short still refuses; exactly four calls' worth is the boundary and is allowed.
    expect(() => registry.register(aTestPlugin(budgeted(159)))).toThrow(InvalidSourcePlugin);
    expect(() => registry.register(aTestPlugin(budgeted(160)))).not.toThrow();
  });

  describe("a lane that declares fewer calls in flight", () => {
    // The bucket refills continuously, so `capacity` bounds bursts and not speed. The fifth tooth
    // catches a fast lane that quietly serialises; for a lane *meant* to go one at a time — Fathom's
    // heavy endpoints, ten a minute per token — it refused the right answer. `maxInFlight` can only
    // lower simultaneity, so the reason a plugin may not set its own concurrency does not apply.
    const withLanes = (heavy: Partial<RequestBudgetDeclaration>, light: Partial<RequestBudgetDeclaration> = {}) => ({
      budget: {
        "api.test": { quota: "light", capacity: 10, refillPerMinute: 48, costPerCall: 1, ...light },
        "api.test/external/v1/recordings": { quota: "heavy", capacity: 1, refillPerMinute: 8, costPerCall: 1, ...heavy },
      },
    });

    it("boots a lane of one call in flight holding one call, at eight a minute — Fathom's heavy lane", () => {
      expect(() => new SourceRegistry().register(aTestPlugin(withLanes({ maxInFlight: 1 })))).not.toThrow();
    });

    it("still refuses that lane without the declaration, because four in flight need four calls' worth", () => {
      expect(() => new SourceRegistry().register(aTestPlugin(withLanes({})))).toThrow(
        /runs 4 provider calls at once \(PROVIDER_CONCURRENCY\)/,
      );
    });

    it("refuses a maxInFlight above PROVIDER_CONCURRENCY — it may only lower simultaneity", () => {
      expect(() =>
        new SourceRegistry().register(aTestPlugin(withLanes({ capacity: 5, refillPerMinute: 20, maxInFlight: 5 }))),
      ).toThrow(/maxInFlight of 5.*an integer from 1 to 4/);
    });

    it("refuses a maxInFlight that is not a whole number of calls of at least one", () => {
      for (const maxInFlight of [0, -1, 1.5, Number.NaN]) {
        expect(() => new SourceRegistry().register(aTestPlugin(withLanes({ maxInFlight }))), String(maxInFlight)).toThrow(
          /an integer from 1 to 4/,
        );
      }
    });

    it("refuses a capacity below maxInFlight × costPerCall, and names the lane's own number", () => {
      const lane = { capacity: 3, refillPerMinute: 16, costPerCall: 2, maxInFlight: 2 };
      expect(() => new SourceRegistry().register(aTestPlugin(withLanes(lane)))).toThrow(InvalidSourcePlugin);
      expect(() => new SourceRegistry().register(aTestPlugin(withLanes(lane)))).toThrow(
        /declares 2 provider calls at once \(maxInFlight\).*Raise capacity to at least 4/,
      );
      expect(() => new SourceRegistry().register(aTestPlugin(withLanes({ ...lane, capacity: 4 })))).not.toThrow();
    });

    it("refuses two lanes on one quota that disagree about maxInFlight — they share one semaphore", () => {
      // An omitted value is the default, so a lane of one beside an undeclared lane on the same quota
      // is a disagreement (1 against 4), and the semaphore could only be sized for one of them.
      const sameQuota = (light: Partial<RequestBudgetDeclaration>) =>
        withLanes({ quota: "shared", maxInFlight: 1 }, { quota: "shared", ...light });

      expect(() => new SourceRegistry().register(aTestPlugin(sameQuota({})))).toThrow(
        /quota "shared".*"api.test" declares maxInFlight 4 and "api.test\/external\/v1\/recordings" declares maxInFlight 1/,
      );
      expect(() => new SourceRegistry().register(aTestPlugin(sameQuota({ maxInFlight: 2 })))).toThrow(
        InvalidSourcePlugin,
      );
      expect(() => new SourceRegistry().register(aTestPlugin(sameQuota({ maxInFlight: 1 })))).not.toThrow();
    });

    it("refuses a second Source whose lane on a shared quota disagrees with the first's", () => {
      // A quota may be drawn on by two Sources — Drive and Docs both reach the Drive API — and the
      // semaphore is keyed `(quota, account)` across the process, so the rule holds across plugins.
      const registry = new SourceRegistry();
      registry.register(aTestPlugin(withLanes({ maxInFlight: 1 })));

      expect(() =>
        registry.register(
          aTestPlugin({
            sourceType: "second-source",
            budget: { "api.test": { quota: "heavy", capacity: 4, refillPerMinute: 16, costPerCall: 1 } },
          }),
        ),
      ).toThrow(/quota "heavy".*maxInFlight 1.*maxInFlight 4/);
      expect(registry.has("second-source")).toBe(false);
    });

    it("treats an explicit maxInFlight of PROVIDER_CONCURRENCY exactly as an omitted one", () => {
      const sameQuota = withLanes(
        { quota: "shared", capacity: 4, refillPerMinute: 16, maxInFlight: PROVIDER_CONCURRENCY },
        { quota: "shared" },
      );
      expect(() => new SourceRegistry().register(aTestPlugin(sameQuota))).not.toThrow();
    });
  });

  it("lets every shipped budget through the concurrency floor — verified against the declarations", () => {
    // The tooth is only worth having if it is a floor rather than a preference, so this is the
    // arithmetic on the real numbers rather than a claim about them: Drive (20 000 / 200 = 100
    // calls), Sheets (10 / 1 = 10), Gmail (400 / 40 = 10) and Calendar (40 / 1 = 40) all hold at
    // least the four the runtime keeps in flight, and the loosest of them by an order of magnitude.
    // Typed as the registry's own heterogeneous shape, because two plugins with two `raw` pockets
    // have no common `TRaw` — which is the same honest `any` `SourceRegistry` holds them in.
    //
    // ⚠ **A fifth hand-written list of the shipped plugins. It fails *silently* like three of the other four: a Source missing
    // from this array is simply not held against the floor here. Calendar is the one that makes the
    // omission worth naming — it is the first declaration whose `capacity` is a small number
    // (40 = 4 s of a 600/min refill) rather than a comfortable one, so it is the first for which
    // `capacity ≥ PROVIDER_CONCURRENCY × costPerCall` is a real constraint rather than slack.
    const shipped: SourcePlugin[] = [
      googleDriveSource as SourcePlugin,
      gmailSource as SourcePlugin,
      googleCalendarSource as SourcePlugin,
      // ⚠ Slack is the first plugin here with **eight** declarations on one host, so it is the first
      // for which this loop asserts the floor eight times rather than once — and the first whose
      // tightest lane (capacity 5 against a per-call cost of 1) sits one call above the four this
      // runtime keeps in flight. That is deliberate: at 4 the bucket would be *exactly* the semaphore,
      // which is the thing the floor exists to stop [`slack.ts`, `slackBudget`].
      slackSource as SourcePlugin,
      // ⚠ Fathom is the first to declare `maxInFlight`: its heavy lane goes one call
      // at a time at capacity 1, so the floor it is held to is `1 × 1`. Slack's original-file CDN
      // lane now also declares one in flight; other declarations still use the default.
      fathomSource as SourcePlugin,
      // tl;dv is the first with **one** declaration and nothing else: a single lane on the bare host,
      // so the catch-all is trivially the slowest one there.
      tldvSource as SourcePlugin,
      // Fireflies: one lane on its GraphQL host, capacity 10 against the floor of 4.
      firefliesSource as SourcePlugin,
      // Jira: one Atlassian lane, capacity 20 against the floor of 4.
      defineJiraSource() as SourcePlugin,
      // Notion: one lane, capacity 10 against the floor of 4.
      defineNotionSource({ backendDir: "" }) as SourcePlugin,
      // Every experimental Source: one default lane, capacity 5 against the floor of 4.
      ...(experimentalSources({ backendDir: "" }) as readonly SourcePlugin[]),
    ];
    for (const plugin of shipped) {
      for (const [host, declaration] of Object.entries(plugin.budget)) {
        // Only the exact Slack CDN lane joins Fathom's explicit concurrency declarations.
        // The floor below reads whichever each lane has; all other defaults remain enforced.
        if (plugin === slackSource && host === "files.slack.com") {
          expect(declaration.maxInFlight, `${plugin.sourceType} @ ${host}`).toBe(1);
        } else if (EXPERIMENTAL_SOURCES.some((row) => row.sourceType === plugin.sourceType && row.runtimeSigned)) {
          expect(declaration.maxInFlight, `${plugin.sourceType} @ ${host}`).toBe(1);
        } else if (plugin !== fathomSource) {
          expect(declaration.maxInFlight, `${plugin.sourceType} @ ${host}`).toBeUndefined();
        }
        expect(declaration.capacity, `${plugin.sourceType} @ ${host}`).toBeGreaterThanOrEqual(
          maxInFlightOf(declaration) * declaration.costPerCall,
        );
      }
      expect(() => new SourceRegistry().register(plugin)).not.toThrow();
    }
  });

  it("requires exactly one budget from a directConn Source, which has no host to key on", () => {
    // A SQL Source reaches a database rather than a URL, so `apiHosts` says nothing
    // about it — and the budget that matters there is somebody's connection count, which is still a
    // budget. One declaration, and `BudgetedSqlTransport` spends from it.
    const registry = new SourceRegistry();
    const directConn = { kind: "directConn", driver: "postgres" } as const;

    expect(() => registry.register(aTestPlugin({ authKind: directConn, budget: {} }))).toThrow(
      /declares exactly one budget; this one declares 0/,
    );
    expect(() =>
      registry.register(
        aTestPlugin({
          authKind: directConn,
          budget: { "their-database": { quota: "their-database", capacity: 10, refillPerMinute: 100, costPerCall: 1 } },
        }),
      ),
    ).not.toThrow();
  });

  it("refuses a maxInFlight on a directConn budget, whose transport has no semaphore to size", () => {
    // The field sizes `BudgetedHttpTransport`'s semaphore; `BudgetedSqlTransport` has
    // none, so a declared bound there is one nothing would enforce.
    expect(() =>
      new SourceRegistry().register(
        aTestPlugin({
          authKind: { kind: "directConn", driver: "postgres" },
          budget: {
            "their-database": {
              quota: "their-database",
              capacity: 10,
              refillPerMinute: 100,
              costPerCall: 1,
              maxInFlight: 1,
            },
          },
        }),
      ),
    ).toThrow(/declares maxInFlight.*enforced by nothing/);
  });

  it("refuses a browse tree whose selection has nowhere to be written", () => {
    // A selection lives in `connections.config.selection` — no column, no table. A
    // Source offering a browse tree whose `configSchema` has no such field would let a user pick a
    // subtree that the config write then refuses, and the two halves are declared in two slots.
    const registry = new SourceRegistry();
    const selection = { browse: async () => ({ nodes: [], nextPageToken: undefined }) };

    expect(() => registry.register(aTestPlugin({ selection }))).toThrow(/has no `selection` field/);
    expect(() =>
      registry.register(
        aTestPlugin({
          selection,
          configSchema: z.object({ folder: z.string().default("fixture"), selection: z.array(z.string()).default([]) }),
        }),
      ),
    ).not.toThrow();
  });

  it("refuses a `selection` field that is not a list of provider ids", () => {
    // The failure this catches is entirely silent: `selectionIdsOf` reads a
    // non-array as `[]`, so `selectionWidened` answers `false` for every config write, the cursor
    // survives a widening that should have discarded it, and the newly visible part of the corpus
    // is never enumerated. The Connection then syncs less than the user picked, with nothing
    // anywhere saying so — which is why the type is checked at the boot and not at the first write.
    const registry = new SourceRegistry();
    const selection = { browse: async () => ({ nodes: [], nextPageToken: undefined }) };
    const withSelection = (field: z.ZodType) => ({
      selection,
      configSchema: z.object({ folder: z.string().default("fixture"), selection: field }),
    });

    expect(() => registry.register(aTestPlugin(withSelection(z.string())))).toThrow(/not an array of strings/);
    expect(() => registry.register(aTestPlugin(withSelection(z.array(z.number()))))).toThrow(/not an array of strings/);
    expect(() => registry.register(aTestPlugin(withSelection(z.record(z.string(), z.string()))))).toThrow(
      InvalidSourcePlugin,
    );
    // The message is the one place L1b's accepted cost is written down, and a plugin author reads it
    // at the moment they are declaring the field.
    expect(() => registry.register(aTestPlugin(withSelection(z.string())))).toThrow(
      /empty means the whole corpus/,
    );
  });

  /**
   * **The horizon tooth**. `horizonDays` is a
   * **reserved config key** rather than a port slot, so nothing in the type system holds these three
   * properties — which is exactly the argument for holding them at the boot.
   */
  describe("a `horizonDays` config key", () => {
    const withHorizon = (field: z.ZodType, over: Pick<Partial<SourcePlugin>, "enumeration"> = {}) =>
      aTestPlugin({
        configSchema: z.object({ folder: z.string().default("fixture"), horizonDays: field }),
        ...over,
      });

    it("refuses one that is not an integer, so a fractional day never reaches the arithmetic", () => {
      const registry = new SourceRegistry();

      expect(() => registry.register(withHorizon(z.number().min(1).max(30).default(30)))).toThrow(
        /is not an integer with a minimum of at least 1/,
      );
    });

    it("⚠⚠ refuses a minimum below 1 — a horizon of zero days is a deletion permit over the Connection", () => {
      // A zero horizon makes every pass a *complete* enumeration that names **nothing**, which is
      // the one shape this whole design exists to make unreachable: reconciliation then removes
      // every row of the Connection, on a config write that looked like turning a dial down.
      const registry = new SourceRegistry();

      expect(() => registry.register(withHorizon(z.number().int().min(0).max(30).default(30)))).toThrow(
        /a horizon of zero days/,
      );
    });

    it("refuses an unbounded one, because the ceiling is what makes the worst case a number", () => {
      // ⚠ **The near-miss this test exists for**: `z.number().int()` supplies the safe-integer range
      // by itself, so a schema that declared no `.max()` at all still arrives at the tooth carrying
      // `maximum: 9007199254740991`. A check for a merely *finite* maximum passed every one of them.
      const registry = new SourceRegistry();

      expect(() => registry.register(withHorizon(z.number().int().min(1).default(30)))).toThrow(
        /finite maximum/,
      );
      expect(() =>
        registry.register(withHorizon(z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).default(30))),
      ).toThrow(InvalidSourcePlugin);
    });

    it("⚠⚠ refuses one beside an enumeration that cannot retire what falls out of the horizon", () => {
      // Retirement falls out of ordinary reconciliation: the enumeration stops naming what aged out
      // and reconciliation removes what was not named. An `incremental` Source names **changes**, so
      // a day that quietly left the horizon is never named and never retires — the horizon becomes a
      // floor on *fetching* and no floor at all on *keeping*. `pushOnly` retires nothing at all.
      const registry = new SourceRegistry();
      const horizon = z.number().int().min(1).max(30).default(30);

      expect(() =>
        registry.register(withHorizon(horizon, { enumeration: { kind: "incremental" } })),
      ).toThrow(/only an enumeration that re-states the whole corpus/);
      expect(() => registry.register(withHorizon(horizon, { ...A_PUSH_SOURCE }))).toThrow(
        /only an enumeration that re-states the whole corpus/,
      );
    });

    it("accepts a bounded integer beside `census` or `alwaysFull`, wrapped in .default() as every real one is", () => {
      const horizon = z.number().int().min(1).max(30).default(30);

      expect(() => new SourceRegistry().register(withHorizon(horizon))).not.toThrow();
      // ⚠ A ceiling above Slack's thirty is accepted, and that is the tooth being generic: it holds
      // *a* finite maximum and never *the* maximum.
      expect(() =>
        new SourceRegistry().register(
          aTestPlugin({
            configSchema: z.object({
              folder: z.string().default("fixture"),
              horizonDays: z.number().int().min(1).max(90).optional(),
            }),
          }),
        ),
      ).not.toThrow();
    });
  });

  it("takes a `selection` wrapped in .default() or .optional(), which is how every real one is written", () => {
    // `.default([])` is what makes a `PUT` of `{}` a well-formed *everything* (`driveConfigSchema`. so the check unwraps before it looks.
    const registry = new SourceRegistry();
    const selection = { browse: async () => ({ nodes: [], nextPageToken: undefined }) };
    const withSelection = (field: z.ZodType) => ({
      selection,
      configSchema: z.object({ folder: z.string().default("fixture"), selection: field }),
    });

    expect(() => registry.register(aTestPlugin(withSelection(z.array(z.string()).default([]))))).not.toThrow();
    expect(() =>
      new SourceRegistry().register(aTestPlugin(withSelection(z.array(z.string()).optional()))),
    ).not.toThrow();
    expect(() =>
      new SourceRegistry().register(aTestPlugin(withSelection(z.array(z.string()).optional().default([])))),
    ).not.toThrow();
  });

  /**
   * **The node-settings tooth**. A per-node setting is
   * served by `browse` and stored under the reserved config key `nodeSettings`; the registry never
   * calls `browse`, so the static `nodeSettingKeys` is what it holds the config against.
   */
  describe("per-node settings [postgres-connector spec §9.4]", () => {
    const selection = { browse: async () => ({ nodes: [], nextPageToken: undefined }) };
    const entry = z.object({ node: z.string(), key: z.string(), value: z.string() });
    const withSettings = (nodeSettingKeys: readonly string[] | undefined, extra: Record<string, z.ZodType>) =>
      aTestPlugin({
        selection: nodeSettingKeys === undefined ? selection : { ...selection, nodeSettingKeys },
        configSchema: z.object({ folder: z.string().default("fixture"), selection: z.array(z.string()).default([]), ...extra }),
      });

    it("refuses declared setting keys with nowhere in the config to keep what was picked", () => {
      expect(() => new SourceRegistry().register(withSettings(["order_by"], {}))).toThrow(
        /declares node settings .* no `nodeSettings` field/,
      );
    });

    it("refuses a `nodeSettings` config field on a Source that declares no setting keys", () => {
      // The reverse: a stored list no browse overlay ever reads, because only declared keys pass.
      expect(() => new SourceRegistry().register(withSettings(undefined, { nodeSettings: z.array(entry).default([]) }))).toThrow(
        /`nodeSettings` config field .* declares no node setting keys/,
      );
      expect(() => new SourceRegistry().register(withSettings([], { nodeSettings: z.array(entry).default([]) }))).toThrow(
        InvalidSourcePlugin,
      );
    });

    it("refuses a `nodeSettings` field that is not a list of { node, key, value }", () => {
      // ⚠ A map keyed by node id is the shape the wire edge breaks: it renames object keys
      // recursively, so `public.order_items` would be stored as `public.orderItems` [§17 C13].
      const refused = [
        z.record(z.string(), z.record(z.string(), z.string())),
        z.array(z.string()),
        z.array(z.object({ node: z.string(), key: z.string() })),
        z.array(z.object({ node: z.string(), key: z.string(), value: z.number() })),
      ];
      for (const field of refused) {
        expect(() => new SourceRegistry().register(withSettings(["order_by"], { nodeSettings: field }))).toThrow(
          /not a list of `\{ node, key, value \}`/,
        );
      }
    });

    it("names the snake_case spelling when that is the mistake, because it strips every saved setting", () => {
      expect(() =>
        new SourceRegistry().register(withSettings(["order_by"], { node_settings: z.array(entry).default([]) })),
      ).toThrow(/spelled `node_settings`/);
    });

    it("accepts the list, wrapped in .default() or .optional(), beside declared keys", () => {
      expect(() =>
        new SourceRegistry().register(withSettings(["order_by", "direction"], { nodeSettings: z.array(entry).default([]) })),
      ).not.toThrow();
      expect(() =>
        new SourceRegistry().register(withSettings(["order_by"], { nodeSettings: z.array(entry).optional() })),
      ).not.toThrow();
    });
  });

  it("refuses a read interval either half of which is not a number a `max` can be taken of", () => {
    // The type says `number`, and `number` includes `NaN`,
    // `Infinity` and `-1`. Each is silent in its own direction and none is caught by a gate that
    // only ever compares: a `NaN` floor makes every comparison `false` and the gate vanishes, an
    // infinite one reads a Connection once and never again, and a negative one is a floor that is
    // not a floor.
    for (const half of ["floorMs", "passMultiple"] as const) {
      for (const value of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
        expect(() =>
          new SourceRegistry().register(
            aTestPlugin({ minReadInterval: { floorMs: 0, passMultiple: 0, [half]: value } }),
          ),
        ).toThrow(InvalidSourcePlugin);
      }
    }
  });

  it("⚠ refuses a configSchema that declares a secret — `config` is not a credential store", () => {
    // `connections.config` is plaintext
    // jsonb that `GET /connections/:id/config` serves back **verbatim**, and the dashboard's
    // config-form generator used to render a password box for exactly these two keywords and put
    // its value in that record. The refusal is what makes *"the secret never reaches
    // connections.config"* a property rather than a convention: a future Source cannot quietly
    // invent a second credential store.
    for (const field of [z.string().meta({ writeOnly: true }), z.string().meta({ format: "password" })]) {
      expect(() =>
        new SourceRegistry().register(
          aTestPlugin({ configSchema: z.object({ folder: z.string().default("fixture"), token: field }) }),
        ),
      ).toThrow(InvalidSourcePlugin);
    }
  });

  it("finds a secret nested inside the config document, not only at the top level", () => {
    // A credential one object deep is the same credential in the same column.
    expect(() =>
      new SourceRegistry().register(
        aTestPlugin({
          configSchema: z.object({
            folder: z.string().default("fixture"),
            auth: z.object({ pat: z.string().meta({ writeOnly: true }) }),
          }),
        }),
      ),
    ).toThrow(InvalidSourcePlugin);
  });

  it("lets every shipped configSchema through — the tooth is about credentials, not about strings", () => {
    // Registered one by one rather than over an array: plugins with different `TRaw` pockets have no
    // common type, which is `AnyPlugin`'s own argument in the registry.
    expect(() => new SourceRegistry().register(gmailSource)).not.toThrow();
    expect(() => new SourceRegistry().register(googleDriveSource)).not.toThrow();
    expect(() => new SourceRegistry().register(googleCalendarSource)).not.toThrow();
    // ⚠ Slack's is the first schema with a field that is not `selection`, and the first carrying a
    // `.describe()` — the tooth is about credentials, and neither a second field nor a form hint is one.
    expect(() => new SourceRegistry().register(slackSource)).not.toThrow();
    // Fathom's is the first schema with no field at all.
    expect(() => new SourceRegistry().register(fathomSource)).not.toThrow();
    // Telegram's is the empty object, strict  — and the first shipped
    // `pushOnly` plugin, so it is also the first to pass the delivery tooth.
    expect(() => new SourceRegistry().register(telegramSource)).not.toThrow();
    // tl;dv's is Fathom's shape: the empty object, not strict.
    expect(() => new SourceRegistry().register(tldvSource)).not.toThrow();
    // PostgreSQL's is the first with a bounded integer beside the selection and the reserved
    // `node_settings` list, and the first `directConn` plugin through every tooth: one budget key, no `maxInFlight`, 20 ≥ 4 × 1, 80 ≤ 600.
    expect(() => new SourceRegistry().register(postgresSource)).not.toThrow();
    // Jira has one defaulted `selection`.
    expect(() => new SourceRegistry().register(defineJiraSource())).not.toThrow();
    // Notion's is another defaulted selection.
    expect(() => new SourceRegistry().register(defineNotionSource({ backendDir: "" }))).not.toThrow();
    // Every experimental Source's: the empty object, but for document360's region.
    for (const plugin of experimentalSources({ backendDir: "" })) expect(() => new SourceRegistry().register(plugin)).not.toThrow();
  });

  it("refuses a classifier that cannot name a response too large to fetch", () => {
    // `ResponseTooLarge` is *our* error class, thrown mid-stream when a body passes
    // `MAX_RESPONSE_BYTES`, so a classifier with no arm for it answers `fatal` — and `fatal` ends
    // **every** read of the Connection, permanently, over one object. Observed on Drive before the
    // ninth outcome existed, and plantable by a stranger who shares a >32 MiB file at the address.
    // ⚠ Built by *replacing* the slot rather than through `aTestPlugin`'s overrides, because the
    // support double composes the A9 arm over anything it is handed [`withTooLargeArm`] — which is
    // right for the two dozen runtime doubles that pin one outcome, and would hide the tooth here.
    const registry = new SourceRegistry();
    const answering = (outcome: SourceOutcome) => ({ ...aTestPlugin(), errorClassifier: () => outcome });

    expect(() => registry.register(answering({ kind: "fatal", reason: "everything is fatal" }))).toThrow(
      /the transport's own ResponseTooLarge/,
    );
    // Not merely "anything but fatal": the answer has to be the outcome that says *the object
    // exists, its content will never fit, and its absence is not evidence anybody may delete on*.
    expect(() => registry.register(answering({ kind: "itemGone", reason: "gone" }))).toThrow(
      /must be `unretrievable`/,
    );
    expect(() =>
      registry.register({
        ...aTestPlugin(),
        errorClassifier: (error: unknown): SourceOutcome =>
          error instanceof ResponseTooLarge
            ? { kind: "unretrievable", reason: error.message, code: "too_large" }
            : { kind: "fatal", reason: "unknown" },
      }),
    ).not.toThrow();
  });

  it("exempts a Source that reaches no host from the too-large probe — the Fixture's shape", () => {
    // A Source no transport will ever hand a `ResponseTooLarge` should not be made to carry an arm
    // about a ceiling it cannot reach. `apiHosts: []` on an HTTP kind is the Fixture's own declaration;
    // a `directConn` Source declares no host either, and is not exempt (the next case).
    const registry = new SourceRegistry();

    expect(() =>
      registry.register({
        ...aTestPlugin({
          authKind: { kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: [] },
          budget: {},
        }),
        errorClassifier: (): SourceOutcome => ({ kind: "fatal", reason: "everything is fatal" }),
      }),
    ).not.toThrow();
  });

  it("runs the too-large probe for a directConn Source, whose SQL transport throws ResponseTooLarge with no host at all", () => {
    // `apiHosts` is empty for a database, but `query` answers
    // `ResponseTooLarge` past its ceiling — so the exemption above is about reaching no transport, not
    // about declaring no host, and a directConn classifier without the arm would end every read.
    const registry = new SourceRegistry();
    const directConn = { kind: "directConn", driver: "postgres" } as const;
    const budget = { "their-database": { quota: "their-database", capacity: 10, refillPerMinute: 100, costPerCall: 1 } };

    expect(() =>
      registry.register({
        ...aTestPlugin({ authKind: directConn, budget }),
        errorClassifier: (): SourceOutcome => ({ kind: "fatal", reason: "everything is fatal" }),
      }),
    ).toThrow(/the transport's own ResponseTooLarge/);
    expect(() =>
      registry.register({
        ...aTestPlugin({ authKind: directConn, budget }),
        errorClassifier: (error: unknown): SourceOutcome =>
          error instanceof ResponseTooLarge
            ? { kind: "unretrievable", reason: "pg:statement:too_large", code: "too_large" }
            : { kind: "fatal", reason: "unknown" },
      }),
    ).not.toThrow();
  });

  it("refuses a configSchema that is not an object", () => {
    // The header has always claimed this check; it is real now, and `selection`'s needs it — a
    // schema with no shape has no field to write a selection into, no generated connect form and no
    // body a `PUT …/config` could refuse.
    expect(() => new SourceRegistry().register(aTestPlugin({ configSchema: z.string() as never }))).toThrow(
      /not a z.object/,
    );
  });

  it("refuses a classifier that answers outside the closed vocabulary", () => {
    // The failure this catches is a classifier written as `() => undefined` during a refactor: the
    // runtime would then take no branch at all for an error it was handed.
    const registry = new SourceRegistry();

    expect(() =>
      registry.register(aTestPlugin({ errorClassifier: (() => undefined) as never })),
    ).toThrow(/must answer with one of the runtime's outcomes/);
    expect(() =>
      registry.register(aTestPlugin({ errorClassifier: (() => ({ kind: "explode", reason: "x" })) as never })),
    ).toThrow(InvalidSourcePlugin);
  });

  it("refuses an empty catalog key", () => {
    expect(() => new SourceRegistry().register(aTestPlugin({ sourceType: "  " }))).toThrow(InvalidSourcePlugin);
  });

  describe("a push Source's delivery", () => {
    it("refuses a pushOnly plugin that declares no delivery", () => {
      // The type requires one; a plugin assembled by a spread or a cast can still arrive without it,
      // and a connect would then write a Connection its provider never delivers to.
      expect(() =>
        new SourceRegistry().register(aTestPlugin({ enumeration: { kind: "pushOnly" } as never })),
      ).toThrow(/without a whole delivery/);
    });

    it("refuses a delivery missing a member the connect path calls, or with a relative endpoint path", () => {
      const without = (member: keyof typeof A_PUSH_DELIVERY) => {
        const { [member]: _dropped, ...rest } = A_PUSH_DELIVERY;
        return rest;
      };
      for (const delivery of [
        without("register"),
        without("unregister"),
        without("registeredEndpoint"),
        without("acceptsOrigin"),
        without("endpointPath"),
        { ...A_PUSH_DELIVERY, endpointPath: "api/telegram/webhook" },
      ]) {
        expect(() =>
          new SourceRegistry().register(aTestPlugin({ ...A_PUSH_SOURCE, enumeration: { kind: "pushOnly", delivery: delivery as never } })),
        ).toThrow(InvalidSourcePlugin);
      }
    });
  });

  describe("a disconnect note, exactly for a Source that cannot be read again", () => {
    it("refuses a pushOnly plugin with no disconnect note, or an empty one", () => {
      // The note is the only thing that tells a person the archive dies with the Connection: the
      // dialog's generic clauses say *connecting again downloads everything*, which is false here.
      const { disconnectNote: _dropped, ...silent } = A_PUSH_SOURCE.display;
      expect(() => new SourceRegistry().register(aTestPlugin({ ...A_PUSH_SOURCE, display: silent }))).toThrow(
        /without a disconnect note/,
      );
      expect(() =>
        new SourceRegistry().register(aTestPlugin({ ...A_PUSH_SOURCE, display: { ...silent, disconnectNote: "  " } })),
      ).toThrow(InvalidSourcePlugin);
    });

    it("refuses a disconnect note on a Source whose provider can be read again", () => {
      // The note replaces two clauses that are *true* for a re-readable Source, so declaring one there
      // would take a true sentence off the dialog and put a false one in its place.
      for (const enumeration of [{ kind: "alwaysFull" }, { kind: "incremental" }] as const) {
        expect(() =>
          new SourceRegistry().register(aTestPlugin({ enumeration, display: A_PUSH_SOURCE.display })),
        ).toThrow(/declares a disconnect note/);
      }
    });
  });

  describe("a Source that can name no account, held to the account it may not show", () => {
    it("refuses the pair: nameless, and a readable provider account", () => {
      // The two declarations came out of one flag and both are about one screen: the form asks for a
      // name *because* nothing else names this account, so a card that then showed the account id
      // would show the machine key the typed name stands in for.
      const display = { name: "Both", blurb: "It says both things.", accountNameless: true, accountReadable: true };
      expect(() => new SourceRegistry().register(aTestPlugin({ display }))).toThrow(InvalidSourcePlugin);
      expect(() => new SourceRegistry().register(aTestPlugin({ display }))).toThrow(/can name no account/);
    });
  });

  describe("an oauth2-refresh Source's scopeResource", () => {
    const withResource = (scopeResource: string) =>
      aTestPlugin({
        authKind: {
          kind: "oauth2-refresh",
          authorizationEndpoint: "https://login.test/authorize",
          tokenEndpoint: "https://login.test/token",
          scopes: ["Mail.Read"],
          oauthClient: { from: "config", key: "microsoft" },
          apiHosts: ["api.test"],
          scopeResource,
        },
      });

    it("is refused unless it is an absolute https URL ending in a slash", () => {
      for (const bad of ["graph.microsoft.com/", "http://graph.microsoft.com/", "https://graph.microsoft.com", "",
        "https:/graph.microsoft.com/", " https://graph.microsoft.com/", "https://graph.microsoft.com/?q=/", "HTTPS://GRAPH.MICROSOFT.COM/",
        "https://graph.microsoft.com/#/"]) {
        expect(() => new SourceRegistry().register(withResource(bad)), bad).toThrow(/scopeResource/);
      }
      expect(() => new SourceRegistry().register(withResource("https://graph.microsoft.com/"))).not.toThrow();
    });
  });
});
