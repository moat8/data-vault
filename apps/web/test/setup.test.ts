import { ALL_CONNECTIONS, type DashboardConnectionWire, type DashboardDeviceWire } from "@moat8/contract";
import { describe, expect, it } from "vitest";
import { arrival, hasCodeWaiting, neverSetUp, setupIsHalfDone, setupState, sourcesRead } from "../src/dashboard/setup.js";

/**
 * **First run is a fact about the Vault, and this is that claim as a table**.
 *
 * The whole of `/start` and the whole of `SetupNotice` hang off these four values, so the cases that
 * matter are the ones a stored flag would have got wrong: a Vault whose only computer has been
 * turned off, and a Source that has authorized but not finished connecting.
 */

function aConnection(state: DashboardConnectionWire["state"] = "active"): DashboardConnectionWire {
  return {
    id: "b2f1e1a4-0000-4000-8000-000000000003",
    source_type: "fixture",
    source_name: "Ledger exports",
    account_label: "books@acme.test",
    via_bastion: false,
    tariff_paused: false,
    state,
    last_read_at: null,
    last_read_failed_at: null,
    file_count: 0,
    reading: false,
    read_progress: null,
    coverage: null,
  };
}

function aDevice(revokedAt: string | null = null): DashboardDeviceWire {
  return {
    kind: "standard",
    application: null,
    id: "b2f1e1a4-0000-4000-8000-000000000004",
    name: "Studio laptop",
    sources: ALL_CONNECTIONS,
    last_seen_at: null,
    revoked_at: revokedAt,
    file_filters: null,
    created_at: "2026-08-01T00:00:00.000Z",
    last_pulse_at: null,
    files_confirmed_at: null,
    client_name: null,
    client_version: null,
    client_kind: null,
    scope_edit_supported: false,
    platform: null,
    ip: null,
  };
}

describe("setupState reads the two facts and nothing else", () => {
  it("is nothing-yet on an untouched Vault", () => {
    expect(setupState({ connections: [], devices: [] })).toBe("nothing-yet");
  });

  it("needs a computer once a source is connected", () => {
    expect(setupState({ connections: [aConnection()], devices: [] })).toBe("needs-a-computer");
  });

  it("needs a source when a computer arrived first", () => {
    expect(setupState({ connections: [], devices: [aDevice()] })).toBe("needs-a-source");
  });

  it("is complete when both are true", () => {
    expect(setupState({ connections: [aConnection()], devices: [aDevice()] })).toBe("complete");
  });

  /**
   * A turned-off Device is a row on `/devices` and not a computer that receives files, so
   * turning the last one off puts setup back into the state it was actually in. A stored *you have
   * finished onboarding* flag is exactly what would have got this wrong, and it would have got it
   * wrong silently.
   */
  it("does not count a turned-off computer", () => {
    expect(setupState({ connections: [aConnection()], devices: [aDevice("2026-09-01T00:00:00.000Z")] })).toBe(
      "needs-a-computer",
    );
  });

});

describe("the notice speaks only in the two half-done states", () => {
  it("is silent on an untouched Vault and on a finished one", () => {
    expect(setupIsHalfDone("nothing-yet")).toBe(false);
    expect(setupIsHalfDone("complete")).toBe(false);
  });

  it("speaks when exactly one half is missing", () => {
    expect(setupIsHalfDone("needs-a-source")).toBe(true);
    expect(setupIsHalfDone("needs-a-computer")).toBe(true);
  });
});

describe("a code already waiting is not a reason to mint a second", () => {
  it("is false with none out and true with one", () => {
    expect(hasCodeWaiting([])).toBe(false);
    expect(
      hasCodeWaiting([
        {
          kind: "standard",
          application: null,
          id: "b2f1e1a4-0000-4000-8000-000000000005",
          sources: ALL_CONNECTIONS,
          expires_in_seconds: 3_600,
          file_filters: null,
          device_name: null,
        },
      ]),
    ).toBe(true);
  });
});

describe("neverSetUp tells a new Vault from one whose sources were all disconnected", () => {
  it("is true only with no source and no computer, not even a turned-off one", () => {
    expect(neverSetUp({ connections: [], devices: [] })).toBe(true);
    expect(neverSetUp({ connections: [], devices: [aDevice("2026-09-01T00:00:00.000Z")] })).toBe(false);
    expect(neverSetUp({ connections: [aConnection()], devices: [] })).toBe(false);
  });
});

/**
 * **What the finish may say, as a table**. `setupState()` above is unchanged — *complete*
 * still means a source and a linked computer — and this is the part *complete* could not say: whether
 * anything has reached that computer.
 */
describe("arrival says how far the files have got, from served facts only", () => {
  const COLD = { kind: "cold" } as const;
  const RUNNING = { kind: "all_connected", connection_count: 1 } as const;
  const PULSED = "2026-09-28T10:00:00.000Z";
  const READ = "2026-09-28T10:01:00.000Z";
  const FILES = "2026-09-28T10:02:00.000Z";

  function linked(facts: Partial<DashboardDeviceWire> = {}): DashboardDeviceWire {
    return { ...aDevice(), ...facts };
  }
  function read(): DashboardConnectionWire {
    return { ...aConnection(), last_read_at: READ };
  }

  it("is not-running for a computer that has never checked in", () => {
    expect(arrival({ connections: [aConnection()], devices: [linked()], vaultLine: RUNNING })).toBe("not-running");
  });

  it("is not-running while nobody is collecting, even after a first check-in", () => {
    expect(arrival({ connections: [read()], devices: [linked({ last_pulse_at: PULSED })], vaultLine: COLD })).toBe(
      "not-running",
    );
  });

  it("keeps not-running ahead of a first read that went without a computer", () => {
    expect(arrival({ connections: [read()], devices: [linked()], vaultLine: COLD })).toBe("not-running");
    expect(sourcesRead([read()])).toBe(true);
    expect(sourcesRead([aConnection()])).toBe(false);
  });

  it("is reading while a computer runs and nothing has been read", () => {
    expect(arrival({ connections: [aConnection()], devices: [linked({ last_pulse_at: PULSED })], vaultLine: RUNNING })).toBe(
      "reading",
    );
  });

  it("is on-the-way once a source has been read and no computer has said files are on its disk", () => {
    expect(arrival({ connections: [read()], devices: [linked({ last_pulse_at: PULSED })], vaultLine: RUNNING })).toBe(
      "on-the-way",
    );
  });

  it("is arrived once a linked computer confirmed files, whether or not it is running now", () => {
    const device = linked({ last_pulse_at: PULSED, files_confirmed_at: FILES });
    expect(arrival({ connections: [read()], devices: [device], vaultLine: RUNNING })).toBe("arrived");
    expect(arrival({ connections: [read()], devices: [device], vaultLine: COLD })).toBe("arrived");
  });

  it("does not count files on a turned-off computer", () => {
    const off = linked({ revoked_at: "2026-09-28T11:00:00.000Z", last_pulse_at: PULSED, files_confirmed_at: FILES });
    const fresh = { ...linked({ last_pulse_at: PULSED }), id: "b2f1e1a4-0000-4000-8000-000000000009" };
    expect(arrival({ connections: [read()], devices: [off, fresh], vaultLine: RUNNING })).toBe("on-the-way");
  });
});
