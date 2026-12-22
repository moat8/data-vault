// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { DASHBOARD_API_BASE_PATH, type SshKeyWire, type VaultSshKeysResponseWire } from "@moat8/contract";
import { createQueryClient } from "../src/api/query-client.js";
import { copy } from "../src/copy.js";
import { resetPollRegime } from "../src/dashboard/poll.js";
import { VaultKeyPanel } from "../src/screens/vault-key-panel.js";

/**
 * **The Vault key panel**  — Moat8's SSH key for this Vault: the public
 * line with a copy button, its fingerprint, *Regenerate*, and — while an old key is still kept — both
 * keys and *Retire the old key*, which confirms first. So it is rendered on its own here. The server's half is
 * `apps/api/test/integration/vault-ssh-key.test.ts`.
 */

const BASE = `${DASHBOARD_API_BASE_PATH}/vault/ssh-key`;

/** Synthetic keys: the blobs are not keys, and nothing here parses them. */
const OLD: SshKeyWire = {
  public_key: "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQCold moat8-data-vault@vault.test",
  fingerprint: "SHA256:0ldK3y0ldK3y0ldK3y0ldK3y0ldK3y0ldK3y0ldK3yA",
  created_at: "2026-09-01T08:00:00.000Z",
};
const NEW: SshKeyWire = {
  public_key: "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQCnew moat8-data-vault@vault.test",
  fingerprint: "SHA256:N3wK3yN3wK3yN3wK3yN3wK3yN3wK3yN3wK3yN3wK3yA",
  created_at: "2026-09-15T08:00:00.000Z",
};

const oneKey: VaultSshKeysResponseWire = { current: OLD, previous: null };
const rotated: VaultSshKeysResponseWire = { current: NEW, previous: OLD };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Handlers keyed by `METHOD path`; the read answers whatever `state.keys` holds now. */
function serve(state: { keys: VaultSshKeysResponseWire }, handlers: Record<string, () => Response> = {}) {
  const all: Record<string, () => Response> = {
    [`GET ${BASE}`]: () => json(state.keys),
    ...handlers,
  };
  vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
    const handler = all[`${(init?.method ?? "GET").toUpperCase()} ${String(input)}`];
    if (!handler) return Promise.resolve(json({ error: "not_found", message: "no handler" }, 404));
    return Promise.resolve(handler());
  });
}

const callsTo = (method: string, path: string): number =>
  vi.mocked(globalThis.fetch).mock.calls.filter(
    ([input, init]) => String(input) === path && (init?.method ?? "GET").toUpperCase() === method,
  ).length;

function renderPanel() {
  render(
    <QueryClientProvider client={createQueryClient()}>
      <VaultKeyPanel />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  document.cookie = "session_csrf=a-token-for-the-double-submit";
});

afterEach(() => {
  cleanup();
  resetPollRegime();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the Vault key panel", () => {
  it("shows the key, its fingerprint and that it is the same for every database — and no retire", async () => {
    serve({ keys: oneKey });
    renderPanel();

    expect(await screen.findByText(OLD.public_key)).toBeTruthy();
    expect(screen.getByText(copy.vaultKey.title)).toBeTruthy();
    expect(screen.getByText(OLD.fingerprint, { exact: false })).toBeTruthy();
    expect(screen.getByText(copy.vaultKey.sameKey)).toBeTruthy();
    expect(screen.getByRole("button", { name: copy.vaultKey.regenerate })).toBeTruthy();
    expect(screen.getByText(copy.vaultKey.regenerateNote)).toBeTruthy();
    expect(screen.queryByRole("button", { name: copy.vaultKey.retire })).toBeNull();
  });

  it("copies the public line", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    serve({ keys: oneKey });
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: copy.vaultKey.copy }));

    expect(writeText).toHaveBeenCalledWith(OLD.public_key);
  });

  it("draws nothing while the Vault has no key", async () => {
    serve({ keys: { current: null, previous: null } });
    renderPanel();

    await waitFor(() => expect(callsTo("GET", BASE)).toBe(1));
    expect(screen.queryByText(copy.vaultKey.title)).toBeNull();
  });

  it("regenerates: both keys show, the old one labelled, and retire is offered", async () => {
    const state = { keys: oneKey };
    serve(state, {
      [`POST ${BASE}/regenerate`]: () => {
        state.keys = rotated;
        return json(rotated);
      },
    });
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: copy.vaultKey.regenerate }));

    expect(await screen.findByText(NEW.public_key)).toBeTruthy();
    expect(screen.getByText(OLD.public_key)).toBeTruthy();
    expect(screen.getByText(copy.vaultKey.oldKey)).toBeTruthy();
    expect(screen.getByRole("button", { name: copy.vaultKey.retire })).toBeTruthy();
    expect(callsTo("POST", `${BASE}/regenerate`)).toBe(1);
    // Two slots, no queue: a second regenerate would only be refused, so it is not offered, and the old
    // key — already on the bastions — has nothing to copy.
    expect(screen.queryByRole("button", { name: copy.vaultKey.regenerate })).toBeNull();
    expect(screen.getAllByRole("button", { name: copy.vaultKey.copy })).toHaveLength(1);
  });

  it("says why when a regenerate is refused because an old key is still kept", async () => {
    serve(
      { keys: oneKey },
      {
        [`POST ${BASE}/regenerate`]: () =>
          json({ error: "previous_key_exists", message: "Retire the old key before making a new one" }, 409),
      },
    );
    renderPanel();

    fireEvent.click(await screen.findByRole("button", { name: copy.vaultKey.regenerate }));

    expect(await screen.findByText(copy.failure.sentence("previous_key_exists"))).toBeTruthy();
  });

  it("retires the old key only after the warning is confirmed", async () => {
    const state = { keys: rotated };
    serve(state, {
      [`DELETE ${BASE}/previous`]: () => {
        state.keys = { current: NEW, previous: null };
        return new Response(null, { status: 204 });
      },
    });
    renderPanel();

    // Cancelled: nothing is sent.
    fireEvent.click(await screen.findByRole("button", { name: copy.vaultKey.retire }));
    const warning = await screen.findByRole("alertdialog");
    expect(within(warning).getByText(copy.vaultKey.retireConfirm.warning)).toBeTruthy();
    fireEvent.click(within(warning).getByRole("button", { name: copy.vaultKey.retireConfirm.cancel }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(callsTo("DELETE", `${BASE}/previous`)).toBe(0);

    // Confirmed: sent once, and the old key goes from the panel.
    fireEvent.click(screen.getByRole("button", { name: copy.vaultKey.retire }));
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: copy.vaultKey.retireConfirm.confirm }),
    );

    await waitFor(() => expect(screen.queryByText(OLD.public_key)).toBeNull());
    expect(screen.getByText(NEW.public_key)).toBeTruthy();
    expect(callsTo("DELETE", `${BASE}/previous`)).toBe(1);
    expect(screen.queryByRole("button", { name: copy.vaultKey.retire })).toBeNull();
  });
});
