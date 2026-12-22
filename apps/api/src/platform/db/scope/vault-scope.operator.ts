import { VaultScopeValue } from "./vault-scope.internal.js";
import { ScopeResolutionError, type VaultScope } from "./vault-scope.js";

/**
 * ⚠ **Door 5 — the revive CLI's**.
 *
 * `main.revive.ts` is an operator's way back for a Connection stuck `needs_reconnect`, run by hand
 * with `docker exec` against a Connection id and nothing else — no session, no bearer token, no
 * Vault the way every other door already has one. What proves the tenant is the id itself: shell
 * access to the container is already the operator boundary, and `connections/unscoped/
 * connection-vault.repository.ts` is the one unscoped lookup that turns it into a Vault, exactly as
 * `oauth-state` and `webhook-secret` turn *their* one proof into one [`vault-scope.internal.ts`]. This
 * mints the scope from what that lookup found — never from an argument nobody looked up first.
 *
 * ## Why not door 4 (the seed's)
 *
 * `vault-scope.seed.ts` refuses outside development, because the Fixture Source it exists for does
 * not exist elsewhere. A stuck Connection is a production fact; a door that could not open there
 * would not be the way back it is for.
 *
 * ## What keeps this narrow
 *
 * The same thing that keeps the other four narrow: **the import list**, asserted by
 * `test/vault-scope.test.ts`. Only the declared revive, billing-operator and Slack archive-adoption entrypoints
 * may import this module — and there is no argument shape here that means *every* Vault: the caller must already
 * have resolved one Connection id to one Vault id, one row at a time.
 */
export function mintVaultScopeForOperator(operator: {
  /** The Connection id the operator supplied — what this door's whole safety argument rests on. */
  readonly connectionId: string;
  /** The Vault `connection-vault.repository.ts` resolved that id to. Never a wildcard. */
  readonly vaultId: string;
}): VaultScope {
  try {
    return new VaultScopeValue(operator.vaultId);
  } catch (cause) {
    throw new ScopeResolutionError(
      `cannot mint a VaultScope for connection ${operator.connectionId}: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
  }
}
