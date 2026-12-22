// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import {
  AUTH_BASE_PATH,
  DASHBOARD_API_BASE_PATH,
  SIGN_IN_METHODS_PATH,
  STEP_UP_EMAIL_CONFIRM_PATH,
  STEP_UP_EMAIL_REQUEST_PATH,
  STEP_UP_WINDOW_NAME,
  STEP_UP_WINDOW_PATH,
} from "@moat8/contract";
import { createQueryClient } from "../src/api/query-client.js";
import { copy } from "../src/copy.js";
import { resetPollRegime } from "../src/dashboard/poll.js";
import { createAppRouter } from "../src/router.js";
import { chooseDoors } from "../src/session/step-up-doors.js";
import { STEP_UP_RESUME_KEY } from "../src/session/step-up-resume.js";

/**
 * **Confirming it is you without leaving the page**.
 *
 * A device named, a source chosen, a filter
 * typed. and back on an empty form. Every case below keeps
 * the screen mounted and asserts what a person would check first: what they typed is still there.
 * The second review (same day) settled the layout: one primary door — the way this session signed
 * in — and the other as a line of text, and Google not at all for an Account without it. The third
 * (after the call with the backend engineer, same day) moved the ask in front of the form: a screen
 * whose window has already run out shows the doors where the form will be.
 */

const PAST = new Date(Date.now() - 60_000).toISOString();
const FUTURE = new Date(Date.now() + 55 * 60_000).toISOString();
const LATER = new Date(Date.now() + 60 * 60_000).toISOString();

const CONNECTIONS = {
  plan: {plan: "free" as const, connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-15T00:00:00.000Z"}, vault: { line: { kind: "cold" }, poll_interval_seconds: 45 },
  connections: [
    {
      id: "b2f1e1a4-0000-4000-8000-000000000003",
      source_type: "fixture",
      source_name: "Google Drive",
      account_label: "eb@example.test",
      via_bastion: false,
      tariff_paused: false,
      state: "active",
      last_read_at: null,
      last_read_failed_at: null,
      file_count: 0,
      reading: false,
      read_progress: null,
      coverage: null,
    },
  ],
};

const DOORS = {
  step_up_path: `${AUTH_BASE_PATH}/google/step-up`,
  window_path: STEP_UP_WINDOW_PATH,
  email_path: STEP_UP_EMAIL_REQUEST_PATH,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

interface World {
  reauthenticatedUntil: string;
  signInMethod: "google" | "email" | null;
  googleLinked: boolean;
  mint: () => Response;
  emailRequests: number;
  sessionReads: number;
  emailAnswer: () => Response;
  /** What `GET /api/auth/methods` says; unset, it answers 404 and every door the server named shows. */
  methods?: { google: boolean; email: boolean };
}

function world(over: Partial<World> = {}): World {
  const base: World = {
    reauthenticatedUntil: FUTURE,
    signInMethod: "email",
    googleLinked: false,
    mint: () => json({}, 500),
    emailRequests: 0,
    sessionReads: 0,
    emailAnswer: () => json({ sent: true, to: "e…@example.test" }),
  };
  const result = { ...base, ...over };
  if (over.mint === undefined) {
    result.mint = () =>
      json(
        {
          error: "step_up_required",
          message: "Recent authentication is required for this operation",
          details: { ...DOORS, google_linked: result.googleLinked, sign_in_method: result.signInMethod },
        },
        403,
      );
  }
  return result;
}

function serve(state: World) {
  vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
    const path = String(input);
    if (path === `${DASHBOARD_API_BASE_PATH}/account`) return Promise.resolve(json({email:"owner@example.com",connected_since:"2026-08-01T00:00:00.000Z",analytics_objected_at:null,plan_choice_completed_at:"2026-08-01T00:00:00.000Z"}));
    const method = init?.method ?? "GET";
    if (path === `${AUTH_BASE_PATH}/session`) {
      state.sessionReads += 1;
      return Promise.resolve(
        json({
          account_id: "b2f1e1a4-0000-4000-8000-000000000001",
          vault_id: "b2f1e1a4-0000-4000-8000-000000000002",
          expires_at: "2027-01-01T00:00:00.000Z",
          reauthenticated_until: state.reauthenticatedUntil,
          sign_in_method: state.signInMethod,
          google_linked: state.googleLinked,
        }),
      );
    }
    if (path === SIGN_IN_METHODS_PATH && state.methods) return Promise.resolve(json(state.methods));
    if (path === `${DASHBOARD_API_BASE_PATH}/connections`) return Promise.resolve(json(CONNECTIONS));
    if (path === `${DASHBOARD_API_BASE_PATH}/devices`) return Promise.resolve(json({ devices: [], setup_codes: [] }));
    if (path === `${DASHBOARD_API_BASE_PATH}/setup-codes` && method === "POST") return Promise.resolve(state.mint());
    if (path === STEP_UP_EMAIL_REQUEST_PATH && method === "POST") {
      state.emailRequests += 1;
      return Promise.resolve(state.emailAnswer());
    }
    return Promise.resolve(json({ error: "not_found", message: "no handler" }, 404));
  });
}

