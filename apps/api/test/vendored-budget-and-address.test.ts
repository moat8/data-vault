import { readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { AddressResolver } from "../src/modules/ingestion/address-policy.js";
import { BudgetedHttpTransport } from "../src/modules/ingestion/budgeted-transport.js";
import { tokenAuthorizer } from "../src/modules/ingestion/credential-authorizer.js";
import type { Entity } from "../src/modules/ingestion/entity.js";
import {
  type BudgetKey,
  type RequestBudget,
  type RequestBudgetDeclaration,
  type RequestBudgetDeclarations,
  InMemoryRequestBudget,
  budgetKeyOf,
} from "../src/modules/ingestion/request-budget.js";
import { type Step, resumable } from "../src/modules/ingestion/resumable.js";
import { SourceReadAborted } from "../src/modules/ingestion/source-outcome.js";
import { isEnumerating } from "../src/modules/ingestion/source-plugin.js";
import { defineLinearSource } from "../src/modules/ingestion/sources/linear/linear.js";
import { RuntimeSourceSession } from "../src/modules/ingestion/source-session.js";
import { FetchHttpTransport, type HttpRequest, type HttpTransport } from "../src/modules/ingestion/transport.js";
import type { JsonValue } from "../src/modules/ingestion/vendored/worker-protocol.js";
import { airweaveBackendDir, beginForkRead, describeWithFork } from "./support/airweave-fork.js";
import { startFakeLinear } from "./support/fake-linear.js";
import { type ProviderHandler, startFakeProvider } from "./support/fake-vendored-provider.js";
import { aTestPlugin, anEntity, type TestRaw } from "./support/source-plugin.js";
import { listenOnEphemeralPort } from "./support/ephemeral-server.js";
import { collectEntities, withToken } from "./support/vendored-worker.js";

/**
 * One budget and one address check, across native and vendored alike**.
 *
 * This is what the whole design is for, so it earns a file rather than a remark in a review. Two
 * claims, and both of them are about there being *one* of something:
 *
 * - **One bucket.** A vendored Source and a native one drawing on the same provider quota meter
 *   against the same `(quota, providerAccountId)` bucket, across concurrent jobs. Nothing here mocks the budget: the bucket is the
 *   real `InMemoryRequestBudget` and the transports are built the way `SourceRuntime.openSession`
 *   builds them.
 * - **One address check, and it is ours.** The destination is re-validated after DNS and after every
 *   redirect — the second by refusing redirects outright [`transport.ts`] — on a vendored read
 *   exactly as on a native one, because it is the same transport performing both.
 *
 * ⚠ **There is no native Linear Source, and one is not invented here.** The bucket's key is
 * `(quota, providerAccountId)` and never the Source, so what demonstrates the shared bucket is a
 * *native test plugin declaring the same `quota`* — `aTestPlugin` with `quota: "linear"` and the
 * same account as the vendored read. That is the arrangement the key is designed to make
 * indistinguishable, and a Source-specific accommodation in the harness would be the one thing that
 * could hide a defect here [spec — "no Source-specific accommodation in the harness"].
 */

const BACKEND = airweaveBackendDir() ?? "";

/** The account both reads spend against — the provider's own identity, never the Vault. */
const PROVIDER_ACCOUNT = "linear-user-1";

/**
 * `linear`'s own numbers, which the plugin declares and the native double borrows [`linear.ts`].
 * Small on purpose: a capacity of five is what makes "the bucket was drained" a thing a test can
 * reach without sleeping.
 */
/** Linear's own AuthKind, so the fake provider is signed exactly as a real read would be. */
const LINEAR_AUTH_KIND = defineLinearSource({ backendDir: "/nowhere/airweave/backend" }).authKind;
const LINEAR_BUDGET: RequestBudgetDeclaration = { quota: "linear", capacity: 5, refillPerMinute: 20, costPerCall: 1 };

/** A clock and a sleep a test drives, so an assertion about waiting is not an assertion about time. */
function pacedBudget(): { budget: RequestBudget; waits: number[]; pause: (key: BudgetKey, untilMs: number) => void; now: () => number } {
  const waits: number[] = [];
  const clock = { ms: 1_000_000 };
  const inner = new InMemoryRequestBudget({
    now: () => clock.ms,
    sleep: async (ms: number) => {
      waits.push(ms);
      clock.ms += ms;
    },
  });
  return { budget: inner, waits, pause: (key, untilMs) => inner.pause(key, untilMs), now: () => clock.ms };
}

/** Every key a spend landed on, so "one bucket" is a set with one member rather than a claim. */
function recordingBudget(inner: RequestBudget): { budget: RequestBudget; spends: string[] } {
  const spends: string[] = [];
  return {
    spends,
    budget: {
      spend: async (key, declaration, signal) => {
        spends.push(budgetKeyOf(key));
        await inner.spend(key, declaration, signal);
      },
      pause: (key, untilMs) => inner.pause(key, untilMs),
    },
  };
}

/**
 * **The transport a read is given, built the way `SourceRuntime.openSession` builds it** — the
 * budget decorator over the real `FetchHttpTransport`, with the plugin's own declarations and the
 * account's half of the key.
 *
 * The one thing it adds is the host rewrite the vendored suites already use: a vendored Source's
 * provider URLs are the vendor's hard-coded ones and are not ours to edit, so `api.linear.app`
 * arrives here as a *name* and this decides what it means [`support/airweave-fork.ts`]. The budget
 * above it still reads the **declared** host off the request, which is what makes the vendored
 * read's spend land in `linear`'s bucket rather than in the fake provider's.
 */
function runtimeTransport(options: {
  readonly declarations: RequestBudgetDeclarations;
  readonly budget: RequestBudget;
  readonly signal: AbortSignal;
  readonly allowedHosts: readonly string[];
  readonly token?: string;
  /** The vendor's hard-coded host, rewritten to the fake below it. */
  readonly vendorHost?: string;
  readonly provider?: { readonly origin: string; readonly host: string };
  /**
   * ⚠ The other rewrite, and it exists for the refusal tests: **keep the name, move the port**. A
   * provider's URL is `https://api.linear.app/graphql` on port 443, which nothing on this machine
   * may bind — so a test that wants a *listener* on the address a refused answer points at rewrites
   * the port and leaves the host name alone, which is what keeps the request a name lookup rather
   * than a literal.
   */
  readonly reachableAtPort?: number;
  readonly resolveImpl?: AddressResolver;
  readonly fetchImpl?: typeof fetch;
}): HttpTransport {
  const inner = new FetchHttpTransport({
    allowedHosts: [...options.allowedHosts],
    authorize: options.token === undefined ? (request: HttpRequest) => request : tokenAuthorizer(LINEAR_AUTH_KIND, options.token),
    ...(options.resolveImpl === undefined ? {} : { resolveImpl: options.resolveImpl }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
  const rewriting: HttpTransport = {
    async send(request) {
      const url = new URL(request.url);
      if (options.vendorHost !== undefined && url.hostname === new URL(`http://${options.vendorHost}`).hostname) {
        url.protocol = "http:";
        if (options.provider !== undefined) url.host = options.provider.host;
        if (options.reachableAtPort !== undefined) url.port = String(options.reachableAtPort);
      }
      return inner.send({ ...request, url: url.toString() });
    },
  };
  return new BudgetedHttpTransport({
    inner: rewriting,
    budget: options.budget,
    budgetIdentity: { kind: "identified", providerAccount: PROVIDER_ACCOUNT, credentialOwner: null },
    declarations: options.declarations,
    signal: options.signal,
  });
}

/**
 * **The native half: an ordinary plugin declaring `quota: "linear"`.**
 *
 * It is `aTestPlugin` with two slots replaced — the host it reaches and the budget it declares —
 * because that is all a Source needs to say in order to share a bucket. Nothing about it knows a
 * vendored Source exists.
 */
function aNativeLinearQuotaPlugin(provider: { readonly origin: string; readonly host: string }, calls: number) {
  return aTestPlugin({
    authKind: { kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: [provider.host] },
    budget: { [provider.host]: LINEAR_BUDGET },
    extractor: {
      enumerate: (session) =>
        resumable(
          (async function* (): AsyncGenerator<Step<Entity<TestRaw>>, void> {
            for (let at = 0; at < calls; at += 1) {
              await session.http().send({ method: "GET", url: `${provider.origin}/native/${at}` });
              yield { kind: "entity", entity: anEntity(`native-${at}`) };
            }
          })(),
        ),
    },
  });
}

async function readNatively(
  plugin: ReturnType<typeof aNativeLinearQuotaPlugin>,
  transport: HttpTransport,
  signal: AbortSignal,
): Promise<Entity<TestRaw>[]> {
  if (!isEnumerating(plugin)) throw new Error("the test plugin enumerates");
  const session = new RuntimeSourceSession({
    sourceType: plugin.sourceType,
    connectionId: "native-connection",
    cursor: undefined,
    mode: "full",
    signal,
    http: transport,
  });
  const entities: Entity<TestRaw>[] = [];
  for await (const entity of plugin.extractor.enumerate(session, {
    config: { folder: "fixture" },
    connectionId: "native-connection",
    cursor: undefined,
    pathName: "Native",
    mode: "full",
    providerAccountId: PROVIDER_ACCOUNT,
  })) {
    entities.push(entity);
  }
  return entities;
}

/**
 * **A real listener on the address a refusal is about, counting TCP connections.**
 *
 * ⚠ **An in-process counter on a stubbed `fetch` is not this.** It says *the code did not call
 * `fetch`*, which is a statement about our own control flow; what the box asks for is that nothing
 * arrived. So the refused answer is `127.0.0.1` — the one refused address this machine can actually
 * listen on — the URL's port is the one below, and the assertion is on the socket: a policy that
 * failed open would show up here as a connection, before any HTTP was spoken at all.
 */
async function startConnectionCounter(): Promise<{ port: number; connections: () => number; close: () => Promise<void> }> {
  let connections = 0;
  const server = createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  const { port } = await listenOnEphemeralPort(server, "the refused destination's listener");
  return {
    port,
    connections: () => connections,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

/** A fake with nothing to say: the native double only cares that a request was performed. */
const anythingAtAll: ProviderHandler = () => ({ body: JSON.stringify({ ok: true }) });

/**
 * Four collections' worth of corpus — four requests and five entities, since an issue carries its
 * comments.
 *
 * ⚠ The required fields are the vendor's rather than this fake's: their entity models make
 * `created_time`, `updated_time`, `slug_id` and a user's `email` mandatory, and an object missing
 * one is dropped by their own per-entity isolation rather than failing the read
 * [`vendored-nothing-durable.test.ts` says the same thing where it seeds the same workspace].
 */
const MADE_AT = "2026-08-04T00:00:00Z";

function seedLinear(linear: Awaited<ReturnType<typeof startFakeLinear>>): void {
  linear.addTeam({ id: "team-1", name: "Platform", key: "PLA", createdAt: MADE_AT, updatedAt: MADE_AT });
  linear.addProject({
    id: "proj-1",
    name: "Vault",
    slugId: "vault",
    createdAt: MADE_AT,
    updatedAt: MADE_AT,
    teams: [{ id: "team-1", name: "Platform" }],
  });
  linear.addUser({
    id: "user-1",
    name: "A Person",
    displayName: "a-person",
    email: "a-person@example.invalid",
    createdAt: MADE_AT,
    updatedAt: MADE_AT,
  });
  linear.addIssue({
    id: "issue-1",
    identifier: "PLA-7",
    title: "Prove the boundary",
    description: "Every request this Source makes is performed by the Source Runtime.",
    createdAt: MADE_AT,
    updatedAt: MADE_AT,
    state: { name: "In Progress" },
    team: { id: "team-1", name: "Platform" },
    project: { id: "proj-1", name: "Vault" },
    comments: [
      { id: "comment-1", body: "And nothing it does reaches the disk.", createdAt: MADE_AT, updatedAt: MADE_AT, user: { id: "user-1", name: "A Person" } },
    ],
  });
}

/** What a read ended as, in the worker's own words. */
async function outcomeOf(read: ReturnType<typeof beginForkRead>): Promise<SourceReadAborted["outcome"]> {
  const failure = (await collectEntities(read).catch((error: unknown) => error)) as unknown;
  expect(failure).toBeInstanceOf(SourceReadAborted);
  return (failure as SourceReadAborted).outcome;
}

// ── one bucket ────────────────────────────────────────────────────────────────────────────────

describeWithFork("a vendored read and a native read draw down one bucket", () => {
  it("spends against one key with both running, which is the failure §8(d) priced", async () => {
    // ⚠⚠ **Both running, deliberately.** A vendored read that drained a bucket a native read later
    // met would be evidence of arithmetic; two reads in flight against two providers, whose spends
    // land on one key, is evidence of a *limiter*. It is also the arrangement the vendor's own
    // service could not be given at any price: their bucket was theirs.
    const linear = await startFakeLinear();
    const native = await startFakeProvider(anythingAtAll);
    const controller = new AbortController();
    seedLinear(linear);
    const paced = pacedBudget();
    const recording = recordingBudget(paced.budget);
    try {
      const vendored = runtimeTransport({
        declarations: { "api.linear.app": LINEAR_BUDGET },
        budget: recording.budget,
        signal: controller.signal,
        allowedHosts: [linear.host],
        vendorHost: "api.linear.app",
        provider: linear,
      });
      const nativePlugin = aNativeLinearQuotaPlugin(native, 4);
      const nativeSide = runtimeTransport({
        declarations: nativePlugin.budget,
        budget: recording.budget,
        signal: controller.signal,
        allowedHosts: [native.host],
        token: "a-native-token",
      });

      const [vendoredEntities, nativeEntities] = await Promise.all([
        collectEntities(
          beginForkRead(
            BACKEND,
            { source: "linear", config: {}, cursor: null },
            { http: vendored, ...withToken("linear-token") },
          ),
        ),
        readNatively(nativePlugin, nativeSide, controller.signal),
      ]);

      // Both reads really happened — otherwise the shared key below would be the key of whichever
      // one ran.
      expect(vendoredEntities).toHaveLength(5);
      expect(nativeEntities).toHaveLength(4);
      expect(linear.requests.length).toBe(4);
      expect(native.requests.length).toBe(4);

      // ⚠ **One key, and it is `(quota, account)`**. Two hosts — the vendor's
      // hard-coded one and the native double's — one quota, one bucket. There is no second limiter
      // to keep in agreement and nothing invisible to the first.
      expect(new Set(recording.spends)).toEqual(new Set([`linear:${PROVIDER_ACCOUNT}`]));
      // And every call of both reads was metered: eight requests, eight spends.
      expect(recording.spends).toHaveLength(linear.requests.length + native.requests.length);
    } finally {
      controller.abort();
      await linear.close();
      await native.close();
    }
  });

  it("throttles the vendored read on a bucket a native read exhausted, and would not on a bucket of its own", async () => {
    // The bucket holds five and the native read spends five, so every call the vendored read then
    // makes has to wait for a refill it did not spend. **The control is the assertion**: the same
    // vendored read against a bucket nobody else touched waits for nothing at all, which is what
    // says the waiting above came from the sharing rather than from the numbers.
    const linear = await startFakeLinear();
    const native = await startFakeProvider(anythingAtAll);
    const controller = new AbortController();
    seedLinear(linear);
    const shared = pacedBudget();
    const own = pacedBudget();
    try {
      const nativePlugin = aNativeLinearQuotaPlugin(native, 5);
      await readNatively(
        nativePlugin,
        runtimeTransport({
          declarations: nativePlugin.budget,
          budget: shared.budget,
          signal: controller.signal,
          allowedHosts: [native.host],
          token: "a-native-token",
        }),
        controller.signal,
      );
      expect(shared.waits).toEqual([]);

      const vendoredRead = (budget: RequestBudget) =>
        beginForkRead(
          BACKEND,
          { source: "linear", config: {}, cursor: null },
          {
            http: runtimeTransport({
              declarations: { "api.linear.app": LINEAR_BUDGET },
              budget,
              signal: controller.signal,
              allowedHosts: [linear.host],
              vendorHost: "api.linear.app",
              provider: linear,
            }),
            ...withToken("linear-token"),
          },
        );

      await expect(collectEntities(vendoredRead(shared.budget))).resolves.toHaveLength(5);

      // Four calls, each waiting on a bucket the *native* read emptied — 20 units a minute is one
      // every three seconds, and this is the vendored Source being paced by somebody else's spend.
      expect(shared.waits).toHaveLength(4);
      expect(shared.waits.every((wait) => wait > 0)).toBe(true);

      await expect(collectEntities(vendoredRead(own.budget))).resolves.toHaveLength(5);
      expect(own.waits).toEqual([]);
    } finally {
      controller.abort();
      await linear.close();
      await native.close();
    }
  });

  it("holds the vendored read behind a pause the runtime applied for a native Source's throttle", async () => {
    // ⚠ `pause` is the reaction `throttled` gets [`source-runtime.ts`, `#pauseThrottled`], and it
    // pauses **the whole bucket** rather than the call that met the limit. So a `429` a native
    // Source met on Linear's quota stops a vendored read on the same account — which is the point
    // of the bucket being per `(quota, account)` and not per Source, and is unreachable for any
    // limiter that lives inside the vendor.
    const linear = await startFakeLinear();
    const controller = new AbortController();
    seedLinear(linear);
    const paced = pacedBudget();
    try {
      paced.pause({ quota: "linear", providerAccountId: PROVIDER_ACCOUNT }, paced.now() + 30_000);

      const read = beginForkRead(
        BACKEND,
        { source: "linear", config: {}, cursor: null },
        {
          http: runtimeTransport({
            declarations: { "api.linear.app": LINEAR_BUDGET },
            budget: paced.budget,
            signal: controller.signal,
            allowedHosts: [linear.host],
            vendorHost: "api.linear.app",
            provider: linear,
          }),
          ...withToken("linear-token"),
        },
      );

      await expect(collectEntities(read)).resolves.toHaveLength(5);

      // The first call waited out the pause; the rest were paid for by the refill that wait bought.
      expect(paced.waits[0]).toBe(30_000);
    } finally {
      controller.abort();
      await linear.close();
    }
  });
});

// ── one address check, and it is ours ─────────────────────────────────────────────────────────

/** A resolver that answers every name with one address, whatever the name is. */
const alwaysAnswers = (address: string): AddressResolver => async () => [
  { address, family: address.includes(":") ? 6 : 4 },
];

describe("a native read is refused when an allowed name resolves somewhere our policy refuses", () => {
  it("refuses before a socket opens, and nothing arrives at the address it refused", async () => {
    // The native half of the same property the vendored suite below asserts, written here so that
    // *the same machinery for native and vendored alike* is a claim two tests hold rather than one —
    // with the same witness: a listener on the address the answer points at, counting connections.
    const refused = await startConnectionCounter();
    const controller = new AbortController();
    try {
      const host = `metrics.example.test:${refused.port}`;
      const plugin = aTestPlugin({
        authKind: { kind: "apiKey", header: "authorization", scheme: "Bearer", apiHosts: [host] },
        budget: { [host]: LINEAR_BUDGET },
        extractor: {
          enumerate: (session) =>
            resumable(
              (async function* (): AsyncGenerator<Step<Entity<TestRaw>>, void> {
                await session.http().send({ method: "GET", url: `http://${host}/v1/things` });
                yield { kind: "entity", entity: anEntity("never-reached") };
              })(),
            ),
        },
      });
      const side = runtimeTransport({
        declarations: plugin.budget,
        budget: new InMemoryRequestBudget({ now: () => 0, sleep: async () => undefined }),
        signal: controller.signal,
        allowedHosts: [host],
        token: "a-native-token",
        // The metadata service first — it is what the refusal names — and the listener second, which
        // is where a policy that failed open would end up. Both are refused.
        resolveImpl: async () => [
          { address: "169.254.169.254", family: 4 },
          { address: "127.0.0.1", family: 4 },
        ],
      });

      await expect(readNatively(plugin, side, controller.signal)).rejects.toThrow(
        /169\.254\.169\.254.*link-local/s,
      );
      expect(refused.connections()).toBe(0);
    } finally {
      controller.abort();
      await refused.close();
    }
  });
});

describeWithFork("a vendored read is held to the same address policy, from inside the worker", () => {
  const REBOUND = "rebound.test";

  it("refuses an allowed name whose answer is a refused address, and nothing arrives there", async () => {
    // ⚠ **The Source asked for a host it is allowed to reach.** Nothing about the *name* is wrong. What refuses this is the answer, on our side of the wire, in the transport
    // a vendored Source cannot see and therefore cannot be written to avoid.
    //
    // ⚠⚠ **The witness is a socket, not a counter.** The refused answer is `127.0.0.1` and the URL's
    // port is a server this test is listening on, so a policy that failed open would arrive there —
    // which is the assertion a stubbed `fetch` cannot make, because it can only say that our own
    // code did not call it.
    const refused = await startConnectionCounter();
    const controller = new AbortController();
    try {
      const host = `${REBOUND}:${refused.port}`;
      const side = runtimeTransport({
        declarations: { [host]: LINEAR_BUDGET },
        budget: new InMemoryRequestBudget({ now: () => 0, sleep: async () => undefined }),
        signal: controller.signal,
        allowedHosts: [host],
        resolveImpl: alwaysAnswers("127.0.0.1"),
      });

      const outcome = await outcomeOf(
        beginForkRead(
          BACKEND,
          {
            source: "vendored.outcome-probe",
            config: { baseUrl: `http://${host}`, path: "/v1/things", mode: "raise" } as JsonValue,
            cursor: null,
          },
          { http: side, ...withToken("probe-token") },
        ),
      );

      // ⚠ **The socket first, because it is the property and the rest is detail.** A refusal that
      // failed open reaches the listener and *then* fails for some other reason — an assertion on
      // the message would go red on both, and only this one says *nothing arrived*.
      expect(refused.connections()).toBe(0);
      // ⚠ **`fatal`, never `retry`** [`python/moat8_source_worker/failures.py`]. A destination the
      // Runtime refuses is not a provider having a bad ten minutes, and answering it with a retry
      // would spend the whole ladder on a request that can never be performed.
      expect(outcome.kind).toBe("fatal");
      expect(outcome.reason).toContain("127.0.0.1");
      expect(outcome.reason).toContain("re-validates a destination after DNS");
    } finally {
      controller.abort();
      await refused.close();
    }
  });

  it("ends `fatal` on a redirect and never asks the redirect's target for anything", async () => {
    // ⚠ **"Re-validated after every redirect", met by having no redirects** [`transport.ts`]. The
    // requirement is that the address is checked again after each hop; refusing the hop meets it
    // exactly, and the assertion that makes it real is on the *other* server: it is listening, its
    // address is where the provider pointed us, and it hears nothing.
    const target = await startFakeProvider(() => ({ body: JSON.stringify({ secret: "the metadata service" }) }));
    const controller = new AbortController();
    const provider = await startFakeProvider(() => ({
      status: 302,
      headers: { location: `${target.origin}/creds` },
      body: "",
    }));
    try {
      const side = runtimeTransport({
        declarations: { [provider.host]: LINEAR_BUDGET },
        budget: new InMemoryRequestBudget({ now: () => 0, sleep: async () => undefined }),
        signal: controller.signal,
        allowedHosts: [provider.host],
      });

      const outcome = await outcomeOf(
        beginForkRead(
          BACKEND,
          {
            source: "vendored.outcome-probe",
            config: { baseUrl: provider.origin, path: "/v1/things", mode: "raise" } as JsonValue,
            cursor: null,
          },
          { http: side, ...withToken("probe-token") },
        ),
      );

      // ⚠ **`fatal`, and not `retry`** — the requirement, since a redirect we will not follow is not
      // a request worth making again.
      expect(outcome.kind).toBe("fatal");
      // ⚠ The *reason* is the vendor's `raise_for_status` naming a `302` we handed it, not our own
      // refusal: our transport says nothing here, it simply does not go. The refusal is visible on
      // the next two lines instead — one request performed, and a listening server that was never
      // asked for anything. That absence is the assertion; the wording is only how the read ended.
      expect(outcome.reason).toContain("Unexpected redirect (302)");
      expect(provider.requests).toHaveLength(1);
      expect(target.requests).toEqual([]);
    } finally {
      controller.abort();
      await provider.close();
      await target.close();
    }
  });
});

describeWithFork("a real forked Source cannot reach an address our policy refuses", () => {
  it("is refused for the whole read when its own declared host answers the metadata address", async () => {
    // ⚠ `linear`'s host is the vendor's, hard-coded in their file, and not ours to edit — so this is
    // the real Source asking for the real name and being refused on the answer. Every one of its
    // four collections meets the refusal, none of them is swallowed into a quiet read, and the fake
    // provider standing by on this machine is never asked for anything.
    const linear = await startFakeLinear();
    const refused = await startConnectionCounter();
    const controller = new AbortController();
    seedLinear(linear);
    try {
      // ⚠ **The name is kept and only the port is moved**, so this stays a *name* lookup — the
      // vendor's URL is port 443 and nothing here may bind that. The answer is the metadata address
      // followed by the listener's own, in the order a resolver would offer them: the first is what
      // the refusal names, and the second is where a policy that failed open would land. Both are
      // refused, and the listener is what says so.
      const side = runtimeTransport({
        // Keyed by the host the *Source* asks for, since the budget sits above the rewrite — which
        // is the arrangement that puts a vendored spend in `linear`'s bucket in the first place.
        declarations: { "api.linear.app": LINEAR_BUDGET },
        budget: new InMemoryRequestBudget({ now: () => 0, sleep: async () => undefined }),
        signal: controller.signal,
        allowedHosts: [`api.linear.app:${refused.port}`],
        vendorHost: "api.linear.app",
        reachableAtPort: refused.port,
        resolveImpl: async () => [
          { address: "169.254.169.254", family: 4 },
          { address: "127.0.0.1", family: 4 },
        ],
      });

      const outcome = await outcomeOf(
        beginForkRead(
          BACKEND,
          { source: "linear", config: {}, cursor: null },
          { http: side, ...withToken("linear-token") },
        ),
      );

      // The socket first — see the sibling test above for why the order is the assertion.
      expect(refused.connections()).toBe(0);
      expect(linear.requests).toEqual([]);
      expect(outcome.kind).toBe("fatal");
      expect(outcome.reason).toContain("169.254.169.254");
    } finally {
      controller.abort();
      await refused.close();
      await linear.close();
    }
  });
});

// ── none of the vendor's own address checking is relied on ────────────────────────────────────

describeWithFork("the vendor's own address check is replaced rather than inherited", () => {
  it("runs a real forked Source with their validators rigged to explode, and the read is unaffected", async () => {
    // ⚠⚠ **The falsification, and it is stronger than grep.** `airweave/platform/utils/ssrf.py` is
    // replaced inside the worker with functions that raise, and then `linear` — their file,
    // unedited — walks four collections through our transport. Every entity still arrives, and the
    // request our own policy refuses is refused with *our* reason. If any part of the vendored path
    // relied on their check, the read would end in an `AssertionError` instead
    // [`python/moat8_source_worker/sources/vendored.py`, `_SsrfProbeRun`].
    const linear = await startFakeLinear();
    const controller = new AbortController();
    seedLinear(linear);
    try {
      const read = beginForkRead(
        BACKEND,
        {
          source: "vendored.ssrf-probe",
          config: { refusedUrl: "https://rebound.test/x" } as JsonValue,
          cursor: null,
        },
        {
          http: runtimeTransport({
            declarations: { "api.linear.app": LINEAR_BUDGET, "rebound.test": LINEAR_BUDGET },
            budget: new InMemoryRequestBudget({ now: () => 0, sleep: async () => undefined }),
            signal: controller.signal,
            allowedHosts: [linear.host, "rebound.test"],
            vendorHost: "api.linear.app",
            provider: linear,
            resolveImpl: alwaysAnswers("127.0.0.53"),
          }),
          ...withToken("linear-token"),
        },
      );

      const yielded = (await collectEntities(read)) as Array<Record<string, unknown>>;
      const report = yielded.at(-1) as {
        kind: string;
        entities: number;
        vendorChecksCalled: string[];
        vendorModuleImported: boolean;
        liveBindings: string[];
        unpoisonedBindings: string[];
        refusal: string;
      };

      expect(report.kind).toBe("ssrf-probe");
      // A whole read of a real Source, with their check poisoned throughout.
      expect(report.entities).toBe(5);
      expect(linear.requests).toHaveLength(4);
      // ⚠ **Never called** — which is the claim. *Imported* is a different fact and is reported
      // beside it rather than asserted away: their module is reached from the pydantic config
      // validators every Source class drags in, so it is in `sys.modules` before a request is made
      // and a test asserting otherwise would be asserting something false about an adopted Source.
      expect(report.vendorChecksCalled).toEqual([]);
      expect(report.vendorModuleImported).toBe(true);
      // ⚠⚠ **And the poisoning reached every binding, which is what makes the line above mean
      // anything.** Both of their callers do `from …ssrf import validate_host, validate_url`, so a
      // module that had already been imported would hold its own reference and never look at the
      // module again — a probe that patched only the module would be inert and green. The worker
      // sweeps `sys.modules` after the read; these two assertions are *there were real bindings*
      // and *none of them escaped* [`sources/vendored.py`, `_SsrfProbeRun`].
      expect(report.liveBindings).toEqual(
        expect.arrayContaining([
          "airweave.platform.configs.config.validate_url",
          "airweave.platform.utils.ssrf.validate_url",
        ]),
      );
      expect(report.unpoisonedBindings).toEqual([]);
      // And the refusal that did happen is ours, named in the exception a Source would catch.
      expect(report.refusal).toContain("127.0.0.53");
      expect(report.refusal).toContain("none of the vendor's own address checking is relied on");
    } finally {
      controller.abort();
      await linear.close();
    }
  });

  it("is reached by nothing on the request path, which is what grep can say", () => {
    // The other half, cheap and worth having: their module is imported by their *config* validators
    // and by nothing a request passes through. The day somebody wires it into a Source or a client,
    // this is what says so.
    //
    // ⚠ **And what it cannot say.** It reads the word `ssrf`, so a file that reached their check
    // through a re-export — `from airweave.platform.configs.config import validate_url` — would not
    // be listed here, and neither would one that fetched it off a model. That is exactly why this is
    // the *cheap* half: the check with teeth is the poisoning above, which does not care how a
    // caller found the function, only that calling it raises.
    const airweave = resolve(BACKEND, "airweave");
    const importers: string[] = [];

    const walk = (directory: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "__pycache__") continue;
          walk(path);
          continue;
        }
        if (!entry.name.endsWith(".py")) continue;
        if (path.endsWith(join("platform", "utils", "ssrf.py"))) continue;
        // ⚠ The bare word, not `utils.ssrf`: `from airweave.platform.utils import ssrf` is a second
        // spelling of the same import and the narrower pattern walks straight past it.
        if (/\bssrf\b/.test(readFileSync(path, "utf8"))) importers.push(path.slice(airweave.length + 1));
      }
    };
    walk(airweave);

    expect(importers.sort()).toEqual(["platform/configs/auth.py", "platform/configs/config.py"]);
  });
});
