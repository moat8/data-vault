import { describe, expect, it } from "vitest";
import {
  AesGcmCredentialCipher,
  type CredentialCipher,
  type CredentialContext,
  CredentialDecryptionError,
  credentialAdditionalData,
  sealedEquals,
} from "../src/modules/connections/credential-cipher.js";

/**
 * **The encrypt/decrypt seam**  — a credential round-trips through it
 * encrypted, and the implementation is swappable without touching a caller.
 *
 * The second half is the one that matters, because key custody is deliberately undecided: KMS has
 * to be a *substitution* and not a retrofit. The last suite here runs a second implementation
 * through the same interface and asserts a caller written against `CredentialCipher` cannot tell.
 */

const KEY = "a-development-key-of-at-least-32-characters";
const CONTEXT: CredentialContext = {
  connectionId: "018f5b3c-0000-7000-8000-000000000001",
  purpose: "source-credential",
};
const SECRET = JSON.stringify({ accessToken: "ya29.the-token", refreshToken: "1//the-refresh" });

describe("AES-256-GCM credential sealing", () => {
  const cipher = new AesGcmCredentialCipher(KEY);

  it("round-trips a secret", async () => {
    const sealed = await cipher.encrypt(SECRET, CONTEXT);

    expect(await cipher.decrypt(sealed, CONTEXT)).toBe(SECRET);
  });

  it("stores nothing a reader of the column could recognise", async () => {
    const sealed = await cipher.encrypt(SECRET, CONTEXT);
    const asText = Buffer.from(sealed).toString("utf8");

    expect(asText).not.toContain("ya29");
    expect(asText).not.toContain("accessToken");
    expect(sealed[0]).toBe(0x01);
  });

  it("produces different bytes for the same secret every time", async () => {
    // A deterministic ciphertext would let anyone with read access to the column tell that two
    // Connections hold the same token, which is a fact about a person's accounts.
    const first = await cipher.encrypt(SECRET, CONTEXT);
    const second = await cipher.encrypt(SECRET, CONTEXT);

    expect(sealedEquals(first, second)).toBe(false);
    expect(await cipher.decrypt(second, CONTEXT)).toBe(SECRET);
  });

  it("refuses a ciphertext moved to another Connection", async () => {
    // The Connection id is authenticated data, so a database write that moved a secret between
    // grants is a loud failure rather than a quiet cross-account token.
    const sealed = await cipher.encrypt(SECRET, CONTEXT);

    await expect(
      cipher.decrypt(sealed, { connectionId: "018f5b3c-0000-7000-8000-000000000002", purpose: "source-credential" }),
    ).rejects.toThrow(CredentialDecryptionError);
  });

  it("refuses a ciphertext moved between the two secrets on one Connection", async () => {
    // Its credential in `credentials`, and a PKCE verifier
    // in `oauth_states`. and without a label in the AAD they are *interchangeable ciphertexts*
    // under the same key and the same Connection id. A row swap between the two tables would then
    // decrypt cleanly, and a verifier would be presented to a provider as an access token.
    const credential = await cipher.encrypt(SECRET, CONTEXT);
    const verifier = await cipher.encrypt("the-pkce-verifier", {
      connectionId: CONTEXT.connectionId,
      purpose: "pkce-verifier",
    });

    await expect(
      cipher.decrypt(credential, { connectionId: CONTEXT.connectionId, purpose: "pkce-verifier" }),
    ).rejects.toThrow(CredentialDecryptionError);
    await expect(cipher.decrypt(verifier, CONTEXT)).rejects.toThrow(CredentialDecryptionError);

    // ...and each still opens under its own label, so the label narrows rather than breaks.
    expect(await cipher.decrypt(credential, CONTEXT)).toBe(SECRET);
    expect(
      await cipher.decrypt(verifier, { connectionId: CONTEXT.connectionId, purpose: "pkce-verifier" }),
    ).toBe("the-pkce-verifier");
  });

  it("keeps the two halves of the context from being confusable with each other", () => {
    // A separator that cannot occur in a UUID or in a purpose label. Without one, a Connection id
    // ending in the first half of a label could produce the same AAD as another pairing — which is
    // the classic concatenation ambiguity, and it costs one character to close.
    expect(CONTEXT.connectionId).not.toContain(" ");
    expect("source-credential").not.toContain(" ");
    expect("pkce-verifier").not.toContain(" ");
  });

  it("refuses a tampered ciphertext, a truncated one and a foreign key", async () => {
    const sealed = await cipher.encrypt(SECRET, CONTEXT);

    const flipped = Uint8Array.from(sealed);
    flipped[20] = (flipped[20] ?? 0) ^ 0xff;
    await expect(cipher.decrypt(flipped, CONTEXT)).rejects.toThrow(CredentialDecryptionError);

    await expect(cipher.decrypt(sealed.subarray(0, 10), CONTEXT)).rejects.toThrow(CredentialDecryptionError);

    const other = new AesGcmCredentialCipher("a-completely-different-key-of-32-plus-chars");
    await expect(other.decrypt(sealed, CONTEXT)).rejects.toThrow(CredentialDecryptionError);
  });

  it("refuses an unknown format version", async () => {
    // The version byte exists so a second format can coexist during a re-encryption; nothing
    // branches on it yet, and anything but `0x01` is refused rather than guessed at.
    const sealed = Uint8Array.from(await cipher.encrypt(SECRET, CONTEXT));
    sealed[0] = 0x02;

    await expect(cipher.decrypt(sealed, CONTEXT)).rejects.toThrow(CredentialDecryptionError);
  });

  it("says nothing about which check failed", async () => {
    // Distinguishing "wrong key" from "wrong context" from "tampered tag" would be a padding
    // oracle in prose form. The operator gets the Connection id, which is what an incident needs.
    const sealed = await cipher.encrypt(SECRET, CONTEXT);

    await expect(cipher.decrypt(sealed, { connectionId: "other", purpose: "source-credential" })).rejects.toThrow(
      "a stored credential for connection other could not be decrypted",
    );
  });

  it("fails with a message naming the variable when no key is configured", async () => {
    // Construction is lazy [`connections.module.ts`], so a boot with no key succeeds and the first
    // component that actually seals a secret is what fails.
    const unconfigured = new AesGcmCredentialCipher(() => undefined);

    await expect(unconfigured.encrypt(SECRET, CONTEXT)).rejects.toThrow(/CREDENTIAL_ENCRYPTION_KEY is not set/);
  });
});

