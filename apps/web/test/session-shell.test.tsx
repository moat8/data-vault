// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import { AUTH_BASE_PATH, SIGN_IN_METHODS_PATH } from "@moat8/contract";
import { createQueryClient } from "../src/api/query-client.js";
import { copy } from "../src/copy.js";
import { createAppRouter } from "../src/router.js";
import { STEP_UP_RESUME_KEY, STEP_UP_RETURN_PATH } from "../src/session/step-up-resume.js";

/**
 * **The shell: what renders, and when**.
 *
 * This is the repo's first component test, and it is here rather than in a browser because the
 * claims are about *sequencing*, not about pixels: that `/sign-in` calls nothing authenticated,
 * that an authenticated screen waits for `GET /api/auth/session` before rendering anything, and that a
 * `401` lands on `/sign-in` rather than looping. This is what that looks like.
 *
 * The DOM comes from the docblock pragma at the top of this file — one `pnpm test`, one `unit`
 * project, no second toolchain (see the note in the root `vitest.config.ts`).
 */

function renderApp(initialPath: string) {
  const queryClient = createQueryClient();
  const router = createAppRouter(queryClient, {
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });

  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );

  return router;
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  // The router restores scroll position on navigation and jsdom has no `scrollTo`, which it
  // announces once per navigation. Stubbed rather than turning the feature off: coming back to a
  // long Sources list at the top is a real regression, and a test harness should not decide that.
  vi.stubGlobal("scrollTo", () => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("/sign-in", () => {
  it("offers one control, and it is a link navigation to /api/auth/google/start", async () => {
    renderApp("/sign-in");

    const link = await screen.findByRole("link", { name: /continue with google/i });
    // Not a `fetch`: the flow is a redirect chain through Google and the browser must own it.
    expect(link.getAttribute("href")).toBe(`${AUTH_BASE_PATH}/google/start`);
  });

  it("calls nothing authenticated — the property that makes the 401 redirect unable to loop", async () => {
    renderApp("/sign-in");
    await screen.findByRole("link", { name: /continue with google/i });

    // The one call it may make is public: which doors this server has [on-prem package].
    const paths = vi.mocked(globalThis.fetch).mock.calls.map(([input]) => String(input));
    expect(paths.filter((path) => path !== SIGN_IN_METHODS_PATH)).toEqual([]);
  });

  it("says there is no separate sign-up, because registration is open", async () => {
    renderApp("/sign-in");

    expect(await screen.findByText(/creates your account/i)).toBeTruthy();
  });
});

describe("an authenticated screen", () => {
  it("renders nothing of itself until GET /api/auth/session answers", async () => {
    let answer: (() => void) | undefined;
    vi.mocked(globalThis.fetch).mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          answer = () =>
            resolve(
              new Response(
                JSON.stringify({
                  account_id: "b2f1e1a4-0000-4000-8000-000000000001",
                  vault_id: "b2f1e1a4-0000-4000-8000-000000000002",
                  expires_at: new Date(Date.now() + 86_400_000).toISOString(),
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            );
        }),
    );

    renderApp("/devices");
    await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());

    // While the session is unknown: no sign-in screen (the flash this exists to prevent) and no
    // authenticated content either.
    expect(screen.queryByRole("link", { name: /continue with google/i })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Devices", level: 1 })).toBeNull();

    answer?.();
    expect(await screen.findByRole("heading", { name: "Devices", level: 1 })).toBeTruthy();
  });

  it("asks once, however many screens are under the layout", async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(
        JSON.stringify({
          account_id: "b2f1e1a4-0000-4000-8000-000000000001",
          vault_id: "b2f1e1a4-0000-4000-8000-000000000002",
          expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const router = renderApp("/devices");
    await screen.findByRole("heading", { name: "Devices", level: 1 });

    await router.navigate({ to: "/account" });
    await screen.findByRole("heading", { name: copy.account.title });

    // Counted by path rather than by total calls: the screens under this layout make their own
    // requests now, and the claim is about the *session* being asked once per boot — `beforeLoad`
    // awaits one cache entry, so a second screen mounting does not ask again.
    const sessionCalls = vi
      .mocked(globalThis.fetch)
      .mock.calls.filter(([input]) => String(input) === `${AUTH_BASE_PATH}/session`);
    expect(sessionCalls).toHaveLength(1);
  });

  it("sends a 401 to /sign-in instead of rendering", async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(
      new Response(JSON.stringify({ error: "unauthorized", message: "Authentication required" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    );

    const router = renderApp("/devices");

    await screen.findByRole("link", { name: /continue with google/i });
    expect(router.state.location.pathname).toBe("/sign-in");
  });
});

describe("coming back from a step-up", () => {
  function signedIn() {
    vi.mocked(globalThis.fetch).mockImplementation(async input => String(input) === "/api/dashboard/account" ? new Response(JSON.stringify({email:"owner@example.com",connected_since:"2026-08-01T00:00:00.000Z",analytics_objected_at:null,plan_choice_completed_at:"2026-08-01T00:00:00.000Z"}), {status:200,headers:{"content-type":"application/json"}}) :
      new Response(
        JSON.stringify({
          account_id: "b2f1e1a4-0000-4000-8000-000000000001",
          vault_id: "b2f1e1a4-0000-4000-8000-000000000002",
          expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
  }

  afterEach(() => sessionStorage.clear());

  it("resumes to the screen the person left, from the fixed return path", async () => {
    // `apps/api` redirects to `/` and takes no `return_to`, so this is the whole
    // mechanism: land on `/`, read the one-shot key, go back.
    signedIn();
    sessionStorage.setItem(
      STEP_UP_RESUME_KEY,
      JSON.stringify({ path: "/devices/new", intent: "mint-setup-code" }),
    );

    const router = renderApp(STEP_UP_RETURN_PATH);

    await screen.findByRole("heading", { name: /Add a device/i });
    expect(router.state.location.pathname).toBe("/devices/new");
    expect(sessionStorage.getItem(STEP_UP_RESUME_KEY)).toBeNull();
  });

  it("lands on / with nothing half-applied when the stored path is not a screen", async () => {
    signedIn();
    sessionStorage.setItem(
      STEP_UP_RESUME_KEY,
      JSON.stringify({ path: "//evil.example/devices", intent: "mint-setup-code" }),
    );

    const router = renderApp(STEP_UP_RETURN_PATH);

    await screen.findByRole("heading", { name: "Sources" });
    expect(router.state.location.pathname).toBe("/");
    expect(sessionStorage.getItem(STEP_UP_RESUME_KEY)).toBeNull();
  });
});

describe("the SPA's own 404", () => {
  it("answers for a pathname this app does not have", async () => {
    renderApp("/nope");

    expect(await screen.findByRole("heading", { name: /does not exist/i })).toBeTruthy();
  });
});
