import { SourceCredentialValue } from "./source-credential.internal.js";
import type { CredentialKind } from "./source-credential.internal.js";

/**
 * `SourceCredential` — the value the Source Runtime holds while it reads a third-party system, and
 * the value **an Extractor cannot obtain**.
 *
 * Same arrangement as `VaultScope` (`platform/db/scope/vault-scope.ts`), and for the same kind of
 * reason. There the invariant was *"forgot to filter by tenant" must not be expressible*; here it is
 * *"read the provider without going through the runtime" must not be expressible*. Both are bought
 * by making the thing you would need a value you cannot get:
 *
 * - **Exported as a type, never as a value.** There is no `new SourceCredential(...)` outside this
 *   module's two doors — `mintSourceCredentialFromStore` below, and `sourceCredentialForTest` in
 *   [`source-credential.testing.ts`](./source-credential.testing.ts).
 * - **Nothing an Extractor is handed mentions it.** An Extractor's only parameter is a
 *   `SourceSession`, whose type graph contains no `SourceCredential`, no secret and no store that
 *   could produce one — asserted by walking the graph with the compiler API in
 *   `test/extractor-cannot-reach-a-secret.test.ts`, and by the `@ts-expect-error` block in
 *   `modules/ingestion/source-runtime-type-invariants.ts` that `pnpm typecheck` compiles.
 * - **The runtime does not hand it to the transport either.** It becomes an authorizer closure in
 *   `modules/ingestion/credential-authorizer.ts`, which is the one file that may call
 *   `revealSourceSecret`.
 *
 * **And the same honesty about the limit.** A deliberate `as unknown as SourceCredential` compiles;
 * TypeScript's assertion rule only needs overlap, and a private brand does not stop a two-step lie.
 * Read "an Extractor cannot obtain a credential" as *no accident and no oversight*, never as *no
 * forgery*. `requireSourceCredential` is what
 * catches the value at the runtime boundary.
 */
export type SourceCredential = SourceCredentialValue;

export type { CredentialKind };

/** Thrown when a value claiming to be a credential is not one. Deny, never degrade. */
export class SourceCredentialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SourceCredentialError";
  }
}

export interface StoredCredential {
  readonly kind: CredentialKind;
  readonly connectionId: string;
  /** The plaintext, freshly out of the cipher. It exists as a `string` for exactly this call. */
  readonly secret: string;
  readonly expiresAt: Date | undefined;
}

/**
 * **Door 1 — the credential store's.** Called by `CredentialStore.open` after it has read the row
 * and run the ciphertext through `CredentialCipher`, and by nothing else.
 *
 * The name says where it may be called from, in the same way
 * `mintVaultScopeForResolvedPrincipal` does: a call to it anywhere but a store is a credential
 * conjured from a value nobody decrypted.
 */
export function mintSourceCredentialFromStore(stored: StoredCredential): SourceCredential {
  if (!stored.secret) {
    throw new SourceCredentialError("refusing to mint a SourceCredential around an empty secret");
  }
  return new SourceCredentialValue(stored);
}

/** Narrowing predicate at a runtime boundary (an `any`, a two-step cast, a value out of a queue). */
export function isSourceCredential(value: unknown): value is SourceCredential {
  return SourceCredentialValue.holds(value);
}

/** The runtime half of the invariant. Fail closed: a forged credential never reaches a request. */
export function requireSourceCredential(value: unknown): SourceCredential {
  if (!isSourceCredential(value)) {
    throw new SourceCredentialError(
      "a SourceCredential was required and the value is not one — refusing to authorize a Source request",
    );
  }
  return value;
}

/**
 * ⚠ **The only read of a credential's plaintext.** `test/source-credential.test.ts` asserts that
 * exactly one file under `src/` calls it — `modules/ingestion/credential-authorizer.ts` — and the
 * build goes red the day a second one does.
 */
export function revealSourceSecret(credential: SourceCredential): string {
  return SourceCredentialValue.secretOf(requireSourceCredential(credential));
}