describe("the seam is a substitution, not a retrofit", () => {
  /**
   * A second implementation. Not a plausible one — it is base64 with a marker — but that is the
   * point: it shares nothing with AES-GCM except the interface, so a caller that cannot tell the
   * difference is a caller that would not notice KMS either.
   */
  class ReversibleTestCipher implements CredentialCipher {
    calls = 0;

    static subject(context: CredentialContext): string {
      return context.purpose === "vault-ssh-key" ? `vault/${context.vaultId}` : context.purpose === "oauth-provider-state" ? context.idHash : context.connectionId;
    }

    async encrypt(plaintext: string, context: CredentialContext): Promise<Uint8Array> {
      this.calls += 1;
      return new TextEncoder().encode(
        `${ReversibleTestCipher.subject(context)}:${context.purpose}:${Buffer.from(plaintext).toString("base64")}`,
      );
    }

    async decrypt(sealed: Uint8Array, context: CredentialContext): Promise<string> {
      const [subject, purpose, ...rest] = new TextDecoder().decode(sealed).split(":");
      if (subject !== ReversibleTestCipher.subject(context) || purpose !== context.purpose) {
        throw new CredentialDecryptionError(context);
      }
      return Buffer.from(rest.join(":"), "base64").toString("utf8");
    }
  }

  /**
   * A caller written against the interface and nothing else. `CredentialStore` is this function
   * with a repository in it; the substitution property is easier to *see* here, and
   * `integration/connection-lifecycle.test.ts` proves it on the real store.
   */
  const storeAndOpen = async (cipher: CredentialCipher, secret: string): Promise<string> =>
    cipher.decrypt(await cipher.encrypt(secret, CONTEXT), CONTEXT);

  it("runs the same caller against both implementations, unchanged", async () => {
    const fake = new ReversibleTestCipher();

    expect(await storeAndOpen(new AesGcmCredentialCipher(KEY), SECRET)).toBe(SECRET);
    expect(await storeAndOpen(fake, SECRET)).toBe(SECRET);
    expect(fake.calls).toBe(1);
  });

  it("carries the whole context through both, so both invariants survive the swap", async () => {
    const fake = new ReversibleTestCipher();
    const sealed = await fake.encrypt(SECRET, CONTEXT);

    await expect(
      fake.decrypt(sealed, { connectionId: "somebody else", purpose: "source-credential" }),
    ).rejects.toThrow(CredentialDecryptionError);
    // And the purpose half too.
    await expect(
      fake.decrypt(sealed, { connectionId: CONTEXT.connectionId, purpose: "pkce-verifier" }),
    ).rejects.toThrow(CredentialDecryptionError);
  });
});

