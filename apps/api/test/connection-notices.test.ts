import { describe, expect, it } from "vitest";
import { connectionSchema } from "@moat8/contract";
import { toConnectionView } from "../src/modules/connections/connections-view.js";
import type { ConnectionRow } from "../src/modules/connections/connections.table.js";
import { RuntimeSourceSession, UndeclaredNotice } from "../src/modules/ingestion/source-session.js";
import { telegramSource } from "../src/modules/ingestion/sources/telegram/telegram.js";

/**
 * **A Connection's notices: declared by a plugin, raised by a session, stored as keys, served in
 * words**.
 *
 * What only a unit can pin: that raising a key the plugin does not declare is a programming error at
 * the place it is raised, and that the Connection view resolves stored keys against the plugin's words
 * **when it is read**. That the connect writes them, a read replaces them and the bot's page shows them
 * is `integration/telegram-read-health.test.ts`'s.
 */

const AT = new Date("2026-09-11T09:00:00Z");

function aRow(notices: string[]): ConnectionRow {
  return {
    id: "01920000-0000-7000-8000-000000000022",
    vaultId: "01920000-0000-7000-8000-000000000001",
    sourceType: "telegram",
    pathName: null,
    accountLabel: "northwind_archive_bot",
    state: "active",
    tariffPaused: false,
    providerAccountId: "7000000001",
    credentialOwnerId: null,
    connectedAt: AT,
    config: {},
    grantedScopes: null,
    cursor: null,
    forceFullNextRead: false,
    cursorReset: null,
    lastFullReadAt: null,
    notices,
    createdAt: AT,
    updatedAt: AT,
  } as ConnectionRow;
}

const WORDS = {
  shelf_tilted: { title: "The shelf is tilted", body: "Level it, and the books stop sliding." },
  lamp_off: { title: "The lamp is off", body: "Switch it on." },
};

describe("the Connection view", () => {
  it("serves each stored key with the plugin's words, in stored order", () => {
    const view = toConnectionView(aRow(["lamp_off", "shelf_tilted"]), {
      supportsBrowse: false,
      enumeration: { kind: "incremental" },
      notices: WORDS,
    });
    expect(view.notices).toEqual([
      { key: "lamp_off", title: "The lamp is off", body: "Switch it on." },
      { key: "shelf_tilted", title: "The shelf is tilted", body: "Level it, and the books stop sliding." },
    ]);
  });

  it("resolves the words when it is read, so a copy change reaches a notice stored before it", () => {
    const row = aRow(["lamp_off"]);
    const reworded = { lamp_off: { title: "The lamp is dark", body: "Turn it on at the wall." } };
    expect(toConnectionView(row, { supportsBrowse: false, enumeration: undefined, notices: reworded }).notices).toEqual([
      { key: "lamp_off", title: "The lamp is dark", body: "Turn it on at the wall." },
    ]);
  });

  it("serves no words it does not have: a retired key, and every key of a Source that declares none", () => {
    expect(
      toConnectionView(aRow(["lamp_off", "a_retired_notice"]), { supportsBrowse: false, enumeration: undefined, notices: WORDS })
        .notices,
    ).toEqual([{ key: "lamp_off", title: "The lamp is off", body: "Switch it on." }]);
    expect(toConnectionView(aRow(["lamp_off"]), { supportsBrowse: false, enumeration: undefined }).notices).toEqual([]);
  });

  it("is additive on the wire: a body from before the field parses as no notices", () => {
    const view = toConnectionView(aRow([]), { supportsBrowse: false, enumeration: undefined });
    expect(view.notices).toEqual([]);
    // A body with every field but the new one, as a server from before it answered.
    const before = {
      id: view.id,
      source_type: view.sourceType,
      state: view.state,
      tariff_paused: view.tariffPaused,
      provider_account_id: view.providerAccountId,
      connected_at: view.connectedAt,
      config: view.config,
      granted_scopes: view.grantedScopes,
      sync_mode: view.syncMode,
      sync_mode_reason: view.syncModeReason,
      last_full_read_at: view.lastFullReadAt,
      cursor_reset: view.cursorReset,
      supports_browse: view.supportsBrowse,
      created_at: view.createdAt,
      updated_at: view.updatedAt,
    };
    expect(connectionSchema.parse(before).notices).toEqual([]);
  });
});

describe("raising a notice", () => {
  const session = (declared: readonly string[]): RuntimeSourceSession =>
    new RuntimeSourceSession({
      sourceType: "a-source",
      connectionId: "01920000-0000-7000-8000-000000000022",
      cursor: undefined,
      mode: "full",
      signal: new AbortController().signal,
      declaredNotices: new Set(declared),
    });

  it("keeps each declared key once, in the order first raised", () => {
    const raising = session(["lamp_off", "shelf_tilted"]);
    raising.raiseNotice("shelf_tilted");
    raising.raiseNotice("lamp_off");
    raising.raiseNotice("shelf_tilted");
    expect(raising.raisedNotices).toEqual(["shelf_tilted", "lamp_off"]);
  });

  it("⚠ throws for a key the plugin does not declare — a programming error, not a notice with no words", () => {
    const raising = session(["lamp_off"]);
    expect(() => raising.raiseNotice("lamp_of")).toThrow(UndeclaredNotice);
    expect(() => session([]).raiseNotice("lamp_off")).toThrow(/does not declare/);
    expect(raising.raisedNotices).toEqual([]);
  });
});

describe("Telegram's one notice", () => {
  it("is privacy_mode_on, in the spec's words", () => {
    expect(telegramSource.display.notices).toEqual({
      privacy_mode_on: {
        title: "The bot sees only commands in your groups",
        body:
          "Privacy mode is on for this bot. In @BotFather send /setprivacy, choose the bot and pick Disable, " +
          "then remove the bot from each group and add it again. Until then Moat8 receives only commands and " +
          "replies to the bot.",
      },
    });
  });
});
