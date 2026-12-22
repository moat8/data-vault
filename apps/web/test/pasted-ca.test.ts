import { MAX_DATABASE_CA_BYTES } from "@moat8/contract";
import { describe, expect, it } from "vitest";
import { readPastedCa } from "../src/dashboard/pasted-ca.js";

/**
 * **A pasted CA, read in the browser before it is sent**. The
 * server is the judge — it parses every block as a certificate — and this is the field's own floor, so
 * the person reads which mistake it is at the field: no certificate, a private key, a block that is not
 * a certificate, or too much text. The certificates below are synthetic (a minted P-256 test CA).
 */

// A self-signed P-256 test CA, "CN=Web Test CA", minted by `apps/api/test/support/mint-certificate.ts`.
const CA = `-----BEGIN CERTIFICATE-----
MIIBbDCCARKgAwIBAgIQEXiWk4WXNDlF9E+jIcTs1DAKBggqhkjOPQQDAjAWMRQw
EgYDVQQDDAtXZWIgVGVzdCBDQTAeFw0yNjA5MTQxMzA4NTlaFw0zNjA5MTIxMzA4
NTlaMBYxFDASBgNVBAMMC1dlYiBUZXN0IENBMFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAEoTKzMM3GFb+sl0mXJm9b3qiLk1LsGhC/MZodNVGGPQ7NZwD/OpU2OlVT
HyoE7MqPBnrpgCHLw2boUDwPBYZzuqNCMEAwDwYDVR0TAQH/BAUwAwEB/zAOBgNV
HQ8BAf8EBAMCAQYwHQYDVR0OBBYEFJFBsBorlCUmg0Pd1tCxL7npiJ9vMAoGCCqG
SM49BAMCA0gAMEUCIGLlqrwsU7nPdknIJTQJN0sqe78tPcQ4vIqjYAFC3uv2AiEA
irB1z06UwiQgARduUxiF8u+BzYLalszxBkIttWjl/RQ=
-----END CERTIFICATE-----
`;

describe("readPastedCa", () => {
  it("reads one or more certificate blocks, CRLF and text around them included", () => {
    expect(readPastedCa(CA)).toEqual({ ok: true });
    expect(readPastedCa(`Bundle for the synthetic provider\r\n${CA.replaceAll("\n", "\r\n")}\r\n${CA}`)).toEqual({ ok: true });
    expect(readPastedCa(CA.replaceAll("CERTIFICATE", "TRUSTED CERTIFICATE"))).toEqual({ ok: true });
  });

  it("names a private key, anywhere in the paste", () => {
    const key = "-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg\n-----END PRIVATE KEY-----\n";
    expect(readPastedCa(key)).toEqual({ ok: false, reason: "private_key" });
    expect(readPastedCa(`${CA}${key}`)).toEqual({ ok: false, reason: "private_key" });
    expect(readPastedCa(`${CA}${key.replaceAll("PRIVATE KEY", "RSA PRIVATE KEY")}`)).toEqual({ ok: false, reason: "private_key" });
  });

  it("names a block that is not a certificate, and a certificate block holding garbage", () => {
    expect(readPastedCa(`${CA}-----BEGIN X509 CRL-----\nAAAA\n-----END X509 CRL-----\n`)).toEqual({ ok: false, reason: "not_a_certificate" });
    expect(readPastedCa(`${CA}-----BEGIN CERTIFICATE-----\nbm90IGEgY2VydA==\n-----END CERTIFICATE-----\n`)).toEqual({
      ok: false,
      reason: "not_a_certificate",
    });
    expect(readPastedCa(`${CA}-----BEGIN CERTIFICATE-----\n!!not base64!!\n-----END CERTIFICATE-----\n`)).toEqual({
      ok: false,
      reason: "not_a_certificate",
    });
  });

  it("names a paste with no certificate in it", () => {
    expect(readPastedCa("just some words")).toEqual({ ok: false, reason: "no_certificate" });
    expect(readPastedCa("-----BEGIN CERTIFICATE-----\nMIIB")).toEqual({ ok: false, reason: "no_certificate" });
  });

  it("names a paste over the contract's ceiling", () => {
    expect(readPastedCa(`${CA}${" ".repeat(MAX_DATABASE_CA_BYTES)}`)).toEqual({ ok: false, reason: "too_large" });
  });
});
