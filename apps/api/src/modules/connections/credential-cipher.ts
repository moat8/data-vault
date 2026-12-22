import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * **The encrypt/decrypt seam for every Source secret** — one interface, one implementation reading
 * the key from config.
 *
 * The key-custody decision is deliberately **not taken here**: KMS versus a self-managed key,
 * envelope encryption, rotation and what happens when a secret will not decrypt are one policy for
 * every secret we hold, and no real credential exists in this build to choose against. What is built is the *shape* that makes the choice a substitution rather than a
 * retrofit — this interface, injected through `CREDENTIAL_CIPHER`, with every caller holding the
 * interface and nothing else.
 *
 * The test of that claim is not this comment: `test/credential-cipher.test.ts` swaps the
 * implementation for a different one and runs the same lifecycle service unchanged. A KMS
 * implementation is that swap with a network call in it.
 *
 * ## The ciphertext format, and why the context is authenticated rather than stored
 *
 * ```
 * 0x01 │ 12-byte nonce │ ciphertext │ 16-byte tag
 * ```
 *
 * AES-256-GCM, with the **Connection id and the secret's purpose as additional authenticated
 * data** — or, for the one secret that hangs off a Vault (its SSH key, purpose `vault-ssh-key`), the
 * Vault id, the subject's kind and the purpose. That last part is the property worth having: a ciphertext copied from one Connection's row
 * to another's — or from a Vault's key to a Connection's Credential, or to another Vault — fails to
 * decrypt, so a database write that moved a secret between grants is a loud failure rather than a
 * quiet cross-account token. The context is not stored in the envelope — it is supplied by the caller
 * from the row it is reading, so a forged envelope cannot name its own context.
 *
 * The leading version byte exists so a second format can coexist with the first during a
 * re-encryption, which is what any custody change will need. Nothing reads it as a branch yet;
 * `decrypt` refuses anything but `0x01`.
 *
 * ⚠ **What is deliberately *not* built here. a per-row DEK, a KEK that never leaves an HSM-backed KMS, and the wrapped DEK plus
 * its `keyRef` in a new format version.  Adding it now rather than with the envelope is the
 * point — it changes what a ciphertext *means*, and doing that later would mean re-sealing every
 * secret in flight.
 */

/**
 * **What a secret is *for*, authenticated alongside the Connection it hangs off**.
 *
 * The PKCE verifier in `oauth_states`
 * beside the credential in `credentials`. and without this label the two are **interchangeable
 * ciphertexts**. both are sealed with the same key under the same AAD, so a row swap between the
 * two tables would decrypt cleanly and a verifier would be presented to a provider as an access
 * token. The label costs one string and makes that swap a `CredentialDecryptionError`.
 *
 * It is **required**, not defaulted. A default is a value somebody forgets to override, and here
 * forgetting means the two secrets are interchangeable again for whichever caller forgot.
 */
export type ConnectionCredentialPurpose =
  | "push-registration"
  /** A Source credential: `credentials.secret_encrypted`, the document `AuthKind` writes. */
  | "source-credential"
  /** A flow's PKCE verifier: `oauth_states.code_verifier_encrypted`, ten minutes long. */
  | "pkce-verifier"
  /**
   * A person's own OAuth client, between connect start and callback: `oauth_states.client_encrypted`. Its own label, so it can be swapped for neither the verifier beside
   * it nor the Credential it is folded into.
   */
  | "oauth-client"
  /**
   * A Telegram Connection's store data key: `telegram_bots.data_key_encrypted`. Named by the Telegram store and nowhere else, so a bot's data key and its token can
   * never be swapped for each other.
   */
  | "telegram-store-key"
  /** Normalized guide metadata; never interchangeable with Source credentials or store keys. */
  | "guide-catalog";

/**
 * **The one secret that hangs off a Vault rather than a Connection**: a
 * Vault's SSH private key, `vault_ssh_keys.private_key_encrypted`. One key pair per Vault, the same on
 * every tunnelled Connection in it, so no Connection id could name it. Named by
 * `vault-ssh-key-opener.ts` and nowhere else — the one file that seals and opens it.
 */
export type VaultCredentialPurpose = "vault-ssh-key";

/** A secret attached to one Connection — every secret there was before the Vault's SSH key. */
export interface ConnectionCredentialContext {
  /** The Connection this secret is attached to. Authenticated, never stored inside the envelope. */
  readonly connectionId: string;
  /** Which of this Connection's secrets this is. Authenticated, never stored. */
  readonly purpose: ConnectionCredentialPurpose;
}

/** A secret attached to a Vault. Discriminated by its purpose. */
export interface VaultCredentialContext {
  /** The Vault this secret belongs to. Authenticated, never stored inside the envelope. */
  readonly vaultId: string;
  readonly purpose: VaultCredentialPurpose;
}

