import { describe, expect, it } from "vitest";
import { SealedCookieError, constantTimeEquals, seal, unseal } from "../src/platform/http/sealed-cookie.js";

/**
 * The sign-in cookie is **sealed**, not signed. It carries the PKCE
 * `code_verifier`, whose entire property is that only the client that started the flow knows it —
 * a signed-but-readable cookie would hand it to anything that can read the jar.
 */

const SECRET = "a-session-secret-that-is-long-enough-for-the-config";
const PAYLOAD = { state: "the-state", codeVerifier: "the-verifier", expiresAt: 1_800_000_000_000 };

describe("seal / unseal", () => {
  it("round-trips a payload", () => {
    expect(unseal(seal(PAYLOAD, SECRET), SECRET)).toEqual(PAYLOAD);
  });

  it("does not leak the payload into the cookie value", () => {
    const sealed = seal(PAYLOAD, SECRET);

    expect(sealed).not.toContain("the-verifier");
    expect(sealed).not.toContain("the-state");
    expect(Buffer.from(sealed, "base64url").toString("utf8")).not.toContain("the-verifier");
  });

  it("produces a different ciphertext every time — the IV is fresh per seal", () => {
    expect(seal(PAYLOAD, SECRET)).not.toBe(seal(PAYLOAD, SECRET));
  });

  it("refuses a cookie sealed with another key", () => {
    const sealed = seal(PAYLOAD, SECRET);

    expect(() => unseal(sealed, `${SECRET}-different`)).toThrow(SealedCookieError);
  });

  it("refuses a tampered ciphertext — GCM authenticates as well as encrypts", () => {
    const [version, iv, tag, ciphertext] = seal(PAYLOAD, SECRET).split(".");
    const flipped = Buffer.from(ciphertext ?? "", "base64url");
    flipped[0] = (flipped[0] ?? 0) ^ 0xff;

    expect(() => unseal([version, iv, tag, flipped.toString("base64url")].join("."), SECRET)).toThrow(
      SealedCookieError,
    );
  });

  it("refuses a missing, empty, malformed or wrong-version cookie", () => {
    expect(() => unseal(undefined, SECRET)).toThrow(SealedCookieError);
    expect(() => unseal("", SECRET)).toThrow(SealedCookieError);
    expect(() => unseal("not-a-sealed-cookie", SECRET)).toThrow(SealedCookieError);
    const sealed = seal(PAYLOAD, SECRET);
    expect(() => unseal(sealed.replace(/^v1\./, "v2."), SECRET)).toThrow(SealedCookieError);
  });

  it("refuses to seal with no SESSION_SECRET — there is no generated fallback key", () => {
    // A per-process ephemeral key would make a broken configuration look like a
    // working one, which is precisely the failure mode "no generated fallback" exists to stop.
    expect(() => seal(PAYLOAD, undefined)).toThrow(/SESSION_SECRET/);
  });
});

describe("constantTimeEquals", () => {
  it("compares equal and unequal values of the same length", () => {
    expect(constantTimeEquals("abcdef", "abcdef")).toBe(true);
    expect(constantTimeEquals("abcdef", "abcdeg")).toBe(false);
  });

  it("returns false rather than throwing on differing lengths", () => {
    expect(constantTimeEquals("abc", "abcdef")).toBe(false);
    expect(constantTimeEquals("", "a")).toBe(false);
  });
});
