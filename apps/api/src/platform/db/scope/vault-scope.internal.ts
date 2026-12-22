import { isUuid } from "../uuid.js";

/**
 * ⚠ **The constructor of `VaultScope`. Two files may import this one, and no others:**
 *
 * - [`vault-scope.ts`](./vault-scope.ts) — the production door, reached only through
 *   `mintVaultScopeForResolvedPrincipal`, which the request guard calls after it has resolved a
 *   principal.
 * - [`vault-scope.testing.ts`](./vault-scope.testing.ts) — the one test door.
 *
 * That rule is not a convention: `apps/api/test/vault-scope.test.ts` greps `src/` and fails the
 * build if a third file imports this module. It is why the class lives in a file of its own —
 * "who can mint a scope" is then a one-line answer a reviewer can verify, rather than a claim.
 *
 * The class is exported as a **value** here and re-exported as a **type only** from
 * `vault-scope.ts`, so `new VaultScope(...)` elsewhere is not a lint failure but a type error:
 * the name has no value binding outside this file's two importers.
 */

const VAULT_SCOPE_BRAND = "moat8:VaultScope";

/**
 * One resolved tenant, as a value. Holds the vault id and nothing else — the Device API's
 * Connection subset is L2's, and it wraps this rather than replacing it.
 *
 * The `#brand` field is a real ECMAScript private field, which is what makes the type nominal:
 * `{ vaultId } as VaultScope` does not compile, because a plain object provably has no `#brand`.
 * (`as unknown as VaultScope` still does — TypeScript has no defence against a deliberate
 * two-step lie — which is why `requireVaultScope` re-checks at the runtime boundary.)
 */
export class VaultScopeValue {
  readonly #brand: string = VAULT_SCOPE_BRAND;
  readonly vaultId: string;

  constructor(vaultId: string) {
    if (!isUuid(vaultId)) {
      throw new TypeError(`VaultScope: vault id is not a uuid (got ${JSON.stringify(vaultId)})`);
    }
    this.vaultId = vaultId;
    Object.freeze(this);
  }

  /** So a scope in a log line or an error message reads as one, and never as `[object Object]`. */
  toString(): string {
    return `VaultScope(${this.vaultId})`;
  }

  /** Structural check used by `isVaultScope`; `#brand` access throws for anything else. */
  static holds(value: unknown): value is VaultScopeValue {
    return value instanceof VaultScopeValue && value.#brand === VAULT_SCOPE_BRAND;
  }
}
