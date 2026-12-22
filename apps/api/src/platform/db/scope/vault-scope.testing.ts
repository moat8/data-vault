import { newUuidV7 } from "../uuid.js";
import { VaultScopeValue } from "./vault-scope.internal.js";
import type { VaultScope } from "./vault-scope.js";

/**
 * ⚠ **Door 2 — the test door, and the only one.** A `VaultScope` normally exists because a guard
 * authenticated somebody; a test has no guard, so it gets this instead of a public constructor.
 *
 * It lives in a module of its own, with `.testing.` in the path, for one reason: the import site
 * is the evidence. `import { vaultScopeForTest } from ".../vault-scope.testing.js"` in a file
 * under `src/` would be a scope minted with nobody authenticated — so
 * `apps/api/test/vault-scope.test.ts` asserts no file under `src/` imports this module, and the
 * build goes red the day one does. (This file lives under `src/` rather than `test/` only because
 * `apps/api/tsconfig.json` scopes `include` to `src/**`; tests are not type-checked, and the
 * whole point of this mechanism is that it is checked by the compiler.)
 *
 * Deliberately **not** guarded by a `NODE_ENV` check at runtime: `platform/config` is the one
 * place that reads `process.env`, and a scope factory reaching around
 * it to ask what environment it is in would be a worse precedent than the import-site test.
 */
export function vaultScopeForTest(vaultId: string = newUuidV7()): VaultScope {
  return new VaultScopeValue(vaultId);
}
