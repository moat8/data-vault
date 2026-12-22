import { createHmac, hkdfSync } from "node:crypto";
import { constantTimeEquals } from "../../platform/http/sealed-cookie.js";

/**
 * **The help assistant's grant: read one Vault's status, for ten minutes**.
 *
 * `GET /api/auth/session` issues one beside `ACCOUNT_ID_HEADER` when `ASSISTANT_GRANT_KEY` is set;
 * the web router's `forward_auth` copies it to the assistant, and strips it from every answer the
 * browser gets. The assistant holds no key and no session: this string is the whole of what it can
 * show the internal role (`main.assistant.ts`), which answers one read and nothing else. So a
 * compromised assistant can read the status of Vaults whose owners wrote to it in the last ten
 * minutes, and change nothing anywhere.
 *
 * `v1.<vaultId>.<expires, unix seconds>.<HMAC-SHA256, base64url>`, the MAC over everything before
 * it, version included, so a later format cannot be spliced onto this one's signature. Stateless on
 * purpose, like the CSRF token: nothing to store, expire or revoke — ten minutes is the revocation.
 */

export const ASSISTANT_GRANT_TTL_MS = 10 * 60 * 1000;

const VERSION = "v1";
const KEY_BYTES = 32;
const HKDF_INFO = "moat8 assistant grant v1";
const VAULT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXPIRES = /^[0-9]{1,12}$/;

export type AssistantGrantReading = { readonly vaultId: string } | "expired" | "invalid";

function mac(payload: string, key: string): string {
  // HKDF, as `csrf.ts` does: a key value reused elsewhere by mistake still signs nothing here.
  const derived = Buffer.from(hkdfSync("sha256", Buffer.from(key, "utf8"), Buffer.alloc(0), HKDF_INFO, KEY_BYTES));
  return createHmac("sha256", derived).update(payload).digest("base64url");
}

export function issueAssistantGrant(vaultId: string, key: string, now: Date): string {
  if (!VAULT_ID.test(vaultId)) throw new Error("an assistant grant names a Vault id");
  const expires = Math.floor((now.getTime() + ASSISTANT_GRANT_TTL_MS) / 1000);
  const payload = `${VERSION}.${vaultId}.${expires}`;
  return `${payload}.${mac(payload, key)}`;
}

/** Shape and signature first, expiry last: a forged grant is `invalid` however old it claims to be. */
export function readAssistantGrant(value: string, key: string, now: Date): AssistantGrantReading {
  const parts = value.split(".");
  if (parts.length !== 4) return "invalid";
  const [version, vaultId, expires, presented] = parts as [string, string, string, string];
  if (version !== VERSION || !VAULT_ID.test(vaultId) || !EXPIRES.test(expires)) return "invalid";
  if (!constantTimeEquals(presented, mac(`${version}.${vaultId}.${expires}`, key))) return "invalid";
  if (now.getTime() >= Number(expires) * 1000) return "expired";
  return { vaultId };
}
