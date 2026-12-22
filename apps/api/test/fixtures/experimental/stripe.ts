import type { RouteMap } from "../../support/fake-vendored-provider.js";
import type { ExperimentalFixture } from "./index.js";

/**
 * **Stripe, from its docs, with invented content** [docs.stripe.com/api: `balance`, `charges`,
 * `customers`, and the other eight list endpoints the fork's `generate_entities` walks in order].
 *
 * ⚠ What the docs could not tell us:
 * - **The HTTP status of a refused key.** The fork's own `raise_for_status` reads a plain status
 *   line; `401` is the fixture's assumption.
 * - **Whether any listing pages past one call**, with `has_more`; one item (or none) per endpoint
 *   fits the fork's single page of each here.
 *
 * Eleven kinds land, but only three carry an item: `balance` always yields exactly one (the fork's
 * own single-object endpoint), and `charge` and `customer` each carry one to prove a record with
 * real content. The other eight — balance transactions, events, invoices, payment intents, payment
 * methods, payouts, refunds, subscriptions — answer an empty page each, which the fork reads as
 * "nothing this pass" rather than a failure: Stripe's real value here is records, almost no prose
 *, so a corpus this thin already covers every path the Normalizer
 * takes.
 */

const ACCOUNT = { id: "acct_1AbcMoat8", settings: { dashboard: { display_name: "Acme Corp" } } };

const CHARGE = {
  id: "ch_1AbcMoat8",
  created: 1756684800,
  description: "Invoice payment for July",
  amount: 4900,
  currency: "usd",
  captured: true,
  paid: true,
  refunded: false,
  receipt_url: "https://pay.stripe.com/receipts/ch_1AbcMoat8",
  customer: "cus_1AbcMoat8",
  livemode: false,
};
const CUSTOMER = {
  id: "cus_1AbcMoat8",
  name: "Acme Corp",
  email: "billing@acme.example",
  description: "Acme Corp's Stripe customer",
  currency: "usd",
  created: 1757030400,
  delinquent: false,
  livemode: false,
};
const BALANCE = {
  livemode: false,
  available: [{ amount: 100_00, currency: "usd" }],
  pending: [{ amount: 5_00, currency: "usd" }],
};

const EMPTY_PAGE = { data: [] };

function over(includeCharge: boolean): RouteMap {
  return {
    "GET /v1/balance": () => ({ body: JSON.stringify(BALANCE) }),
    "GET /v1/balance_transactions": () => ({ body: JSON.stringify(EMPTY_PAGE) }),
    "GET /v1/charges": () => ({ body: JSON.stringify({ data: includeCharge ? [CHARGE] : [] }) }),
    "GET /v1/customers": () => ({ body: JSON.stringify({ data: [CUSTOMER] }) }),
    "GET /v1/events": () => ({ body: JSON.stringify(EMPTY_PAGE) }),
    "GET /v1/invoices": () => ({ body: JSON.stringify(EMPTY_PAGE) }),
    "GET /v1/payment_intents": () => ({ body: JSON.stringify(EMPTY_PAGE) }),
    "GET /v1/payment_methods": () => ({ body: JSON.stringify(EMPTY_PAGE) }),
    "GET /v1/payouts": () => ({ body: JSON.stringify(EMPTY_PAGE) }),
    "GET /v1/refunds": () => ({ body: JSON.stringify(EMPTY_PAGE) }),
    "GET /v1/subscriptions": () => ({ body: JSON.stringify(EMPTY_PAGE) }),
  };
}

const FILES = [
  { path: "stripe/Stripe 1__acct_1AbcMoat8/charge/Invoice payment for July__ch_1AbcMoat8.md", body: "Invoice payment for July" },
  { path: "stripe/Stripe 1__acct_1AbcMoat8/customer/Acme Corp__cus_1AbcMoat8.md", body: "billing@acme.example" },
  { path: "stripe/Stripe 1__acct_1AbcMoat8/balance/Account Balance__balance.md", body: "Account Balance" },
];

export const STRIPE_FIXTURE: ExperimentalFixture = {
  routes: { "GET /v1/account": () => ({ body: JSON.stringify(ACCOUNT) }), ...over(true) },
  unauthorized: { status: 401, body: JSON.stringify({ error: { type: "authentication_error", message: "Invalid API Key provided" } }) },
  account: { account: ACCOUNT.id, credentialOwner: null, accountName: ACCOUNT.settings.dashboard.display_name },
  files: FILES,
  // The charge, deleted at the provider.
  oneRemoved: { routes: { "GET /v1/account": () => ({ body: JSON.stringify(ACCOUNT) }), ...over(false) }, path: FILES[0]!.path },
};
