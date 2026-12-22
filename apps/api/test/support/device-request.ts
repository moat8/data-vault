import { mintVaultScopeForResolvedPrincipal } from "../../src/platform/db/scope/vault-scope.js";
import { attachAuthenticatedRequest } from "../../src/platform/http/principal.js";

export const DEVICE_VAULT_ID = "00000000-0000-7000-8000-000000000001";

/**
 * A request the way the global guard leaves it for a Device — `requireDeviceCaller` reads exactly
 * this and nothing else — so a controller can be called directly, with no HTTP and no guard.
 */
export function deviceRequest(): object {
  const principal = { kind: "device-token", vaultId: DEVICE_VAULT_ID } as const;
  const request = {};
  attachAuthenticatedRequest(request, {
    principal,
    scope: mintVaultScopeForResolvedPrincipal(principal),
    session: undefined,
    device: { vaultId: DEVICE_VAULT_ID, deviceId: "00000000-0000-7000-8000-000000000002", connections: "all" },
  });
  return request;
}
