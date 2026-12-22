import { isIP } from "node:net";
import type { DatabaseTlsModeWire } from "@moat8/contract";
import { ApiError } from "../../platform/http/api-error.js";
import type { DirectConnDocument } from "../ingestion/credential-authorizer.js";
import { type CertificateAuthoritiesRefusal, splitCertificateAuthorities } from "../ingestion/sql-tls.js";

/**
 * **A database login as the route received it** — the controller's DTO after the edge has checked
 * every field's shape (`packages/contract`'s field schemas, camelCase inside).
 */
export interface DatabaseLoginInput {
  readonly host: string;
  readonly port: number;
  readonly name: string;
  readonly user: string;
  readonly password: string;
  readonly tls: DatabaseTlsInput;
  readonly ssh: { readonly host: string; readonly port: number; readonly user: string; readonly hostKey?: string | undefined } | null;
}

/** A TLS block as sent: the mode, and a pasted CA when there is one. */
interface DatabaseTlsInput {
  readonly mode: DatabaseTlsModeWire;
  readonly ca?: string | undefined;
}

/**
 * **An edit as the route received it**  — the controller's DTO after the edge has checked
 * every field's shape. Every field is optional, and absent means *keep what is stored*.
 */
export interface DatabaseEditInput {
  readonly password?: string | undefined;
  readonly tls?: DatabaseTlsInput | undefined;
  readonly sshUser?: string | undefined;
  readonly sshHostKey?: string | undefined;
}

interface Issue {
  readonly path: readonly (string | number)[];
  readonly message: string;
}

/**
 * Why a pasted CA is not a CA, one sentence per reason (§5.3) — for a console; the person reads the
 * web's own sentence at the field (`apps/web/src/dashboard/pasted-ca.ts`, the same four reasons).
 */
const CA_REFUSALS: Readonly<Record<CertificateAuthoritiesRefusal, string>> = {
  too_large: "The CA is larger than 256 KiB.",
  no_certificate: "The CA holds no certificate. Paste the PEM text, from -----BEGIN CERTIFICATE----- on.",
  private_key: "That is a private key. Paste the CA certificate — never a key.",
  not_a_certificate: "Every block of the CA must be a certificate.",
};

/**
 * **The login, judged as a whole and turned into the document that is sealed**  —
 * everything the edge's per-field shapes cannot see, before any socket:
 *
 * - a host with a colon must be an IPv6 literal (the shape admits the characters, not the grammar);
 * - the TLS block's pairs and its CA, as {@link judgedTls} says.
 *
 * A refusal is `400 validation_failed` with issues, like the edge's own, and names no value. The
 * document's `ssh.hostKeys` starts empty, and `ssh.host_key` is not part of it: the fingerprint the
 * person confirmed goes to the probe on its own, and the set the bastion then shows is what the connect
 * service pins.
 */
export function directConnDocumentFrom(login: DatabaseLoginInput): DirectConnDocument {
  const issues: Issue[] = [];
  const at = (...path: (string | number)[]) => ["database", ...path];

  if (login.host.includes(":") && isIP(login.host) !== 6) issues.push({ path: at("host"), message: "Not a host name or an IP address" });
  if (login.ssh !== null && login.ssh.host.includes(":") && isIP(login.ssh.host) !== 6) {
    issues.push({ path: at("ssh", "host"), message: "Not a host name or an IP address" });
  }
  const tls = judgedTls(login.tls, login.ssh !== null, (...path) => at("tls", ...path), issues);

  if (issues.length > 0) throw new ApiError(400, "validation_failed", "Request failed validation", { issues });

  return {
    host: login.host,
    port: login.port,
    database: login.name,
    user: login.user,
    password: login.password,
    tls,
    ...(login.ssh === null ? {} : { ssh: { host: login.ssh.host, port: login.ssh.port, user: login.ssh.user, hostKeys: [] } }),
  };
}

/**
 * **The stored login with an edit laid over it, judged as a whole**  — the document the edit
 * route probes and then seals in place of the stored one.
 *
 * - `password` replaces; absent keeps the stored one.
 * - `tls` replaces the **whole** `{ mode, ca? }`: a stored CA does not survive a new mode that leaves it
 *   out; either verifying mode uses Node's trusted CA store when no `ca` is supplied.
 * - `ssh_user` and `ssh_host_key` are a tunnelled Connection's; on a direct one each is a field error.
 *   `ssh_user` replaces the bastion's user. `ssh_host_key` is not merged into the document: it is the
 *   fingerprint the person confirmed, which the probe dials with, and the set the bastion then shows
 *   replaces the pinned one.
 * - Everything else — host, port, database, user, bastion — is the route, the Connection's identity,
 *   and is kept by construction: the body cannot name it.
 *
 * The merged document is judged by §5.1's rules as a whole, like a create's. A refusal is `400
 * validation_failed` with issues, by the wire's field names, and names no value.
 */
export function editedDirectConnDocument(stored: DirectConnDocument, edit: DatabaseEditInput): DirectConnDocument {
  const issues: Issue[] = [];
  if (stored.ssh === undefined) {
    const direct = "This database is not reached through an SSH bastion.";
    if (edit.sshUser !== undefined) issues.push({ path: ["ssh_user"], message: direct });
    if (edit.sshHostKey !== undefined) issues.push({ path: ["ssh_host_key"], message: direct });
  }
  const tls = judgedTls(edit.tls ?? stored.tls, stored.ssh !== undefined, (...path) => ["tls", ...path], issues);

  if (issues.length > 0) throw new ApiError(400, "validation_failed", "Request failed validation", { issues });

  return {
    ...stored,
    password: edit.password ?? stored.password,
    tls,
    ...(stored.ssh === undefined ? {} : { ssh: { ...stored.ssh, user: edit.sshUser ?? stored.ssh.user } }),
  };
}

/**
 * **§5.1's pairs over one TLS block, and its CA split block by block** — each mistake pushed onto
 * `issues` at `at(…)`, and the block answered as it is sealed: the CA re-encoded, certificates only,
 * so nothing pasted around the blocks is kept.
 *
 * - either verifying mode accepts an optional `ca`; `encrypt` and `off` refuse one;
 *   `off` needs a bastion — plaintext is never offered off a tunnel;
 * - a `ca` must be certificates and only certificates — a private key is refused with its own sentence
 *   rather than silently accepted after a good block.
 */
function judgedTls(
  tls: DatabaseTlsInput,
  tunnelled: boolean,
  at: (...path: (string | number)[]) => readonly (string | number)[],
  issues: Issue[],
): DirectConnDocument["tls"] {
  const { mode, ca } = tls;
  let certificates: string | undefined;
  if ((mode === "encrypt" || mode === "off") && ca !== undefined) {
    issues.push({ path: at("ca"), message: "This TLS choice verifies nothing, so it takes no CA." });
  }
  if (mode === "off" && !tunnelled) {
    issues.push({ path: at("mode"), message: "No TLS is offered only through an SSH bastion." });
  }
  if (ca !== undefined && (mode === "verify-full" || mode === "verify-ca")) {
    const split = splitCertificateAuthorities(ca);
    if (split.ok) certificates = split.certificates.join("");
    else issues.push({ path: at("ca"), message: CA_REFUSALS[split.reason] });
  }
  return { mode, ...(certificates === undefined ? {} : { ca: certificates }) };
}