function renderApp(initialPath: string) {
  const queryClient = createQueryClient();
  const router = createAppRouter(queryClient, { history: createMemoryHistory({ initialEntries: [initialPath] }) });
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

/** The person comes back from the other tab (the link's page) or window (Google's, closing). */
function comeBack(how: "tab" | "window") {
  act(() => {
    if (how === "tab") document.dispatchEvent(new Event("visibilitychange"));
    else globalThis.dispatchEvent(new Event("focus"));
  });
}

/** Fills the form the way the owner did: a name, one source, a filter. */
async function fillTheForm() {
  fireEvent.change(await screen.findByLabelText(copy.deviceNew.nameLabel), { target: { value: "Alice's MacBook" } });
  fireEvent.click(screen.getByLabelText(copy.deviceNew.scopeChosen));
  fireEvent.click(await screen.findByRole("checkbox"));
  fireEvent.change(await screen.findByLabelText(copy.deviceNew.filterInclude), { target: { value: "1231231 4214" } });
}

function expectTheFormFilled() {
  expect((screen.getByLabelText(copy.deviceNew.nameLabel) as HTMLInputElement).value).toBe("Alice's MacBook");
  expect((screen.getByLabelText(copy.deviceNew.scopeChosen) as HTMLInputElement).checked).toBe(true);
  expect((screen.getByLabelText(copy.deviceNew.filterInclude) as HTMLTextAreaElement).value).toBe("1231231 4214");
}

/** Opens the dialog from a refused *Create the code*, and returns it. */
async function refusedDialog(): Promise<HTMLElement> {
  fireEvent.change(await screen.findByLabelText(copy.deviceNew.nameLabel), { target: { value: "Laptop" } });
  fireEvent.click(screen.getByRole("button", { name: copy.deviceNew.create }));
  return screen.findByRole("alertdialog");
}

/** The dialog's buttons, left to right, and the text link under them (if any) — not the sheet's close button. */
function layoutOf(dialog: HTMLElement): { buttons: string[]; link: string | null } {
  const all = within(dialog).getAllByRole("button").filter((button) => button.getAttribute("aria-label") !== copy.shell.closeDialog);
  const link = all.find((button) => button.classList.contains("link"));
  return {
    buttons: all.filter((button) => !button.classList.contains("link")).map((button) => button.textContent ?? ""),
    link: link?.textContent ?? null,
  };
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  vi.stubGlobal("scrollTo", () => {});
  document.cookie = "session_csrf=a-token-for-the-double-submit";
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  resetPollRegime();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.cookie = "session_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT";
});

