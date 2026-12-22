import { Logger } from "@nestjs/common";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import { sourceCredentialForTest } from "../src/modules/connections/source-credential.testing.js";
import type { Entity } from "../src/modules/ingestion/entity.js";
import { InMemoryReadProgress } from "../src/modules/ingestion/read-progress.js";
import { BudgetedHttpTransport } from "../src/modules/ingestion/budgeted-transport.js";
import { DestinationAddressRefused } from "../src/modules/ingestion/address-policy.js";
import {
  BudgetBackendUnreachable,
  BudgetEmpty,
  BudgetNotDeclared,
  BudgetUnsatisfiable,
  BudgetWaitAborted,
  InMemoryRequestBudget,
  type BudgetKey,
  type RequestBudget,
  budgetKeyOf,
} from "../src/modules/ingestion/request-budget.js";
import { DestinationNotAllowed, type HttpTransport, ResponseTooLarge } from "../src/modules/ingestion/transport.js";
import { type Step, resumable } from "../src/modules/ingestion/resumable.js";
import { ExponentialBackoffRetryPolicy } from "../src/modules/ingestion/retry-policy.js";
import { SourceReadAborted } from "../src/modules/ingestion/source-outcome.js";
import { SourceRegistry } from "../src/modules/ingestion/source-registry.js";
import { SourceRuntime } from "../src/modules/ingestion/source-runtime.js";
import { readStoring } from "./support/stored-read.js";
import type { SourceSession } from "../src/modules/ingestion/source-session.js";
import type { JsonValue } from "../src/modules/ingestion/vendored/worker-protocol.js";
import { vendoredEntities } from "../src/modules/ingestion/vendored/vendored-read.js";
import { airweaveBackendDir, beginForkRead, describeWithFork, rewritingTransport } from "./support/airweave-fork.js";
import { LINEAR_AUTH_ERROR_BODY, LINEAR_RATE_LIMIT_BODY, startFakeLinear } from "./support/fake-linear.js";
import { type FakeProvider, startFakeProvider } from "./support/fake-vendored-provider.js";
import { aTestPlugin, anEntity, type TestRaw } from "./support/source-plugin.js";
import { collectEntities, renewableAuthority, withToken } from "./support/vendored-worker.js";

/**
 * Every way a vendored read can fail arrives as one of the runtime's named outcomes,
 * and the runtime reacts exactly as it does for a native Source.**.
 *
 * Two obligations pull in opposite directions and both are here:
 *
 * - **their Sources' own error handling still works against what our client produces** — the shim
 *   hands back a genuine `httpx.Response` for every status, so the vendor's `raise_for_status`
 *   raises the vendor's own types and a Source's in-method branches (`linear`'s `401` refresh, its
 *   `400`-disguised `RATELIMITED`) still run; and a request that reached no provider at all comes
 *   back in httpx's own exception family [`vendored-request-path.test.ts` holds both];
 * - **their retry ladder does not compete with ours** — neutralised in one file of the fork, so a
 *   `429` their decorator would have answered with five calls is answered with one, and the waiting
 *   is the Source Runtime's.
 *
 * ⚠ The two failure routes a vendored outcome can take are *both* exercised, because a Source
 * decides for itself which one happens and neither is ours to choose:
 *
 * 1. the vendor's exception **escapes** its generator, and the worker names it
 *    [`failures.outcome_for_exception`];
 * 2. the vendor's own per-entity-type isolation **swallows** it — `linear.py`'s
 *    `_generate_entities_safe` logs the failure, stops that collection and carries on — and the
 *    boundary's ledger reports it when the read ends [`failures.FailureLedger`]. Without the second
 *    an `alwaysFull` read that ended quietly over a *prefix* would earn the deletion permit, and
 *    reconciliation would delete every file the walk never reached.
 *
 * `source-runtime.test.ts`'s *"a failure that already carries the runtime's own outcome"* holds the
 * reactions in isolation; the suite at the foot of this file holds the whole chain — a real worker,
 * a real fake provider, the real budgeted transport and the real `SourceRuntime`.
 */

const BACKEND = airweaveBackendDir() ?? "";

beforeEach(() => {
  vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
  vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
});

/** What a read ended as, in the worker's own words. */
async function outcomeOf(read: ReturnType<typeof beginForkRead>): Promise<SourceReadAborted["outcome"]> {
  const failure = (await collectEntities(read).catch((error: unknown) => error)) as unknown;
  expect(failure).toBeInstanceOf(SourceReadAborted);
  return (failure as SourceReadAborted).outcome;
}

/**
 * **A re-send's waits, driven by the test rather than by the clock**.
 *
 * The backoff is one second and then four, and a `Retry-After` of a minute is a minute: a suite that
 * spent them would spend most of a minute on this file alone. So every read below hands the channel
 * this, and the assertion is the *list of waits* — which says more than the elapsed time would,
 * because it names each number the re-send chose.
 */
function recordedWaits(): { readonly sleep: (ms: number) => Promise<void>; readonly waits: number[] } {
  const waits: number[] = [];
  return {
    waits,
    sleep: async (ms: number) => {
      waits.push(ms);
    },
  };
}

// ── the exception route, and the swallowed route, over the same statuses ───────────────────────────

