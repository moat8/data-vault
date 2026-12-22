import { VaultScopeValue } from "./vault-scope.internal.js";
import { ScopeResolutionError, type VaultScope } from "./vault-scope.js";

/**
 * ⚠ **Door 4 — the development seed's**.
 *
 * `vault-scope.test.ts` says it plainly: *"a fourth door is not forbidden; it is required to be
 * deliberate"*. This is that act. `main.seed.ts` creates a Connection through
 * `ConnectionLifecycleService`, every method of which takes a `VaultScope` first, and the seed has
 * no principal to mint one from — nobody is signed in, nothing was authenticated, and there is no
 * queued job carrying a Vault an earlier request already resolved.
 *
 * ## Why not one of the three that exist
 *
 * - **Door 1** would mean naming a principal kind — `session`, `device-token`, `setup-code` — that
 *   nothing authenticated. The kind field exists precisely so "we made this up" cannot be written
 *   without naming a lie, and a seed claiming to be a session is that lie.
 * - **Door 2** (`vault-scope.testing.ts`) is `.testing.` in its path so that *"who mints a scope
 *   with nobody authenticated?"* is answerable by reading an import list. A development seed
 *   borrowing it would make that list stop meaning what it says, and it is a seed, not a test.
 * - **Door 3** refuses to mint anything for work that cannot name the queue and job it came off,
 *   because that is what keeps it narrower than *"a background task is allowed everywhere"*. A seed
 *   has neither.
 *
 * ## What keeps this narrow
 *
 * The same thing that keeps the other three narrow: **the import list**, asserted by
 * `test/vault-scope.test.ts`. Exactly one file under `src/` imports this module — the seed
 * entrypoint — and that entrypoint refuses to run outside development, where the Fixture Source it
 * exists for is refused by `platform/config` anyway. There is no argument shape here that means
 * *every* Vault: the caller must already have found one row and hold its id.
 */
export function mintVaultScopeForSeed(seed: {
  /** The Vault the seed resolved by looking it up, one row at a time. Never a wildcard. */
  readonly vaultId: string;
  /** Why this process is seeding, for the log line the seed prints. A caller must have an answer. */
  readonly reason: string;
}): VaultScope {
  if (!seed.reason.trim()) {
    throw new ScopeResolutionError(
      "cannot mint a VaultScope for a seed that does not say what it is seeding — this door exists for one " +
        "named development convenience, not as a general way to acquire a tenant",
    );
  }
  try {
    return new VaultScopeValue(seed.vaultId);
  } catch (cause) {
    throw new ScopeResolutionError(
      `cannot mint a VaultScope for the ${seed.reason} seed: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}
