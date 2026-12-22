import { SourceCredentialValue } from "./source-credential.internal.js";
import type { CredentialKind, SourceCredential } from "./source-credential.js";

/**
 * ⚠ **Door 2 — the test door, and the only one.** A `SourceCredential` normally exists because a
 * store decrypted a row; a unit test of the runtime has no row, so it gets this instead of a public
 * constructor.
 *
 * It lives in a module of its own, with `.testing.` in the path, for one reason: the import site is
 * the evidence. `import { sourceCredentialForTest } from ".../source-credential.testing.js"` in a
 * file under `src/` would be a credential minted with nothing decrypted, so
 * `apps/api/test/source-credential.test.ts` asserts no file under `src/` imports this module. Same
 * arrangement as `platform/db/scope/vault-scope.testing.ts`, including the reason it sits under
 * `src/` at all: `apps/api/tsconfig.json` scopes `include` to `src/**`, tests are not type-checked,
 * and the whole point of this mechanism is that the compiler checks it.
 */
export function sourceCredentialForTest(
  options: {
    readonly connectionId?: string;
    readonly kind?: CredentialKind;
    readonly secret?: string;
    readonly expiresAt?: Date;
  } = {},
): SourceCredential {
  return new SourceCredentialValue({
    kind: options.kind ?? "apiKey",
    connectionId: options.connectionId ?? "00000000-0000-7000-8000-000000000000",
    secret: options.secret ?? "test-secret",
    expiresAt: options.expiresAt,
  });
}
