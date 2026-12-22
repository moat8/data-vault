import { SENSITIVE_OPERATIONS } from "../identity/step-up.operations.js";
import { routePatternMatches } from "../../platform/http/route-pattern.js";

const effects = {
  "quota-selection": ["read-quota-selection", "confirm-quota-selection"],
  "connection-completion": ["connect-connection", "connect-connection-with-token", "connect-database", "complete-connect"],
  "connection-settings": ["upgrade-source-permissions", "reauthorize-connection", "edit-database", "reconnect-connection-with-token", "change-in-source-selections", "create-pairing-link", "switch-owner-gate"],
  "source-work": [ "reread-history", "browse-in-source-tree", "prepare-own-files"],
  "device-enrollment": ["edit-device-scope", "platform-setup-code", "mint-setup-code", "redeem-setup-code"],
  "delivery": ["platform-connections", "oauth-decision","read-own-files", "read-own-manifest", "pulse-own-vault", "read-own-instructions"],
  "account-key": ["ensure-vault-ssh-key", "regenerate-vault-ssh-key"],
  "defensive": ["revoke-application", "oauth-revoke", "disconnect-connection", "delete-vault", "delete-account", "log-out", "terminate-all-sessions", "revoke-device-token", "cancel-setup-code", "revoke-own-device-token", "leave-own-group", "retire-vault-ssh-key", "revoke-session"],
  "billing": ["billing-prices", "read-billing", "billing-checkout", "billing-cancel-checkout", "billing-portal", "billing-portal-redirect", "billing-invoice", "billing-public-config", "billing-webhook"],
  "read-or-identity": ["source-read", "source-attempt", "source-permission-profiles", "source-connections", "source-operation-catalog", "read-applications", "oauth-authorize", "oauth-resume", "oauth-token", "oauth-jwks", "oauth-discovery", "oauth-interaction", "oauth-details","rename-device", "read-own-catalog", "read-own-connection-config", "read-own-pairing", "read-own-group-list", "read-own-vault-ssh-key", "health", "sign-in-methods", "start-sign-in", "start-step-up", "start-step-up-window", "request-step-up-email", "confirm-step-up-email", "complete-sign-in", "read-own-session", "request-email-sign-in", "confirm-email-sign-in", "receive-telegram-update", "download-mac", "download-windows", "start-microsoft-admin-consent", "complete-microsoft-admin-consent", "set-analytics-objection", "complete-plan-choice", "read-connections", "read-connection", "read-devices", "read-account", "read-sessions", "read-vaults", "create-vault", "rename-vault", "switch-vault", "record-analytics-event", "request-source"],
} as const;

/** Effect inventory for plan/quota consumers; authentication remains in its existing guards. */
export const ACCESS_OPERATIONS = SENSITIVE_OPERATIONS.map((operation) => {
  const effect = (Object.keys(effects) as (keyof typeof effects)[]).find((key) => (effects[key] as readonly string[]).includes(operation.id));
  if (!effect) throw new Error(`Missing operation effect for ${operation.id}`);
  return {id: operation.id, route: operation.route, effect};
});

export function accessEffectFor(method: string, path: string) {
  return ACCESS_OPERATIONS.find((operation) => operation.route?.method === method.toUpperCase() && routePatternMatches(operation.route.path, path))?.effect;
}
