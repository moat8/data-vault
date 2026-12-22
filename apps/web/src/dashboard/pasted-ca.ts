import { type DatabaseCaRefusal, MAX_DATABASE_CA_BYTES } from "@moat8/contract";

/**
 * **A pasted CA, read at the field before it is sent**.
 *
 * The server is the judge (`apps/api`'s `splitCertificateAuthorities` in `sql-tls.ts`): it splits the
 * paste into PEM blocks and parses every one as an X.509 certificate, so a private key or a garbage
 * block after a good one never reaches a TLS context. This is the browser's floor under it, with the
 * contract's same four reasons, so the person reads *which* mistake at the field instead of a generic
 * refusal after a round trip:
 *
 * - `too_large` — over the contract's ceiling (AWS's whole bundle fits);
 * - `no_certificate` — no complete PEM block at all;
 * - `private_key` — any `… PRIVATE KEY` block, anywhere in the paste;
 * - `not_a_certificate` — a block of another kind, or a certificate block whose body is not base64 of
 *   one DER `SEQUENCE` exactly as long as it says. That is all a browser checks without an X.509
 *   parser; what passes here and is still not a certificate is the server's `400`.
 *
 * CRLF and text around the blocks are accepted, as the server accepts them. Nothing is re-encoded
 * here: the paste is sent as typed, and the server seals the certificates it read.
 */

export type ReadPastedCa = { readonly ok: true } | { readonly ok: false; readonly reason: DatabaseCaRefusal };

const PEM_BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/g;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export function readPastedCa(pasted: string): ReadPastedCa {
  if (new TextEncoder().encode(pasted).length > MAX_DATABASE_CA_BYTES) return { ok: false, reason: "too_large" };
  const blocks = [...pasted.matchAll(PEM_BLOCK)];
  if (blocks.some(([, label = ""]) => label.includes("PRIVATE KEY"))) return { ok: false, reason: "private_key" };
  if (blocks.length === 0) return { ok: false, reason: "no_certificate" };
  for (const [, label = "", body = ""] of blocks) {
    if (label !== "CERTIFICATE" && label !== "TRUSTED CERTIFICATE") return { ok: false, reason: "not_a_certificate" };
    if (!isOneDerSequence(body.replace(/\s+/g, ""), label === "TRUSTED CERTIFICATE")) return { ok: false, reason: "not_a_certificate" };
  }
  return { ok: true };
}

/**
 * Whether `base64` decodes to one DER `SEQUENCE` whose declared length is the whole of it — or, for
 * OpenSSL's `TRUSTED CERTIFICATE`, whose trust settings follow the certificate, at most the whole.
 */
function isOneDerSequence(base64: string, trailerAllowed: boolean): boolean {
  if (!BASE64.test(base64)) return false;
  let der: string;
  try {
    der = atob(base64);
  } catch {
    return false;
  }
  if (der.charCodeAt(0) !== 0x30 || der.length < 2) return false;
  const first = der.charCodeAt(1);
  let total: number;
  if (first < 0x80) {
    total = 2 + first;
  } else {
    const octets = first & 0x7f;
    if (octets === 0 || octets > 4 || der.length < 2 + octets) return false;
    let size = 0;
    for (let at = 0; at < octets; at++) size = size * 256 + der.charCodeAt(2 + at);
    total = 2 + octets + size;
  }
  return trailerAllowed ? total <= der.length : total === der.length;
}
