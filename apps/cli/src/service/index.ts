import type { Flavor } from "../flavor.js";
import type { ServiceHost } from "./host.js";
import { LaunchdManager } from "./launchd.js";
import type { ServiceManager } from "./manager.js";
import { SystemdManager } from "./systemd.js";

/**
 * The Background service: `watch`, kept running by the operating system's service manager and named
 * by the Flavor. `install` and `uninstall` are its only callers.
 */

export { type CommandResult, type ServiceHost, selfInvocation, systemServiceHost } from "./host.js";
export { renderLaunchdPlist } from "./launchd.js";
export type { RemovalStep, ServiceManager } from "./manager.js";
export { type ServicePlan, buildServicePlan, volatileRuntimeWarning } from "./plan.js";
export { renderSystemdUnit } from "./systemd.js";

/**
 * This Flavor's service on `host`, or `null` where there is no service manager we drive. Windows is
 * the deliberate gap (the spec's *Out of Scope*): `null` lets the commands say so plainly.
 */
export function serviceManager(flavor: Flavor, host: ServiceHost): ServiceManager | null {
  if (host.platform === "darwin") return new LaunchdManager(flavor, host);
  if (host.platform === "linux") return new SystemdManager(flavor, host);
  return null;
}