describe("which door is the button, and which is the link", () => {
  const all = { hasWindow: true, hasEmail: true };

  it("follows how the session signed in", () => {
    expect(chooseDoors({ ...all, signInMethod: "email", googleLinked: true })).toEqual({ primary: "email", other: "google" });
    expect(chooseDoors({ ...all, signInMethod: "google", googleLinked: true })).toEqual({ primary: "google", other: "email" });
  });

  it("never offers Google to an Account without a Google identity", () => {
    expect(chooseDoors({ ...all, signInMethod: "email", googleLinked: false })).toEqual({ primary: "email", other: null });
    expect(chooseDoors({ ...all, signInMethod: null, googleLinked: false })).toEqual({ primary: "email", other: null });
  });

  it("falls back to the Google identity for a session from before the method was kept", () => {
    expect(chooseDoors({ ...all, signInMethod: null, googleLinked: true })).toEqual({ primary: "google", other: "email" });
  });

  it("offers only the doors the server named", () => {
    expect(chooseDoors({ hasWindow: false, hasEmail: true, signInMethod: "google", googleLinked: true })).toEqual({
      primary: "email",
      other: null,
    });
  });
});

describe("the dialog: Not now on the left, one primary on the right, the other way underneath", () => {
  it("offers the email link first to an email session, and no Google at all without it", async () => {
    serve(world({ signInMethod: "email", googleLinked: false }));
    renderApp("/devices/new");

    const dialog = await refusedDialog();

    expect(layoutOf(dialog)).toEqual({ buttons: [copy.stepUp.cancel, copy.stepUp.email], link: null });
  });

  it("offers Google first to a Google session, with the email link underneath", async () => {
    serve(world({ signInMethod: "google", googleLinked: true }));
    renderApp("/devices/new");

    const dialog = await refusedDialog();

    expect(layoutOf(dialog)).toEqual({ buttons: [copy.stepUp.cancel, copy.stepUp.google], link: copy.stepUp.orEmail });
  });

  it("offers no Google on a server without it, even to a Google session from before the switch [on-prem package]", async () => {
    serve(world({ signInMethod: "google", googleLinked: true, methods: { google: false, email: true } }));
    renderApp("/devices/new");

    const dialog = await refusedDialog();

    await waitFor(() => expect(layoutOf(dialog)).toEqual({ buttons: [copy.stepUp.cancel, copy.stepUp.email], link: null }));
  });

  it("renders the other way as the app's text link — a real button, in the line under the actions", async () => {
    serve(world({ signInMethod: "email", googleLinked: true }));
    renderApp("/devices/new");

    const dialog = await refusedDialog();
    const other = within(dialog).getByRole("button", { name: copy.stepUp.orGoogle });

    expect(other.getAttribute("type")).toBe("button");
    expect(other.classList.contains("link")).toBe(true);
    expect(other.parentElement?.tagName).toBe("P");
    // Last in the dialog's tab order, after Not now and the primary.
    const order = within(dialog).getAllByRole("button");
    expect(order.at(-1)).toBe(other);
  });

  it("after sending: says where it went, and the primary becomes Send another link, resting a while", async () => {
    const state = world({ signInMethod: "email" });
    serve(state);
    renderApp("/devices/new");

    const dialog = await refusedDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: copy.stepUp.email }));

    expect(await within(dialog).findByText(copy.stepUp.emailSent("e…@example.test"))).toBeTruthy();
    const again = within(dialog).getByRole("button", { name: copy.stepUp.emailAgain }) as HTMLButtonElement;
    expect(again.disabled).toBe(true);
    expect(state.emailRequests).toBe(1);
  });

  it("the other way is an action too: the Google session\x27s link sends the email", async () => {
    const state = world({ signInMethod: "google", googleLinked: true });
    serve(state);
    renderApp("/devices/new");

    const dialog = await refusedDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: copy.stepUp.orEmail }));

    expect(await within(dialog).findByText(copy.stepUp.emailSent("e…@example.test"))).toBeTruthy();
    expect(layoutOf(dialog)).toEqual({ buttons: [copy.stepUp.cancel, copy.stepUp.emailAgain], link: copy.stepUp.orGoogle });
  });
});

