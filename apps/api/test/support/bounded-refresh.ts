import { SourceWorkPolicy } from "../../src/modules/billing/source-work-policy.js";
import { AccountPlanService } from "../../src/modules/billing/access.service.js";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { SlackArchiveService } from "../../src/modules/ingestion/sources/slack/archive.service.js";
import { InstructionCatalogStore } from "../../src/modules/connections/instruction-catalog.store.js";
import type { INestApplicationContext } from "@nestjs/common";
import { DatabaseService } from "../../src/platform/db/database.module.js";
import { OUTBOUND_ADDRESS_GUARD } from "../../src/platform/net/outbound-address-guard.js";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import { CredentialStore } from "../../src/modules/connections/credential-store.js";
import { ReceivedContentStore } from "../../src/modules/connections/received-content.store.js";
import { AnalyticsService } from "../../src/platform/analytics/analytics.js";
import { Exporter } from "../../src/modules/export/exporter.js";
import { CREDENTIAL_RENEWAL } from "../../src/modules/ingestion/credential-renewal.js";
import { READ_PROGRESS } from "../../src/modules/ingestion/read-progress.js";
import { SourceCatalog } from "../../src/modules/ingestion/source-catalog.js";
import { InMemoryRequestBudget, REQUEST_BUDGET, type RequestBudget } from "../../src/modules/ingestion/request-budget.js";
import { ExponentialBackoffRetryPolicy, RETRY_POLICY, type RetryPolicy } from "../../src/modules/ingestion/retry-policy.js";
import { type ReadBounds, SourceRuntime } from "../../src/modules/ingestion/source-runtime.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { TUNNEL_OPENERS } from "../../src/modules/ingestion/tunnel-opener.js";
import { RefreshService, type SkippedCold } from "../../src/modules/refresh/refresh.service.js";
import { OcrRevisionService } from "../../src/modules/refresh/ocr-revision.service.js";
import { RefreshQueue } from "../../src/modules/vault/refresh-queue.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { ReconciliationService } from "../../src/modules/vault/reconciliation.service.js";
import { DeliveryBufferService } from "../../src/modules/vault/delivery-buffer.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";

/**
 * **A runtime, or a refresh over one, that reads under test-sized bounds**  — the booted app's own collaborators, every one of them,
 * with a `SourceRuntime` built on what a test names instead of the spec's numbers:
 *
 * - `bounds`: the {@link ReadBounds} — a byte budget and a COPY ceiling smaller than 512 MiB and 32 MiB;
 * - `retry` and `budget`: a quicker ladder and a budget whose pause is one hop of a clock
 *   ({@link quickLadder}) — a real `throttled` pauses the route's bucket for a minute per rung, and
 *   would pause every other Connection on the same route with it.
 *
 * Everything reaches the runtime the way every other dependency does — through its constructor — and
 * never through the environment: a variable would be an operator setting the spec does not name. The
 * booted app's own runtime stays at the spec's numbers; only what is returned here reads differently.
 * Rejected: pushing more than 512 MiB of rows through the customer database; a provider override in
 * `bootApi`, which would boot a different graph than production does (`main.api.ts` closed that seam).
 *
 * ⚠ `SourceRuntime` and `RefreshService` are constructed positionally, so a collaborator added to either
 * later would be silently missing here: each function's arity check makes that a failure instead.
 */

/** What a test may swap in a runtime; anything left out is the booted app's own. */
export interface RuntimeParts {
  readonly bounds?: ReadBounds;
  readonly retry?: RetryPolicy;
  readonly budget?: RequestBudget;
}

