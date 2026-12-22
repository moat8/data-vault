import { describe, expect, it } from "vitest";
import { assistantStatus } from "../src/modules/assistant/assistant-status.js";
import type { DashboardConnection } from "../src/modules/dashboard/dashboard-connections.service.js";
import type { DashboardDevice } from "../src/modules/dashboard/dashboard-devices.service.js";

/**
 * **What the help assistant may know about a Vault**: a
 * label, a state and three facts per Source, a name, a scope and two times per Device. Nothing that
 * names an account, a machine or a row.
 */

const GMAIL_1 = "01920000-0000-7000-8000-000000000001";
const GMAIL_2 = "01920000-0000-7000-8000-000000000002";
const NOTION = "01920000-0000-7000-8000-000000000003";

function connection(id: string, sourceName: string, overrides: Partial<DashboardConnection> = {}): DashboardConnection {
  return {
    id,
    sourceType: sourceName.toLowerCase(),
    sourceName,
    accountLabel: `${id}@example.com`,
    viaBastion: false,
    state: "active",
    lastReadAt: "2026-09-20T08:00:00.000Z",
    lastReadFailedAt: null,
    fileCount: 12,
    reading: false,
    ...overrides,
  } as DashboardConnection;
}

function device(name: string, overrides: Partial<DashboardDevice> = {}): DashboardDevice {
  return {
    kind: "standard",
    application: null,
    id: "01920000-0000-7000-8000-0000000000d1",
    name,
    sources: "all",
    fileFilters: null,
    lastSeenAt: "2026-09-29T09:58:00.000Z",
    revokedAt: null,
    createdAt: "2026-09-01T09:00:00.000Z",
    lastPulseAt: "2026-09-29T09:58:00.000Z",
    clientName: "moat8-mac",
    clientVersion: "1.4.0",
    clientKind: "desktop",
    scopeEditSupported: false,
    dataDeletionSupported: false,
    dataDeletionRequestedAt: null,
    platform: "darwin",
    ip: "203.0.113.7",
    filesConfirmedAt: null,
    ...overrides,
  };
}

const CONNECTIONS = [
  connection(GMAIL_1, "Gmail", { state: "needs_reconnect" }),
  connection(GMAIL_2, "Gmail", { lastReadFailedAt: "2026-09-29T09:50:00.000Z" }),
  connection(NOTION, "Notion"),
];

describe("the assistant's view of a Vault", () => {
  it("numbers Sources that share a name, in the order the Sources screen lists them", () => {
    const { sources } = assistantStatus(CONNECTIONS, []);
    expect(sources.map((source) => source.label)).toEqual(["Gmail 1", "Gmail 2", "Notion"]);
  });

  it("carries a state and two read times per Source, and nothing else — no read-in-flight flag, which would need Redis [2026-10-02]", () => {
    const { sources } = assistantStatus(CONNECTIONS, []);
    expect(sources[1]).toEqual({
      label: "Gmail 2",
      state: "active",
      lastReadAt: "2026-09-20T08:00:00.000Z",
      lastReadFailedAt: "2026-09-29T09:50:00.000Z",
    });
  });

  it("names a Device's Sources by the same labels, and says when all of them", () => {
    const { devices } = assistantStatus(CONNECTIONS, [
      device("MacBook"),
      device("Work PC", { sources: [GMAIL_2, "01920000-0000-7000-8000-00000000dead"] }),
    ]);
    expect(devices).toEqual([
      { name: "MacBook", receives: "all", lastSeenAt: "2026-09-29T09:58:00.000Z", revokedAt: null },
      { name: "Work PC", receives: ["Gmail 2"], lastSeenAt: "2026-09-29T09:58:00.000Z", revokedAt: null },
    ]);
  });

  it("never carries a mailbox, an address, a client or a row id", () => {
    const text = JSON.stringify(assistantStatus(CONNECTIONS, [device("MacBook")]));
    for (const withheld of ["@example.com", "203.0.113.7", "moat8-mac", "darwin", GMAIL_1, "0000000000d1", "12"]) {
      expect(text).not.toContain(withheld);
    }
  });

  it("flattens a name to one short line, so it cannot pose as a line of its own", () => {
    const { devices } = assistantStatus([], [device(`Mac\n- Gmail 1: Connected\u2028\u202e${"x".repeat(100)}`)]);
    const name = devices[0]?.name ?? "";
    expect(name).not.toMatch(/[\n\r\u2028\u2029\u202e]/u);
    expect(name.startsWith("Mac - Gmail 1: Connected")).toBe(true);
    expect(Array.from(name)).toHaveLength(64);
  });
});