describe("the refused screen stays, and so does what was typed", () => {
  it("confirms by email while the form waits, then lets the same click through", async () => {
    // The form is on screen and the server refuses anyway — the window closed while it was being typed.
    const state = world({ signInMethod: "email" });
    serve(state);
    renderApp("/devices/new");

    await fillTheForm();
    fireEvent.click(screen.getByRole("button", { name: copy.deviceNew.create }));

    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(copy.stepUp.doorsDescription)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: copy.stepUp.email }));
    expect(await within(dialog).findByText(copy.stepUp.emailSent("e…@example.test"))).toBeTruthy();

    // The link is opened in another tab: the server's clock moves, and the dialog notices on return.
    state.reauthenticatedUntil = LATER;
    state.mint = () => json({ code: "ABCD-EFGH-IJKL", expires_at: FUTURE, sources: "all" }, 201);
    comeBack("tab");
    // A re-read and two renders: past findBy's 1 s default on a loaded full run (2 in 60, none at 5 s).
    expect(await within(dialog).findByText(copy.stepUp.confirmed, {}, { timeout: 5000 })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: copy.stepUp.close }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

    // Nothing was replayed, nothing was lost, and nothing was written to storage.
    expectTheFormFilled();
    expect(sessionStorage.getItem(STEP_UP_RESUME_KEY)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: copy.deviceNew.create }));
    expect(await screen.findByText(/ABCD-EFGH-IJKL/)).toBeTruthy();
  }, 15_000);

  it("never says Confirmed off a cached value older than the server's", async () => {
    // This tab read the window at open; another tab since confirmed to a later time, which has also
    // run out by the refusal. The first read on return must not mistake that for a confirmation here.
    const state = world({ signInMethod: "email" });
    serve(state);
    renderApp("/devices/new");
    await screen.findByLabelText(copy.deviceNew.nameLabel);
    state.reauthenticatedUntil = LATER;

    const dialog = await refusedDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: copy.stepUp.email }));
    expect(await within(dialog).findByText(copy.stepUp.emailSent("e…@example.test"))).toBeTruthy();
    const before = state.sessionReads;
    comeBack("tab");

    await waitFor(() => expect(state.sessionReads).toBe(before + 1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(within(dialog).queryByText(copy.stepUp.confirmed)).toBeNull();
    expect(within(dialog).getByText(copy.stepUp.doorsDescription)).toBeTruthy();
  });

  it("asks nothing on a timer while it waits — only when the person comes back", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const state = world({ signInMethod: "email" });
      serve(state);
      renderApp("/devices/new");

      const dialog = await refusedDialog();
      fireEvent.click(within(dialog).getByRole("button", { name: copy.stepUp.email }));
      expect(await within(dialog).findByText(copy.stepUp.emailSent("e…@example.test"))).toBeTruthy();
      const before = state.sessionReads;

      await act(async () => {
        await vi.advanceTimersByTimeAsync(20 * 60_000);
      });
      expect(state.sessionReads).toBe(before);

      comeBack("window");
      await waitFor(() => expect(state.sessionReads).toBe(before + 1));
    } finally {
      vi.useRealTimers();
    }
  });

  it("says the link is not switched on without pointing to Google", async () => {
    const state = world({ signInMethod: "email" });
    state.emailAnswer = () => json({ error: "email_sign_in_unavailable", message: "no smtp" }, 503);
    serve(state);
    renderApp("/devices/new");

    const dialog = await refusedDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: copy.stepUp.email }));

    expect(await within(dialog).findByText(copy.stepUp.emailUnavailable)).toBeTruthy();
    expect(within(dialog).queryByText(copy.failure.sentence("email_sign_in_unavailable"))).toBeNull();
  });

  it("opens Google in a window of its own and cuts the way back to this page", async () => {
    const opened = { opener: {} as unknown };
    const open = vi.fn(() => opened);
    vi.stubGlobal("open", open);
    serve(world({ signInMethod: "google", googleLinked: true }));
    renderApp("/devices/new");

    await fillTheForm();
    fireEvent.click(screen.getByRole("button", { name: copy.deviceNew.create }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: copy.stepUp.google }));

    expect(open).toHaveBeenCalledWith(STEP_UP_WINDOW_PATH, STEP_UP_WINDOW_NAME, expect.stringContaining("popup"));
    expect(opened.opener).toBeNull();
    expect(await within(dialog).findByText(copy.stepUp.googleWaiting)).toBeTruthy();
    expectTheFormFilled();
  });

  it("says so when the window is blocked, and warns before the full-page fallback", async () => {
    vi.stubGlobal("open", vi.fn(() => null));
    const assign = vi.fn();
    vi.stubGlobal("location", { ...globalThis.location, assign });
    serve(world({ signInMethod: "google", googleLinked: true }));
    renderApp("/devices/new");

    const dialog = await refusedDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: copy.stepUp.google }));

    expect(await within(dialog).findByText(copy.stepUp.inThisTabCost, { exact: false })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: copy.stepUp.inThisTab }));
    expect(assign).toHaveBeenCalledWith(`${AUTH_BASE_PATH}/google/step-up`);
    expect(sessionStorage.getItem(STEP_UP_RESUME_KEY)).not.toBeNull();
  });
});

