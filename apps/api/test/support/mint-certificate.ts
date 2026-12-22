import { X509Certificate, createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { isIP } from "node:net";

/**
 * **A certificate authority and server certificates, minted in-process** [postgres-connector spec,
 * Testing Decisions: "the global setup mints a CA and a server certificate for the customer
 * PostgreSQL with SANs `IP:127.0.0.1` and `DNS:customer-db.test`"].
 *
 * Node can verify an X.509 certificate but cannot make one, and neither the `postgres` image nor
 * every developer's machine has an `openssl` that takes `-addext`. So this writes the DER itself —
 * a v3 certificate, ECDSA P-256 with SHA-256, the handful of extensions a TLS client checks — and
 * Node's own `X509Certificate` is the test that it is right (`mint-certificate`'s callers verify the
 * chain and the SANs before using one). {@link syntheticProviderBundle}'s roots are RSA and P-384 as
 * well, signed with the digest their key takes. Synthetic names only.
 *
 * A server presenting an RSA certificate, or a provider's real chain.
 */

export interface MintedCertificate {
  /** The certificate, PEM. */
  readonly certificate: string;
  /** Its private key, PKCS#8 PEM — what `ssl_key_file` and `tls.createServer` take. */
  readonly privateKey: string;
  readonly key: KeyObject;
}

export interface CertificateAuthority extends MintedCertificate {
  /** Mints a server certificate signed by this CA. */
  issue(options: ServerCertificateOptions): MintedCertificate;
}

export interface ServerCertificateOptions {
  readonly commonName: string;
  /** `DNS:` names and `IP:` addresses, e.g. `["IP:127.0.0.1", "DNS:customer-db.test"]`. */
  readonly subjectAltNames: readonly string[];
  readonly notBefore?: Date;
  readonly notAfter?: Date;
}

// ── DER ──────────────────────────────────────────────────────────────────────────────────────────

function length(size: number): Buffer {
  if (size < 0x80) return Buffer.from([size]);
  const bytes: number[] = [];
  for (let rest = size; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, ...content: Buffer[]): Buffer {
  const body = Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), length(body.length), body]);
}

const sequence = (...content: Buffer[]) => tlv(0x30, ...content);
const set = (...content: Buffer[]) => tlv(0x31, ...content);
const octetString = (content: Buffer) => tlv(0x04, content);
const bitString = (content: Buffer, unusedBits = 0) => tlv(0x03, Buffer.from([unusedBits]), content);
const boolean = (value: boolean) => tlv(0x01, Buffer.from([value ? 0xff : 0x00]));
const utf8 = (text: string) => tlv(0x0c, Buffer.from(text, "utf8"));

function integer(content: Buffer): Buffer {
  // DER's minimal form: no leading 0x00 the next byte does not need. A random serial starting 0x00 0x7f
  // or lower is otherwise a certificate Node refuses to parse — one in about five 108-root bundles.
  let start = 0;
  while (start < content.length - 1 && content[start] === 0 && ((content[start + 1] ?? 0) & 0x80) === 0) start += 1;
  const minimal = content.subarray(start);
  // Positive: a leading 0x00 when the top bit is set.
  return tlv(0x02, (minimal[0] ?? 0) & 0x80 ? Buffer.concat([Buffer.from([0]), minimal]) : minimal);
}

function oid(dotted: string): Buffer {
  const [first, second, ...rest] = dotted.split(".").map(Number) as [number, number, ...number[]];
  const bytes = [40 * first + second];
  for (const arc of rest) {
    const groups: number[] = [];
    for (let value = arc; ; value = Math.floor(value / 128)) {
      groups.unshift(value % 128);
      if (value < 128) break;
    }
    bytes.push(...groups.map((group, at) => (at < groups.length - 1 ? group | 0x80 : group)));
  }
  return tlv(0x06, Buffer.from(bytes));
}

function time(date: Date): Buffer {
  const iso = date.toISOString().replace(/[-:T]/g, "").slice(0, 14) + "Z"; // YYYYMMDDHHMMSSZ
  const year = date.getUTCFullYear();
  return year >= 1950 && year < 2050 ? tlv(0x17, Buffer.from(iso.slice(2))) : tlv(0x18, Buffer.from(iso));
}

/** A distinguished name: a bare common name, or attributes in order (`[oid, value]`), the CN last. */
type DistinguishedName = string | readonly (readonly [string, string])[];

