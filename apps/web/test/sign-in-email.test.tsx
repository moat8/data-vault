// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import { APP_BASE_PATH, EMAIL_SIGN_IN_CONFIRM_PATH, EMAIL_SIGN_IN_REQUEST_PATH, SIGN_IN_METHODS_PATH } from "@moat8/contract";
import { createQueryClient } from "../src/api/query-client.js";
import { copy } from "../src/copy.js";
import { createAppRouter } from "../src/router.js";
import { signInMethodsQueryOptions } from "../src/session/session.js";

/**
 * **Sign-in by email, on the three things only a rendered tree can show**.
 *
 * D9 asks for one test over three states, and these are they: the form that asks for an address, the
 * sentence that replaces it, and what the confirm page does with each refusal it can be handed. The
 * sentences themselves are `test/copy.test.ts`'s, and the wire's shape is `packages/contract`'s — what
 * is proven here is placement and the calls that are (and are not) made.
 *
 * ⚠ **The two POSTs must carry no `x-moat8-csrf` header.** Nobody on these screens has a session, so
 * there is no token to echo; their protection is the server's `Origin` check. The header's
 * absence is asserted rather than assumed, because `mutate()` — the app's other door — would have
 * added it and refused the call outright.
 */

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function renderApp(initialPath: string) {
  const queryClient = createQueryClient();
  // The doors a server with both offers, answered up front so this file sees only its own calls.
  queryClient.setQueryData(signInMethodsQueryOptions().queryKey, { google: true, email: true });
  const router = createAppRouter(queryClient, { history: createMemoryHistory({ initialEntries: [initialPath] }) });

  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );

  return router;
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  vi.stubGlobal("scrollTo", () => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/* ── /sign-in — the form, and what replaces it [D3] ──────────────────────────────────────────── */

describe("the sign-in screen asks for an address beside the Google button", () => {
  it("sends it, then says to check the inbox — naming the address and nothing about an account", async () => {
    const calls: Array<{ path: string; init: RequestInit | undefined }> = [];
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      calls.push({ path: String(input), init });
      return Promise.resolve(json({ sent: true }));
    });

    renderApp("/sign-in");

    // Google is untouched by any of this, and it is still a link the browser owns.
    const google = await screen.findByRole("link", { name: copy.signIn.google });
    expect(google.getAttribute("href")).toBe("/api/auth/google/start");

    fireEvent.change(screen.getByLabelText(copy.signInEmail.emailLabel), {
      target: { value: "person@example.test" },
    });
    fireEvent.click(screen.getByRole("button", { name: copy.signInEmail.submit }));

    expect(await screen.findByText(copy.signInEmail.sent("person@example.test"))).toBeTruthy();
    expect(screen.getByText(copy.signInEmail.sentHint)).toBeTruthy();
    // The form is gone rather than left beside the sentence: the next move is in a mail client, and
    // a second send only produces a second link.
    expect(screen.queryByRole("button", { name: copy.signInEmail.submit })).toBeNull();

    expect(calls).toHaveLength(1);
    expect(calls[0]?.path).toBe(EMAIL_SIGN_IN_REQUEST_PATH);
    expect(calls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ email: "person@example.test" });
    // No session, no CSRF cookie, no echo [D3].
    expect(Object.keys(calls[0]?.init?.headers ?? {})).not.toContain("x-moat8-csrf");
  });

  it("says the server's own refusal at the control, and leaves the form to be pressed again", async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(
      json({ error: "email_sign_in_unavailable", message: "no smtp" }, 503),
    );

    renderApp("/sign-in");

    fireEvent.change(await screen.findByLabelText(copy.signInEmail.emailLabel), {
      target: { value: "person@example.test" },
    });
    fireEvent.click(screen.getByRole("button", { name: copy.signInEmail.submit }));

    expect(await screen.findByText(copy.failure.sentence("email_sign_in_unavailable"))).toBeTruthy();
    expect(screen.getByRole("button", { name: copy.signInEmail.submit })).toBeTruthy();
  });

  /**
   * `type="email"` alone lets `a@b` through — no dot, no TLD — which `emailSignInRequestSchema`
   * refuses. Checked here rather than trusted to the browser so the
   * refusal is the field-level sentence a form gives, not a round trip that comes back
   * `400 validation_failed`.
   */
  it("refuses an address the wire itself would refuse, and sends nothing", async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(json({ sent: true }));

    renderApp("/sign-in");

    fireEvent.change(await screen.findByLabelText(copy.signInEmail.emailLabel), { target: { value: "a@b" } });
    fireEvent.click(screen.getByRole("button", { name: copy.signInEmail.submit }));

    expect(await screen.findByText(copy.signInEmail.invalidEmail)).toBeTruthy();
    expect(screen.getByRole("button", { name: copy.signInEmail.submit })).toBeTruthy();
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  /**
   * **The tips opt-out, offered where the address is collected**. Unchecked, so the two
   * tests above are its default; checked, it rides on whichever door is used — in Google's link and
   * in the email request's body, and nowhere else (`browser-storage.test.ts` holds the rest).
   */
  it("offers the tips opt-out unchecked; checked, it rides on the Google link and in the email body", async () => {
    const calls: Array<{ path: string; init: RequestInit | undefined }> = [];
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      calls.push({ path: String(input), init });
      return Promise.resolve(json({ sent: true }));
    });

    renderApp("/sign-in");

    const google = await screen.findByRole("link", { name: copy.signIn.google });
    expect(screen.getByText(copy.signIn.tipsLine, { exact: false })).toBeTruthy();
    const policy = within(screen.getByText(copy.signIn.tipsLine, { exact: false })).getByRole("link", { name: copy.signIn.privacyPolicy });
    expect(policy.getAttribute("href")).toBe("/privacy");
    // In a new tab, so reading the policy does not reload this screen and lose a tick.
    expect(policy.getAttribute("target")).toBe("_blank");
    expect(policy.getAttribute("rel")).toBe("noopener");
    const optOut = screen.getByRole("checkbox", { name: copy.signIn.tipsOptOut });
    expect((optOut as HTMLInputElement).checked).toBe(false);

    fireEvent.click(optOut);
    expect(google.getAttribute("href")).toBe("/api/auth/google/start?tips=off");

    fireEvent.change(screen.getByLabelText(copy.signInEmail.emailLabel), {
      target: { value: "person@example.test" },
    });
    fireEvent.click(screen.getByRole("button", { name: copy.signInEmail.submit }));

    expect(await screen.findByText(copy.signInEmail.sent("person@example.test"))).toBeTruthy();
    expect(calls).toHaveLength(1);
    // The wire's `snake_case`, as the contract spells it.
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ email: "person@example.test", tips_opt_out: true });
  });

  /**
   * **A tick after the link has gone would be a refusal nobody keeps**. The link's
   * token sealed the box as it was at send, so once the link is sent the box stays as it was sent,
   * disabled, with a sentence saying why — rather than a live box whose tick reaches nobody.
   */
  for (const ticked of [false, true]) {
    it(`once the link is sent, the box keeps the value sent (${ticked ? "ticked" : "unticked"}) and cannot be changed`, async () => {
      const calls: Array<{ path: string; init: RequestInit | undefined }> = [];
      vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
        calls.push({ path: String(input), init });
        return Promise.resolve(json({ sent: true }));
      });

      renderApp("/sign-in");

      const google = await screen.findByRole("link", { name: copy.signIn.google });
      const optOut = screen.getByRole("checkbox", { name: copy.signIn.tipsOptOut }) as HTMLInputElement;
      expect(optOut.disabled).toBe(false);
      expect(screen.queryByText(copy.signIn.tipsSentWithLink)).toBeNull();
      if (ticked) fireEvent.click(optOut);

      fireEvent.change(screen.getByLabelText(copy.signInEmail.emailLabel), {
        target: { value: "person@example.test" },
      });
      fireEvent.click(screen.getByRole("button", { name: copy.signInEmail.submit }));
      expect(await screen.findByText(copy.signInEmail.sent("person@example.test"))).toBeTruthy();

      expect(JSON.parse(String(calls[0]?.init?.body))).toEqual(
        ticked ? { email: "person@example.test", tips_opt_out: true } : { email: "person@example.test" },
      );
      expect(optOut.disabled).toBe(true);
      expect(optOut.checked).toBe(ticked);
      expect(screen.getByText(copy.signIn.tipsSentWithLink)).toBeTruthy();

      // Read the line, change your mind: the box cannot be moved off what the link carries.
      fireEvent.click(optOut);
      expect(optOut.checked).toBe(ticked);
      // And Google's door, still there, carries the same choice the link does.
      expect(google.getAttribute("href")).toBe(ticked ? "/api/auth/google/start?tips=off" : "/api/auth/google/start");
      expect(calls).toHaveLength(1);
    });
  }

  it("a tick made while the link is being sent does not outlive the send: the box shows what went", async () => {
    const calls: Array<{ path: string; init: RequestInit | undefined }> = [];
    let answer: (response: Response) => void = () => {};
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      calls.push({ path: String(input), init });
      return new Promise<Response>((resolve) => {
        answer = resolve;
      });
    });

    renderApp("/sign-in");

    const google = await screen.findByRole("link", { name: copy.signIn.google });
    const optOut = screen.getByRole("checkbox", { name: copy.signIn.tipsOptOut }) as HTMLInputElement;
    fireEvent.change(screen.getByLabelText(copy.signInEmail.emailLabel), {
      target: { value: "person@example.test" },
    });
    fireEvent.click(screen.getByRole("button", { name: copy.signInEmail.submit }));
    await waitFor(() => expect(calls).toHaveLength(1));

    // Ticked while the request is in flight: the body already went without it.
    fireEvent.click(optOut);
    answer(json({ sent: true }));

    expect(await screen.findByText(copy.signInEmail.sent("person@example.test"))).toBeTruthy();
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ email: "person@example.test" });
    expect(optOut.checked).toBe(false);
    expect(optOut.disabled).toBe(true);
    expect(google.getAttribute("href")).toBe("/api/auth/google/start");
  });
});