describe("a screen whose window has run out asks first, in place of its form", () => {
  it("shows the doors where the form will be, and the form once the link is opened", async () => {
    const state = world({ reauthenticatedUntil: PAST, signInMethod: "email", googleLinked: false });
    serve(state);
    renderApp("/devices/new");

    expect(await screen.findByText(copy.stepUp.firstTitle)).toBeTruthy();
    expect(screen.queryByLabelText(copy.deviceNew.nameLabel)).toBeNull();
    expect(screen.queryByRole("button", { name: copy.deviceNew.create })).toBeNull();
    // One door, the way this session signed in; no Google for an Account without it.
    expect(screen.queryByRole("button", { name: copy.stepUp.orGoogle })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: copy.stepUp.email }));
    expect(await screen.findByText(copy.stepUp.emailSent("e…@example.test"))).toBeTruthy();
    expect(state.emailRequests).toBe(1);

    state.reauthenticatedUntil = FUTURE;
    comeBack("tab");
    expect(await screen.findByLabelText(copy.deviceNew.nameLabel)).toBeTruthy();
    expect(screen.getByText(copy.stepUp.firstConfirmed)).toBeTruthy();
    expect(screen.queryByText(copy.stepUp.firstTitle)).toBeNull();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(sessionStorage.getItem(STEP_UP_RESUME_KEY)).toBeNull();
  }, 15_000);

  it("asks first on the wizard's computer step too, and then shows the code's form", async () => {
    const opened = { opener: {} as unknown };
    vi.stubGlobal("open", vi.fn(() => opened));
    const state = world({ reauthenticatedUntil: PAST, signInMethod: "google", googleLinked: true });
    serve(state);
    renderApp("/start?step=computer");

    expect(await screen.findByText(copy.stepUp.firstTitle)).toBeTruthy();
    expect(screen.queryByText(copy.start.computer.codeTitle)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: copy.stepUp.google }));
    expect(await screen.findByText(copy.stepUp.googleWaiting)).toBeTruthy();
    expect(opened.opener).toBeNull();

    state.reauthenticatedUntil = FUTURE;
    comeBack("window");
    expect(await screen.findByText(copy.start.computer.codeTitle)).toBeTruthy();
    expect(screen.getByLabelText(copy.deviceNew.nameLabel)).toBeTruthy();
  }, 15_000);

  it("shows the form straight away when the window is open", async () => {
    serve(world());
    renderApp("/devices/new");

    expect(await screen.findByLabelText(copy.deviceNew.nameLabel)).toBeTruthy();
    expect(screen.queryByText(copy.stepUp.firstTitle)).toBeNull();
    expect(screen.queryByText(copy.stepUp.firstConfirmed)).toBeNull();
  });

  it("never takes a form away once shown: a window that closed while typing is the dialog's", async () => {
    serve(world());
    renderApp("/devices/new");

    await fillTheForm();
    // Two hours later by this machine's clock, the person presses Create — and the screen re-renders.
    const later = Date.now() + 2 * 60 * 60_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    fireEvent.click(screen.getByRole("button", { name: copy.deviceNew.create }));

    expect(await screen.findByRole("alertdialog")).toBeTruthy();
    expect(screen.queryByText(copy.stepUp.firstTitle)).toBeNull();
    expectTheFormFilled();
  });
});

