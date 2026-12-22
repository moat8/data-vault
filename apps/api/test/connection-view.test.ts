import { describe, expect, it } from "vitest";
import { toConnectionView } from "../src/modules/connections/connections-view.js";
import type { ConnectionRow } from "../src/modules/connections/connections.table.js";

/**
 * **`sync_mode` and `sync_mode_reason` are derived, not stored**, and this is
 * where the derivation is pinned.
 *
 * The bug it exists for. the Fixture, and Google Calendar once it shipped. answered **`never_read`** however many reads it had completed. The contract defines that word
 * as *"no read has completed yet"*, the parallel UI worktree reads the contract rather than the
 * ticket, and so the screen would have said something false.
 */

const AT = new Date("2026-08-06T09:00:00Z");

function aRow(overrides: Partial<ConnectionRow> = {}): ConnectionRow {
  return {
    id: "c-1",
    vaultId: "v-1",
    sourceType: "oauth-test-source",
    pathName: null,
    accountLabel: "A source",
    state: "active",
    providerAccountId: "person@example.test",
    credentialOwnerId: null,
    connectedAt: AT,
    config: {},
    grantedScopes: ["read"],
    cursor: null,
    forceFullNextRead: false,
    cursorReset: null,
    lastFullReadAt: null,
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  } as ConnectionRow;
}

const INCREMENTAL = { supportsBrowse: true, enumeration: { kind: "incremental" } } as const;
const ALWAYS_FULL = { supportsBrowse: true, enumeration: { kind: "alwaysFull" } } as const;
const CENSUS = { supportsBrowse: true, enumeration: { kind: "census" } } as const;

describe("sync_mode_reason", () => {
  it("says not_supported for a Source with no incremental read, however much it has read", () => {
    // ⚠ Fifty successful reads behind it: a stored cursor and a completed full read. `never_read`
    // would be false twice over, and it is what this answered.
    const view = toConnectionView(aRow({ cursor: "page-50", lastFullReadAt: AT }), ALWAYS_FULL);

    expect(view.syncMode).toBe("full");
    expect(view.syncModeReason).toBe("not_supported");
  });

  it("says not_supported ahead of the other three, because they describe a degradation", () => {
    // A Source that never had an incremental read has not *degraded*, so "you narrowed the
    // selection" would imply the narrowing is why the read is full — and it is not.
    const view = toConnectionView(
      aRow({ forceFullNextRead: true, cursorReset: { at: AT.toISOString(), reason: "lost" } }),
      ALWAYS_FULL,
    );

    expect(view.syncModeReason).toBe("not_supported");
  });

  it("keeps the existing order among the three that do describe one", () => {
    const rows = [
      [aRow({ forceFullNextRead: true, cursorReset: { at: AT.toISOString(), reason: "lost" } }), "selection_changed"],
      [aRow({ cursorReset: { at: AT.toISOString(), reason: "lost" } }), "cursor_lost"],
      [aRow(), "never_read"],
      [aRow({ cursor: "page-2" }), null],
    ] as const;

    for (const [row, expected] of rows) {
      expect(toConnectionView(row, INCREMENTAL).syncModeReason).toBe(expected);
    }
  });

  it("says census for a census Source, whatever its columns say, because the other four are false of it", () => {
    // ⚠  A census Source stores a cursor, so the built union would have
    // called it `incremental`; absent, `never_read`; discarded, `cursor_lost`. All three describe a
    // read model it does not have. Its cursor is a *quiescence token* — a note that nothing had
    // changed — so losing it costs one extra listing, about a thousandth of a read.
    const rows = [
      aRow(),
      aRow({ cursor: "quiescent" }),
      aRow({ cursor: "quiescent", lastFullReadAt: AT }),
      aRow({ forceFullNextRead: true }),
      aRow({ cursorReset: { at: AT.toISOString(), reason: "lost" } }),
    ];

    for (const row of rows) {
      const view = toConnectionView(row, CENSUS);
      // Full every time, and not because a column is null: it re-lists its whole corpus by design.
      expect(view.syncMode).toBe("full");
      expect(view.syncModeReason).toBe("census");
    }
  });

  it("answers nothing it cannot know for a Source this build does not register", () => {
    // A Connection naming an unregistered Source cannot be read at all, so claiming it has an
    // incremental mode would be inventing a fact about a plugin that is not here.
    const view = toConnectionView(aRow({ cursor: "page-2" }), { supportsBrowse: false, enumeration: undefined });

    expect(view.syncMode).toBe("incremental");
    expect(view.syncModeReason).toBeNull();
  });

});
