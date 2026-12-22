import type { ConnectionScope } from "../../platform/db/scope/connection-scope.js";
import type { FileFilters } from "../../platform/db/scope/file-filter.js";
import type { VaultScope } from "../../platform/db/scope/vault-scope.js";
import { ApiError } from "../../platform/http/api-error.js";
import { requireAuthenticatedRequest } from "../../platform/http/principal.js";

/**
 * **The whole of a Device's scope, in one place** — the Vault the token named, and the Connections
 * it may reach.
 *
 * The three data-plane routes each need both halves, and each of them would otherwise repeat the
 * `principal.kind` check and the `device.connections` read. Written once so that "a session cannot
 * read Vault contents" is a property of the surface rather than three copies of an `if`.
 *
 * ## Why a session is refused rather than served
 *
 * **the dashboard will never serve or even list files**, so the Manifest's only
 * reader is a Device. That is what makes "the endpoint cannot be reached by following a link" true
 * — a browser navigation carries no `Authorization` header, and a `403` here means a cookie that
 * arrived on one of these routes buys nothing even if the Origin and CSRF layers were somehow
 * satisfied.
 */
export interface DeviceCaller {
  readonly scope: VaultScope;
  readonly connections: ConnectionScope;
  readonly manifestVersion?: string | undefined;
  /** Narrows `connections` file by file; `{}` when the Device has no filter. */
  readonly fileFilters: FileFilters;
  /**
   * Which Device is calling. The Vault comes from the token and so does this — it is the row a
   * delivery confirmation belongs to [T6], and it is never taken from the body.
   */
  readonly deviceId: string;
}

export function requireDeviceCaller(request: object): DeviceCaller {
  const { principal, scope, device } = requireAuthenticatedRequest(request);
  if (principal.kind !== "device-token" || !device) {
    throw new ApiError(403, "forbidden", "Only a Device reads a Vault's contents");
  }
  return {
    scope,
    connections: device.connections,
    manifestVersion: device.manifestVersion,
    fileFilters: device.fileFilters ?? {},
    deviceId: device.deviceId,
  };
}