/* ── /sign-in/email — the button, and the three refusals [D3, D5] ────────────────────────────── */

describe("the emailed link opens a page that spends nothing until it is pressed", () => {
  it("makes no request on arrival, and signs in and leaves when the button is pressed", async () => {
    const calls: Array<{ path: string; init: RequestInit | undefined }> = [];
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      calls.push({ path: String(input), init });
      // The dashboard's own session load, after `confirm` has set the cookie.
      if (String(input).endsWith("/session")) {
        return Promise.resolve(
          json({
            account_id: "b2f1e1a4-0000-4000-8000-000000000001",
            vault_id: "b2f1e1a4-0000-4000-8000-000000000002",
            expires_at: "2027-01-01T00:00:00.000Z",
          }),
        );
      }
      return Promise.resolve(json({ signed_in: true }));
    });

    const router = renderApp("/sign-in/email?token=a-sealed-payload");

    const button = await screen.findByRole("button", { name: copy.signInEmail.confirm });
    // ⚠ The whole reason this screen exists: a mail scanner that prefetches the link must not spend
    // it [D3]. Rendering it has asked the server for nothing.
    expect(calls).toEqual([]);

    fireEvent.click(button);

    await waitFor(() => expect(router.state.location.pathname).toBe("/"));

    const confirm = calls.find((call) => call.path === EMAIL_SIGN_IN_CONFIRM_PATH);
    expect(confirm?.init?.method).toBe("POST");
    expect(JSON.parse(String(confirm?.init?.body))).toEqual({ token: "a-sealed-payload" });
    expect(Object.keys(confirm?.init?.headers ?? {})).not.toContain("x-moat8-csrf");
  });

  it("gives each refusal its sentence, and only the two that can be acted on get a control", async () => {
    const cases = [
      { status: 400, code: "invalid_token", action: null },
      { status: 410, code: "link_expired", action: { label: copy.signInEmail.requestNew, href: `${APP_BASE_PATH}/sign-in` } },
      { status: 409, code: "link_used", action: { label: copy.signInEmail.goToVault, href: `${APP_BASE_PATH}/` } },
      // Not the link's fault: the per-IP account-creation limit refused a brand-new address. `/sign-in` is where trying again starts from.
      { status: 429, code: "rate_limited", action: { label: copy.signInEmail.requestNew, href: `${APP_BASE_PATH}/sign-in` } },
    ] as const;

    for (const { status, code, action } of cases) {
      vi.mocked(globalThis.fetch).mockResolvedValue(json({ error: code, message: "no" }, status));

      renderApp("/sign-in/email?token=a-sealed-payload");
      fireEvent.click(await screen.findByRole("button", { name: copy.signInEmail.confirm }));

      expect(await screen.findByText(copy.failure.sentence(code)), `no sentence for ${code}`).toBeTruthy();

      if (action === null) {
        // Its sentence already says where to go; a button beside *this link is not valid* would
        // offer to repair something that cannot be repaired.
        expect(screen.queryByRole("link")).toBeNull();
      } else {
        expect(screen.getByRole("link", { name: action.label }).getAttribute("href")).toBe(action.href);
      }

      cleanup();
    }
  });

  /**
   * ⚠ **`?token=` is the case that has to be a sentence rather than a crash.** A search schema that
   * *fails* is not an empty search: the router keeps the validation error on the match and renders
   * `defaultErrorComponent`, which this app does not set — so a `z.string().min(1).optional()`
   * without a `.catch()` puts the library's own *Something went wrong* box, **Show Error** button
   * and all, on the most likely damaged address in the flow. `?token=true` is the same schema's
   * other edge: search values are parsed, so that one arrives as a boolean. A token past
   * `emailSignInConfirmSchema`'s own `max(4096)`  is the same case
   * again: too long to be real, refused before a request is made rather than sent to come back
   * `400 validation_failed` — a code this screen has no branch for.
   */
  it("treats an address with no usable token as an invalid link, and sends nothing", async () => {
    const tooLong = `/sign-in/email?token=${"a".repeat(4097)}`;
    for (const address of ["/sign-in/email", "/sign-in/email?token=", "/sign-in/email?token=true", tooLong]) {
      renderApp(address);

      expect(await screen.findByText(copy.failure.sentence("invalid_token")), address).toBeTruthy();
      expect(screen.queryByRole("button", { name: copy.signInEmail.confirm }), address).toBeNull();
      expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();

      cleanup();
    }
  });
});

