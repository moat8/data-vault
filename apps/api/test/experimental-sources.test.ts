import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { probeProviderAccount } from "../src/modules/connections/provider-account-probe.js";
import { Exporter } from "../src/modules/export/exporter.js";
import { apiHostsOf, isRenewable } from "../src/modules/ingestion/auth-kind.js";
import type { SourcePlugin } from "../src/modules/ingestion/source-plugin.js";
import { EXPERIMENTAL_SOURCES, defineExperimentalSource } from "../src/modules/ingestion/vendored/experimental-source.js";
import { EXPERIMENTAL_FIXTURES } from "./fixtures/experimental/index.js";
import { airweaveBackendDir, describeWithFork } from "./support/airweave-fork.js";
import {
  CONNECTION_ID,
  KEY,
  harness,
  headersCarryingTheKey,
  keyOccurrencesInHeaderValues,
  scope,
  silenceNestLogger,
} from "./support/experimental-harness.js";
import { expectGoldenFile } from "./support/golden.js";
import { type FakeProvider, routed, startFakeProvider } from "./support/fake-vendored-provider.js";
import { readStoring } from "./support/stored-read.js";

/**
 * **Every experimental Source, one suite**.
 *
 * Each row of `EXPERIMENTAL_SOURCES` is driven through the real `SourceRuntime`, a real worker and
 * the fork's own Source class, against one generic fake provider serving that Source's docs-built
 * fixture set. Only the network is redirected: the transport sends a request for any experimental
 * Source's API host to the fake's loopback port, so the allowlist, the budget and the signing all see
 * the real host. A Source added to the list and not to the fixtures fails here, not silently.
 */

const loop = vi.hoisted(() => ({ host: "", realHosts: [] as string[] }));

vi.mock(import("../src/modules/ingestion/transport.js"), async (importOriginal) => {
  const actual = await importOriginal();
  const { toLoopback } = await import("./support/vendored-under-test.js");
  return { ...actual, FetchHttpTransport: toLoopback(actual.FetchHttpTransport, (host) => loop.realHosts.includes(host), loop) };
});

const BACKEND = airweaveBackendDir() ?? "";

beforeEach(() => {
  silenceNestLogger();
});

it("every experimental Source has a fixture set", () => {
  for (const { sourceType } of EXPERIMENTAL_SOURCES) {
    expect(EXPERIMENTAL_FIXTURES[sourceType], `test/fixtures/experimental/ has no set for ${sourceType}`).toBeDefined();
  }
});

// The refusal and never-delete mechanisms are shared and row-independent: a sample of rows holds them.
// Refusal depends only on the auth kind (api key, oauth2-refresh, Graph) and `refusedRequests` (calcom).
const REFUSAL_ROWS = ["todoist", "box", "onedrive", "calcom"];
const NEVER_DELETES_ROWS = ["todoist", "github", "freshdesk"];

