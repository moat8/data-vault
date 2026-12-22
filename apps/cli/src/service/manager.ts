import type { ServicePlan } from "./plan.js";

/**
 * One service manager — launchd or systemd — driving this Flavor's Background service.
 *
 * Nothing here knows anything about syncing: the service's whole body is `watch`, which already stops
 * cleanly on SIGTERM, the signal both managers send. That separation is why the service could arrive
 * without touching the sync engine.
 */
export interface ServiceManager {
  readonly kind: "launchd" | "systemd";
  /** Where the unit file lives: it is named by the Flavor, so a prod and a dev service coexist. */
  readonly unitPath: string;
  /** The unit file's text for `plan`, exactly as `install` would write it. */
  render(plan: ServicePlan): string;
  /**
   * Write the unit, register it, start it — over an existing one, so running `install` again is
   * how a person repairs or moves it. Returns notes worth showing the person; throws when the service
   * manager refuses.
   */
  install(plan: ServicePlan): Promise<string[]>;
  /** Stop and remove the service. Empty when none is installed; with `dryRun`, nothing is done. */
  uninstall(options: { readonly dryRun: boolean }): Promise<RemovalStep[]>;
}

/** One thing `uninstall` removes, and whether it did. `--dry-run` reports these unperformed. */
export interface RemovalStep {
  readonly what: string;
  readonly done: boolean;
}
