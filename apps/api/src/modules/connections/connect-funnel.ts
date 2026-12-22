import { Logger } from "@nestjs/common";
import type { AnalyticsEventProperties, ConnectFailureReason, ConnectionRefusalReason } from "@moat8/contract";
import type { AnalyticsService } from "../../platform/analytics/analytics.js";
import type { DbExecutor } from "../../platform/db/database.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { captureForVault } from "../identity/vault-account.js";
import type { SourcePlugin } from "../ingestion/source-plugin.js";
import type { SourceRegistry } from "../ingestion/source-registry.js";

/**
 * **The connect funnel: three events, sent where a connect starts, fails and succeeds**. `purpose` tells a first connect from a person's
 * repair (`reauthorize`); automatic transitions — a revive out of `needs_reconnect` — never call this.
 */

type ConnectEvent = "connect_started" | "connect_failed" | "connect_succeeded";
export type ConnectPurpose = AnalyticsEventProperties<"connect_started">["purpose"];

/**
 * `connect_failed`'s two properties, as the catalogue types them: one of the spec's nine reasons, and
 * our own contract code it came from (or `none`). Never provider text.
 */
export type ConnectFailure = Pick<AnalyticsEventProperties<"connect_failed">, "reason" | "detail">;

/**
 * **A contract code as the funnel's reason**, or `undefined` for a question put to the person rather
 * than a refusal — the repeat request carries the answer. Exhaustive over both contract enums: a new
 * code does not compile until it is mapped here.
 */
export function connectFailureOf(code: ConnectFailureReason | ConnectionRefusalReason): ConnectFailure | undefined {
  const as = (reason: ConnectFailure["reason"]): ConnectFailure => ({ reason, detail: code });
  switch (code) {
    case "denied":
      return as("user_denied");
    case "link_expired":
    case "wrong_browser":
      return as("link_invalid");
    case "token_rejected":
    case "login_rejected":
    case "oauth_client_rejected":
    case "ssh_key_refused":
      return as("credential_rejected");
    case "insufficient_scopes":
    case "token_missing_scopes":
    case "nothing_readable":
    case "database_not_allowed":
    case "login_not_allowed":
      return as("insufficient_permissions");
    case "different_account":
    case "already_connected":
    case "connected_in_another_vault":
      return as("account_conflict");
    case "host_refused":
    case "host_not_found":
    case "host_unreachable":
    case "tls_unavailable":
    case "tls_untrusted":
    case "tls_name_mismatch":
    case "ssh_unreachable":
    case "ssh_penalised":
    case "ssh_forward_denied":
    case "ssh_target_unreachable":
    case "database_not_found":
    case "server_too_old":
    case "login_timed_out":
    case "login_refused_by_pooler":
      return as("unreachable");
    case "provider_error":
      return as("provider_error");
    case "source_not_available":
    case "connection_tariff_paused":
    case "connection_limit_reached":
    case "wrong_connect_path":
    case "invalid_transition":
    case "name_not_allowed":
    case "name_required":
    case "not_repairable":
      return as("invalid_request");
    case "ssh_host_key_unconfirmed":
    case "webhook_in_use_requires_confirmation":
    case "horizon_narrowing_requires_confirmation":
      return undefined;
    default:
      return code satisfies never;
  }
}

const logger = new Logger("ConnectFunnel");

type FunnelSource = Pick<SourcePlugin, "sourceType" | "experimental">;

/**
 * A stored Connection's Source, for the two senders that start from a row rather than a plugin. A
 * Source no longer registered is not marked experimental: the mark is the plugin's, and there is none.
 */
export function funnelSourceOf(registry: SourceRegistry, sourceType: string): FunnelSource {
  return { sourceType, experimental: registry.find(sourceType)?.experimental ?? false };
}

/**
 * **One funnel event, fire and forget.** Returns at once and never throws, whatever the sender does:
 * a connect is never failed or held up by analytics. `account` is the Account id when the caller has
 * one — the session's, or the sweep's own read — or the scope, whose Vault's owner (`vaults.account_id`,
 * unique) is looked up off the request path. No Connection id and no error text go out.
 */
export function captureConnect(
  analytics: AnalyticsService,
  db: DbExecutor,
  account: string | VaultScope,
  source: FunnelSource,
  event: ConnectEvent,
  purpose: ConnectPurpose,
  failure?: ConnectFailure,
): void {
  const properties = { source_type: source.sourceType, experimental: source.experimental, purpose };
  if (event !== "connect_failed") return captureForVault(analytics, db, account, event, properties);
  if (failure === undefined) return logger.warn(`analytics event ${event} not sent: a failure without its reason`);
  captureForVault(analytics, db, account, event, { ...properties, ...failure });
}
