import type { DesktopState, UpdateMode, UpdateState } from "../shared/ipc.js";
import { effectiveMode } from "../shared/update-mode.js";
import { formatRelativeTime } from "./format.js";

/**
 * The Settings **Updates** panel's decision layer — the pure "what should the panel show, given the
 * whole `DesktopState` and the clock" question, split out so it is table-testable without jsdom (the
 * same shape as `update-banner.ts`). The panel component only paints what this returns; every branch
 * of the UX contract — the Mode picker's value, the metered clamp + its notice, the inline
 * per-phase status, and the relative "last checked" line — is decided here.
 *
 * Where the banner is the *ambient* indicator on the Vaults screen, this is the *inline* one on the
 * Settings screen: the top banner is hidden there and the same `state.update` is shown here instead,
 * beside the picker. `up-to-date` (the manual Check's "no newer Release" reply) shows only here.
 */

/** The metered-clamp explanation, shown when a metered link has forced the effective Mode to `notify`. */
export const METERED_NOTICE =
  "You're on a metered connection, so automatic downloads are paused. Use Download & Install to update anyway.";

/** The panel's "last checked" line before any successful check has completed. */
export const NEVER_CHECKED = "Not checked yet";

/**
 * The inline status for the current update phase — total over the `UpdateState.phase` union. Raw
 * byte counts (`sizeBytes`, `transferredBytes`/`totalBytes`) cross unformatted; the component turns
 * them into MB via `format.ts` (the single home for that), and computes the `<progress>` ratio from
 * the download pair. `idle`/`checking` carry nothing — the "last checked" line speaks for them.
 */
export type PanelStatus =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "available"; version: string | null; sizeBytes: number | null }
  | { kind: "downloading"; version: string | null; transferredBytes: number | null; totalBytes: number | null }
  | { kind: "ready"; version: string | null }
  | { kind: "up-to-date" }
  | { kind: "unavailable"; message: string | null }
  | { kind: "error"; message: string | null };

/**
 * Everything the Updates panel paints. `mode` is the picker's current value; `effectiveMode` is what
 * the app actually acts on after the metered clamp (equal to `mode` when unmetered). `metered` drives
 * the notice — `meteredNotice` is the sentence when clamped, `null` otherwise. `lastChecked` is
 * already the display string ("just now", "5 minutes ago", or `NEVER_CHECKED`), because computing it
 * needs the injected `now`, which the component does not have.
 */
export interface UpdatesPanelView {
  mode: UpdateMode;
  effectiveMode: UpdateMode;
  metered: boolean;
  meteredNotice: string | null;
  status: PanelStatus;
  lastChecked: string;
}

/** Fold an `UpdateState` into the panel's inline status. Exhaustive by return, no `default`. */
function panelStatus(update: UpdateState): PanelStatus {
  switch (update.phase) {
    case "idle":
      return { kind: "idle" };
    case "checking":
      return { kind: "checking" };
    case "available":
      return { kind: "available", version: update.version, sizeBytes: update.sizeBytes };
    case "downloading":
      return {
        kind: "downloading",
        version: update.version,
        transferredBytes: update.transferredBytes,
        totalBytes: update.totalBytes,
      };
    case "ready":
      return { kind: "ready", version: update.version };
    case "up-to-date":
      return { kind: "up-to-date" };
    case "error":
      return { kind: "error", message: update.message };
    case "unavailable":
      return { kind: "unavailable", message: update.message };
  }
}

/**
 * Fold the whole `DesktopState` plus the clock into the Updates panel view-model. Total over the
 * phase union (the switch in `panelStatus` is exhaustive by return). The metered clamp reuses the
 * one ladder home, `shared/update-mode.ts` `effectiveMode`, so the panel never re-encodes the truth.
 */
export function decideUpdatesPanel(state: DesktopState, now: Date): UpdatesPanelView {
  return {
    mode: state.updateMode,
    effectiveMode: effectiveMode(state.updateMode, state.metered),
    metered: state.metered,
    meteredNotice: state.metered ? METERED_NOTICE : null,
    status: panelStatus(state.update),
    lastChecked:
      state.lastUpdateCheckAt === null ? NEVER_CHECKED : formatRelativeTime(state.lastUpdateCheckAt, now),
  };
}