/* ── a customer's server without Google [on-prem package] ──────────────────────────────────────── */

describe("a server without Google offers the form alone", () => {
  it("asks which doors exist, with a plain GET, and leaves Google's button out when told", async () => {
    const calls: Array<{ path: string; init: RequestInit | undefined }> = [];
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      calls.push({ path: String(input), init });
      return Promise.resolve(json({ google: false, email: true }));
    });
    // Not `renderApp`: nothing answered up front, so the screen asks for itself.
    const queryClient = createQueryClient();
    const router = createAppRouter(queryClient, { history: createMemoryHistory({ initialEntries: ["/sign-in"] }) });
    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    expect(await screen.findByLabelText(copy.signInEmail.emailLabel)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("link", { name: copy.signIn.google })).toBeNull());
    expect(calls.map((call) => [call.path, call.init?.method])).toEqual([[SIGN_IN_METHODS_PATH, "GET"]]);
  });

  it("leaves the address form out on a server with Google and no relay", async () => {
    const queryClient = createQueryClient();
    queryClient.setQueryData(signInMethodsQueryOptions().queryKey, { google: true, email: false });
    const router = createAppRouter(queryClient, { history: createMemoryHistory({ initialEntries: ["/sign-in"] }) });
    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("link", { name: copy.signIn.google })).toBeTruthy();
    expect(screen.queryByLabelText(copy.signInEmail.emailLabel)).toBeNull();
  });
});
