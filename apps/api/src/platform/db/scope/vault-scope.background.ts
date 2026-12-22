import { VaultScopeValue } from "./vault-scope.internal.js";
import { ScopeResolutionError, type VaultScope } from "./vault-scope.js";

/**
 * ⚠ **Door 3 — a queued job's scope**.
 *
 * "a background job with no principal", which is the retention sweep. A `refresh` job is
 * neither. It has no principal — nobody is on the other end of the connection — and it is
 * emphatically **about one Vault**, so the sweep's answer (a repository under `unscoped/` that
 * takes no caller-supplied vault) is not available: reconciliation is Vault-scoped and must stay
 * that way.
 *
 * This is that case, and the reason it is a separate module rather than an overload on door 1 is
 * the reason `vault-scope.testing.ts` is a separate module: *"who can mint a scope out of thin
 * air?"* has to be answerable by looking at who imports a path. **`test/vault-scope.test.ts`
 * asserts the importer list**, and it is one file.
 *
 * ## What makes this narrower than "a background job asserts it is allowed everywhere"
 *
 * The vault id is not conjured here and it is not caller-supplied in the sense that matters. It is
 * the id **the job was enqueued with**, and only two requests start the chain: `POST /api/device/pulse`
 * and `POST /api/device/prepare` — both behind the Device-token guard, both having already resolved that
 * exact Vault through door 1. The fan-out a pulse enqueues then enqueues one read per due Connection, carrying the same vault id it was given. This function does not widen a principal's reach; it carries a
 * resolved one across a queue, which is the one thing an HTTP-shaped scope cannot do by itself.
 *
 * It therefore refuses to mint anything for work that cannot say which queue it came off, which
 * makes "a background job asserts it is allowed everywhere" un-writable here: there is no argument
 * shape that means *every* Vault.
 */
export function mintVaultScopeForQueuedJob(job: {
  /** The queue the work came off. Named so a log line can say which, and so a caller must have one. */
  readonly queue: string;
  /** BullMQ's job id, for the same reason. */
  readonly jobId: string;
  /** The Vault the enqueuing request had already resolved through door 1. */
  readonly vaultId: string;
}): VaultScope {
  if (!job.queue.trim() || !job.jobId.trim()) {
    throw new ScopeResolutionError(
      "cannot mint a VaultScope for queued work that names no queue and no job — this door exists to " +
        "carry one request's already-resolved Vault across a queue, not to grant a background task a tenant",
    );
  }
  try {
    return new VaultScopeValue(job.vaultId);
  } catch (cause) {
    throw new ScopeResolutionError(
      `cannot mint a VaultScope for job ${job.jobId} on ${job.queue}: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
  }
}
