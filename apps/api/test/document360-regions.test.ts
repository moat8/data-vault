import { describe, expect, it, vi } from "vitest";
import { probeProviderAccount } from "../src/modules/connections/provider-account-probe.js";
import { apiHostsOf } from "../src/modules/ingestion/auth-kind.js";
import type { SourcePlugin } from "../src/modules/ingestion/source-plugin.js";
import { DOCUMENT360 } from "../src/modules/ingestion/sources/document360/document360.js";
import { defineExperimentalSource } from "../src/modules/ingestion/vendored/experimental-source.js";
import { DOCUMENT360_FIXTURE } from "./fixtures/experimental/document360.js";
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
import { type FakeProvider, routed, startFakeProvider } from "./support/fake-vendored-provider.js";
import { readStoring } from "./support/stored-read.js";

/**
 * **document360, once per region host**.
 *
 * `experimental-sources.test.ts` proves document360 once, with no config — the same as every other
 * experimental Source. This file is the one thing document360 needs beyond that. proof that the
 * Connection's own `base_url`. The fake provider cannot tell the three apart by its own answers (one generic
 * loopback per Testing Decisions), so what proves the right host was used is which of the three real
 * hostnames was dialed **before** the test's loopback redirect intercepted it — the same technique
 * both tests below use.
 */

const loop = vi.hoisted(() => ({ host: "", realHosts: [] as string[], seenHosts: [] as string[] }));

vi.mock(import("../src/modules/ingestion/transport.js"), async (importOriginal) => {
  const actual = await importOriginal();
  const { toLoopback } = await import("./support/vendored-under-test.js");
  // ⚠ Wraps the "is this a real host" predicate rather than reading `toLoopback`'s own decision from
  // outside it: every real host is redirected to the *same* loopback server (Testing Decisions' one
  // generic fake provider), so what proves `base_url` actually drove the request is which of the
  // three real hostnames was dialed **before** the rewrite — not what the fake answered.
  return {
    ...actual,
    FetchHttpTransport: toLoopback(
      actual.FetchHttpTransport,
      (host) => {
        const real = loop.realHosts.includes(host);
        if (real) loop.seenHosts.push(host);
        return real;
      },
      loop,
    ),
  };
});

const BACKEND = airweaveBackendDir() ?? "";
const plugin = defineExperimentalSource(DOCUMENT360, { backendDir: BACKEND });
const fixture = DOCUMENT360_FIXTURE;

const REGIONS = [
  { name: "EU/global (the default)", base_url: "https://apihub.document360.io" },
  { name: "US", base_url: "https://apihub.us.document360.io" },
  { name: "Canada", base_url: "https://apihub.ca.document360.io" },
] as const;

describeWithFork.each(REGIONS)("document360, region $name", ({ name, base_url }) => {
  let provider: FakeProvider | undefined;

  const serve = async (unauthorized = false, routes = fixture.routes): Promise<FakeProvider> => {
    provider = await startFakeProvider(unauthorized ? () => fixture.unauthorized : routed(routes));
    loop.host = provider.host;
    loop.realHosts = [...apiHostsOf(plugin.authKind)];
    loop.seenHosts = [];
    return provider;
  };

  /** The bare host `base_url` names — what a request actually built from it must be addressed to. */
  const expectedHost = new URL(base_url).host;

  it("resolves its identity by probing only this region's host, never the other two", async () => {
    silenceNestLogger();
    await serve();
    try {
      const { runtime } = harness(plugin, fixture.account.account, { base_url });
      // `probeProviderAccount` is handed the Connection's config exactly as `connect.service.ts`'s
      // create/reconnect paths and `source-runtime.ts`'s re-probe do  — `harness()`'s
      // stored row config is what `providerAccount`'s third argument reads.
      const probed = await probeProviderAccount({
        runtime,
        plugin: plugin as SourcePlugin,
        connectionId: CONNECTION_ID,
        scope,
        accessToken: KEY,
        config: { base_url },
      });
      expect({ account: probed.account, credentialOwner: probed.credentialOwner, accountName: probed.accountName }).toEqual(fixture.account);
      // The one request the probe made was dialed at *this* region's host, and no other — the
      // multi-host retry a prior revision used is gone; the config picks the host directly now.
      expect(loop.seenHosts).toEqual([expectedHost]);
    } finally {
      await provider?.close();
    }
  });

  it("reads against this region's host: the config crossed the worker wire", async () => {
    silenceNestLogger();
    const served = await serve();
    try {
      const { runtime } = harness(plugin, fixture.account.account, { base_url });
      const outcome = await readStoring(runtime, scope, { connectionId: CONNECTION_ID });

      expect(outcome.enumeration.result.outcome).toBe("completed");
      expect(outcome.files.map((file) => file.object.path).sort()).toEqual(fixture.files.map((file) => file.path).sort());
      // Every request this region's read made carried the key in `api_token` alone, and nowhere else
      // — and exactly once, not merged into one value by two differently-cased header entries
      // reaching `fetch` unmerged.
      expect(served.requests.length).toBeGreaterThan(0);
      for (const request of served.requests) {
        expect(headersCarryingTheKey(request), request.path).toEqual(["api_token"]);
        expect(keyOccurrencesInHeaderValues(request), request.path).toBe(1);
      }
      // And every one of them was dialed at *this* region's host — `base_url` reached the fork's
      // `Document360Config` and drove `_api_url`, before the test's own redirect ever ran.
      expect(loop.seenHosts.length).toBeGreaterThan(0);
      expect(new Set(loop.seenHosts)).toEqual(new Set([expectedHost]));
    } finally {
      await provider?.close();
    }
  });

  // Refusal mapping is host-independent (the loop in experimental-sources covers the default region); one region suffices.
  if (name === "US") it("ends a refused key as credentialStale against this region's host too", async () => {
    silenceNestLogger();
    const served = await serve(true);
    try {
      const { runtime, state } = harness(plugin, fixture.account.account, { base_url });
      const outcome = await readStoring(runtime, scope, { connectionId: CONNECTION_ID });

      expect(outcome.enumeration.result).toMatchObject({ outcome: "failed", kind: "credentialStale" });
      expect(state.current).toBe("needs_reconnect");
      expect(served.requests).toHaveLength(1);
    } finally {
      await provider?.close();
    }
  });
});
