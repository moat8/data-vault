import crypto from "node:crypto";
import fs from "node:fs";

/**
 * Minimal App Store Connect API client — enough to ask which certificates the team has.
 *
 * This exists for expiry, which Apple does not warn about: a lapsed Developer ID takes with
 * it the ability to sign anything new, and the keychain is not where you notice — the
 * account is. `release:macos:doctor` reports the remaining validity from here.
 *
 * Authentication is a short-lived ES256 JWT signed with the App Store Connect key — the same
 * key notarization uses.
 */

const API = "https://api.appstoreconnect.apple.com/v1";

/** Certificate types that can sign software for distribution outside the App Store. */
const DEVELOPER_ID = /^DEVELOPER_ID_APPLICATION/;

/**
 * A bearer token for the API. Apple rejects anything valid for more than 20 minutes, and
 * there is no reason to reuse one — a token is cheap to mint per run.
 */
export function bearerToken({ keyPath, keyId, issuerId }) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "ES256", kid: keyId, typ: "JWT" };
  const payload = { iss: issuerId, iat: now, exp: now + 900, aud: "appstoreconnect-v1" };

  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  const signature = crypto.sign("sha256", Buffer.from(signingInput), {
    key: fs.readFileSync(keyPath),
    // JOSE wants the raw r‖s pair; Node's default for EC keys is DER, which Apple rejects
    // with an opaque 401.
    dsaEncoding: "ieee-p1363",
  });

  return `${signingInput}.${signature.toString("base64url")}`;
}

/**
 * Every certificate on the account, newest first.
 *
 * **Cloud-managed certificates are not returned.** Verified against a live account that held
 * one: neither an unfiltered query nor `filter[certificateType]` for `DEVELOPER_ID_APPLICATION`
 * or `..._G2` listed it, though the portal showed it and it signed from Xcode. That
 * invisibility is why this pipeline signs with an ordinary certificate — see
 * `guides/client-releases.md`.
 */
export async function listCertificates(credentials) {
  const token = bearerToken(credentials);
  const response = await fetch(`${API}/certificates?limit=200`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!response.ok) {
    throw new Error(`App Store Connect returned ${response.status}: ${await describeError(response)}`);
  }

  const body = await response.json();
  return (body.data ?? [])
    .map((entry) => ({
      id: entry.id,
      type: entry.attributes?.certificateType ?? "?",
      name: entry.attributes?.displayName ?? entry.attributes?.name ?? "",
      serial: entry.attributes?.serialNumber ?? "",
      expires: entry.attributes?.expirationDate ?? "",
    }))
    .sort((a, b) => (b.expires ?? "").localeCompare(a.expires ?? ""));
}

export function isDeveloperId(certificate) {
  return DEVELOPER_ID.test(certificate.type);
}

/** Credentials as the rest of the pipeline already spells them. */
export function apiCredentials(env = process.env) {
  const keyPath = env["APPLE_API_KEY"];
  const keyId = env["APPLE_API_KEY_ID"];
  const issuerId = env["APPLE_API_ISSUER"];
  if (!keyPath || !keyId || !issuerId) return null;
  return { keyPath, keyId, issuerId };
}

/** Apple answers errors as JSON; surfacing the detail turns a bare 401 into something actionable. */
async function describeError(response) {
  try {
    const body = await response.json();
    const errors = body.errors ?? [];
    return errors.map((error) => `${error.title}${error.detail ? ` — ${error.detail}` : ""}`).join("; ") || "no detail";
  } catch {
    return "unparseable response";
  }
}

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}