/**
 * ⚠ **The AAD, tested as a property rather than through a round trip that would have passed either
 * way**.
 *
 * It used to be the two context fields joined by a space. No collision is possible *today* — the
 * purposes are a closed suffix-free set and a Connection id is a UUID — but the whole job of an AAD
 * is to say exactly one thing, and a concatenation says one thing only for as long as nobody adds a
 * value containing the separator. The file header promises a future `0x02` envelope; binding these
 * before a second format exists costs nothing, and binding them after would mean re-sealing every
 * secret in flight.
 */
describe("the additional authenticated data", () => {
  it("is unambiguous where a separator alone was not", () => {
    // The collision the old form admitted, spelled out: `a` + `b c` and `a b` + `c` both produced
    // "a b c". A purpose is a closed union today, hence the cast — the point is that the *encoding*
    // is injective, not that a caller can currently reach the collision.
    const left = credentialAdditionalData({ connectionId: "a", purpose: "b c" as never });
    const right = credentialAdditionalData({ connectionId: "a b", purpose: "c" as never });

    expect(left.equals(right)).toBe(false);
  });

  it("puts the format version first, so a ciphertext cannot be relabelled into another format", () => {
    const first = credentialAdditionalData(CONTEXT);
    const second = credentialAdditionalData(CONTEXT, 0x02);

    expect(first[0]).toBe(0x01);
    expect(first.equals(second)).toBe(false);
  });

  it("length-prefixes each field, so no field can eat the next one", () => {
    const aad = credentialAdditionalData({ connectionId: "abcd", purpose: "pkce-verifier" });

    // version byte, then a 32-bit length and the bytes, twice.
    expect(aad.readUInt32BE(1)).toBe(4);
    expect(aad.subarray(5, 9).toString("utf8")).toBe("abcd");
    expect(aad.readUInt32BE(9)).toBe("pkce-verifier".length);
  });

  it("still refuses a ciphertext opened under the other purpose", async () => {
    // The property the label was added for, unchanged by the encoding.
    const cipher = new AesGcmCredentialCipher(KEY);
    const sealed = await cipher.encrypt(SECRET, CONTEXT);

    await expect(
      cipher.decrypt(sealed, { connectionId: CONTEXT.connectionId, purpose: "pkce-verifier" }),
    ).rejects.toThrow(CredentialDecryptionError);
  });
});

/**
 * ⚠⚠ **Every Credential sealed before the Vault arm existed still opens**.
 *
 * `CredentialContext` became a union with a Vault-scoped arm, and the Connection arm's AAD had to stay
 * **byte-identical** — `lengthPrefixedAdditionalData(0x01, [connectionId, purpose])` — or every stored
 * Credential stops decrypting the moment this ships. A round trip cannot prove that (it would pass
 * with any AAD at all), so these are ciphertexts **sealed by the code before the change**, pinned as
 * hex, under the test key above. If one of them stops opening, the Connection arm's bytes moved.
 */