/**
 * What a cipher is given about *where* the secret lives, so the ciphertext cannot be moved.
 *
 * Two arms, told apart by `purpose`. ⚠ The Connection arm's additional data is **byte-identical** to
 * what it was when this was a single interface — every stored Credential is sealed under it — and the
 * Vault arm's has a third field naming the subject's kind, so the two can never produce the same
 * bytes [`credentialAdditionalData`].
 */
export interface ProviderCredentialContext {
  readonly purpose: "oauth-provider-state";
  readonly model: string;
  readonly idHash: string;
}
export type CredentialContext = ConnectionCredentialContext | VaultCredentialContext | ProviderCredentialContext;

/** Whose secret this is, for an error message: the Connection's id or the Vault's. */
function subjectOf(context: CredentialContext): string {
  if (context.purpose === "oauth-provider-state") return `provider ${context.model} ${context.idHash}`;
  return context.purpose === "vault-ssh-key" ? `vault ${context.vaultId}` : `connection ${context.connectionId}`;
}

export interface CredentialCipher {
  /** Seals a plaintext secret. The returned bytes are what `credentials.secret_encrypted` holds. */
  encrypt(plaintext: string, context: CredentialContext): Promise<Uint8Array>;
  /** Opens one. Throws `CredentialDecryptionError` for a wrong key, a wrong context or tampering. */
  decrypt(sealed: Uint8Array, context: CredentialContext): Promise<string>;
}

/**
 * The DI token. Callers inject the **interface**; this is the only name that knows an implementation
 * exists, and `connections.module.ts` is the only file that binds it.
 */
export const CREDENTIAL_CIPHER = Symbol.for("moat8:CredentialCipher");

/**
 * Every failure of `decrypt` is this one error, with no detail about *which* check failed.
 * Distinguishing "wrong key" from "wrong context" from "tampered tag" would be a padding-oracle in
 * prose form; the operator gets the Connection id — or, for a Vault's SSH key, the Vault id — which is
 * what an incident needs.
 */
export class CredentialDecryptionError extends Error {
  constructor(context: CredentialContext) {
    super(`a stored credential for ${subjectOf(context)} could not be decrypted`);
    this.name = "CredentialDecryptionError";
  }
}

const FORMAT_VERSION = 0x01;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const MIN_SEALED_BYTES = 1 + NONCE_BYTES + TAG_BYTES;

/**
 * Derives the 32-byte AES key from the configured secret.
 *
 * `CREDENTIAL_ENCRYPTION_KEY` is validated as "at least 32 characters" [`platform/config`], which
 * is a *passphrase* constraint rather than a key one, so it is run through HKDF-SHA256 with a fixed
 * `info` label instead of being used as key material directly. Two consequences worth stating: an
 * operator who supplies 32 ASCII characters gets a full-entropy-shaped key rather than 32 bytes of
 * text, and the `info` label domain-separates this key from any other use of the same secret — so a
 * later `SESSION_SECRET`-style reuse cannot produce the same key by accident.
 */
function deriveKey(secret: string): Uint8Array {
  return new Uint8Array(hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.alloc(0), "moat8:credential:v1", KEY_BYTES));
}

/**
 * The AAD, built from the context and **never from the envelope**.
 *
 * ⚠ **Length-prefixed, and the format version is bound into it.** It used to be the two fields
 * joined by a space — a delimiter and a hope. No collision is possible *today*, because the purposes
 * are a closed suffix-free set and a Connection id is a UUID; but the whole job of an AAD is to say
 * exactly one thing, and a concatenation says one thing only for as long as nobody adds a value
 * containing the separator. A context of id `a` with purpose `b c` and one of id `a b` with purpose
 * `c` produce the *same* string; with a 32-bit length in front of each field they are different
 * bytes, and no third purpose can reintroduce the question.
 *
 * The **format version byte** is bound in for the reason the file header states and did not act on:
 * the header promises a future `0x02` envelope, and a version that lives
 * only in the envelope is a version an attacker could relabel — a `0x02` ciphertext presented as
 * `0x01` would be a decision taken outside the authenticated data. It costs nothing now and would
 * cost a re-seal of every secret in flight later.
 *
 * **No deployment holds a `0x01` ciphertext.** The connect path has never run outside this
 * repository, and a developer's `credentials` and `oauth_states` rows are re-made by connecting
 * again — so this changes what a ciphertext means with no migration behind it, deliberately, and
 * that window closes the moment a real credential exists.
 *
 * Exported so the property can be tested *as* a property [`test/credential-cipher.test.ts`], rather
 * than only through a round trip that would have passed either way.
 */
export function credentialAdditionalData(context: CredentialContext, version: number = FORMAT_VERSION): Buffer {
  // ⚠ The Vault arm carries **three** fields and names its subject's kind; every Connection arm carries
  // two, exactly as before the union existed. Changing the second line
  // re-labels every stored Credential, and `test/credential-cipher.test.ts` pins ciphertexts sealed
  // before the Vault arm to catch it.
  if (context.purpose === "oauth-provider-state") {
    return lengthPrefixedAdditionalData(version, ["oauth-provider-state", context.model, context.idHash]);
  }
  if (context.purpose === "vault-ssh-key") {
    return lengthPrefixedAdditionalData(version, ["vault", context.vaultId, context.purpose]);
  }
  return lengthPrefixedAdditionalData(version, [context.connectionId, context.purpose]);
}

