import { Logger } from "@nestjs/common";
import type { AnalyticsEventName, AnalyticsEventProperties } from "@moat8/contract";
import { eq } from "drizzle-orm";
import type { AnalyticsService, CaptureOptions } from "../../platform/analytics/analytics.js";
import { safeErrorForLog } from "../../platform/http/safe-error.js";
import type { DbExecutor } from "../../platform/db/database.js";
import { vaultIdFor } from "../../platform/db/scope/vault-owned.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { vaults } from "./vaults.table.js";

/**
 * **The Account that owns the scope's Vault** (`vaults.account_id`, unique ) — how a
 * caller that holds only a Vault names the person an analytics event is about. Read
 * from the database every time, never cached in process memory; call it off the request path.
 */
export async function accountIdOfVault(db: DbExecutor, scope: VaultScope): Promise<string | undefined> {
  const rows = await db
    .select({ accountId: vaults.accountId })
    .from(vaults)
    .where(eq(vaults.id, vaultIdFor(scope)))
    .limit(1);
  return rows[0]?.accountId;
}

const logger = new Logger("VaultAnalytics");

/**
 * **One event about a person, fire and forget** — `account` is the Account id when the caller has
 * one, or a scope whose Vault's Account is looked up off the caller's path. Returns at once and never
 * throws: a lookup or sender that fails is a log line, never a failed read or request. One lookup per
 * call, so call it only for an event that is going to be sent.
 */
export function captureForVault<E extends AnalyticsEventName>(
  analytics: AnalyticsService,
  db: DbExecutor,
  account: string | VaultScope,
  event: E,
  properties: AnalyticsEventProperties<E>,
  options: CaptureOptions = {},
): void {
  const notSent = (cause: unknown): void =>
    logger.warn({ operation: "vault_analytics_not_sent", event, ...safeErrorForLog(cause) });
  const send = (accountId: string | undefined): void => {
    if (accountId === undefined) return;
    try {
      analytics.capture(event, { accountId }, properties, options);
    } catch (cause) {
      notSent(cause);
    }
  };
  if (typeof account === "string") return send(account);
  try {
    accountIdOfVault(db, account).then(send, notSent);
  } catch (cause) {
    notSent(cause);
  }
}