describe("/confirm/email — confirms as it opens, and says one line", () => {
  function answer(response: Response) {
    const fetch = vi.mocked(globalThis.fetch);
    fetch.mockImplementation((input, init) =>
      Promise.resolve(
        String(input) === `${AUTH_BASE_PATH}/session`
          ? json({ account_id: "b2f1e1a4-0000-4000-8000-000000000001", vault_id: "b2f1e1a4-0000-4000-8000-000000000002", expires_at: "2027-01-01T00:00:00.000Z" })
          : String(input) === STEP_UP_EMAIL_CONFIRM_PATH && init?.method === "POST"
          ? response
          : json({ error: "not_found", message: "no handler" }, 404),
      ),
    );
    return fetch;
  }

  it("sends the token in the body once, and says to go back — with nothing to press", async () => {
    const fetch = answer(json({ confirmed: true }));
    renderApp("/confirm/email?token=sealed-token");

    expect(await screen.findByText(copy.stepUp.linkDone)).toBeTruthy();
    expect(screen.queryAllByRole("button")).toHaveLength(0);
    expect(screen.queryAllByRole("link")).toHaveLength(0);
    const calls = fetch.mock.calls.filter(([input]) => String(input) === STEP_UP_EMAIL_CONFIRM_PATH);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0]?.[1]?.body))).toEqual({ token: "sealed-token" });
  });

  it.each([
    ["step_up_other_session", 403, copy.stepUp.linkOtherBrowser],
    ["link_expired", 410, copy.stepUp.linkExpired],
    ["link_used", 409, copy.stepUp.linkUsed],
    ["invalid_token", 400, copy.stepUp.linkInvalid],
  ])("says one line for %s", async (error, status, line) => {
    answer(json({ error, message: "refused" }, status));
    renderApp("/confirm/email?token=sealed-token");

    expect(await screen.findByText(line)).toBeTruthy();
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });

  it("says signed out, and sends nothing, when this browser holds no session", async () => {
    document.cookie = "session_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT";
    renderApp("/confirm/email?token=sealed-token");

    expect(await screen.findByText(copy.stepUp.linkSignedOut)).toBeTruthy();
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });
});

describe("/confirm/done — where the Google window lands", () => {
  it("tries to close itself, and otherwise says to go back, with nothing to press", async () => {
    const close = vi.fn();
    vi.stubGlobal("close", close);
    renderApp("/confirm/done");

    expect(await screen.findByText(copy.stepUp.windowDone)).toBeTruthy();
    expect(screen.queryAllByRole("button")).toHaveLength(0);
    await waitFor(() => expect(close).toHaveBeenCalled());
  });

  it("says why nothing changed, from the closed set, and stays open", async () => {
    const close = vi.fn();
    vi.stubGlobal("close", close);
    renderApp("/confirm/done?reason=other_account");

    expect(await screen.findByText(copy.stepUp.windowReason.other_account)).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(close).not.toHaveBeenCalled();
  });
});