/**
 * **The AAD rule itself, for any list of fields**: the format version byte, then each field as a
 * 32-bit big-endian byte length and its UTF-8 bytes.
 *
 * {@link credentialAdditionalData} is its two-field case; the Telegram store binds its rows with four
 * (`telegram-store-cipher.ts`). One function, so the two can never disagree about what makes two
 * contexts different bytes.
 */
export function lengthPrefixedAdditionalData(version: number, fields: readonly string[]): Buffer {
  const chunks: Buffer[] = [Buffer.from([version])];
  for (const field of fields) {
    const bytes = Buffer.from(field, "utf8");
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    chunks.push(length, bytes);
  }
  return Buffer.concat(chunks);
}

/**
 * The one implementation in this build. Node's own AES-256-GCM, key from config.
 *
 * It takes the key as a **provider function** rather than a string, and derives on first use —
 * exactly as `ObjectStorageService` constructs its bucket lazily [`platform/storage/storage.module
 * .ts`], and for the same reason. All four entrypoints share one module graph, and L0a's criterion
 * is that `GET /health` answers `200` while touching no infrastructure. A cipher that demanded a key
 * at construction would move that failure to *boot*, so a development process with no
 * `CREDENTIAL_ENCRYPTION_KEY` could not start at all — and outside development `platform/config` has
 * already refused the boot, so the strict check would be buying nothing where it matters and costing
 * everything where it does not. The failure lands on the first component that actually seals a
 * secret, with a message naming the variable.
 */
export class AesGcmCredentialCipher implements CredentialCipher {
  readonly #secretOf: () => string | undefined;
  #key: Uint8Array | undefined;

  constructor(secretOf: (() => string | undefined) | string) {
    this.#secretOf = typeof secretOf === "string" ? () => secretOf : secretOf;
  }

  #keyBytes(): Uint8Array {
    if (this.#key) return this.#key;
    const secret = this.#secretOf();
    if (!secret || secret.length < 32) {
      throw new Error(
        "CREDENTIAL_ENCRYPTION_KEY is not set (or is shorter than 32 characters), and something asked to seal " +
          "or open a Source credential — see platform/config.",
      );
    }
    this.#key = deriveKey(secret);
    return this.#key;
  }

  async encrypt(plaintext: string, context: CredentialContext): Promise<Uint8Array> {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.#keyBytes(), nonce);
    cipher.setAAD(credentialAdditionalData(context));
    const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return new Uint8Array(Buffer.concat([Buffer.from([FORMAT_VERSION]), nonce, body, tag]));
  }

  async decrypt(sealed: Uint8Array, context: CredentialContext): Promise<string> {
    // Resolved **before** the try: "there is no key configured" is an operator error and must not
    // be swallowed into `CredentialDecryptionError`, which says the opposite — that the key is fine
    // and the ciphertext is not.
    const key = this.#keyBytes();
    if (sealed.length < MIN_SEALED_BYTES) throw new CredentialDecryptionError(context);
    const bytes = Buffer.from(sealed);
    // `timingSafeEqual` on a one-byte version is theatre, so this is a plain comparison — the
    // version is not a secret and a mismatch is a format error, not an authentication one.
    if (bytes[0] !== FORMAT_VERSION) throw new CredentialDecryptionError(context);

    const nonce = bytes.subarray(1, 1 + NONCE_BYTES);
    const tag = bytes.subarray(bytes.length - TAG_BYTES);
    const body = bytes.subarray(1 + NONCE_BYTES, bytes.length - TAG_BYTES);

    try {
      const decipher = createDecipheriv("aes-256-gcm", key, nonce);
      decipher.setAAD(credentialAdditionalData(context));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
    } catch {
      throw new CredentialDecryptionError(context);
    }
  }
}

/**
 * Whether two sealed blobs are byte-identical, in constant time.
 *
 * ⚠ **Nothing in `src/` calls it, and the doc that used to stand here claimed the reconnect path
 * did** — *"is this the credential we already hold?"*. It does not ask: `ConnectionLifecycleService
 * .reconnect` attaches unconditionally, and `CredentialStore.attach` replaces whatever was there.
 * That is deliberate rather than an oversight — a reconnect exists precisely because the held
 * credential is dead or narrower than the new one, so a write it could skip is a write it should
 * not skip.
 *
 * It is kept because the property it states is worth having stated: two seals of the *same*
 * plaintext are never byte-identical, since the nonce is fresh per `encrypt`. Its only caller is
 * `test/credential-cipher.test.ts`, which uses it to assert exactly that — so if a future caller
 * ever does want "did this change?", the answer is that this function cannot tell them, and they
 * want a comparison of plaintexts.
 */
export function sealedEquals(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
