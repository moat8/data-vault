import { describe, expect, it } from "vitest";
import type { UpdateState } from "../src/shared/ipc.js";
import {
  DEFAULT_BLOCKING_MESSAGE,
  ERROR_DISMISS_KEY,
  decideUpdateBanner,
} from "../src/renderer/update-banner.js";

/**
 * The update banner's decision layer, guarded as a table — pure, no jsdom, no Electron. Every
 * branch of the UX contract is pinned here: what shows for each `phase`, that dismissal
 * is remembered by *version identity* (so a newer ready offer reappears), and that a `blocking`
 * offer ignores dismissal entirely and omits its [Later].
 */

function update(overrides: Partial<UpdateState> = {}): UpdateState {
  return {
    phase: "idle",
    version: null,
    percent: null,
    blocking: false,
    message: null,
    sizeBytes: null,
    transferredBytes: null,
    totalBytes: null,
    ...overrides,
  };
}

describe("decideUpdateBanner", () => {
  it("keeps an unpublished platform feed out of the ambient banner without hiding a version floor", () => {
    expect(decideUpdateBanner(update({ phase: "unavailable", message: "No Windows feed" }), null)).toEqual({ kind: "hidden" });
    expect(decideUpdateBanner(update({ phase: "unavailable", blocking: true }), null).kind).toBe("blocking");
  });
  it("idle → nothing", () => {
    expect(decideUpdateBanner(update({ phase: "idle" }), null)).toEqual({ kind: "hidden" });
  });

  it("checking → nothing", () => {
    expect(decideUpdateBanner(update({ phase: "checking" }), null)).toEqual({ kind: "hidden" });
  });

  it("available → its own actionable card carrying version + the Release weight", () => {
    expect(
      decideUpdateBanner(update({ phase: "available", version: "2.1.0", sizeBytes: 92_000_000 }), null),
    ).toEqual({ kind: "available", version: "2.1.0", sizeBytes: 92_000_000 });
  });

  it("available with no weight yet → sizeBytes passes through as null", () => {
    expect(decideUpdateBanner(update({ phase: "available", version: "2.1.0" }), null)).toEqual({
      kind: "available",
      version: "2.1.0",
      sizeBytes: null,
    });
  });

  it("downloading → carries the raw transferred/total bytes for the MB line", () => {
    expect(
      decideUpdateBanner(
        update({ phase: "downloading", version: "2.1.0", transferredBytes: 45_200_000, totalBytes: 92_000_000 }),
        null,
      ),
    ).toEqual({
      kind: "downloading",
      version: "2.1.0",
      transferredBytes: 45_200_000,
      totalBytes: 92_000_000,
    });
  });

  it("downloading before the first progress tick → the byte counts pass through as null", () => {
    expect(
      decideUpdateBanner(update({ phase: "downloading", version: "2.1.0" }), null),
    ).toEqual({ kind: "downloading", version: "2.1.0", transferredBytes: null, totalBytes: null });
  });

  it("up-to-date → hidden in the banner (it shows only inline in Settings)", () => {
    expect(decideUpdateBanner(update({ phase: "up-to-date" }), null)).toEqual({ kind: "hidden" });
  });

  it("ready → shows install with a dismiss key", () => {
    expect(decideUpdateBanner(update({ phase: "ready", version: "2.1.0" }), null)).toEqual({
      kind: "ready",
      version: "2.1.0",
      dismissKey: "2.1.0",
    });
  });

  it("ready + dismissed(same version) → hidden", () => {
    expect(decideUpdateBanner(update({ phase: "ready", version: "2.1.0" }), "2.1.0")).toEqual({
      kind: "hidden",
    });
  });

  it("ready + dismissed but a newer version → shows again", () => {
    expect(decideUpdateBanner(update({ phase: "ready", version: "2.2.0" }), "2.1.0")).toEqual({
      kind: "ready",
      version: "2.2.0",
      dismissKey: "2.2.0",
    });
  });

  it("blocking → shows even if that version was dismissed, and carries no dismiss key", () => {
    const view = decideUpdateBanner(
      update({ phase: "ready", version: "2.1.0", blocking: true, message: "please update now" }),
      "2.1.0",
    );
    expect(view).toEqual({
      kind: "blocking",
      version: "2.1.0",
      message: "please update now",
      action: "restart",
    });
    expect(view).not.toHaveProperty("dismissKey");
  });

  it("blocking without a policy note → falls back to the default message", () => {
    expect(
      decideUpdateBanner(update({ phase: "ready", version: "2.1.0", blocking: true }), null),
    ).toEqual({
      kind: "blocking",
      version: "2.1.0",
      message: DEFAULT_BLOCKING_MESSAGE,
      action: "restart",
    });
  });

  /**
   * The server's `426` sets `blocking` with the updater still `idle` — there is no
   * Release sitting on disk, and the phase-first rule this replaces would have painted nothing at
   * all while syncing was stopped.
   */
  it("blocking while idle → still shows, and offers the check that would fix it", () => {
    expect(
      decideUpdateBanner(update({ phase: "idle", blocking: true, message: "too old" }), "2.1.0"),
    ).toEqual({ kind: "blocking", version: null, message: "too old", action: "check" });
  });

  it("blocking with a Release offered but not fetched → offers the download", () => {
    expect(
      decideUpdateBanner(update({ phase: "available", version: "2.1.0", blocking: true }), null),
    ).toEqual({
      kind: "blocking",
      version: "2.1.0",
      message: DEFAULT_BLOCKING_MESSAGE,
      action: "download",
    });
  });

  it("error → a dismissible line", () => {
    expect(decideUpdateBanner(update({ phase: "error", message: "boom" }), null)).toEqual({
      kind: "error",
      dismissKey: ERROR_DISMISS_KEY,
    });
  });

  it("error + dismissed → hidden", () => {
    expect(decideUpdateBanner(update({ phase: "error" }), ERROR_DISMISS_KEY)).toEqual({
      kind: "hidden",
    });
  });
});