describeWithFork("a vendor exception that escapes a Source, in the runtime's vocabulary", () => {
  /**
   * ⚠ The probe clears the boundary's ledger before it lets the exception out, so the outcome the
   * runtime receives can only have come from the exception itself [`sources/vendored.py`]. That is
   * what makes this table a test of `failures.outcome_for_exception` rather than of the ledger.
   */
  /**
   * ⚠ **Every read in this suite drives the re-send's waits itself**. A `408`, a `429` or
   * any `5xx` below is sent three times before its answer reaches the Source, with a second and then
   * four seconds between — so a suite that let the clock run would spend a minute of real time on
   * arithmetic. Cleared per test, and asserted where the number is the point.
   */
  const clock = recordedWaits();
  beforeEach(() => {
    clock.waits.length = 0;
  });

  const probeRead = (provider: FakeProvider, path: string, mode: "raise" | "swallow") =>
    beginForkRead(
      BACKEND,
      { source: "vendored.outcome-probe", config: { baseUrl: provider.origin, path, mode } as JsonValue, cursor: null },
      { http: rewritingTransport(provider.host, provider), sleep: clock.sleep, ...withToken("outcome-probe-token") },
    );

  const statusProvider = (headers: Readonly<Record<string, string>> = {}) => {
    return (request: { readonly path: string }) => {
      const status = Number(request.path.replace(/^\/status\//, "").split("?")[0]);
      return { status, headers, body: JSON.stringify({ message: `the provider said ${status}` }) };
    };
  };

  // A status that could clear on a second attempt is sent three
  // times before the Source is told anything, and one that answers the same way for ever is sent
  // once. The outcome is the same either way — a failure that persists is still that failure.
  it.each([
    [401, "credentialStale", "SourceAuthError", 1],
    [403, "forbidden", "SourceEntityForbiddenError", 1],
    [404, "itemGone", "SourceEntityNotFoundError", 1],
    [429, "throttled", "SourceRateLimitError", 3],
    [500, "retry", "SourceServerError", 3],
    [503, "retry", "SourceServerError", 3],
    [418, "fatal", "SourceError", 1],
  ])("names %i, which their raise_for_status raised as %s, as `%s`", async (status, kind, raised, sent) => {
    const provider = await startFakeProvider(statusProvider());
    try {
      const outcome = await outcomeOf(probeRead(provider, `/status/${status}`, "raise"));

      expect(outcome.kind).toBe(kind);
      // ⚠ **The vendor's own class name is in the reason, and that is the assertion.** It is the
      // only thing in the outcome that says *their* code classified this: a reason without it reads
      // identically whether the verdict came from their `raise_for_status` or from a status we read
      // ourselves, and those are two different claims about where the provider knowledge lives.
      expect(outcome.reason).toContain(raised);
      expect(provider.requests).toHaveLength(sent);
    } finally {
      await provider.close();
    }
  });

  it("carries the provider's own Retry-After through their SourceRateLimitError", async () => {
    // ⚠ The number travels **through their code**: `_handle_429` parses `Retry-After` into
    // `SourceRateLimitError.retry_after` (seconds), and the worker turns that into `retryAfterMs`.
    // A ceiling the runtime invented would not have this value in it.
    const provider = await startFakeProvider(statusProvider({ "retry-after": "45" }));
    try {
      const outcome = await outcomeOf(probeRead(provider, "/status/429", "raise"));
      expect(outcome).toMatchObject({ kind: "throttled", retryAfterMs: 45_000 });
      // ⚠ And the *same* header is what our own re-send waited, twice, before handing the throttle
      // back — 45 s is under the minute past which a re-send gives up. A throttle that
      // persists is still a throttle, and the number still travels through their code.
      expect(clock.waits).toEqual([45_000, 45_000]);
      expect(provider.requests).toHaveLength(3);
    } finally {
      await provider.close();
    }
  });

  it("⚠ reports the same outcome when the Source's own error isolation swallowed it", async () => {
    // The probe's `swallow` mode is `linear.py`'s `_generate_entities_safe` in miniature: the
    // vendor's exception is caught by an `except Exception` and the generator ends **normally**,
    // over a prefix. Nothing throws, so nothing on the far side of the wire would have known —
    // except that the boundary saw the answer and remembers [`failures.FailureLedger`].
    const provider = await startFakeProvider(statusProvider());
    try {
      const outcome = await outcomeOf(probeRead(provider, "/status/429", "swallow"));
      expect(outcome.kind).toBe("throttled");
      expect(outcome.reason).toMatch(/the Source did not report it/);
    } finally {
      await provider.close();
    }
  });

  it("⚠⚠ still yields what the read had before it, so the failure is not mistaken for an empty corpus", async () => {
    // The probe yields one entity before it makes its request. They arrive, and *then* the read
    // ends on an outcome — which is what a truncated read looks like, and what `#failed` refuses to
    // read as a complete enumeration of nothing.
    const provider = await startFakeProvider(statusProvider());
    try {
      const read = probeRead(provider, "/status/500", "swallow");
      const seen: unknown[] = [];
      await expect(
        (async () => {
          for await (const entity of read.entities()) seen.push(entity);
        })(),
      ).rejects.toThrow(SourceReadAborted);
      expect(seen).toHaveLength(1);
    } finally {
      await provider.close();
    }
  });

  it("⚠⚠ one refresh answers one refusal, not every one recorded", async () => {
    // ⚠⚠ **A blanket clear was a deletion.** Two collections each meeting a `401`, both swallowed by
    // the vendor's per-collection isolation, and one `force_refresh()` in between: clearing every
    // `credentialStale` left the ledger empty, the read ended `done` over a prefix, an `alwaysFull`
    // read that ends earns the deletion permit, and every file behind the first `401` went with it.
    // A Source refreshes *in reaction to the 401 it has just seen*, so one refresh answers one
    // entry — the most recent — and the other survives to end the read.
    const provider = await startFakeProvider(statusProvider());
    try {
      const read = beginForkRead(
        BACKEND,
        {
          source: "vendored.outcome-probe",
          config: {
            baseUrl: provider.origin,
            paths: ["/status/401", "/status/401"],
            mode: "swallow",
            refreshTimes: 1,
          } as JsonValue,
          cursor: null,
        },
        { http: rewritingTransport(provider.host, provider), authority: renewableAuthority("first", "renewed").authority },
      );

      const outcome = await outcomeOf(read);

      expect(outcome.kind).toBe("credentialStale");
      expect(provider.requests).toHaveLength(2);
    } finally {
      await provider.close();
    }
  });

  it("and a single refusal a refresh did answer leaves the read to finish", async () => {
    // The other half, so the arm above is not simply *the ledger never clears anything*: one `401`,
    // one refresh, and the read ends `done` — which is `linear.py`'s ordinary 401 dance.
    const provider = await startFakeProvider(statusProvider());
    try {
      const read = beginForkRead(
        BACKEND,
        {
          source: "vendored.outcome-probe",
          config: { baseUrl: provider.origin, paths: ["/status/401"], mode: "swallow", refreshTimes: 1 } as JsonValue,
          cursor: null,
        },
        { http: rewritingTransport(provider.host, provider), authority: renewableAuthority("first", "renewed").authority },
      );

      await expect(collectEntities(read)).resolves.toHaveLength(1);
    } finally {
      await provider.close();
    }
  });

  /**
   * ⚠⚠ **A flood of one kind must never hide another** [second review pass].
   *
   * One cap over the whole ledger was a hole with teeth: sixty-five swallowed `404`s filled it, and
   * the `429` that arrived next was *counted rather than kept* — so the read **completed**, the
   * provider's *stop* was never reported to the runtime, the bucket was never paused and the
   * backoff never ran. The same shape swallowed a `401` (a dead credential reported as a healthy
   * read) and a `fatal`. Before the `itemGone` ruling the first `404` had failed the read loudly,
   * so the cap only became reachable when that stopped being true.
   *
   * A read-ending failure is now kept as one entry per kind plus a count — nine at the very most,
   * because the vocabulary is nine words long — and only the incompleteness prose is capped.
   */
  describe("a read-ending failure is never dropped, however much noise precedes it", () => {
    const noisyThen = (last: string) => [...Array.from({ length: 65 }, () => "/status/404"), last];

    // The last column is the number of requests: sixty-five `404`s our side never re-sends, plus the
    // final one — sent three times when it is the `429`, which is a failure that could have cleared
    // and did not.
    it.each([
      ["/status/429", "throttled", 68],
      ["/status/401", "credentialStale", 66],
      ["/status/418", "fatal", 66],
    ])("reports %s as `%s` behind sixty-five swallowed 404s", async (last, kind, requests) => {
      const provider = await startFakeProvider(statusProvider());
      try {
        const read = beginForkRead(
          BACKEND,
          {
            source: "vendored.outcome-probe",
            config: { baseUrl: provider.origin, paths: noisyThen(last), mode: "swallow" } as JsonValue,
            cursor: null,
          },
          { http: rewritingTransport(provider.host, provider), sleep: clock.sleep, ...withToken("outcome-probe-token") },
        );

        const outcome = await outcomeOf(read);

        expect(outcome.kind).toBe(kind);
        expect(provider.requests).toHaveLength(requests);
      } finally {
        await provider.close();
      }
    });
  });

  it("⚠ a renewal with nothing left to answer is a no-op, and never reaches another kind's count", async () => {
    // A Source may refresh proactively, or twice, or before it has met a `401` at all. None of
    // those forgives a refusal that was never answered, and none may cross into another kind: the
    // `500` below is still what ends this read after three refreshes have gone by.
    const provider = await startFakeProvider(statusProvider());
    try {
      const read = beginForkRead(
        BACKEND,
        {
          source: "vendored.outcome-probe",
          config: {
            baseUrl: provider.origin,
            paths: ["/status/401", "/status/500"],
            mode: "swallow",
            refreshTimes: 3,
          } as JsonValue,
          cursor: null,
        },
        { http: rewritingTransport(provider.host, provider), authority: renewableAuthority("first", "renewed").authority },
      );

      const outcome = await outcomeOf(read);

      expect(outcome.kind).toBe("retry");
    } finally {
      await provider.close();
    }
  });

  it("⚠⚠ a token in a query parameter never reaches the reason a read is failed with", async () => {
    // ⚠ The rule `AttributedRequest` states for a thrown transport error [`transport.ts`], held
    // here for the ledger: an entry becomes the `reason` on a `SourceReadOutcome`, which is logged
    // and stored — and some providers carry a bearer in the query string. So the recorded call is
    // the method, scheme, host and path, and never the query.
    //
    // Replacing `url.copy_with(query=None, …)` in `vendor_client._send` with the bare `request.url`
    // turns exactly this red and nothing else, which is why it is a test rather than a comment.
    const secret = "sk-live-do-not-log-this";
    const provider = await startFakeProvider(statusProvider());
    try {
      const read = probeRead(provider, `/status/500?access_token=${secret}`, "swallow");

      const outcome = await outcomeOf(read);

      expect(outcome.kind).toBe("retry");
      expect(outcome.reason).not.toContain(secret);
      expect(outcome.reason).toContain("/status/500");
    } finally {
      await provider.close();
    }
  });

  it("⚠ a `304 Not Modified` is an answer, not a failure", async () => {
    // It is the whole point of a conditional request: the object is unchanged and the provider saved
    // us the body. Filing it as a failure would end a read for doing the cheap thing.
    const provider = await startFakeProvider(statusProvider());
    try {
      const read = probeRead(provider, "/status/304", "swallow");
      await expect(collectEntities(read)).resolves.toHaveLength(1);
    } finally {
      await provider.close();
    }
  });

  it("⚠⚠ a swallowed `itemGone` does not end the read — it ends the read's right to delete", async () => {
    // ⚠ **Ruled deliberately**. A `404` on an object the provider has genuinely
    // deleted answers `404` for ever, so ending the read on it would wedge the Connection into never
    // syncing again. It completes — and the fact rides back on the `done` frame, which is what
    // `vendored-read.ts` turns into a `markIncomplete` and the runtime into a refused deletion
    // permit. Every other swallowed failure still ends the read.
    const provider = await startFakeProvider(statusProvider());
    try {
      const read = probeRead(provider, "/status/404", "swallow");

      await expect(collectEntities(read)).resolves.toHaveLength(1);
      expect(read.incompleteOut).toHaveLength(1);
      expect(read.incompleteOut[0]).toContain("404");
    } finally {
      await provider.close();
    }
  });

  it("says a request the runtime refused outright is fatal, and never a retry", async () => {
    // A destination the transport would not open is not a provider having a bad ten minutes: a
    // `retry` here would spend the whole ladder on a request that can never be performed.
    const provider = await startFakeProvider(statusProvider());
    try {
      const read = beginForkRead(
        BACKEND,
        {
          source: "vendored.outcome-probe",
          config: { baseUrl: "https://a-host-the-runtime-never-allowed.invalid", path: "/x", mode: "raise" } as JsonValue,
          cursor: null,
        },
        { http: rewritingTransport(provider.host, provider), ...withToken("outcome-probe-token") },
      );
      const outcome = await outcomeOf(read);
      expect(outcome.kind).toBe("fatal");
      expect(provider.requests).toEqual([]);
    } finally {
      await provider.close();
    }
  });
});

// ── the real forked LinearSource, over its own fixtures ────────────────────────────────────────────

describeWithFork("the four outcomes, produced by the real forked LinearSource", () => {
  /** The re-send's waits, driven by the suite rather than by the clock — see the first suite. */
  const clock = recordedWaits();
  beforeEach(() => {
    clock.waits.length = 0;
  });

  /**
   * ⚠ **A queued refusal is served once, so a failure meant to persist is queued three times**. `failNext` is a one-shot, and our side now sends a `408`, a `429` or a `5xx` up to
   * three times before the Source is told anything — so one queued `503` is a failure that *clears*,
   * and a read that must end on it needs a provider that is still refusing on the third attempt.
   */
  const persistently = (provider: Awaited<ReturnType<typeof startFakeLinear>>, failure: Parameters<typeof provider.failNext>[0]) => {
    for (let queued = 0; queued < 3; queued += 1) provider.failNext(failure);
  };

  const linearRead = (provider: Awaited<ReturnType<typeof startFakeLinear>>) =>
    beginForkRead(
      BACKEND,
      { source: "linear", config: {}, cursor: null },
      { http: rewritingTransport("api.linear.app", provider), sleep: clock.sleep, ...withToken("linear-outcome-token") },
    );

  it("⚠ an expired credential a renewal cannot cure is `credentialStale` — `linear` is access-only", async () => {
    // The path, in full: `_post` meets the `401`, reads `self.auth.supports_refresh` (ours says
    // true, because the *Runtime* can renew), calls `force_refresh()` across the channel, and the
    // Runtime refuses because this Connection's grant has no refresh token. The refusal is a `NamedFailure`, which is a `BaseException`
    // precisely so `_generate_entities_safe`'s `except Exception` cannot eat it.
    const provider = await startFakeLinear();
    try {
      provider.failNext({ status: 401, body: LINEAR_AUTH_ERROR_BODY });
      const outcome = await outcomeOf(linearRead(provider));
      expect(outcome.kind).toBe("credentialStale");
    } finally {
      await provider.close();
    }
  });

  /**
   * ⚠⚠ **Obligation 1, on the Source that actually catches them**
   *
   * The two assertions below are chosen for what they go **red** under, because everything else in
   * this file stays green under both of these mutations:
   *
   * - **the shim raises instead of returning a response** (`_send` raising `httpx.HTTPStatusError`
   *   for a non-2xx rather than handing back a genuine `httpx.Response`) — `linear.py`'s `_post`
   *   never gets to read `response.status_code == 401`, so `force_refresh()` is never called and
   *   `raise_for_status` never runs. `_post` skips its refresh branch entirely. The renewal count falls; the second
   *   assertion does not, which is why both are here.
   *
   * ⚠ **Their `SourceRateLimitError` is not assertable on `linear` and that is structural, not an
   * omission.** `_generate_entities_safe` re-raises `SourceAuthError` and swallows every other
   * `SourceError`, so a throttle raised by their `raise_for_status` can never leave their generator
   * — which is exactly why the ledger exists. The class-name evidence for the throttle, the refusal
   * and the server error is on `vendored.outcome-probe` at the head of this file: a real forked
   * `raise_for_status` over a response this shim built, with the exception allowed out.
   */
  it("⚠⚠ their own 401 branch fires, counted on our side of the pipe", async () => {
    const provider = await startFakeLinear();
    const renewable = renewableAuthority("linear-first-token", "linear-renewed-token");
    try {
      provider.addTeam({ id: "team-1", name: "Team One", key: "T1" });
      provider.failNext({ status: 401, body: LINEAR_AUTH_ERROR_BODY });

      const read = beginForkRead(
        BACKEND,
        { source: "linear", config: {}, cursor: null },
        { http: rewritingTransport("api.linear.app", provider), authority: renewable.authority },
      );
      const entities = (await collectEntities(read)) as Array<Record<string, unknown>>;

      // ⚠ **The count is the assertion.** `force_refresh()` crosses the wire as a `token` frame with
      // `refresh: true`, and this is what answers it — so exactly one means their branch ran once,
      // in a file this effort does not touch.
      expect(renewable.renewals).toBe(1);
      // And the retry their branch made carried the token our renewal minted, against the same
      // query — a retry, not the walk moving on past a collection.
      const bearers = provider.requests.map((request) => request.authorization);
      expect(bearers[0]).toBe("Bearer linear-first-token");
      expect(bearers[1]).toBe("Bearer linear-renewed-token");
      expect(provider.requests[0]?.query).toBe(provider.requests[1]?.query);
      expect(entities.map((entity) => entity.entity_id)).toContain("team-1");
    } finally {
      await provider.close();
    }
  });

  it("⚠⚠ and a 401 the renewal could not cure arrives carrying their own SourceAuthError", async () => {
    // The one vendor exception `linear.py` lets out of its own isolation — `_generate_entities_safe`
    // re-raises `SourceAuthError` and swallows the rest. So this is the one place on the real Source
    // where *their* class name can be read off the outcome, and it is only there if their
    // `raise_for_status` ran against a response our shim built.
    const provider = await startFakeLinear();
    const renewable = renewableAuthority("linear-first-token", "linear-renewed-token");
    try {
      provider.failNext({ status: 401, body: LINEAR_AUTH_ERROR_BODY });
      provider.failNext({ status: 401, body: LINEAR_AUTH_ERROR_BODY });

      const read = beginForkRead(
        BACKEND,
        { source: "linear", config: {}, cursor: null },
        { http: rewritingTransport("api.linear.app", provider), authority: renewable.authority },
      );
      const outcome = await outcomeOf(read);

      expect(outcome.kind).toBe("credentialStale");
      expect(outcome.reason).toContain("SourceAuthError");
      expect(renewable.renewals).toBe(1);
    } finally {
      await provider.close();
    }
  });

  it("⚠ Linear's throttle disguised as a `400` is `throttled` too, and not `fatal`", async () => {
    // Linear answers a rate-limited GraphQL call with **`400`** and a `RATELIMITED` error code, not
    // with `429` [`fake-linear.ts`]. A table that read the status alone would file the one failure
    // the runtime knows exactly what to do with as *we do not understand this*.
    const provider = await startFakeLinear();
    try {
      provider.failNext({
        status: 400,
        body: LINEAR_RATE_LIMIT_BODY,
        headers: { "x-ratelimit-requests-reset": String(Date.now() + 45_000) },
      });

      const outcome = await outcomeOf(linearRead(provider));

      expect(outcome.kind).toBe("throttled");
      // ⚠ And the throttled collection was asked **once**, although the outcome is a throttle: our
      // re-send reads the *status*, and a `400` is a status that answers the same way for ever. Recognising this one as a throttle is the vendor's classifier's job and stays
      // there — a re-send that guessed at bodies would be this layer growing provider knowledge it
      // must not have. Four requests is one per collection, and no wait at all.
      expect(provider.requests.filter((request) => request.query.includes("teams(")).length).toBe(1);
      expect(provider.requests).toHaveLength(4);
      expect(clock.waits).toEqual([]);
    } finally {
      await provider.close();
    }
  });

  it("⚠⚠ their retry decorator no longer fires: our three attempts where five of theirs were configured", async () => {
    // `linear.py`'s `_post` carries `@retry(stop=stop_after_attempt(5), retry=retry_if_rate_limit_or_timeout,
    // wait=wait_rate_limit_with_backoff, reraise=True)`. Six `429`s are queued against the *first*
    // collection; a live ladder would consume five of them on one `_post` and then hand the sixth to
    // our own re-send. It consumes **three** — which is our ladder, at our numbers, with their
    // decorator asking once and stopping [fork commit: retry_helpers.py] — and the three unconsumed
    // refusals are what says theirs never ran.
    const provider = await startFakeLinear();
    try {
      for (let queued = 0; queued < 6; queued += 1) {
        provider.failNext({ status: 429, body: LINEAR_RATE_LIMIT_BODY, whenQueryContains: "teams(" });
      }

      const outcome = await outcomeOf(linearRead(provider));

      expect(outcome.kind).toBe("throttled");
      expect(provider.requests.filter((request) => request.query.includes("teams(")).length).toBe(3);
      expect(clock.waits).toEqual([1_000, 4_000]);
      // And the whole read is six requests — three at the throttled collection and one each at the
      // other three — rather than the twenty their ladder over ours would have made.
      expect(provider.requests).toHaveLength(6);
    } finally {
      await provider.close();
    }
  });

  it("⚠ one failing read does not disturb another Connection's read", async () => {
    // Two providers, two workers, two reads in flight at once.
    // One is refused outright; the other walks its corpus and finishes. Neither provider sees a
    // request from the other's read, which is what *"one bad integration does not stop the rest of
    // my Vault syncing"* means at this seam [spec, user story 7].
    const failing = await startFakeLinear();
    const healthy = await startFakeLinear();
    try {
      // A throttle that is still a throttle on our third attempt  — one queued refusal is
      // a failure that clears, and this test is about a read that *fails*.
      persistently(failing, { status: 429, body: LINEAR_RATE_LIMIT_BODY });
      // ⚠ `key` is not decoration: `LinearTeamEntity.from_api` needs it, and a team without one is
      // dropped by the vendor's own per-collection isolation with nothing said about it — which is
      // the swallow this ticket's ledger answers for *provider* failures and cannot answer for a
      // malformed fixture.
      healthy.addTeam({
        id: "team-healthy",
        name: "Still Reading",
        key: "SR",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:00.000Z",
      });
      healthy.addUser({ id: "user-healthy", email: "healthy@example.invalid" });

      const [failed, read] = await Promise.all([
        collectEntities(linearRead(failing)).then(
          () => ({ threw: false, outcome: undefined as unknown }),
          (error: unknown) => ({ threw: true, outcome: (error as SourceReadAborted).outcome }),
        ),
        collectEntities(linearRead(healthy)),
      ]);

      expect(failed.threw).toBe(true);
      expect((failed.outcome as { kind: string }).kind).toBe("throttled");

      // The healthy read walked its whole corpus and finished — no entity of the other read's, and
      // none of its own missing.
      expect((read as Array<Record<string, unknown>>).map((entity) => entity.entity_id).sort()).toEqual([
        "team-healthy",
        "user-healthy",
      ]);

      // ⚠ **The isolation is in the request records, and it is exact rather than "roughly".** Each
      // fake saw only its own read's collection queries, in order, each signed with the token that
      // read was given — a request that crossed between the two would break one of these lists.
      // (Six on the failing side: its `teams` query met the throttle and our side sent it three
      // times, the vendor's own per-collection isolation carried on to the next three, and the
      // ledger is what turns that quiet prefix back into the outcome asserted above.)
      const collectionsOf = (requests: readonly { readonly query: string }[]) =>
        requests.map((request) => request.query.match(/(teams|projects|users|issues)\(/)?.[1]);
      expect(collectionsOf(failing.requests)).toEqual(["teams", "teams", "teams", "projects", "users", "issues"]);
      expect(collectionsOf(healthy.requests)).toEqual(["teams", "projects", "users", "issues"]);
      expect(new Set(healthy.requests.map((request) => request.authorization))).toEqual(
        new Set(["Bearer linear-outcome-token"]),
      );
    } finally {
      await failing.close();
      await healthy.close();
    }
  });
});

// ── the whole chain: a worker's outcome, through the real Source Runtime ───────────────────────────

/**
 * ⚠⚠ **The runtime, the budget, the transport, the channel and a real worker, in one read.**
 *
 * The Source under it is `vendored.outcome-probe` rather than `linear`, for one reason: `linear`
 * hard-codes `https://api.linear.app/graphql`, and `SourceRuntime` builds its own transport from the
 * plugin's declared API hosts — so a runtime-driven `linear` read cannot be pointed at a fake
 * without a seam that exists only for tests. The probe takes its base URL from the job's config,
 * which is what lets the whole chain be real instead of most of it.
 *
 * Nothing about the plugin below says it is vendored: thirteen slots, an `alwaysFull` enumeration
 * and a classifier, exactly as `linear.ts` fills them.
 */
const VAULT_ID = "018f5b3c-0000-7000-8000-000000000001";
const CONNECTION_ID = "018f5b3c-0000-7000-8000-000000000002";
const PROVIDER_ACCOUNT = "person@example.test";
const scope = { vaultId: VAULT_ID } as never;

function vendoredHarness(
  provider: FakeProvider,
  job: { readonly source: string; readonly config: JsonValue },
  budget?: RequestBudget,
) {
  const registry = new SourceRegistry();
  const needsReconnect: { reason: string }[] = [];
  const state = { current: "active" };

  const connections = {
    find: async () => ({
      id: CONNECTION_ID,
      vaultId: VAULT_ID,
      sourceType: "test-source",
      pathName: null,
      accountLabel: "test",
      config: { folder: "fixture" },
      state: state.current,
      providerAccountId: PROVIDER_ACCOUNT,
      connectedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
    markNeedsReconnect: async (_scope: unknown, _id: string, reason: string) => {
      needsReconnect.push({ reason });
      state.current = "needs_reconnect";
      return undefined as never;
    },
  };

  registry.register(
    aTestPlugin({
      // The fake's own address, so the runtime's transport allows it and its budget meters it —
      // the same two declarations `linear.ts` makes about `api.linear.app`.
      authKind: { kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: [provider.host] },
      budget: { [provider.host]: { quota: "test-provider", capacity: 100, refillPerMinute: 400, costPerCall: 1 } },
      extractor: {
        enumerate: (session: SourceSession) =>
          resumable(
            (async function* (): AsyncGenerator<Step<Entity<TestRaw>>, void> {
              let seen = 0;
              for await (const _dump of vendoredEntities({
                session,
                fork: { backendDir: BACKEND },
                source: job.source,
                config: job.config,
                cursor: null,
                selection: [],
                experimental: false,
              })) {
                // The probe's dumps are not any provider's entities, so they are turned into the
                // simplest thing the Exporter will accept. What matters downstream is that a read
                // which *completed* has files to show for it — which is what makes "completed, and
                // still not allowed to delete" a distinction a test can see.
                seen += 1;
                yield { kind: "entity", entity: anEntity(`dump-${seen}`) };
              }
            })(),
          ),
      },
    }),
  );

  const runtime = new SourceRuntime(
    registry,
    connections as never,
    { open: async () => sourceCredentialForTest({ connectionId: CONNECTION_ID, secret: JSON.stringify({ accessToken: "t" }) }) } as never,
    new Exporter(),
    budget ?? new InMemoryRequestBudget({ now: () => 0, sleep: async () => undefined }),
    // ⚠ `maxDelayMs: 0` is not "no backoff" — it is the ceiling the runtime applies to a wait a
    // provider asked for, set to nothing so this suite measures requests rather than seconds.
    // Without it these reads take ninety seconds, and the reason is itself the point: the vendor's
    // own `_parse_retry_after` defaults a `429` with no `Retry-After` header to **30 seconds**, that
    // number rides out of their `SourceRateLimitError` as `retryAfterMs`, and `RetryPolicy` honours
    // a provider's own number outright rather than jittering it. Their classification
    // reaching our ladder is what this ticket is for; waiting on it here would only be slow.
    new ExponentialBackoffRetryPolicy({ maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0, random: () => 0 }),
    { renew: async () => { throw new Error("this Source declares apiKey and cannot be renewed"); } } as never,
    new InMemoryReadProgress(),
  );

  return {
    runtime,
    needsReconnect,
    get connectionState() {
      return state.current;
    },
  };
}

describeWithFork("the Source Runtime reacts to a worker's outcome as it does to a native Source's", () => {
  it("⚠⚠ pauses the provider bucket on a worker's throttle, and spends one request per attempt of ours", async () => {
    // ⚠ `Retry-After: 120` is what makes this a read *nothing re-sends*, and it is deliberate: a provider asking for two minutes is past the minute our own re-send will wait, so each
    // of the runtime's three attempts costs exactly one request and the arithmetic below stays about
    // the two ladders it was written for. The re-send's own three-attempt case is the suite above.
    const provider = await startFakeProvider(() => ({
      status: 429,
      headers: { "retry-after": "120" },
      body: JSON.stringify({ message: "slow down" }),
    }));
    const paused: string[] = [];
    try {
      const budget: RequestBudget = {
        spend: async () => undefined,
        pause: (key: BudgetKey) => {
          paused.push(budgetKeyOf(key));
        },
      };
      const harness = vendoredHarness(
        provider,
        { source: "vendored.outcome-probe", config: { baseUrl: provider.origin, path: "/status/429", mode: "raise" } },
        budget,
      );

      const outcome = await readStoring(harness.runtime, scope, { connectionId: CONNECTION_ID });

      // The **whole bucket**, not this call.
      expect([...new Set(paused)]).toEqual([`test-provider:${PROVIDER_ACCOUNT}`]);
      // ⚠⚠ **The composition this ticket exists to make true.** Their ladder is off, so a `429`
      // costs one request; ours is on, so the read is attempted three times. Three requests, not
      // fifteen — and the provider is the only witness that could tell the two apart.
      expect(provider.requests).toHaveLength(3);
      expect(outcome.enumeration.result.outcome).toBe("failed");
      expect(harness.connectionState).toBe("active");
    } finally {
      await provider.close();
    }
  });

  it("⚠⚠ clamps a pause the provider's own header asked for, end to end", async () => {
    // A 30-day `Retry-After` reaching `budget.pause` unclamped stops the **whole**
    // `(quota, providerAccountId)` bucket for 30 days — every Connection on that quota, vendored and
    // native. The sleep is clamped by `RetryPolicy`; the pause was not, because the vendor's own
    // 120 s cap went with their ladder. This is the header travelling the whole way: fake provider →
    // shim → their `raise_for_status` → `SourceRateLimitError` → the worker's outcome → the runtime.
    const thirtyDays = String(30 * 24 * 60 * 60);
    const provider = await startFakeProvider(() => ({
      status: 429,
      headers: { "retry-after": thirtyDays },
      body: JSON.stringify({ message: "come back next month" }),
    }));
    // Recorded as a **duration**, taken at the moment of the pause — `untilMs` is an absolute
    // instant, and comparing it against a `before` taken outside the read would fold the worker's
    // own start-up time into the number under test.
    const pausedForMs: number[] = [];
    try {
      const budget: RequestBudget = {
        spend: async () => undefined,
        pause: (_key: BudgetKey, untilMs: number) => {
          pausedForMs.push(untilMs - Date.now());
        },
      };
      const harness = vendoredHarness(
        provider,
        { source: "vendored.outcome-probe", config: { baseUrl: provider.origin, path: "/status/429", mode: "raise" } },
        budget,
      );

      await readStoring(harness.runtime, scope, { connectionId: CONNECTION_ID });

      expect(pausedForMs.length).toBeGreaterThan(0);
      for (const pausedMs of pausedForMs) {
        expect(pausedMs).toBeGreaterThan(0);
        expect(pausedMs).toBeLessThanOrEqual(120_000);
      }
    } finally {
      await provider.close();
    }
  });

  it("⚠⚠ a swallowed 404 completes the read, keeps its files, and still refuses the deletion permit", async () => {
    // The ruling, at the level where it is observable: the read is `completed` — so nothing is
    // wedged and the files it did reach are delivered — and its coverage is **not**
    // `full-connection`, so reconciliation may update rows and may never delete one. That is the
    // whole difference between *this read did not see everything* and *everything it did not
    // mention is gone*.
    const provider = await startFakeProvider(() => ({ status: 404, body: JSON.stringify({ message: "gone" }) }));
    try {
      const harness = vendoredHarness(provider, {
        source: "vendored.outcome-probe",
        config: { baseUrl: provider.origin, path: "/status/404", mode: "swallow" },
      });

      const outcome = await readStoring(harness.runtime, scope, { connectionId: CONNECTION_ID });

      expect(outcome.enumeration.result.outcome).toBe("completed");
      expect(outcome.enumeration.result.coverage).toBe("incremental");
      expect(outcome.files.length).toBeGreaterThan(0);
      // Cursor handling is untouched by any of this: this Source declares `alwaysFull` and records
      // none, exactly as it did before.
      expect(outcome.cursor).toBeUndefined();
      expect(harness.connectionState).toBe("active");
      expect(harness.needsReconnect).toEqual([]);
    } finally {
      await provider.close();
    }
  });

  it("moves the Connection when the worker reports a credential nothing here can renew", async () => {
    const provider = await startFakeProvider(() => ({ status: 401, body: JSON.stringify({ message: "who are you" }) }));
    try {
      const harness = vendoredHarness(provider, {
        source: "vendored.outcome-probe",
        config: { baseUrl: provider.origin, path: "/status/401", mode: "raise" },
      });

      const outcome = await readStoring(harness.runtime, scope, { connectionId: CONNECTION_ID });

      expect(harness.needsReconnect).toHaveLength(1);
      expect(harness.connectionState).toBe("needs_reconnect");
      expect(outcome.connectionBroken).toBe(true);
      // One request: an `apiKey` grant cannot be renewed, so the runtime moves the Connection
      // rather than spending the ladder against a credential no retry can cure.
      expect(provider.requests).toHaveLength(1);
    } finally {
      await provider.close();
    }
  });

  it("⚠ a worker killed mid-read fails the read and moves the Connection no further than that", async () => {
    // `fixture.entities`' `crashAfter` calls `os._exit` between entities, which is what a wedged
    // worker, a deploy or an OOM kill looks like from here. The channel names it — a stream that
    // ended with no `done` and no `failed` is a **truncated** read, never a successful one
    // [`worker-channel.ts`] — and the runtime's reaction to that `fatal` is to fail the read and
    // touch nothing else. The Source needs no fork, which is the point: *a worker that dies is an
    // outcome* is a property of the channel and of no Source.
    const provider = await startFakeProvider(() => ({ status: 200, body: "{}" }));
    try {
      const dying = vendoredHarness(provider, {
        source: "fixture.entities",
        config: { entities: [{ id: "one" }, { id: "two" }], crashAfter: 1, crashExitCode: 9 },
      });

      const outcome = await readStoring(dying.runtime, scope, { connectionId: CONNECTION_ID });

      expect(outcome.enumeration.result).toMatchObject({
        outcome: "failed",
        coverage: "incremental",
        reason: expect.stringMatching(/the worker ended/) as unknown as string,
      });
      // ⚠⚠ **Nothing else moved.** The Connection is still `active`. No files, and no cursor: a position durable ahead of the
      // rows it describes means the next read starts after objects whose files never landed.
      expect(outcome.connectionBroken).toBe(false);
      expect(dying.connectionState).toBe("active");
      expect(dying.needsReconnect).toEqual([]);
      expect(outcome.files).toEqual([]);
      expect(outcome.cursor).toBeUndefined();
    } finally {
      await provider.close();
    }
  });
});

// ── our side re-sends a request that failed for a moment ──────────────────────────────────────────

/**
 * A vendored read has no resume, so a bad ten seconds must not cost
 * six hours.**.
 *
 * Every vendored Source in this build enumerates `alwaysFull`: one `502` on the four-thousandth
 * request of a Notion read throws the whole walk away and the next pass starts from nothing. Their
 * own retry ladder is off (it competed with ours, see the head of this file), and the Source Runtime's
 * ladder re-runs the *read*, not the request — so between the two there was nothing that could
 * answer a moment's failure, and this is it: at most three attempts at one request, inside
 * `#answerFor`, before the answer goes back to the worker at all.
 *
 * ⚠ **The Source cannot see any of it.** What a re-send changes is what the *provider* was asked and
 * what the *budget* was charged; the vendor's code is handed one answer, the last one. That is why
 * every assertion below is on `provider.requests`, on the budget's spends, or on the read's outcome
 * — never on anything inside the worker.
 *
 * ⚠ Native Sources are untouched: they resume, they have their own classifiers, and the read-level
 * `RetryPolicy` is where a failure they meet is answered [`source-runtime.ts`].
 */
describeWithFork("our side re-sends a vendored request that failed for a moment", () => {
  const PROBE_BUDGET = { quota: "probe", capacity: 1_000, refillPerMinute: 60_000, costPerCall: 1 } as const;

  /** The probe, reading one path, through a transport a test can watch. */
  const probeRead = (
    provider: FakeProvider,
    http: HttpTransport,
    sleep: (ms: number) => Promise<void>,
    extra: { readonly signal?: AbortSignal; readonly path?: string; readonly mode?: string } = {},
  ) =>
    beginForkRead(
      BACKEND,
      {
        source: "vendored.outcome-probe",
        config: {
          baseUrl: provider.origin,
          path: extra.path ?? "/status/503",
          mode: extra.mode ?? "raise",
        } as JsonValue,
        cursor: null,
      },
      { http, sleep, ...(extra.signal === undefined ? {} : { signal: extra.signal }), ...withToken("re-send-token") },
    );

  /**
   * The transport a real read is given — `BudgetedHttpTransport` over the runtime's own adapter —
   * with a budget that counts. *Every attempt is charged* is not a claim a stub could make.
   */
  function budgetedTransport(provider: FakeProvider, signal: AbortSignal): { http: HttpTransport; spends: string[] } {
    const spends: string[] = [];
    const http = new BudgetedHttpTransport({
      inner: rewritingTransport(provider.host, provider),
      budget: {
        spend: async (key) => {
          spends.push(budgetKeyOf(key));
        },
        pause: () => undefined,
      },
      budgetIdentity: { kind: "identified", providerAccount: PROVIDER_ACCOUNT, credentialOwner: null },
      declarations: { [provider.host]: PROBE_BUDGET },
      signal,
    });
    return { http, spends };
  }

  it("⚠⚠ a `502` that clears on the second attempt never reaches the Source at all", async () => {
    // The shape this exists for: one bad answer, one re-send, and a read that finishes. Without it
    // the probe's `raise_for_status` sees the `502`, the read ends `retry`, and an `alwaysFull` walk
    // starts again from the top.
    let answered = 0;
    const provider = await startFakeProvider(() => {
      answered += 1;
      return answered === 1
        ? { status: 502, body: JSON.stringify({ message: "a bad gateway" }) }
        : { status: 200, body: JSON.stringify({ ok: true }) };
    });
    const controller = new AbortController();
    const clock = recordedWaits();
    const { http, spends } = budgetedTransport(provider, controller.signal);
    try {
      const read = probeRead(provider, http, clock.sleep, { path: "/status/502" });

      // The read completed: the worker was handed the `200`, and the `502` is ours alone.
      await expect(collectEntities(read)).resolves.toHaveLength(1);
      expect(provider.requests).toHaveLength(2);
      // ⚠ **Charged twice.** Each attempt goes through `BudgetedHttpTransport.send`, so a re-send
      // spends a token like any other call — a second request the quota never heard about would be
      // this design paying for its own retries out of somebody else's window.
      expect(spends).toEqual([`probe:${PROVIDER_ACCOUNT}`, `probe:${PROVIDER_ACCOUNT}`]);
      // No `Retry-After` on a `502`, so the first rung of the backoff.
      expect(clock.waits).toEqual([1_000]);
    } finally {
      controller.abort();
      await provider.close();
    }
  });

  it("waits the `Retry-After` the provider named, when it named one we will wait", async () => {
    const provider = await startFakeProvider(() => ({
      status: 429,
      headers: { "retry-after": "2" },
      body: JSON.stringify({ message: "slow down" }),
    }));
    const controller = new AbortController();
    const clock = recordedWaits();
    const { http, spends } = budgetedTransport(provider, controller.signal);
    try {
      const outcome = await outcomeOf(probeRead(provider, http, clock.sleep, { path: "/status/429" }));

      // The provider's own number, twice — never the 1 s/4 s ladder, which is what a re-send falls
      // back to when a provider said nothing.
      expect(clock.waits).toEqual([2_000, 2_000]);
      expect(provider.requests).toHaveLength(3);
      // ⚠ **Three spends for three attempts, on a `429`.** This is also as close as a test gets to
      // *a `429` still counts a lane throttle*: the count is made on the same pass through
      // `BudgetedHttpTransport.send` that the spend is, and it is a process-global counter behind a
      // `logger.warn` [`budgeted-transport.ts`, `countLaneThrottle`] — asserting it would be
      // asserting a log line whose number depends on every other test in the process.
      expect(spends).toHaveLength(3);
      expect(outcome.kind).toBe("throttled");
    } finally {
      controller.abort();
      await provider.close();
    }
  });

  it("⚠ does not re-send at all when the provider asked for longer than a minute", async () => {
    // A provider naming two minutes is not having a bad moment — it is telling us to go away, and
    // holding one request open for it would hold the whole read behind a wait the *ledger* is the
    // right place to answer.
    const provider = await startFakeProvider(() => ({
      status: 429,
      headers: { "retry-after": "120" },
      body: JSON.stringify({ message: "come back later" }),
    }));
    const controller = new AbortController();
    const clock = recordedWaits();
    const { http, spends } = budgetedTransport(provider, controller.signal);
    try {
      const outcome = await outcomeOf(probeRead(provider, http, clock.sleep, { path: "/status/429" }));

      expect(provider.requests).toHaveLength(1);
      expect(spends).toHaveLength(1);
      expect(clock.waits).toEqual([]);
      // And the answer still carries the provider's own number to the Source, which is what turns
      // into `retryAfterMs` and pauses the bucket.
      expect(outcome).toMatchObject({ kind: "throttled", retryAfterMs: 120_000 });
    } finally {
      controller.abort();
      await provider.close();
    }
  });

  it("⚠⚠ reads a `Retry-After: 0` as no answer at all, and never as a wait of nothing", async () => {
    // The
    // predicate was `>= 0`, `Number("")` is `0`, and a `0` turns a provider's *stop* into three
    // requests inside five milliseconds. Absent, zero and unreadable are one case — hand the wait to
    // our own ladder, which is strictly the safer of the two answers.
    const provider = await startFakeProvider(() => ({
      status: 429,
      headers: { "retry-after": "0" },
      body: JSON.stringify({ message: "nominally now" }),
    }));
    const controller = new AbortController();
    const clock = recordedWaits();
    const { http } = budgetedTransport(provider, controller.signal);
    try {
      await outcomeOf(probeRead(provider, http, clock.sleep, { path: "/status/429" }));

      expect(clock.waits).toEqual([1_000, 4_000]);
      expect(provider.requests).toHaveLength(3);
    } finally {
      controller.abort();
      await provider.close();
    }
  });

  it("⚠ reads a `Retry-After` written as an HTTP-date, so a date is not a header we ignore", async () => {
    // A date an hour out is the same instruction as `3600`, and RFC 9110 allows either form. Falling
    // back to the ladder on a form we did not parse would answer *come back in an hour* with three
    // requests in five seconds — which is exactly what the minute ceiling exists to prevent.
    const anHourFromNow = new Date(Date.now() + 3_600_000).toUTCString();
    const provider = await startFakeProvider(() => ({
      status: 503,
      headers: { "retry-after": anHourFromNow },
      body: JSON.stringify({ message: "back at the top of the hour" }),
    }));
    const controller = new AbortController();
    const clock = recordedWaits();
    const { http } = budgetedTransport(provider, controller.signal);
    try {
      const outcome = await outcomeOf(probeRead(provider, http, clock.sleep));

      expect(provider.requests).toHaveLength(1);
      expect(clock.waits).toEqual([]);
      expect(outcome.kind).toBe("retry");
    } finally {
      controller.abort();
      await provider.close();
    }
  });

  it("sends a persisting `503` three times in all, and then lets the read end `retry`", async () => {
    const provider = await startFakeProvider(() => ({ status: 503, body: JSON.stringify({ message: "unavailable" }) }));
    const controller = new AbortController();
    const clock = recordedWaits();
    const { http, spends } = budgetedTransport(provider, controller.signal);
    try {
      const outcome = await outcomeOf(probeRead(provider, http, clock.sleep));

      // Three, not four and not for ever: a request that cannot be made is a read that should fail
      // and let the runtime's own ladder decide when to come back.
      expect(provider.requests).toHaveLength(3);
      expect(spends).toHaveLength(3);
      expect(clock.waits).toEqual([1_000, 4_000]);
      expect(outcome.kind).toBe("retry");
    } finally {
      controller.abort();
      await provider.close();
    }
  });

  it("⚠⚠ sends nothing more once the read has been cancelled during a wait", async () => {
    // ⚠ A cancelled read is a worker on its way out, and a re-send that fired anyway would be a
    // request made *after* the person or the deploy said stop — charged to their quota, on a read
    // whose answer nobody will read. The signal is checked before every wait and before every send.
    const provider = await startFakeProvider(() => ({ status: 503, body: JSON.stringify({ message: "unavailable" }) }));
    const controller = new AbortController();
    let waiting: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
      waiting = resolve;
    });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { http } = budgetedTransport(provider, controller.signal);
    try {
      const read = probeRead(
        provider,
        http,
        async () => {
          waiting();
          await held;
        },
        { signal: controller.signal },
      );
      const collected = collectEntities(read).catch((error: unknown) => error);

      await entered;
      controller.abort(new Error("the read was cancelled"));
      release();

      await collected;
      expect(provider.requests).toHaveLength(1);
    } finally {
      release();
      await provider.close();
    }
  });

  it("sends each kind of failed attempt as often as a second attempt could help", async () => {
    const cases: Array<[string, Error, number]> = [
    ["a socket the provider reset", new Error("fetch failed"), 3],
    ["a request that timed out", Object.assign(new Error("This operation was aborted"), { name: "AbortError" }), 3],
    ["a destination the runtime refuses", new DestinationNotAllowed("nowhere.invalid", []), 1],
    ["a name whose answer the address policy refuses", new DestinationAddressRefused("nowhere.invalid", "127.0.0.1", "loopback"), 1],
    ["a body over the transport's ceiling", new ResponseTooLarge(32), 1],
    ["a call on no declared budget", new BudgetNotDeclared("nowhere.invalid", []), 1],
    ["a bucket that cannot pay now", new BudgetEmpty("probe:someone"), 1],
    ["a bucket that can never afford this call", new BudgetUnsatisfiable("probe:someone", PROBE_BUDGET), 1],
    ["a shared bucket that did not answer", new BudgetBackendUnreachable("probe:someone", 1_000), 1],
    ["a budget wait the read's own cancellation ended", new BudgetWaitAborted("probe:someone"), 1],
    ];
    // ⚠ The refusals are **ours**, raised before a socket opens, and every one of them answers the
    // same way for ever: a second attempt at a host the plugin never declared, at an address the
    // policy refuses, at a body that is still too big or at a bucket that still cannot pay spends
    // the ladder — and a budget spend — on an answer that cannot change. A reset socket and a
    // timeout are the opposite: they are the cases the issue names beside the statuses, and no
    // status can stand for either.
    //
    // ⚠⚠ **`DestinationAddressRefused` is the one that was missing**, and it cost five seconds and
    // three refused attempts in `vendored-budget-and-address.test.ts` before this list grew: it is
    // the post-DNS half of the same check `DestinationNotAllowed` is the pre-DNS half of, and the
    // spec named only the pre-DNS one.
    for (const [what, thrown, attempts] of cases) {
      const clock = recordedWaits();
      let asked = 0;
      const http: HttpTransport = {
        send: async () => {
          asked += 1;
          throw thrown;
        },
      };
      const read = beginForkRead(
        BACKEND,
        {
          source: "vendored.outcome-probe",
          config: { baseUrl: "https://a-provider-this-transport-never-reaches.invalid", path: "/x", mode: "raise" } as JsonValue,
          cursor: null,
        },
        { http, sleep: clock.sleep, ...withToken("re-send-token") },
      );

      await outcomeOf(read);

      expect(asked, what).toBe(attempts);
    }
  });
});

// ── a refused content call does not end the read ───────────────────────────────────────────────────

/**
 * A provider that will not hand over one object's content must not
 * throw away the read that listed it.**.
 *
 * Notion answers `400` on every block type it has no API for, and RnD's workspace produces 4 258 of
 * them in one pass. So a row may declare which of its calls fetch the **content** of an object
 * it has already listed, and a permanent refusal on such a call's **first page** is not recorded at
 * all — the object lands with what could be read, the read ends `done`, and the deletion permit
 * stands because nothing was missed that the *listing* had named.
 *
 * ⚠ **The first page only, and that is the whole safety of it.** A refusal on a *continuation* — the
 * request carries the Source's paging parameter — means a body was half read, and a half-read body
 * landing as a whole one is a silent truncation on somebody's disk.
 *
 * ⚠ **Swallowed failures only**, and that is not a gap: an exception that escapes a Source's
 * generator ends the read by the vendor's own decision [`run._outcome_of`], and nothing here
 * overrules a Source that chose to stop. The exemption is about what the *ledger* does with a
 * refusal the Source itself decided to carry on from — which is exactly what the vendor's
 * per-collection isolation does with it.
 */
describeWithFork("a refused content call does not end the read", () => {
  const clock = recordedWaits();
  beforeEach(() => {
    clock.waits.length = 0;
  });

  /** One answer, whatever is asked. The path is what decides whether the call is a content call. */
  const answering = (status: number, headers: Readonly<Record<string, string>> = {}, body?: string) =>
    startFakeProvider(() => ({ status, headers, body: body ?? JSON.stringify({ message: `the provider said ${status}` }) }));

  /**
   * **A read under one of the probe's test rows**, standing in for Notion's row. Both
   * rows declare the same two content calls —
   * `GET /content/{id}` and `POST /content/{id}/query` — and differ in how their provider pages:
   * `cursor` is Notion's `start_cursor`; the offset exercises zero-based paging.
   */
  const contentRead = (
    provider: FakeProvider,
    config: {
      readonly paths: readonly string[];
      readonly contentRow?: "cursor" | "offset" | "";
      readonly body?: Readonly<Record<string, string>>;
    },
  ) =>
    beginForkRead(
      BACKEND,
      {
        source: "vendored.outcome-probe",
        config: { baseUrl: provider.origin, mode: "swallow", contentRow: "cursor", ...config } as JsonValue,
        cursor: null,
      },
      { http: rewritingTransport(provider.host, provider), sleep: clock.sleep, ...withToken("content-call-token") },
    );

  it.each([400, 403, 404])(
    "⚠⚠ a %i on a declared content call's first page ends the read `done`, with the deletion permit",
    async (status) => {
      const provider = await answering(status);
      try {
        const read = contentRead(provider, { paths: ["/content/page-1"] });

        // The entity the probe yielded before the refusal is the read; nothing else is owed. A
        // resolved `collectEntities` *is* the `done` frame — the only other ending is the
        // `SourceReadAborted` `outcomeOf` reads.
        await expect(collectEntities(read)).resolves.toHaveLength(1);
        // ⚠ **Empty is the assertion.** A `markIncomplete` reason here would deny the deletion
        // permit, and a Connection whose every pass met one unsupported block would then never
        // reconcile anything away [`vendored-read.ts`].
        expect(read.incompleteOut).toEqual([]);
        expect(provider.requests).toHaveLength(1);
      } finally {
        await provider.close();
      }
    },
  );

  it("⚠⚠ but the same 400 on a continuation ends the read, because a half-read body is not a whole one", async () => {
    const provider = await answering(400);
    try {
      const outcome = await outcomeOf(contentRead(provider, { paths: ["/content/page-1?start_cursor=c2RmZ"] }));

      expect(outcome.kind).toBe("fatal");
      expect(outcome.reason).toMatch(/the Source did not report it/);
    } finally {
      await provider.close();
    }
  });

  it("⚠ and a continuation named in the JSON body is a continuation too", async () => {
    // Notion's own shape: `POST /v1/databases/{id}/query` carries its `start_cursor` in the body,
    // so a rule that read only the query string would exempt every truncated database read.
    const provider = await answering(400);
    try {
      const outcome = await outcomeOf(
        contentRead(provider, { paths: ["/content/page-1/query"], body: { start_cursor: "c2RmZ" } }),
      );

      expect(outcome.kind).toBe("fatal");
    } finally {
      await provider.close();
    }
  });

  it("and the same call with no cursor in its body is a first page", async () => {
    const provider = await answering(400);
    try {
      const read = contentRead(provider, { paths: ["/content/page-1/query"], body: { page_size: "100" } });

      await expect(collectEntities(read)).resolves.toHaveLength(1);
      expect(read.incompleteOut).toEqual([]);
    } finally {
      await provider.close();
    }
  });

  it("⚠ reads `startAt=0` as the first page", async () => {
    // *Present* cannot mean *continuation* for an offset the way it does for a Notion cursor: its
    // first page carries `startAt=0`, and a rule that read presence alone would exempt nothing.
    const provider = await answering(400);
    try {
      const read = contentRead(provider, { paths: ["/content/page-1?startAt=0"], contentRow: "offset" });

      await expect(collectEntities(read)).resolves.toHaveLength(1);
      expect(read.incompleteOut).toEqual([]);
    } finally {
      await provider.close();
    }
  });

  it("and `startAt=50` as the continuation it is", async () => {
    const provider = await answering(400);
    try {
      const read = contentRead(provider, { paths: ["/content/page-1?startAt=50"], contentRow: "offset" });

      expect((await outcomeOf(read)).kind).toBe("fatal");
    } finally {
      await provider.close();
    }
  });

  it("⚠ a transient failure on a content call still ends the read", async () => {
    // The exemption is for a refusal that will answer the same way for ever. A `503` is the provider
    // having a bad ten minutes — our side re-sends it three times  and, when it persists,
    // the read ends `retry` so the runtime's own ladder runs.
    const provider = await answering(503);
    try {
      const outcome = await outcomeOf(contentRead(provider, { paths: ["/content/page-1"] }));

      expect(outcome.kind).toBe("retry");
      expect(provider.requests).toHaveLength(3);
    } finally {
      await provider.close();
    }
  });

  it("and a 400 on a call the row never declared ends it too", async () => {
    const provider = await answering(400);
    try {
      const outcome = await outcomeOf(contentRead(provider, { paths: ["/listing/everything"] }));

      expect(outcome.kind).toBe("fatal");
    } finally {
      await provider.close();
    }
  });

  it("⚠⚠ a throttle wearing a 400 is a throttle, and the exemption never sees it", async () => {
    // The order matters and it is the difference between a paused bucket and a hot loop: a provider
    // that answers a rate limit as a `400` [`_throttle_hidden_in_the_body`] is saying *stop*, and a
    // content call is no more exempt from *stop* than any other call.
    const provider = await answering(400, {}, JSON.stringify({ error_description: "Too many requests" }));
    try {
      const outcome = await outcomeOf(contentRead(provider, { paths: ["/content/page-1"] }));

      expect(outcome.kind).toBe("throttled");
      // And a `400` is not a status it
      // will send again. Only the worker reads the body — so this throttle is named on the far side
      // of the wire and nowhere else, which is precisely why the exemption must not get to it first.
      expect(provider.requests).toHaveLength(1);
    } finally {
      await provider.close();
    }
  });

  it("carries a provider's RateLimit-Reason into the throttled reason", async () => {
    const provider = await answering(429, { "ratelimit-reason": "provider-global-based" });
    try {
      const outcome = await outcomeOf(contentRead(provider, { paths: ["/content/page-1"] }));

      expect(outcome.kind).toBe("throttled");
      expect(outcome.reason).toContain("provider-global-based");
    } finally {
      await provider.close();
    }
  });

  it("⚠ a row without a declaration uses the default outcome", async () => {
    const provider = await answering(400);
    try {
      const outcome = await outcomeOf(contentRead(provider, { paths: ["/content/page-1"], contentRow: "" }));

      expect(outcome.kind).toBe("fatal");
    } finally {
      await provider.close();
    }
  });
});