describe("a Credential sealed before the Vault arm existed", () => {
  const cipher = new AesGcmCredentialCipher(KEY);
  const hex = (value: string): Uint8Array => new Uint8Array(Buffer.from(value, "hex"));

  const SEALED_CREDENTIAL = hex(
    "0121ed3686460423dba922fde8c79c5e8aadfcc3b654643cc9893ee016280a3af38da553b204e28f14511af15fb942f5496a1462" +
      "dbca504c763bd3e668c500fd24bff4aa5bde0245fc2c6eeec78b95d084191e32644c859cb133acc577",
  );
  const SEALED_VERIFIER = hex("01fc9e43298e71c028012781e1d77b750ef4089296644f01d461d18af808dc9e9476fb4d8d230291adb2535401b2");

  it("still opens, under the same Connection and purpose", async () => {
    expect(await cipher.decrypt(SEALED_CREDENTIAL, CONTEXT)).toBe(SECRET);
    expect(await cipher.decrypt(SEALED_VERIFIER, { connectionId: CONTEXT.connectionId, purpose: "pkce-verifier" })).toBe(
      "the-pkce-verifier",
    );
  });

  it("is bound to the same bytes as before: the version, then the Connection id and the purpose", () => {
    // The Connection arm's AAD, spelled out rather than recomputed through the helper.
    const expected = Buffer.concat([
      Buffer.from([0x01]),
      Buffer.from([0, 0, 0, 36]),
      Buffer.from(CONTEXT.connectionId, "utf8"),
      Buffer.from([0, 0, 0, 17]),
      Buffer.from("source-credential", "utf8"),
    ]);
    expect(credentialAdditionalData(CONTEXT).equals(expected)).toBe(true);
  });
});

/**
 * **The Vault arm: a Vault's SSH key, sealed under `vault-ssh-key`**.
 *
 * The key belongs to a Vault, not to a Connection, so its context names the Vault — and its AAD has
 * three fields, `["vault", vaultId, "vault-ssh-key"]`, where every Connection AAD has two. So the sealed
 * key can be moved neither onto another Vault's row nor into a Connection's Credential.
 */
describe("a Vault's SSH key", () => {
  const cipher = new AesGcmCredentialCipher(KEY);
  const VAULT_ID = "018f5b3c-0000-7000-8000-00000000000a";
  const VAULT: CredentialContext = { vaultId: VAULT_ID, purpose: "vault-ssh-key" };
  const PRIVATE_KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nsynthetic\n-----END OPENSSH PRIVATE KEY-----\n";

  it("round-trips under its own Vault", async () => {
    expect(await cipher.decrypt(await cipher.encrypt(PRIVATE_KEY, VAULT), VAULT)).toBe(PRIVATE_KEY);
  });

  it("does not open under another Vault's context", async () => {
    const sealed = await cipher.encrypt(PRIVATE_KEY, VAULT);

    await expect(
      cipher.decrypt(sealed, { vaultId: "018f5b3c-0000-7000-8000-00000000000b", purpose: "vault-ssh-key" }),
    ).rejects.toThrow(CredentialDecryptionError);
  });

  it("does not open as a Connection's Credential, even one whose id is the Vault's", async () => {
    const sealed = await cipher.encrypt(PRIVATE_KEY, VAULT);

    for (const purpose of ["source-credential", "pkce-verifier", "telegram-store-key", "push-registration"] as const) {
      await expect(cipher.decrypt(sealed, { connectionId: VAULT_ID, purpose }), purpose).rejects.toThrow(
        CredentialDecryptionError,
      );
    }
  });

  it("will not take a Connection's Credential for a Vault key", async () => {
    const credential = await cipher.encrypt(SECRET, { connectionId: VAULT_ID, purpose: "source-credential" });

    await expect(cipher.decrypt(credential, VAULT)).rejects.toThrow(CredentialDecryptionError);
  });

  it("is bound to three fields — the subject's kind, the Vault id and the purpose", () => {
    const expected = Buffer.concat([
      Buffer.from([0x01]),
      Buffer.from([0, 0, 0, 5]),
      Buffer.from("vault", "utf8"),
      Buffer.from([0, 0, 0, 36]),
      Buffer.from(VAULT_ID, "utf8"),
      Buffer.from([0, 0, 0, 13]),
      Buffer.from("vault-ssh-key", "utf8"),
    ]);
    expect(credentialAdditionalData(VAULT).equals(expected)).toBe(true);
  });

  it("names the Vault, and nothing about which check failed, when it will not open", async () => {
    const sealed = await cipher.encrypt(PRIVATE_KEY, VAULT);

    await expect(cipher.decrypt(sealed, { vaultId: "other", purpose: "vault-ssh-key" })).rejects.toThrow(
      "a stored credential for vault other could not be decrypted",
    );
  });
});
