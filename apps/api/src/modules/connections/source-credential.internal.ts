/**
 * ⚠ **The constructor of `SourceCredential`. Two files may import this one, and no others:**
 *
 * - [`source-credential.ts`](./source-credential.ts) — the production door, reached only through
 *   `mintSourceCredentialFromStore`, which the credential store calls after it has decrypted a row.
 * - [`source-credential.testing.ts`](./source-credential.testing.ts) — the one test door.
 *
 * That rule is not a convention: `apps/api/test/source-credential.test.ts` greps `src/` and fails
 * the build if a third file imports this module. It is the same arrangement — and the same file
 * layout — as `platform/db/scope/vault-scope.internal.ts`, for the same reason: *who can produce
 * one* is then a one-line answer a reviewer can verify, rather than a claim.
 *
 * The class is exported as a **value** here and re-exported as a **type only** from
 * `source-credential.ts`, so `new SourceCredential(...)` elsewhere is not a lint failure but a type
 * error: the name has no value binding outside this file's two importers.
 */

const SOURCE_CREDENTIAL_BRAND = "moat8:SourceCredential";

/** Which `AuthKind` produced a credential. The runtime derives renewal behaviour from it. */
export type CredentialKind =
  | "oauth2-refresh"
  | "oauth2-access-only"
  | "apiKey"
  | "session"
  | "directConn"
  | "telegramPairing";

/**
 * One live Source secret, as a value the Source Runtime holds and **nothing else does**.
 *
 * Two private fields, and they buy two different things:
 *
 * - `#brand` makes the type **nominal**. `{ secret: "…" } as SourceCredential` does not compile,
 *   because a plain object provably has no `#brand`. (`as unknown as SourceCredential` still does —
 *   TypeScript has no defence against a deliberate two-step lie, exactly as
 *   `platform/db/scope/` says of `VaultScope` — which is why `requireSourceCredential` re-checks at
 *   the runtime boundary.)
 * - `#secret` makes the plaintext **unreachable by property access**. There is no getter, no
 *   `toJSON`, and `toString` says nothing. The only way out is `SourceCredentialValue.secretOf`,
 *   which is a static on this class and therefore constrained by who may import this file.
 *
 * Neither field is what makes an Extractor unable to obtain a credential — that is structural, and
 * it is that the Extractor is handed a `SourceSession` whose type graph contains no
 * `SourceCredential` at all [`modules/ingestion/source-session.ts`, and the reachability test in
 * `test/extractor-cannot-reach-a-secret.test.ts`]. These two fields are the belt: they make the
 * accidental leak — a credential in a log line, a credential serialised into an error body — not
 * expressible either.
 */
export class SourceCredentialValue {
  readonly #brand: string = SOURCE_CREDENTIAL_BRAND;
  readonly #secret: string;

  readonly kind: CredentialKind;
  readonly connectionId: string;
  /** What the provider said about the access token's lifetime, or `undefined` if it said nothing. */
  readonly expiresAt: Date | undefined;

  constructor(input: {
    readonly kind: CredentialKind;
    readonly connectionId: string;
    readonly secret: string;
    readonly expiresAt: Date | undefined;
  }) {
    this.#secret = input.secret;
    this.kind = input.kind;
    this.connectionId = input.connectionId;
    this.expiresAt = input.expiresAt;
    Object.freeze(this);
  }

  /** So a credential in a log line or an error message reads as one, and never as its contents. */
  toString(): string {
    return `SourceCredential(${this.kind} for connection ${this.connectionId})`;
  }

  /**
   * Refuses to be serialised. `JSON.stringify` on an object holding a credential would otherwise
   * emit `{}` today and whatever a future field is called tomorrow; throwing here means the day
   * somebody puts a credential inside a response body or a log payload, the test that covers that
   * path fails instead of the secret shipping.
   */
  toJSON(): never {
    throw new TypeError("a SourceCredential must not be serialised — it is held by the Source Runtime and nowhere else");
  }

  /** Structural check used by `isSourceCredential`; `#brand` access throws for anything else. */
  static holds(value: unknown): value is SourceCredentialValue {
    return value instanceof SourceCredentialValue && value.#brand === SOURCE_CREDENTIAL_BRAND;
  }

  /**
   * ⚠ **The only read of the plaintext in this codebase.** Re-exported as `revealSourceSecret` from
   * `source-credential.ts`, and `test/source-credential.test.ts` asserts exactly one file under
   * `src/` calls it: `modules/ingestion/credential-authorizer.ts`, which turns a credential into a
   * request-signing closure and hands the *closure* to the transport.
   */
  static secretOf(credential: SourceCredentialValue): string {
    return credential.#secret;
  }
}
