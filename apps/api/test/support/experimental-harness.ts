import { Logger } from "@nestjs/common";
import { vi } from "vitest";
import { TokenEndpointRefused } from "../../src/modules/connections/oauth-token-endpoint.js";
import { sourceCredentialForTest } from "../../src/modules/connections/source-credential.testing.js";
import type { CredentialRenewal } from "../../src/modules/ingestion/credential-renewal.js";
import { Exporter } from "../../src/modules/export/exporter.js";
import type { Entity } from "../../src/modules/ingestion/entity.js";
import { InMemoryReadProgress } from "../../src/modules/ingestion/read-progress.js";
import { InMemoryRequestBudget, type RequestBudget } from "../../src/modules/ingestion/request-budget.js";
import { ExponentialBackoffRetryPolicy } from "../../src/modules/ingestion/retry-policy.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { SourceRuntime } from "../../src/modules/ingestion/source-runtime.js";
import type { SourceSecretDocument } from "../../src/modules/ingestion/credential-authorizer.js";
import type { defineExperimentalSource } from "../../src/modules/ingestion/vendored/experimental-source.js";
import type { VendoredRaw } from "../../src/modules/ingestion/vendored/vendored-normalizer.js";
import type { RecordedRequest } from "./fake-vendored-provider.js";

/**
 * **The runtime harness every experimental-Source suite builds**. Shared by `experimental-sources.test.ts`'s one-pass-per-Source suite and
 * `document360-regions.test.ts`'s one-pass-per-region suite, so the two agree about what a stored
 * Credential and a stored Connection row look like — the shape `connect.service` writes.
 */

export const KEY = "exp-pasted-key-0123456789abcdef";
export const VAULT_ID = "018f5b3c-0000-7000-8000-00000000e001";
export const CONNECTION_ID = "018f5b3c-0000-7000-8000-00000000e002";
export const scope = { vaultId: VAULT_ID } as never;

export function silenceNestLogger(): void {
  vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
  vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
}

export type Experimental = ReturnType<typeof defineExperimentalSource>;

/**
 * Config is the stored Connection config; destination binding stays sealed beside the credential.
 * The confirmed credential owner is a separate Connection fact used by owner-subject budgets.
 */
export function harness(plugin: Experimental, providerAccountId: string, config: Record<string, unknown> = {}, credential: {
  readonly renewer?: CredentialRenewal;
  readonly requestBudget?: RequestBudget;
  readonly credentialOwner?: string | null;
  readonly origin?: string;
  readonly binding?: SourceSecretDocument["binding"];
} = {}) {
  const registry = new SourceRegistry();
  // Every Entity the Normalizer is handed, so a golden case renders what the fork really produced.
  const entities: Entity<VendoredRaw>[] = [];
  registry.register({
    ...plugin,
    normalizer: (entity: Entity<VendoredRaw>) => {
      entities.push(entity);
      return plugin.normalizer(entity);
    },
  });
  const state = { current: "active" };
  const clock = { ms: 0 };
  const connections = {
    find: async () => ({
      id: CONNECTION_ID,
      vaultId: VAULT_ID,
      sourceType: plugin.sourceType,
      pathName: `${plugin.display.name} 1`,
      accountLabel: null,
      config,
      state: state.current,
      providerAccountId,
      credentialOwnerId: credential.credentialOwner ?? null,
      connectedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    }),
    markNeedsReconnect: async () => {
      state.current = "needs_reconnect";
      return undefined as never;
    },
  };
  const runtime = new SourceRuntime(
    registry,
    connections as never,
    { open: async () => sourceCredentialForTest({ kind: plugin.authKind.kind, connectionId: CONNECTION_ID, secret: JSON.stringify({ accessToken: KEY,
      ...(credential.origin === undefined ? {} : { origin: credential.origin }),
      ...(credential.binding === undefined ? {} : { binding: credential.binding }),
    }) }) } as never,
    new Exporter(),
    // A clock that a wait moves, so a read past the lane's capacity refills instead of spinning on a
    // bucket whose time never passes.
    credential.requestBudget ?? new InMemoryRequestBudget({ now: () => clock.ms, sleep: async (ms) => void (clock.ms += ms) }),
    new ExponentialBackoffRetryPolicy({ maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0, random: () => 0 }),
    // An `apiKey` is never renewed; an OAuth grant whose token was refused is, and here the provider
    // has revoked it — `invalid_grant`, which is what ends a Connection.
    credential.renewer ?? { renew: async () => { throw new TokenEndpointRefused(400, "invalid_grant"); } },
    new InMemoryReadProgress(),
  );
  return { runtime, state, entities };
}

/** The header names whose value carries the key, lowercased, as the socket received them. */
export function headersCarryingTheKey(request: RecordedRequest): string[] {
  const names: string[] = [];
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    if (keyForms.some((key) => request.rawHeaders[i + 1]!.includes(key))) names.push(request.rawHeaders[i]!.toLowerCase());
  }
  return names;
}

/**
 * **How many times the key appears across every raw header value on the wire**. `headersCarryingTheKey` alone answers *which header names* carry the key, and
 * that is not the same claim as *the key went out once*: `credential-authorizer.ts` spreads the
 * Source's own headers first and then overwrites the declared one, but if that dedup ever broke — the
 * Source writing `Authorization` and the runtime setting `authorization` as two distinct object keys
 * instead of one — `fetch`'s `Headers` (built from a plain object, per `transport.ts`'s `#exchange`)
 * treats header names case-insensitively and **merges** two same-name-different-case entries into one
 * comma-joined value, `"Bearer k, Bearer k"`. That merged line still carries exactly one header *name*,
 * so `headersCarryingTheKey` would not see it; counting the key's occurrences inside the values is what
 * would.
 */
export function keyOccurrencesInHeaderValues(request: RecordedRequest): number {
  let count = 0;
  for (let i = 1; i < request.rawHeaders.length; i += 2) {
    for (const key of keyForms) count += request.rawHeaders[i]!.split(key).length - 1;
  }
  return count;
}

const keyForms = [KEY, Buffer.from(`${KEY}:X`, "utf8").toString("base64")];
