import { createHash } from "node:crypto";

/**
 * The one hash every credential in this module is stored as: **SHA-256, hex, of the plaintext.**
 *
 * Three credentials share it — the session cookie, the Setup code and the Device
 * token  — and they share it deliberately: each is 48+ bits of freshly generated
 * randomness with no user-chosen part, so there is nothing for a password-hashing KDF to slow down.
 * A bcrypt or argon2 here would buy nothing and cost a round of CPU on every authenticated request.
 * (The moment a credential in this codebase is *chosen* by a person, this comment stops applying and
 * that credential does not belong in this function.)
 *
 * It lives in its own file rather than in `session.service.ts` because the Setup code and the Device
 * token would otherwise import the session service to hash a string, which reads as a dependency
 * that is not there.
 */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
