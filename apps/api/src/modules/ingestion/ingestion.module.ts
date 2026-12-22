import { AccountPlanService } from "../billing/access.service.js";
import { Logger, Module } from "@nestjs/common";
import { type RateLimiter, selectRateLimiter } from "../../platform/http/rate-limit.js";
import { OAUTH_TOKEN_LIMITER } from "../connections/oauth-token-endpoint.js";
import { ConfigService } from "../../platform/config/config.service.js";
import {
  OUTBOUND_ADDRESS_GUARD,
  type OutboundAddressGuard,
  createOutboundAddressGuard,
} from "../../platform/net/outbound-address-guard.js";
import { QueueService } from "../../platform/queue/queue.module.js";
import { ConnectionsModule } from "../connections/connections.module.js";
import { CredentialStore } from "../connections/credential-store.js";
import { OauthClientRegistry } from "../connections/oauth-clients.js";
import { ExportModule } from "../export/export.module.js";
import {
  CREDENTIAL_RENEWAL,
  type CredentialRenewal,
  Oauth2RefreshCredentialRenewal,
  SingleFlightCredentialRenewal,
} from "./credential-renewal.js";
import {
  InMemoryReadProgress,
  READ_PROGRESS,
  RedisReadProgress,
  type ReadProgressStore,
} from "./read-progress.js";
import { RedisRequestBudget } from "./redis-request-budget.js";
import { InMemoryRequestBudget, REQUEST_BUDGET, type RequestBudget } from "./request-budget.js";
import { ExponentialBackoffRetryPolicy, RETRY_POLICY, type RetryPolicy } from "./retry-policy.js";
import { SourceCatalog } from "./source-catalog.js";
import { SourceRegistry } from "./source-registry.js";
import { SourceRuntime } from "./source-runtime.js";
import { SshTunnelOpeners } from "./ssh-tunnel.js";
import { TUNNEL_OPENERS } from "./tunnel-opener.js";
import { VendoredWorkerCheck } from "./vendored/vendored-worker-check.js";

/**
 * The mandatory path
 * every read of a third-party system takes.
 *
 * **It registers no controllers.** A read is triggered by a pulse or by
 * a reported miss, never by an HTTP request that names a Source.
 *
 * Which is the one place a plugin is registered.
 *
 * ## The three policy bindings, and the fact that all three are narrow
 *
 * This module is where "frame whole, policy narrow" is a list of three lines rather than a slogan. Each one is a real interface with a deliberately small implementation, each names
 * what a live provider replaces it with, and **none of them is a change at a call site**:
 *
 * - `REQUEST_BUDGET` → **`RedisRequestBudget` wherever `REDIS_URL` is configured**, which is
 *   everywhere but a developer's laptop. This is the second
 *   of the three to be filled in against a live provider, and it is a *rebind* rather than a new
 *   dependency: `REDIS_URL` is already in `REQUIRED_OUTSIDE_DEVELOPMENT`. The in-heap bucket was not
 *   waiting on a second `worker` replica to be wrong — one `api` and one `worker` already spent one
 *   Google account's quota out of two heaps, because `openSession` has two callers outside a read.
 *   `InMemoryRequestBudget` remains for a laptop with no Redis, and says so at boot.
 * - `RETRY_POLICY` → `ExponentialBackoffRetryPolicy` with guessed numbers. Replaced by numbers a
 *   provider's documentation supplies.
 * - `CREDENTIAL_RENEWAL` → **`Oauth2RefreshCredentialRenewal`**, wrapped in the same single-flight decorator. This is the one of the three that has now been
 *   filled in against a live provider, and it is the substitution the seam was for: the wrapper was
 *   applied *here* rather than inside the implementation, so the property Jira's single-use refresh
 *   token makes non-negotiable survived a whole change of implementation without anybody remembering
 *   it. The stub it replaced is still exported, and `credential-renewal.ts` says why. ⚠ The
 *   decorator is one process's map; what makes renewal safe across processes is the advisory lock
 *   and re-read inside the binding, so it is no longer narrow.
 *
 * The remaining two are still narrow, and still say so in their own files.
 */
