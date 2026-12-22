// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import { signInReasonSchema } from "@moat8/contract";
import { createQueryClient } from "../src/api/query-client.js";
import { copy } from "../src/copy.js";
import { createAppRouter } from "../src/router.js";
import { signInMethodsQueryOptions } from "../src/session/session.js";

/**
 * **Why the browser is on the sign-in screen**. A Google sign-in
 * that came back refused used to leave a raw `401` envelope in the tab; the API now redirects here
 * with `?reason=` from a closed set, and the screen says what happened above the two ways in.
 */
function renderSignIn(search: string) {
  const queryClient = createQueryClient();
  // The doors a server with both offers, answered up front so this file sees only its own calls.
  queryClient.setQueryData(signInMethodsQueryOptions().queryKey, { google: true, email: true });
  const router = createAppRouter(queryClient, { history: createMemoryHistory({ initialEntries: [`/sign-in${search}`] }) });
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  vi.stubGlobal("scrollTo", () => {});
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the sign-in screen says why the browser is on it", () => {
  for (const reason of signInReasonSchema.options) {
    it(`says what ${reason} means, above both ways in`, async () => {
      renderSignIn(`?reason=${reason}`);
      expect(await screen.findByText(copy.signIn.reason[reason])).toBeTruthy();
      expect(screen.getByRole("link", { name: copy.signIn.google })).toBeTruthy();
    });
  }

  it("says nothing for a reason it does not know, and still offers the form", async () => {
    renderSignIn("?reason=access_denied");
    expect(await screen.findByRole("link", { name: copy.signIn.google })).toBeTruthy();
    for (const sentence of Object.values(copy.signIn.reason)) expect(screen.queryByText(sentence)).toBeNull();
  });
});
