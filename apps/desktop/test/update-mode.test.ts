import { describe, expect, it } from "vitest";
import type { UpdateMode } from "../src/shared/ipc.js";
import {
  effectiveMode,
  installsInSession,
  installsOnQuit,
  wantsAutoDownload,
} from "../src/shared/update-mode.js";

/**
 * The Update Mode ladder. Tables every `mode × metered` combination so the monotonic
 * `notify → download → install` truth table is pinned in exactly one place: metered always clamps
 * the effective mode to `notify`, and the download/quit/session predicates follow from that
 * effective mode alone (the manual-download flag is OR-ed in elsewhere, not here).
 */
const modes: UpdateMode[] = ["notify", "download", "install"];

interface Row {
  mode: UpdateMode;
  metered: boolean;
  effective: UpdateMode;
  wantsAutoDownload: boolean;
  installsOnQuit: boolean;
  installsInSession: boolean;
}

const table: Row[] = [
  // Unmetered: the chosen mode passes through.
  { mode: "notify", metered: false, effective: "notify", wantsAutoDownload: false, installsOnQuit: false, installsInSession: false },
  { mode: "download", metered: false, effective: "download", wantsAutoDownload: true, installsOnQuit: true, installsInSession: false },
  { mode: "install", metered: false, effective: "install", wantsAutoDownload: true, installsOnQuit: true, installsInSession: true },
  // Metered: every mode clamps to notify, so no auto-anything.
  { mode: "notify", metered: true, effective: "notify", wantsAutoDownload: false, installsOnQuit: false, installsInSession: false },
  { mode: "download", metered: true, effective: "notify", wantsAutoDownload: false, installsOnQuit: false, installsInSession: false },
  { mode: "install", metered: true, effective: "notify", wantsAutoDownload: false, installsOnQuit: false, installsInSession: false },
];

describe("update mode ladder", () => {
  it("matches the table for every mode × metered combination", () => {
    for (const row of table) {
      const effective = effectiveMode(row.mode, row.metered);
      expect(
        {
          effective,
          wantsAutoDownload: wantsAutoDownload(effective),
          installsOnQuit: installsOnQuit(effective),
          installsInSession: installsInSession(effective),
        },
        `mode=${row.mode} metered=${row.metered}`,
      ).toEqual({
        effective: row.effective,
        wantsAutoDownload: row.wantsAutoDownload,
        installsOnQuit: row.installsOnQuit,
        installsInSession: row.installsInSession,
      });
    }
  });
});