function name(dn: DistinguishedName): Buffer {
  const attributes = typeof dn === "string" ? [["2.5.4.3", dn] as const] : dn;
  return sequence(...attributes.map(([type, value]) => set(sequence(oid(type), utf8(value)))));
}

/** The signature algorithm a key signs with, and the digest it takes: ECDSA by curve, RSA with SHA-256. */
function signatureAlgorithm(key: KeyObject): { readonly identifier: Buffer; readonly digest: string } {
  if (key.asymmetricKeyType === "rsa") return { identifier: sequence(oid("1.2.840.113549.1.1.11"), tlv(0x05)), digest: "sha256" };
  if (key.asymmetricKeyDetails?.namedCurve === "secp384r1") return { identifier: sequence(oid("1.2.840.10045.4.3.3")), digest: "sha384" };
  return { identifier: sequence(oid("1.2.840.10045.4.3.2")), digest: "sha256" };
}

function extension(id: string, critical: boolean, value: Buffer): Buffer {
  return sequence(oid(id), ...(critical ? [boolean(true)] : []), octetString(value));
}

function ipBytes(address: string): Buffer {
  if (isIP(address) === 4) return Buffer.from(address.split(".").map(Number));
  const [head, tail] = address.split("::") as [string, string | undefined];
  const groups = (part: string) => (part === "" ? [] : part.split(":").map((group) => parseInt(group, 16)));
  const left = groups(head);
  const right = tail === undefined ? [] : groups(tail);
  const all = [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
  return Buffer.from(all.flatMap((group) => [group >> 8, group & 0xff]));
}

function subjectAltNames(entries: readonly string[]): Buffer {
  return sequence(
    ...entries.map((entry) => {
      const [kind, value] = [entry.slice(0, entry.indexOf(":")), entry.slice(entry.indexOf(":") + 1)];
      if (kind === "DNS") return tlv(0x82, Buffer.from(value, "ascii"));
      if (kind === "IP") return tlv(0x87, ipBytes(value));
      throw new Error(`not a subjectAltName this minter writes: ${entry}`);
    }),
  );
}

function keyIdentifier(publicKey: KeyObject): Buffer {
  return createHash("sha1").update(publicKey.export({ type: "spki", format: "der" })).digest();
}

function pem(label: string, der: Buffer): string {
  const body = der.toString("base64").replace(/.{1,64}/g, "$&\n");
  return `-----BEGIN ${label}-----\n${body}-----END ${label}-----\n`;
}

interface Signable {
  readonly subject: DistinguishedName;
  readonly issuer: DistinguishedName;
  readonly publicKey: KeyObject;
  readonly signingKey: KeyObject;
  readonly notBefore: Date;
  readonly notAfter: Date;
  readonly extensions: Buffer[];
}

function certificateDer(input: Signable): Buffer {
  const algorithm = signatureAlgorithm(input.signingKey);
  const tbs = sequence(
    tlv(0xa0, integer(Buffer.from([2]))),
    integer(randomBytes(16)),
    algorithm.identifier,
    name(input.issuer),
    sequence(time(input.notBefore), time(input.notAfter)),
    name(input.subject),
    input.publicKey.export({ type: "spki", format: "der" }),
    tlv(0xa3, sequence(...input.extensions)),
  );
  return sequence(tbs, algorithm.identifier, bitString(sign(algorithm.digest, tbs, input.signingKey)));
}

function keyPair() {
  return generateKeyPairSync("ec", { namedCurve: "prime256v1" });
}

const DAY_MS = 86_400_000;

/** A self-signed CA's DER, valid from yesterday for ten years. */
function authorityDer(subject: DistinguishedName, publicKey: KeyObject, privateKey: KeyObject): Buffer {
  return certificateDer({
    subject,
    issuer: subject,
    publicKey,
    signingKey: privateKey,
    notBefore: new Date(Date.now() - DAY_MS),
    notAfter: new Date(Date.now() + 3650 * DAY_MS),
    extensions: [
      extension("2.5.29.19", true, sequence(boolean(true))), // basicConstraints: cA
      extension("2.5.29.15", true, bitString(Buffer.from([0x06]), 1)), // keyUsage: keyCertSign, cRLSign
      extension("2.5.29.14", false, octetString(keyIdentifier(publicKey))), // subjectKeyIdentifier
    ],
  });
}

/** A self-signed CA, valid from yesterday for ten years unless told otherwise. */
export function mintCertificateAuthority(commonName = "Moat8 Test CA"): CertificateAuthority {
  const { publicKey, privateKey } = keyPair();
  const caKeyId = keyIdentifier(publicKey);
  const der = authorityDer(commonName, publicKey, privateKey);

  return {
    certificate: pem("CERTIFICATE", der),
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    key: privateKey,
    issue(options: ServerCertificateOptions): MintedCertificate {
      const server = keyPair();
      const serverDer = certificateDer({
        subject: options.commonName,
        issuer: commonName,
        publicKey: server.publicKey,
        signingKey: privateKey,
        notBefore: options.notBefore ?? new Date(Date.now() - DAY_MS),
        notAfter: options.notAfter ?? new Date(Date.now() + 3650 * DAY_MS),
        extensions: [
          extension("2.5.29.19", true, sequence()), // basicConstraints: not a CA
          extension("2.5.29.15", true, bitString(Buffer.from([0x80]), 7)), // keyUsage: digitalSignature
          extension("2.5.29.37", false, sequence(oid("1.3.6.1.5.5.7.3.1"))), // extKeyUsage: serverAuth
          extension("2.5.29.17", false, subjectAltNames(options.subjectAltNames)),
          extension("2.5.29.14", false, octetString(keyIdentifier(server.publicKey))),
          extension("2.5.29.35", false, sequence(tlv(0x80, caKeyId))), // authorityKeyIdentifier
        ],
      });
      return {
        certificate: pem("CERTIFICATE", serverDer),
        privateKey: server.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
        key: server.privateKey,
      };
    },
  };
}

/** The same certificate as an OpenSSL `TRUSTED CERTIFICATE` block (the DER plus an empty aux). */
export function asTrustedCertificate(certificatePem: string): string {
  const der = Buffer.from(new X509Certificate(certificatePem).raw);
  return pem("TRUSTED CERTIFICATE", Buffer.concat([der, sequence()]));
}

/** How many roots AWS's `global-bundle.pem` holds (165 KB of them). */
const PROVIDER_BUNDLE_SIZE = 108;

export interface SyntheticProviderBundle {
  /** Every root, PEM, concatenated as a provider publishes them. */
  readonly pem: string;
  /** Each root's common name, in the bundle's order. */
  readonly commonNames: readonly string[];
}

/**
 * **An RDS-shaped CA bundle**: AWS's `global-bundle.pem` is
 * 108 self-signed roots — RSA-2048, RSA-4096 and ECDSA P-384, one set per region, each with a full
 * distinguished name — 165 KB in all. This is the same count, key types and size class, every name
 * synthetic. `including` puts other certificates (a real server's CA) in the middle, where a
 * reader that stopped at the first block would miss them; they count towards the 108.
 *
 * One key per type signs every root of that type: 36 RSA-4096 key pairs would cost the suite seconds
 * and change nothing a validator or a TLS context looks at.
 */
export function syntheticProviderBundle(including: readonly { certificate: string; commonName: string }[] = []): SyntheticProviderBundle {
  const keys = [
    { label: "RSA2048", pair: generateKeyPairSync("rsa", { modulusLength: 2048 }) },
    { label: "RSA4096", pair: generateKeyPairSync("rsa", { modulusLength: 4096 }) },
    { label: "ECC384", pair: generateKeyPairSync("ec", { namedCurve: "secp384r1" }) },
  ];
  const blocks: string[] = [];
  const commonNames: string[] = [];
  for (let at = 0; at < PROVIDER_BUNDLE_SIZE - including.length; at++) {
    const { label, pair } = keys[at % keys.length]!;
    const commonName = `Synthetic Cloud test-region-${Math.floor(at / keys.length) + 1} Root CA ${label} G1`;
    const subject = [
      ["2.5.4.6", "ZZ"],
      ["2.5.4.10", "Synthetic Cloud Services, Inc."],
      ["2.5.4.11", "Synthetic Managed Databases"],
      ["2.5.4.8", "Test State"],
      ["2.5.4.7", "Test City"],
      ["2.5.4.3", commonName],
    ] as const;
    blocks.push(pem("CERTIFICATE", authorityDer(subject, pair.publicKey, pair.privateKey)));
    commonNames.push(commonName);
  }
  const middle = Math.floor(blocks.length / 2);
  blocks.splice(middle, 0, ...including.map((entry) => entry.certificate));
  commonNames.splice(middle, 0, ...including.map((entry) => entry.commonName));
  return { pem: blocks.join(""), commonNames };
}