@Module({
  imports: [ConnectionsModule, ExportModule],
  providers: [
    SourceRegistry,
    // The catalog is what fills the registry, and it is a provider so that every entrypoint's
    // process agrees about which Sources exist [`source-catalog.ts`]. It ships the Fixture behind
    // a development-only flag and registers nothing otherwise.
    SourceCatalog,
    SourceRuntime,
    // ⚠ A boot where a vendored Source is available — registered and configured — proves the image
    // imports its class, and refuses the boot when it cannot. With none configured it spawns nothing [`vendored/vendored-worker-check.ts`].
    VendoredWorkerCheck,
    {
      provide: REQUEST_BUDGET,
      inject: [ConfigService, QueueService],
      useFactory: (config: ConfigService, queues: QueueService): RequestBudget =>
        selectRequestBudget(config, queues),
    },
    {
      provide: READ_PROGRESS,
      inject: [ConfigService, QueueService],
      useFactory: (config: ConfigService, queues: QueueService): ReadProgressStore =>
        selectReadProgress(config, queues),
    },
    { provide: RETRY_POLICY, useFactory: (): RetryPolicy => new ExponentialBackoffRetryPolicy() },
    // What a SQL session dials through. The guard is built once from
    // config — the allowlist is empty outside development, by boot invariant — and the tunnel openers
    // build one SSH tunnel per session on the Vault's key (`ssh-tunnel.ts`, the one caller of the key's
    // opener).
    {
      provide: OUTBOUND_ADDRESS_GUARD,
      inject: [ConfigService],
      useFactory: (config: ConfigService): OutboundAddressGuard => createOutboundAddressGuard(config.config.outboundGuard),
    },
    { provide: OAUTH_TOKEN_LIMITER, inject: [ConfigService, QueueService],
      useFactory: (config: ConfigService, queues: QueueService): RateLimiter => selectRateLimiter(config, queues) },
    { provide: TUNNEL_OPENERS, useClass: SshTunnelOpeners },
    {
      provide: CREDENTIAL_RENEWAL,
      inject: [CredentialStore, OauthClientRegistry, OUTBOUND_ADDRESS_GUARD, OAUTH_TOKEN_LIMITER, AccountPlanService],
      useFactory: (credentials: CredentialStore, clients: OauthClientRegistry, guard: OutboundAddressGuard, limiter: RateLimiter, access: AccountPlanService): CredentialRenewal =>
        new SingleFlightCredentialRenewal(new Oauth2RefreshCredentialRenewal(credentials, clients, { guard, limiter, admit: (scope) => access.assertVault(scope.vaultId) })),
    },
  ],
  // `SourceCatalog` is exported: `GET /api/dashboard/catalog` serves what it describes, and a
  // second describer built beside it would be a second answer to "which Sources exist".
  // `READ_PROGRESS` is exported because the dashboard reads what the runtime writes, and the
  // alternative is `DashboardConnectionsService` reaching into Redis with a key of its own spelling
  // — two files that have to agree about a string, which is the shape `RefreshQueue.state` already
  // refuses.
  exports: [SourceRegistry, SourceRuntime, SourceCatalog, READ_PROGRESS, OUTBOUND_ADDRESS_GUARD, OAUTH_TOKEN_LIMITER],
})
export class IngestionModule {}

/**
 * ⚠ **Which bucket is in force, decided once and said out loud once**.
 *
 * E1 asked whether an in-heap budget outside development should **refuse to boot**. *"the trade-off belongs to whoever runs the deploy rather than to
 * a process that refuses to start"*. and for two reasons specific to this decision. `REDIS_URL` is
 * already required outside development, so a missing Redis is refused by the config schema and never
 * reaches this line; and the live over-spend was **one `api` and one `worker` in one deployment**,
 * which a boot check on the *implementation* would not have caught anyway.
 *
 * What was taken instead is this: **one unconditional log line, in every process, naming the
 * implementation and its key shape.** `RefreshConsumer.start` sets the precedent — a process that
 * consumes nothing says so once rather than looking healthy. A comment in `request-budget.ts` is
 * explicitly *not* on the list.
 *
 * The failure this line makes visible is otherwise silent: an over-spent Gmail quota answers `403`
 * with no `errors[]` array, which reads as an ordinary provider refusal.
 *
 * **Exported for one reason**: E1's ruling asks for *"a unit test asserting the DI factory selects
 * the shared bucket whenever `REDIS_URL` is present"* — a code-level misconfiguration is a test's
 * job rather than a startup refusal's, and a decision that is not reachable from a test is a
 * decision that would have to be re-made by reading.
 */
export function selectRequestBudget(config: ConfigService, queues: QueueService): RequestBudget {
  const logger = new Logger("RequestBudget");

  if (!queues.isConfigured) {
    logger.warn(
      "request budget: InMemoryRequestBudget — this process's heap only, keyed (quota, provider account). " +
        "A second process spends the same account's quota a second time, and a restart re-seeds a full burst. " +
        "Set REDIS_URL for the shared bucket; platform/config already requires it outside development.",
    );
    return new InMemoryRequestBudget();
  }

  // Namespaced by the same prefix that namespaces this deploy's queues, so one Redis can hold two
  // deploys — and so the integration harness, which already points `QUEUE_PREFIX` at the test file's
  // own schema name, isolates buckets per test file without a second variable to remember.
  const budget = new RedisRequestBudget({
    redis: () => queues.client,
    prefix: `${config.config.queuePrefix}:budget:`,
  });
  logger.log(`request budget: ${budget.describe()}`);
  return budget;
}

/**
 * **Which progress store is in force, decided once and said out loud once** — the same shape
 * `selectRequestBudget` has, including the boot line, and for the same reason.
 *
 * The in-heap one must say what it costs: `api` and `worker` are separate processes, so with it the
 * dashboard sees no progress at all. That is the honest degradation, not a defect — a laptop with no
 * `REDIS_URL` has to keep working, and `platform/config` already requires one everywhere else.
 *
 * Exported for the same reason its sibling is: a code-level misconfiguration is a test's job rather
 * than a startup refusal's.
 */
export function selectReadProgress(config: ConfigService, queues: QueueService): ReadProgressStore {
  const logger = new Logger("ReadProgress");

  if (!queues.isConfigured) {
    const store = new InMemoryReadProgress();
    logger.warn(`read progress: ${store.describe()}`);
    return store;
  }

  const store = new RedisReadProgress({
    redis: () => queues.client,
    prefix: `${config.config.queuePrefix}:read-progress:`,
  });
  logger.log(`read progress: ${store.describe()}`);
  return store;
}
