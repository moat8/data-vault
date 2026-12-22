import { X509Certificate, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MAX_CA_BYTES, splitCertificateAuthorities, sslOptionsFor } from "../src/modules/ingestion/sql-tls.js";
import { asTrustedCertificate, mintCertificateAuthority, syntheticProviderBundle } from "./support/mint-certificate.js";

/**
 * **Four TLS modes from two fields, never an `sslmode` string**, and
 * **the pasted CA, split into blocks before anything parses it**. Pure functions; the
 * handshakes against real certificates are `sql-opener.test.ts`'s (a stub) and
 * `integration/database-tls.test.ts`'s (the customer PostgreSQL).
 */

const CA = mintCertificateAuthority("Customer Test CA").certificate;

describe("sslOptionsFor", () => {
  it("verify-full: verification written out, the CA when pasted, SNI for a typed name", () => {
    expect(sslOptionsFor({ mode: "verify-full" }, "db.customer.test")).toEqual({
      rejectUnauthorized: true,
      servername: "db.customer.test",
    });
    expect(sslOptionsFor({ mode: "verify-full", ca: CA }, "db.customer.test")).toEqual({
      rejectUnauthorized: true,
      ca: [CA],
      servername: "db.customer.test",
    });
  });

  it("verify-ca: the chain is checked and the name is not", () => {
    const defaults = sslOptionsFor({ mode: "verify-ca" }, "db.customer.test");
    expect(defaults).toMatchObject({ rejectUnauthorized: true, servername: "db.customer.test" });
    expect(defaults).not.toHaveProperty("ca");
    expect(defaults && defaults.checkServerIdentity?.("db.customer.test", {} as never)).toBeUndefined();
    const options = sslOptionsFor({ mode: "verify-ca", ca: CA }, "db.customer.test");
    expect(options).toMatchObject({ rejectUnauthorized: true, ca: [CA], servername: "db.customer.test" });
    expect(options && options.checkServerIdentity?.("db.customer.test", {} as never)).toBeUndefined();
  });

  it("encrypt: no verification, still SNI — a provider routes on it", () => {
    expect(sslOptionsFor({ mode: "encrypt" }, "ep-synthetic.neon.test")).toEqual({
      rejectUnauthorized: false,
      servername: "ep-synthetic.neon.test",
    });
  });

  it("off: no TLS at all", () => {
    expect(sslOptionsFor({ mode: "off" }, "db.customer.test")).toBe(false);
  });

  it("a typed IP: `host` for the identity check and no `servername`, IPv6 included", () => {
    expect(sslOptionsFor({ mode: "verify-full", ca: CA }, "127.0.0.1")).toEqual({ rejectUnauthorized: true, ca: [CA], host: "127.0.0.1" });
    expect(sslOptionsFor({ mode: "encrypt" }, "2001:db8::5")).toEqual({ rejectUnauthorized: false, host: "2001:db8::5" });
  });

  it("sends the typed name as the guard judged it — lower-cased, one trailing dot stripped", () => {
    expect(sslOptionsFor({ mode: "verify-full" }, "DB.Customer.Test.")).toMatchObject({ servername: "db.customer.test" });
  });

  it("splits a pasted bundle into one entry per certificate", () => {
    const second = mintCertificateAuthority("Second Test CA").certificate;
    expect(sslOptionsFor({ mode: "verify-full", ca: `${CA}${second}` }, "db.customer.test")).toMatchObject({ ca: [CA, second] });
  });
});

describe("splitCertificateAuthorities", () => {
  const second = mintCertificateAuthority("Second Test CA").certificate;

  it("accepts one or more CERTIFICATE blocks, CRLF and leading text included", () => {
    const pasted = `Bundle for the synthetic provider\r\n${CA.replaceAll("\n", "\r\n")}\r\n${second}`;
    const result = splitCertificateAuthorities(pasted);
    expect(result).toEqual({ ok: true, certificates: [CA, second] });
    if (result.ok) expect(result.certificates.map((pem) => new X509Certificate(pem).subject)).toEqual(["CN=Customer Test CA", "CN=Second Test CA"]);
  });

  it("accepts a TRUSTED CERTIFICATE block and hands it on as a plain certificate", () => {
    expect(splitCertificateAuthorities(asTrustedCertificate(CA))).toEqual({ ok: true, certificates: [CA] });
  });

  it("refuses a private key after a good block, which a parser of the whole paste would have let through", () => {
    const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    expect(splitCertificateAuthorities(`${CA}${key}`)).toEqual({ ok: false, reason: "private_key" });
  });

  it("refuses garbage after a good block, and a certificate block that does not parse", () => {
    expect(splitCertificateAuthorities(`${CA}-----BEGIN CERTIFICATE-----\nbm90IGEgY2VydA==\n-----END CERTIFICATE-----\n`)).toEqual({
      ok: false,
      reason: "not_a_certificate",
    });
    expect(splitCertificateAuthorities(`${CA}-----BEGIN X509 CRL-----\nAAAA\n-----END X509 CRL-----\n`)).toEqual({
      ok: false,
      reason: "not_a_certificate",
    });
  });

  it("refuses a paste with no certificate in it", () => {
    expect(splitCertificateAuthorities("just some words")).toEqual({ ok: false, reason: "no_certificate" });
    expect(splitCertificateAuthorities("")).toEqual({ ok: false, reason: "no_certificate" });
  });

  describe("the RDS-shaped bundle — 108 roots of three key types, in its size class", () => {
    // AWS's `global-bundle.pem`: 108 certificates, 165 KB. Synthetic, the same count and size class.
    const bundle = syntheticProviderBundle();

    it("is accepted whole, one entry per certificate, the subjects in order", () => {
      expect(Buffer.byteLength(bundle.pem)).toBeGreaterThan(150_000);
      expect(Buffer.byteLength(bundle.pem)).toBeLessThan(MAX_CA_BYTES);
      const result = splitCertificateAuthorities(bundle.pem);
      expect(result.ok && result.certificates.length).toBe(108);
      if (result.ok) {
        const commonNames = result.certificates.map((pem) => new X509Certificate(pem).subject.split("\n").at(-1));
        expect(commonNames).toEqual(bundle.commonNames.map((commonName) => `CN=${commonName}`));
        expect(commonNames[0]).toBe("CN=Synthetic Cloud test-region-1 Root CA RSA2048 G1");
        expect(commonNames[107]).toBe("CN=Synthetic Cloud test-region-36 Root CA ECC384 G1");
      }
    });
  });

  it("refuses a paste over 256 KiB", () => {
    expect(MAX_CA_BYTES).toBe(256 * 1024);
    expect(splitCertificateAuthorities(`${CA}${" ".repeat(MAX_CA_BYTES)}`)).toEqual({ ok: false, reason: "too_large" });
  });
});
