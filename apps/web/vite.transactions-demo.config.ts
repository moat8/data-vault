// Local preview: the production Billing page with mock API responses only.
import assert from "node:assert/strict";
import { defineConfig, type Plugin } from "vite";
import { authSessionResponseSchema, billingSummaryResponseSchema, dashboardAccountResponseSchema, type BillingSummaryWire } from "@moat8/contract";
import appConfig from "./vite.config.js";
import { money } from "./src/format/intl.js";

type Transaction = BillingSummaryWire["transactions"][number];
const cases: ReadonlyArray<readonly [string, Transaction["outcome"], string, string | null, string | null, string | null]> = [
  ["Pending · tax included", "pending", "USD", "10000", "11200", "0"],
  ["Paid · tax included", "paid", "USD", "10000", "11200", "11200"],
  ["Failed · no collection", "failed", "USD", "10000", "11200", "0"],
  ["Canceled · no collection", "canceled", "USD", "10000", "11200", "0"],
  ["Checking · all amounts unknown", "checking", "USD", null, null, null],
  ["Pending · amounts not confirmed", "pending", "USD", "10000", null, null],
  ["Checking · partial monetary facts", "checking", "EUR", "9000", "10800", null],
  ["Paid · no tax difference", "paid", "EUR", "1000", "1000", "1000"],
  ["Paid · zero-decimal currency", "paid", "JPY", "15000", "15000", "15000"],
  ["Paid · three-decimal currency", "paid", "KWD", "30750", "30750", "30750"],
  ["Paid · zero amount", "paid", "USD", "0", "0", "0"],
  ["Paid · large amount", "paid", "USD", "123456789", "123456789", "123456789"],
];
const transactions: Transaction[] = cases.map(([, outcome, currency, purchase_amount, payable_amount, collected_amount], index) => {
  const date = `2026-10-${String(15 - index).padStart(2, "0")}T12:00:00.000Z`;
  return {
    id: `ec1c19ce-160c-4d5e-b765-${String(90_234_467_000 + index).padStart(12, "0")}`,
    source: "paddle", subscription_id: index % 2 ? "33333333-3333-4333-8333-333333333333" : "22222222-2222-4222-8222-222222222222", created_at: date, updated_at: date,
    collected_at: outcome === "paid" ? date : null,
    outcome, currency, purchase_amount, payable_amount, collected_amount,
    interval: index % 2 ? "yearly" : "monthly",
    invoice_available: outcome === "paid" && payable_amount !== null && BigInt(payable_amount) > 0n,
  };
});

const id = "b2f1e1a4-0000-4000-8000-000000000001";
const responses: Record<string, unknown> = {
  "/api/auth/session": authSessionResponseSchema.parse({account_id: id, vault_id: id, expires_at: "2027-01-01T00:00:00.000Z", reauthenticated_until: "2027-01-01T00:00:00.000Z"}),
  "/api/dashboard/account": dashboardAccountResponseSchema.parse({email: "demo@example.com", connected_since: "2026-10-01T00:00:00.000Z", analytics_objected_at: null, plan_choice_completed_at: "2026-10-01T00:00:00.000Z"}),
  "/api/dashboard/billing": billingSummaryResponseSchema.parse({
    enforcement_enabled: false,
    plan: {plan: "pro", connection_limit: null, connection_usage: 0, over_limit: false, effective_until: "2026-11-15T12:00:00.000Z", next_change_at: "2026-11-15T12:00:00.000Z", server_time: "2026-10-15T12:00:00.000Z"},
    subscriptions: ["monthly", "yearly"].map((interval, index) => ({
      id: index ? "33333333-3333-4333-8333-333333333333" : "22222222-2222-4222-8222-222222222222",
      source: "paddle", plan: "pro", created_at: "2026-10-01T00:00:00.000Z", starts_at: "2026-10-01T00:00:00.000Z",
      expires_at: null, indefinite: false, interval, status: index ? "canceled" : "active", eligible_period_end: index ? null : "2026-11-15T12:00:00.000Z",
      grace_deadline: null, scheduled_action: null, scheduled_effective_at: null, unresolved: false,
    })),
    checkout: {state: "none", attempt_id: null, reference: null, interval: null, transaction_id: null},
    permitted_intervals: ["monthly", "yearly"],
    transactions,
  }),
};
assert.deepEqual(new Set(transactions.map(payment => payment.outcome)), new Set(billingSummaryResponseSchema.shape.transactions.element.shape.outcome.options));

const demoPlugin: Plugin = {
    name: "recent-transactions-demo-data",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const path = new URL(request.url ?? "/", "http://localhost").pathname;
        const payment = request.method === "GET" ? transactions.find(payment =>
          path === `/api/dashboard/billing/transactions/${payment.id}/invoice` && payment.invoice_available) : undefined;
        const destination = request.method === "GET" && path === "/api/dashboard/billing/portal"
          ? "/__billing-demo/portal"
          : payment ? `/__billing-demo/invoices/${payment.id}` : undefined;
        if (destination) {
          response.statusCode = 302;
          response.setHeader("Location", destination);
          response.setHeader("Cache-Control", "no-store");
          response.setHeader("Referrer-Policy", "no-referrer");
          response.end();
          return;
        }
        if (request.method === "GET" && path === "/__billing-demo/portal") {
          response.setHeader("Content-Type", "text/html; charset=utf-8");
          response.setHeader("Cache-Control", "no-store");
          response.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Customer Portal · Demo</title>
            <body><main><p>DEMO DESTINATION · Sample data</p><h1>Customer Portal</h1><p>The app opens the authenticated Paddle customer portal here.</p>
            <p>This placeholder does not update payment details or charge your card.</p><a href="/app/billing">Back to Billing</a></main></body></html>`);
          return;
        }
        const invoice = request.method === "GET" ? transactions.find(payment => path === `/__billing-demo/invoices/${payment.id}` && payment.invoice_available) : undefined;
        if (invoice) {
          const payment = invoice;
          const name = payment.subscription_id === "33333333-3333-4333-8333-333333333333" ? "Pro (Annually)" : "Pro (monthly)";
          const amount = (value: string | null) => value === null ? "Not confirmed" : money(value, payment.currency);
          response.setHeader("Content-Type", "text/html; charset=utf-8");
          response.setHeader("Cache-Control", "no-store");
          response.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Demo invoice · ${name}</title>
            <body><main><p>DEMO INVOICE · Sample data</p><h1>${name}</h1><p>${payment.created_at} · ${payment.outcome}</p>
            <dl><dt>Purchase</dt><dd>${amount(payment.purchase_amount)}</dd><dt>Total including tax</dt><dd>${amount(payment.payable_amount)}</dd><dt>Collected</dt><dd>${amount(payment.collected_amount)}</dd></dl>
            <p>This is a mock invoice for the demo, not a fiscal document.</p><a href="/app/billing">Back to Billing</a></main></body></html>`);
          return;
        }
        if (path !== "/api" && !path.startsWith("/api/")) return next();
        const data = request.method === "GET" ? responses[path] : undefined;
        response.statusCode = data === undefined ? 404 : 200;
        response.setHeader("Content-Type", "application/json");
        response.setHeader("Cache-Control", "no-store");
        // Handle every API request here, so the demo cannot reach the real backend.
        response.end(JSON.stringify(data ?? {error: "not_found", message: "Not available in the transactions demo"}));
      });
    },
};

export default defineConfig({ ...appConfig, plugins: [demoPlugin, ...(appConfig.plugins ?? [])] });
