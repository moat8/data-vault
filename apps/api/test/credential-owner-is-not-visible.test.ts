import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { toConnectionView } from "../src/modules/connections/connections-view.js";
import type { ConnectionRow } from "../src/modules/connections/connections.table.js";
import { BudgetIdentityUnavailable, budgetSubjectOf, connectionScopedBudgetAccount } from "../src/modules/ingestion/request-budget.js";

/**
 * ⚠ **`connections.credential_owner_id` stays internal to reconnect identity and declared quota subjects**.
 *
 * *Never displayed, never logged, never a path segment* is a sentence, and a
 * sentence is what the next person to need an identity in a log line will read past. So it is
 * asserted rather than assumed, in the two ways it can be:
 *
 * - **By reach.** The identifier appears in nothing at all in the wire contract, and in nothing at
 *   all in `apps/web`.
 * - **By value.** A row carrying a distinctive owner goes through the view a Connection is rendered
 *   by, and the string does not come out the other side. That is the half a file list cannot prove,
 *   because a view that spread `...row` would name no identifier at all.
 *
 * The quota subject is explicitly declared per lane; omission still
 * uses the provider account.
 */

const CONTRACT_SRC = fileURLToPath(new URL("../../../packages/contract/src", import.meta.url));
const WEB_SRC = fileURLToPath(new URL("../../web/src", import.meta.url));

function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...sourceFiles(full));
    else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) found.push(full);
  }
  return found;
}

/** Either spelling: the column, and the property drizzle maps it to. */
const MENTIONS = /credential_owner_id|credentialOwnerId|credentialOwner\b/;

describe("the credential owner's reach", () => {
  it("appears in no wire schema — the Dashboard and the Device are never told", () => {
    // The contract package is the whole of what either client
    // can see, so a field that is not spelled here cannot be rendered anywhere.
    const named = sourceFiles(CONTRACT_SRC).filter((file) => MENTIONS.test(readFileSync(file, "utf8")));

    expect(named).toEqual([]);
  });

  it("appears nowhere in the web app", () => {
    const named = sourceFiles(WEB_SRC).filter((file) => MENTIONS.test(readFileSync(file, "utf8")));

    expect(named).toEqual([]);
  });

  it("uses the provider account unless a lane explicitly declares its credential owner", () => {
    const lane = { quota: "reviewed", capacity: 1, refillPerMinute: 1, costPerCall: 1 };
    const identity = { kind: "identified", providerAccount: "tenant-account", credentialOwner: "private-owner" } as const;
    expect(budgetSubjectOf(lane, identity)).toBe("tenant-account");
    expect(budgetSubjectOf({ ...lane, subject: "providerAccount" }, identity)).toBe("tenant-account");
    expect(budgetSubjectOf({ ...lane, subject: "credentialOwner" }, identity)).toBe("private-owner");
  });

  it("refuses an owner-subject lane without a confirmed owner", () => {
    const lane = { quota: "reviewed", capacity: 1, refillPerMinute: 1, costPerCall: 1, subject: "credentialOwner" } as const;
    expect(() => budgetSubjectOf(lane, { kind: "identified", providerAccount: "tenant-account", credentialOwner: null })).toThrow(BudgetIdentityUnavailable);
  });

  it("uses explicit connection admission while a probe has no verified provider identity", () => {
    const lane = { quota: "reviewed", capacity: 1, refillPerMinute: 1, costPerCall: 1, subject: "credentialOwner" } as const;
    expect(budgetSubjectOf(lane, { kind: "discovery", connectionId: "unconfirmed" })).toBe(connectionScopedBudgetAccount("unconfirmed"));
  });

  it("does not come out of the view a Connection is rendered by", () => {
    // The half a file list cannot prove: a view that spread `...row` would name no identifier and
    // still hand the value to a client.
    const AT = new Date("2026-09-10T09:00:00Z");
    const row = {
      id: "c-1",
      vaultId: "v-1",
      sourceType: "oauth-test-source",
      pathName: null,
      accountLabel: "A source",
      state: "active",
      providerAccountId: "T0ABCDEF",
      credentialOwnerId: "U-THE-PERSON-WHOSE-TOKEN-THIS-IS",
      connectedAt: AT,
      config: {},
      grantedScopes: ["read"],
      cursor: null,
      forceFullNextRead: false,
      cursorReset: null,
      lastFullReadAt: null,
      lastReadAt: null,
      lastReadFailedAt: null,
      lastPassMs: null,
      createdAt: AT,
      updatedAt: AT,
    } as ConnectionRow;

    const view = toConnectionView(row, { supportsBrowse: false, enumeration: { kind: "alwaysFull" } });

    expect(JSON.stringify(view)).not.toContain("U-THE-PERSON-WHOSE-TOKEN-THIS-IS");
    expect(Object.keys(view)).not.toContain("credentialOwnerId");
  });
});