describeWithFork.each(EXPERIMENTAL_SOURCES.map((row) => [row.sourceType, row] as const))("experimental Source %s", (_, row) => {
  const fixture = EXPERIMENTAL_FIXTURES[row.sourceType]!;
  const plugin = defineExperimentalSource(row, { backendDir: BACKEND }, fixture.converter);
  let provider: FakeProvider | undefined;
  const makeHarness = () => harness(plugin, fixture.account.account, fixture.config ?? {}, {
    credentialOwner: fixture.account.credentialOwner, origin: fixture.origin, binding: fixture.binding,
  });
  const probeInput = { plugin: plugin as SourcePlugin, connectionId: CONNECTION_ID, scope, accessToken: KEY,
    origin: fixture.origin, config: fixture.config, tokenFields: fixture.tokenFields };

  const expectKeyInDeclaredHeader = (requests: FakeProvider["requests"]) => {
    // Every experimental row sends its key in a header; only a native Source declares a query parameter.
    const declared = row.authKind.kind === "apiKey" && row.authKind.header !== undefined ? row.authKind.header.toLowerCase() : "authorization";
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) {
      if (fixture.unsignedPaths?.includes(request.path)) {
        expect(headersCarryingTheKey(request), request.path).toEqual([]);
        expect(keyOccurrencesInHeaderValues(request), request.path).toBe(0);
        continue;
      }
      expect(headersCarryingTheKey(request), request.path).toEqual([declared]);
      // ⚠ The name check alone would still pass a header the runtime's own dedup failed to merge
      // cleanly: two entries differing only by case reach `fetch` as two distinct object keys, and
      // its `Headers` combines them into one comma-joined value — one header *name*, the key twice. Counting the key's occurrences across every value is what catches that.
      expect(keyOccurrencesInHeaderValues(request), request.path).toBe(1);
    }
  };

  const serve = async (unauthorized = false, routes = fixture.routes): Promise<FakeProvider> => {
    provider = await startFakeProvider(unauthorized ? () => fixture.unauthorized : routed(routes));
    loop.host = provider.host;
    loop.realHosts = [...apiHostsOf(row.authKind), ...(fixture.origin ? [new URL(fixture.origin).host] : [])];
    return provider;
  };

  afterEach(async () => {
    loop.host = "";
    await provider?.close();
    provider = undefined;
  });

  it("resolves its identity, sending the key in exactly one header, the declared one", async () => {
    const served = await serve();
    const { runtime } = makeHarness();
    const probed = await probeProviderAccount({ runtime, ...probeInput });
    expect({ account: probed.account, credentialOwner: probed.credentialOwner, accountName: probed.accountName }).toEqual(fixture.account);
    expectKeyInDeclaredHeader(served.requests);
  });

  it("lands every file of a full read, with its body text, key header and committed Normalizer golden file", async () => {
    const served = await serve();
    const { runtime, entities } = makeHarness();
    const outcome = await readStoring(runtime, scope, { connectionId: CONNECTION_ID });

    expect(outcome.enumeration.result.outcome).toBe("completed");
    const landed = outcome.files.map((file) => file.object.path).sort();
    expect(landed).toEqual(fixture.files.map((file) => file.path).sort());
    for (const expected of fixture.files) {
      const file = outcome.files.find((candidate) => candidate.object.path === expected.path)!;
      expect(new TextDecoder().decode(file.content ?? new Uint8Array()), expected.path).toContain(expected.body);
    }

    expectKeyInDeclaredHeader(served.requests);

    // The fixture's first file is rendered as its committed Normalizer golden file.
    const golden = fixture.files[0]!.path;
    const entity = entities.find((candidate) => new Exporter().export(candidate, plugin.normalizer)[0]?.object.path === golden);
    expect(entity, golden).toBeDefined();
    expectGoldenFile(entity!.kind, plugin, entity!);
  });

  if (fixture.empty) it("completes its declared empty corpus", async () => {
    await serve(false, fixture.empty!.routes);
    const outcome = await readStoring(makeHarness().runtime, scope, { connectionId: CONNECTION_ID });
    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(outcome.files).toHaveLength(fixture.empty!.fileCount);
  });

  if (row.runtimeSigned) it("rerenders an unchanged fixture with identical paths and hashes", async () => {
    await serve();
    const { runtime } = makeHarness();
    const first = await readStoring(runtime, scope, { connectionId: CONNECTION_ID });
    const second = await readStoring(runtime, scope, { connectionId: CONNECTION_ID });
    expect(second.enumeration.result.outcome).toBe("completed");
    expect(second.files.map((file) => [file.object.path, file.object.contentHash])).toEqual(first.files.map((file) => [file.object.path, file.object.contentHash]));
  });

  if (REFUSAL_ROWS.includes(row.sourceType)) it("ends a refused key as credentialStale, after one request and no loop", async () => {
    const served = await serve(true);
    const { runtime, state } = makeHarness();
    const outcome = await readStoring(runtime, scope, { connectionId: CONNECTION_ID });

    // An API key ends at the refusal; an OAuth grant is renewed first, and a revoked grant ends there —
    // the runtime's own word for each [`source-runtime.ts`]. Either way the Connection needs the person.
    const ending = isRenewable(row.authKind) ? "renewal" : "credentialStale";
    expect(outcome.enumeration.result).toMatchObject({ outcome: "failed", kind: ending });
    expect(outcome.connectionBroken).toBe(true);
    expect(state.current).toBe("needs_reconnect");
    expect(served.requests).toHaveLength(fixture.refusedRequests ?? 1);
  });

  if (NEVER_DELETES_ROWS.includes(row.sourceType)) it("never deletes: a read without an item the provider dropped keeps that item's file", async () => {
    // The item really is gone from this read — and the read still
    // says it did not see the whole Connection, which is the enumeration reconciliation refuses to
    // delete from (`integration/reconciliation.test.ts` holds that side). Only disconnect removes it.
    await serve(false, fixture.oneRemoved.routes);
    const { runtime } = makeHarness();
    const outcome = await readStoring(runtime, scope, { connectionId: CONNECTION_ID });

    expect(fixture.files.map((file) => file.path)).toContain(fixture.oneRemoved.path);
    expect(outcome.enumeration.result.outcome).toBe("completed");
    expect(outcome.files.map((file) => file.object.path)).not.toContain(fixture.oneRemoved.path);
    expect(outcome.enumeration.result).toMatchObject({ coverage: "incremental", census: undefined });
  });
});

/**
 * **Attio's one oddity among the nineteen**: `GET /v2/self` answers `200` for a dead
 * token, with `{active: false}` rather than a `401`. `providerAccount` runs entirely on this side of
 * the wire (`session.http()`, no fork involved), so this needs no `describeWithFork` and no worker —
 * a plain `describe` proves it on every machine, fork or none.
 */
describe("attio's identity refuses an inactive token", () => {
  const attioRow = EXPERIMENTAL_SOURCES.find((row) => row.sourceType === "attio")!;
  const plugin = defineExperimentalSource(attioRow, { backendDir: BACKEND });

  it("does not resolve a 200 answer of {active: false}", async () => {
    const provider = await startFakeProvider(() => ({
      body: JSON.stringify({ active: false, workspace_id: "ws-dead", workspace_name: "Dead Workspace" }),
    }));
    loop.host = provider.host;
    loop.realHosts = [...apiHostsOf(attioRow.authKind)];
    try {
      const { runtime } = harness(plugin, "ws-dead");
      await expect(
        probeProviderAccount({ runtime, plugin: plugin as SourcePlugin, connectionId: CONNECTION_ID, scope, accessToken: KEY }),
      ).rejects.toThrow(/active: false/);
    } finally {
      loop.host = "";
      await provider.close();
    }
  });
});