/** The booted app's `SourceRuntime`, rebuilt with `parts` in place of their counterparts. */
export function runtimeFrom(app: INestApplicationContext, parts: RuntimeParts = {}): SourceRuntime {
  if (SourceRuntime.length !== 15) {
    throw new Error("SourceRuntime gained a constructor parameter: pass it in test/support/bounded-refresh.ts");
  }
  return new SourceRuntime(
    app.get(SourceRegistry),
    app.get(ConnectionLifecycleService),
    app.get(CredentialStore),
    app.get(Exporter),
    parts.budget ?? app.get(REQUEST_BUDGET),
    parts.retry ?? app.get(RETRY_POLICY),
    app.get(CREDENTIAL_RENEWAL),
    app.get(READ_PROGRESS),
    app.get(DatabaseService),
    app.get(ReceivedContentStore),
    app.get(OUTBOUND_ADDRESS_GUARD),
    app.get(TUNNEL_OPENERS),
    parts.bounds,
    app.get(AccountPlanService),
    app.get(SourceWorkPolicy),
  );
}

/** The booted app's refresh, over {@link runtimeFrom}'s runtime. */
export function refreshWith(app: INestApplicationContext, parts: RuntimeParts): RefreshService {
  if (RefreshService.length !== 15) {
    throw new Error("RefreshService gained a constructor parameter: pass it in test/support/bounded-refresh.ts");
  }
  return new RefreshService(
    app.get(DatabaseService),
    app.get(PulseService),
    app.get(SourceRegistry),
    runtimeFrom(app, parts),
    app.get(ReconciliationService),
    app.get(DeliveryBufferService),
    app.get(RefreshQueue),
    app.get(SourceCatalog),
    app.get(AnalyticsService),
    app.get(InstructionCatalogStore),
    app.get(AccountPlanService),
    app.get(SourceWorkPolicy),
    app.get(ConfigService),
    new SlackArchiveService(app.get(DatabaseService), app.get(ConfigService), runtimeFrom(app, parts), app.get(ReconciliationService), app.get(DeliveryBufferService), app.get(SourceWorkPolicy)),
    app.get(OcrRevisionService),
  );
}

/** What {@link readVault} reports: the old Vault job's tally, which the fan-out no longer authors. */
export type VaultReadTally =
  | SkippedCold
  | { readonly kind: "refreshed"; readonly connections: number; readonly failedReads: number; readonly skippedByInterval: number };

/**
 * **A pulse's whole work, in line** — the fan-out's decision, then every read it would enqueue, one
 * after another at the test's clock. No queue is touched: the read job's
 * body is `readConnection`, and a test that wants to know what reaches Redis drives a pulse instead.
 *
 * A read that fails for a reason that is **ours** is rethrown once every due Connection has had its
 * read, so a sibling's outcome is still observable.
 */
export async function readVault(refresh: RefreshService, scope: VaultScope, now: Date): Promise<VaultReadTally> {
  const plan = await refresh.plan(scope, now);
  if (plan.kind === "skipped-cold") return plan;
  let failedReads = 0;
  const ours: unknown[] = [];
  for (const connectionId of plan.due) {
    try {
      if ((await refresh.readConnection(scope, connectionId, now)).kind === "failed") failedReads += 1;
    } catch (error) {
      ours.push(error);
    }
  }
  if (ours.length > 0) throw ours[0];
  return {
    kind: "refreshed",
    connections: plan.due.length + plan.floored.length,
    failedReads,
    skippedByInterval: plan.floored.length,
  };
}

/** A refresh whose runtime reads under test-sized byte bounds. */
export function boundedRefresh(app: INestApplicationContext, bounds: ReadBounds): RefreshService {
  return refreshWith(app, { bounds });
}

/** Three rungs at no delay, and an in-memory budget whose clock a pause advances in one hop. */
export function quickLadder(): Required<Pick<RuntimeParts, "retry" | "budget">> {
  let skew = 0;
  return {
    retry: new ExponentialBackoffRetryPolicy({ maxAttempts: 3, baseDelayMs: 0, random: () => 0 }),
    budget: new InMemoryRequestBudget({
      now: () => Date.now() + skew,
      sleep: async (ms) => {
        skew += ms;
      },
    }),
  };
}
