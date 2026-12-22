import { accounts } from "../../../modules/identity/accounts.table.js";
import type { Database } from "../database.js";
import { ScopeProbeRepository } from "./scope-probe.repository.js";
import { ownedByVault } from "./vault-owned.js";
import * as vaultScopeModule from "./vault-scope.js";
import type { VaultScope } from "./vault-scope.js";

/**
 * **The type-level half of the invariant, and it runs on every build.**
 *
 * `apps/api/tsconfig.json` scopes `include` to `src/**`, so files under `test/` are executed but
 * never type-checked — a `@ts-expect-error` written there would assert nothing. These assertions
 * therefore live in `src/`, where `pnpm build` / `pnpm typecheck` (`tsc -b`) checks them: if any
 * one of the calls below ever *stops* being an error, TypeScript reports the directive as unused
 * and the build goes red. `apps/api/test/scope-type-invariants.test.ts` runs the same file
 * through the compiler API so the suite carries the proof too.
 *
 * Nothing here is exported and the function is never called; the file exists to be compiled.
 */

declare const db: Database;
declare const scope: VaultScope;

function scopedRepositoryMethodsRequireAScope(): void {
  const repo = new ScopeProbeRepository(db);

  // The point of the whole mechanism: the tenant filter is a parameter, so omitting it is not an
  // unchecked call — it is not a call.
  // @ts-expect-error — a scoped repository method cannot be called without a VaultScope.
  void repo.list();

  // @ts-expect-error — nor with a bare vault id; "the string I happened to have" is not a scope.
  void repo.list("018f5b3c-0000-7000-8000-000000000000");

  // @ts-expect-error — nor with an object that merely has the right shape: `VaultScope` is
  // nominal (a `#private` field), so "I have a vaultId" is not "I have a scope".
  void repo.list({ vaultId: "018f5b3c-0000-7000-8000-000000000000" });

  // Where the type system's reach ends, stated rather than pretended: a *deliberate* assertion
  // compiles, because TypeScript's `as` only asks that the two types overlap and a missing
  // `#brand` does not stop that. Nothing here can prevent it. `requireVaultScope` is what does —
  // every scoped helper re-checks at runtime, and `test/vault-scope.test.ts` holds that line:
  //     void repo.list({ vaultId: "…" } as VaultScope);   // compiles; throws when it runs

  // @ts-expect-error — and the scope is never optional, so "call it without one for now" is closed.
  void repo.list(undefined);

  // The only call that compiles.
  void repo.list(scope);
  void repo.insert(scope, "note");
}

function thereIsNoPublicConstructor(): void {
  // @ts-expect-error — `VaultScope` is exported as a type; the module exposes no constructor.
  void new vaultScopeModule.VaultScope("018f5b3c-0000-7000-8000-000000000000");

  // The two doors, and they are the whole list: this one for the guard...
  void vaultScopeModule.mintVaultScopeForResolvedPrincipal({ kind: "session", vaultId: "x" });
  // ...and `vaultScopeForTest` in `vault-scope.testing.ts`, which no file under `src/` may import
  // — asserted by `apps/api/test/vault-scope.test.ts`, not here.
}

function tenantFreeTablesCannotBeScoped(): void {
  // @ts-expect-error — `accounts` has no `vault_id`; scoping it is a compile error, not a query
  // that filters on undefined. (`accounts` is why the unscoped/ namespace exists.)
  void ownedByVault(accounts, scope);
}

void scopedRepositoryMethodsRequireAScope;
void thereIsNoPublicConstructor;
void tenantFreeTablesCannotBeScoped;
