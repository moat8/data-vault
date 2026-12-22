// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import type { BillingSummaryWire, BillingPricesResponseWire } from "@moat8/contract";
import { createQueryClient } from "../src/api/query-client.js";
import { createAppRouter } from "../src/router.js";
import { copy } from "../src/copy.js";
import type { Paddle } from "../src/billing/paddle.js";

/**
 * **The landing's legal pages, from every screen**. Paddle asks
 * that the buyer accepts the Terms of Service and the Refund Policy before paying, so the sentence
 * stands above *Get Pro* and on the emailed payment page; the footer lists the documents everywhere.
 */
const id = "b2f1e1a4-0000-4000-8000-000000000001";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
let signedIn = true;
const paddle: Paddle = { Environment: { set: vi.fn() }, Initialize: vi.fn(), Checkout: { open: vi.fn(), close: vi.fn() } };
const billing: BillingSummaryWire = { enforcement_enabled: false, plan: { plan: "free", connection_limit: 3, connection_usage: 0, over_limit: false, effective_until: null, next_change_at: null, server_time: "2026-10-21T00:00:00.000Z" }, subscriptions: [], checkout: { state: "none", attempt_id: null, reference: null, interval: null, transaction_id: null }, transactions: [], permitted_intervals: ["monthly", "yearly"] };
const prices: BillingPricesResponseWire = { environment: "sandbox", currency: "USD", location: { country_code: "US", postal_code: null }, offers: [{ interval: "yearly", offer_id: "a".repeat(64), price_id: "pri_year", product_id: "pro_1", subtotal: "10000", formatted_subtotal: "$100.00" }, { interval: "monthly", offer_id: "b".repeat(64), price_id: "pri_month", product_id: "pro_1", subtotal: "1234", formatted_subtotal: "$12.34" }] };

beforeEach(() => {
  vi.clearAllMocks();
  signedIn = true;
  vi.stubGlobal("Paddle", paddle);
  vi.stubGlobal("scrollTo", () => {});
  document.cookie = "session_csrf=test-token; path=/";
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/api/auth/session") return signedIn ? json({ account_id: id, vault_id: id, expires_at: "2027-01-01T00:00:00.000Z" }) : json({ error: "unauthenticated" }, 401);
    if (path === "/api/dashboard/account") return json({ email: "owner@example.com", connected_since: "2026-10-01T00:00:00.000Z", analytics_objected_at: null, plan_choice_completed_at: "2026-10-01T00:00:00.000Z" });
    if (path === "/api/dashboard/billing") return json(billing);
    if (path === "/api/dashboard/billing/prices") return json(prices);
    if (path === "/api/dashboard/connections") return json({ connections: [], plan: billing.plan, vault: { line: { kind: "cold" }, poll_interval_seconds: 45 } });
    if (path === "/api/dashboard/devices") return json({ devices: [], setup_codes: [] });
    if (path === "/api/billing/paddle/config") return json({ enabled: true, environment: "sandbox", client_token: "test_local" });
    return json({ error: "not_found" }, 404);
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  cleanup();
  vi.unstubAllGlobals();
  document.cookie = "session_csrf=; Max-Age=0; path=/";
});

function app(path: string) {
  const queryClient = createQueryClient();
  queryClient.setDefaultOptions({ queries: { retry: false } });
  const router = createAppRouter(queryClient, { history: createMemoryHistory({ initialEntries: [path] }) });
  render(<QueryClientProvider client={queryClient}><RouterProvider router={router} /></QueryClientProvider>);
}

const DOCUMENTS = [
  [copy.legal.terms, "/terms"],
  [copy.legal.refunds, "/refunds"],
  [copy.legal.privacy, "/privacy"],
  [copy.legal.subprocessors, "/subprocessors"],
  [copy.legal.pricing, "/pricing"],
] as const;

async function footerLinks() {
  const footer = await screen.findByRole("navigation", { name: copy.legal.navLabel });
  return within(footer);
}

it.each(["/app", "/app/devices", "/app/billing/pro"])("lists the legal pages under the signed-in screen %s", async (path) => {
  vi.stubEnv("VITE_SUPPORT_EMAIL", "support@vault.example.test");
  app(path);
  const footer = await footerLinks();
  for (const [name, href] of DOCUMENTS) {
    const link = footer.getByRole("link", { name });
    expect(link.getAttribute("href")).toBe(href);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  }
  expect(footer.getByRole("link", { name: "support@vault.example.test" }).getAttribute("href")).toBe("mailto:support@vault.example.test");
});

it.each(["/sign-in", "/app/billing/pay?_ptxn=txn_01h00000000000000000000000"])("lists the legal pages on the signed-out page %s", async (path) => {
  signedIn = false;
  app(path);
  const footer = await footerLinks();
  // The signed-in frame is not on screen, so the line is the page's own.
  expect(screen.queryByRole("navigation", { name: copy.shell.navLabel })).toBeNull();
  for (const [name, href] of DOCUMENTS) {
    const link = footer.getByRole("link", { name });
    expect(link.getAttribute("href")).toBe(href);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  }
});

it("asks for agreement to the Terms and the Refund Policy directly above Get Pro", async () => {
  app("/app/billing/pro");
  const buy = await screen.findByRole("button", { name: copy.billing.buyPro });
  const terms = screen.getByRole("link", { name: copy.billing.newTab(copy.legal.terms) });
  const refunds = screen.getByRole("link", { name: copy.billing.newTab(copy.legal.refunds) });
  expect([terms.getAttribute("href"), refunds.getAttribute("href")]).toEqual(["/terms", "/refunds"]);
  for (const link of [terms, refunds]) {
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  }
  const sentence = terms.closest("p")!;
  expect(sentence.textContent).toBe("By continuing to payment, you agree to the Terms of Service and the Refund Policy.");
  expect(sentence.nextElementSibling).toBe(buy);
});

it("asks for the same agreement on the emailed payment page", async () => {
  app("/app/billing/pay?_ptxn=txn_01h00000000000000000000000");
  const terms = await screen.findByRole("link", { name: copy.billing.newTab(copy.legal.terms) });
  expect(terms.closest("p")!.textContent).toBe("By continuing to payment, you agree to the Terms of Service and the Refund Policy.");
});

it("hides hosted legal links and shows the Source code link when billing is disabled", async () => {
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/api/auth/session") return json({ account_id: id, vault_id: id, expires_at: "2027-01-01T00:00:00.000Z", billing_enabled: false, source_code_url: "https://github.com/moat8/data-vault" });
    if (path === "/api/dashboard/account") return json({ email: "owner@example.com", connected_since: "2026-10-01T00:00:00.000Z", analytics_objected_at: null, plan_choice_completed_at: "2026-10-01T00:00:00.000Z" });
    if (path === "/api/dashboard/connections") return json({ connections: [], plan: billing.plan, vault: { line: { kind: "cold" }, poll_interval_seconds: 45 } });
    if (path === "/api/dashboard/devices") return json({ devices: [], setup_codes: [] });
    return json({ error: "not_found" }, 404);
  }));
  app("/app");
  const footer = await footerLinks();
  for (const [name] of DOCUMENTS) {
    expect(footer.queryByRole("link", { name })).toBeNull();
  }
  const source = footer.getByRole("link", { name: copy.legal.sourceCode });
  expect(source.getAttribute("href")).toBe("https://github.com/moat8/data-vault");
});
