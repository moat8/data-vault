import { X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import type { ConnectionOptions } from "node:tls";
import type { DatabaseCaRefusal } from "@moat8/contract";

/**
 * **TLS for a SQL connection: four modes from two fields, and the pasted CA**. Pure functions — no socket, no document, no secret.
 *
 * ## Why an object and never an `sslmode` string
 *
 * `pg-connection-string` maps `sslmode`, and its `require` means verify-full today and "no
 * verification" in `pg` 9. So each mode is a fixed `ssl` object that `pg` hands to `tls.connect`,
 * with `rejectUnauthorized` **written out in every one**: `NODE_TLS_REJECT_UNAUTHORIZED=0` somewhere
 * in an environment cannot weaken a verifying mode when the option is explicit.
 *
 * ## The name, when we dial an address
 *
 * The opener dials the address the outbound address guard judged, never the typed name, so
 * `pg` sees an IP and would set no SNI. Hence, on every TLS mode:
 *
 * - a typed **name** → `servername` — SNI is routing, not only verification: Neon answers *"Endpoint
 *   ID is not specified"* without it;
 * - a typed **IP** → `host: <that IP>` and no `servername` (an IP is not a valid SNI name, DEP0123).
 *   `pg` merges the object into `tls.connect`'s options, so Node checks the certificate's IP SANs
 *   against it; without it Node checked the identity as `localhost`, and a trusted certificate for
 *   `localhost` was accepted for any typed IP.
 */

export type TlsMode = "verify-full" | "verify-ca" | "encrypt" | "off";

export interface TlsSettings {
  readonly mode: TlsMode;
  /** A pasted PEM: one or more certificates. Replaces Node's store for that connection. */
  readonly ca?: string | undefined;
}

/** Lower-cased, one trailing dot stripped — the name the guard judged, and the one TLS carries. */
function normalizedHost(host: string): string {
  const lower = host.toLowerCase();
  return lower.endsWith(".") ? lower.slice(0, -1) : lower;
}

/** The `ssl` value `pg` is given for one mode and one typed host; `false` is plaintext. */
export function sslOptionsFor(tls: TlsSettings, typedHost: string): ConnectionOptions | false {
  if (tls.mode === "off") return false;
  const host = normalizedHost(typedHost);
  const identity: ConnectionOptions = isIP(host) === 0 ? { servername: host } : { host };
  const ca = tls.ca === undefined ? {} : { ca: certificatesOf(tls.ca) };
  switch (tls.mode) {
    case "verify-full":
      return { rejectUnauthorized: true, ...ca, ...identity };
    case "verify-ca":
      return { rejectUnauthorized: true, ...ca, checkServerIdentity: () => undefined, ...identity };
    case "encrypt":
      return { rejectUnauthorized: false, ...identity };
  }
}

function certificatesOf(pasted: string): string[] {
  const split = splitCertificateAuthorities(pasted);
  // Unreachable for a document the connect route validated; a CA that is not certificates must not
  // quietly become "trust Node's store" either.
  if (!split.ok) throw new TypeError(`the CA is not a certificate bundle (${split.reason})`);
  return split.certificates;
}

/** The largest paste accepted: AWS's whole `global-bundle.pem` is 165 KB (§5.3). */
export const MAX_CA_BYTES = 256 * 1024;

/** The contract's four reasons, which the web's field check names too. */
export type CertificateAuthoritiesRefusal = DatabaseCaRefusal;

export type SplitCertificateAuthorities =
  | { readonly ok: true; readonly certificates: string[] }
  | { readonly ok: false; readonly reason: CertificateAuthoritiesRefusal };

const PEM_BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/g;

function pem(der: Buffer): string {
  const body = der.toString("base64").replace(/.{1,64}/g, "$&\n");
  return `-----BEGIN CERTIFICATE-----\n${body}-----END CERTIFICATE-----\n`;
}

/** The DER length of the ASN.1 value at the start of `der` — to cut a TRUSTED CERTIFICATE's aux off. */
function leadingValueLength(der: Buffer): number {
  const first = der[1] ?? 0;
  if (first < 0x80) return 2 + first;
  const octets = first & 0x7f;
  let size = 0;
  for (let at = 0; at < octets; at++) size = size * 256 + (der[2 + at] ?? 0);
  return 2 + octets + size;
}

function certificateOf(label: string, body: string): string | undefined {
  let der = Buffer.from(body.replace(/\s+/g, ""), "base64");
  // OpenSSL's TRUSTED CERTIFICATE is the certificate followed by its trust settings.
  if (label === "TRUSTED CERTIFICATE") der = der.subarray(0, leadingValueLength(der));
  try {
    return pem(Buffer.from(new X509Certificate(der).raw));
  } catch {
    return undefined;
  }
}

/**
 * **Splits a pasted CA into PEM blocks first, and parses each** [§5.3, 13→07.2]. A bundle parsed
 * whole returns its first certificate with no error, and `tls.createSecureContext` silently accepts a
 * private key or garbage after a good block — so every block must be a certificate, and any that is
 * not is refused with its own reason. CRLF and text around the blocks are accepted; each certificate
 * comes back re-encoded as a plain `CERTIFICATE` block.
 */
export function splitCertificateAuthorities(pasted: string): SplitCertificateAuthorities {
  if (Buffer.byteLength(pasted, "utf8") > MAX_CA_BYTES) return { ok: false, reason: "too_large" };
  const certificates: string[] = [];
  for (const [, label = "", body = ""] of pasted.matchAll(PEM_BLOCK)) {
    if (label.includes("PRIVATE KEY")) return { ok: false, reason: "private_key" };
    if (label !== "CERTIFICATE" && label !== "TRUSTED CERTIFICATE") return { ok: false, reason: "not_a_certificate" };
    const certificate = certificateOf(label, body);
    if (certificate === undefined) return { ok: false, reason: "not_a_certificate" };
    certificates.push(certificate);
  }
  if (certificates.length === 0) return { ok: false, reason: "no_certificate" };
  return { ok: true, certificates };
}
