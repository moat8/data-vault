import { describe, expect, it } from "vitest";
import { assistantRoleStatements, scramVerifier } from "../src/modules/assistant/assistant-db-role.js";

/**
 * **The assistant login's password reaches Postgres as a SCRAM verifier, never as text**. That Postgres accepts the verifier is the
 * integration test's to prove — it logs in with the plaintext; this pins the form and that the
 * plaintext is in no statement.
 */

const PASSWORD = "0123456789abcdef0123456789abcdef";

describe("the assistant login's password", () => {
  it("is a SCRAM-SHA-256 verifier with a 16-byte salt and 32-byte keys", () => {
    const match = /^SCRAM-SHA-256\$4096:([A-Za-z0-9+/=]+)\$([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]+)$/.exec(
      scramVerifier(PASSWORD),
    );
    expect(match).not.toBeNull();
    const [, salt, storedKey, serverKey] = match as RegExpExecArray;
    expect(Buffer.from(salt as string, "base64")).toHaveLength(16);
    expect(Buffer.from(storedKey as string, "base64")).toHaveLength(32);
    expect(Buffer.from(serverKey as string, "base64")).toHaveLength(32);
  });

  it("is salted afresh each time, and deterministic for a given salt", () => {
    expect(scramVerifier(PASSWORD)).not.toBe(scramVerifier(PASSWORD));
    const salt = Buffer.alloc(16, 7);
    expect(scramVerifier(PASSWORD, salt)).toBe(scramVerifier(PASSWORD, salt));
  });

  it("appears in no statement as plaintext", () => {
    const statements = assistantRoleStatements({ schema: "public", password: PASSWORD });
    expect(statements.join("\n")).not.toContain(PASSWORD);
    expect(statements.some((statement) => statement.includes("PASSWORD 'SCRAM-SHA-256$4096:"))).toBe(true);
  });
});
