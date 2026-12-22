import type { FleetStatus, VaultStatus } from "../../shared/vault-status.js";
import { platformWords } from "../platform-words.js";

/**
 * The window's vocabulary layer. `shared/vault-status.ts` decides the *verdict* (an enum-like
 * status); this module turns each verdict into the exact words a card or the status strip
 * shows. Splitting them keeps the branching in one tested place and stops a component from
 * inventing a control the status model doesn't allow.
 *
 * Pure: a status in, a bag of strings out. No DOM, no state.
 */

/**
 * One badge and one sentence per Vault.
 *
 * There is no button label here any more. The card face used to carry a per-status action
 * ("Sync now" / "Retry sync"), and it is gone: its footer now offers the two things worth doing
 * to a working Vault, neither of which depends on the status. `busy` stays because the gear
 * sheet's own Sync button still has to go quiet mid-sync.
 */
export interface CardText {
  tone: "red" | "blue" | "gray" | "green";
  badge: string;
  sentence: string;
  busy?: boolean;
}

/**
 * A per-Vault verdict → the card's words. These strings are ported verbatim from the old
 * `statusOf()`; the only change is that the *branching* now lives in `vaultStatus()`, so this
 * is a total mapping over the closed `VaultStatus` union (no `default`, exhaustive by return).
 */
export function cardText(status: VaultStatus, platform = "darwin"): CardText {
  switch (status) {
    case "suspended":
      return { tone: "gray", badge: "Access suspended", sentence: "Your files are preserved. Manage your subscription to resume syncing." };
    case "error":
      return {
        tone: "red",
        badge: "Error",
        sentence: "The last sync failed. Open the gear for the details.",
      };
    case "syncing":
      return { tone: "blue", badge: "Syncing…", sentence: "", busy: true };
    case "paused":
      return {
        tone: "gray",
        badge: "Paused",
        sentence: "This folder isn't being watched right now.",
      };
    case "waiting-contents":
      return {tone: "gray", badge: "Waiting for contents", sentence: "Available files are downloaded and local copies are kept. While watching, remaining contents download automatically when available."};
    case "waiting":
      return {
        tone: "gray",
        badge: "Waiting for first sync",
        sentence: "Connected. The first sync starts shortly.",
      };
    case "degraded":
      return {
        tone: "green",
        badge: "Synced",
        sentence: `This server can't push updates, so this ${platformWords(platform).machine} checks on a timer.`,
      };
    case "synced":
      return { tone: "green", badge: "Synced", sentence: "" };
  }
}

/** The status strip's headline: a colour modifier for `.strip-headline` and its title. */
export interface StripText {
  /** The class added to `.strip-headline` — "" for the healthy green default. */
  mod: "" | "warn" | "idle";
  title: string;
}

/**
 * An overall fleet verdict → the strip's words. Note the deliberate consequence of composing on
 * `fleetStatus`: it ranks `syncing` above `idle`, so a manual sync while otherwise paused now
 * reads "Syncing your files" rather than the old strip's "Nothing is being watched". `empty` never
 * reaches the strip (it renders only when connected) but is mapped for totality.
 */
export function fleetText(status: FleetStatus): StripText {
  switch (status) {
    case "attention":
      return { mod: "warn", title: "Some files aren't arriving" };
    case "syncing":
      return { mod: "", title: "Syncing your files" };
    case "idle":
      return { mod: "idle", title: "Nothing is being watched" };
    case "waiting-contents":
      return {mod: "idle", title: "Waiting for the server to provide some files"};
    case "synced":
      return { mod: "", title: "Your files are up to date" };
    case "empty":
      return { mod: "idle", title: "Nothing is being watched" };
  }
}
