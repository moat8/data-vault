import { describe, expect, it } from "vitest";
import {
  ASSISTANT_GRANT_TTL_MS,
  issueAssistantGrant,
  readAssistantGrant,
} from "../src/modules/identity/assistant-grant.js";

/**
 * **The assistant's grant: one Vault, ten minutes, read-only by where it is accepted**. The router copies it from `GET /api/auth/session` to the help assistant,
 * which presents it to the internal role and to nothing else.
 */

const KEY = "an-assistant-grant-key-of-32-chars!!";
const VAULT = "0b8f4d2e-5c1a-4f7e-9d3b-2a6c8e1f0a9b";
const OTHER_VAULT = "7c1e0f2a-3b4d-4e5f-8a6b-9c0d1e2f3a4b";
const NOW = new Date("2026-09-29T10:00:00.000Z");
const later = (ms: number): Date => new Date(NOW.getTime() + ms);

describe("the assistant grant", () => {
  it("reads back the Vault it was issued for, until it expires", () => {
    const grant = issueAssistantGrant(VAULT, KEY, NOW);
    expect(readAssistantGrant(grant, KEY, NOW)).toEqual({ vaultId: VAULT });
    expect(readAssistantGrant(grant, KEY, later(ASSISTANT_GRANT_TTL_MS - 1000))).toEqual({ vaultId: VAULT });
    expect(readAssistantGrant(grant, KEY, later(ASSISTANT_GRANT_TTL_MS))).toBe("expired");
  });

  it("refuses a grant with any one part changed", () => {
    const parts = issueAssistantGrant(VAULT, KEY, NOW).split(".");
    const swaps = [
      ["v2", parts[1], parts[2], parts[3]],
      [parts[0], OTHER_VAULT, parts[2], parts[3]],
      [parts[0], parts[1], String(Number(parts[2]) + 3600), parts[3]],
      [parts[0], parts[1], parts[2], `${parts[3]?.slice(0, -1)}A`],
    ];
    for (const swapped of swaps) expect(readAssistantGrant(swapped.join("."), KEY, NOW)).toBe("invalid");
  });

  it("refuses a grant another key signed", () => {
    const grant = issueAssistantGrant(VAULT, "a-different-key-of-thirty-two-chars!", NOW);
    expect(readAssistantGrant(grant, KEY, NOW)).toBe("invalid");
  });

  it.each(["", "v1", "v1.x.1.y", `v1.${VAULT}.soon.mac`, `v1.${VAULT}.1.mac.extra`, "💥".repeat(40)])(
    "refuses %j",
    (value) => {
      expect(readAssistantGrant(value, KEY, NOW)).toBe("invalid");
    },
  );

  it("is not issued for something that is not a Vault id", () => {
    expect(() => issueAssistantGrant("../../etc", KEY, NOW)).toThrow();
  });
});
