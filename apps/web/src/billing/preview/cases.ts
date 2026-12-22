import type { BillingSummaryWire } from "@moat8/contract";

type Subscription = BillingSummaryWire["subscriptions"][number];
type Paddle = Extract<Subscription, { source: "paddle" }>;
type Manual = Extract<Subscription, { source: "manual" }>;
export interface SubscriptionCase {
  id: string;
  title: string;
  note?: string;
  data: BillingSummaryWire;
  response?: "loading" | "error" | "forbidden" | "stale";
}

const now = "2026-10-16T12:00:00.000Z";
const past = "2026-10-15T12:00:00.000Z";
const future = "2026-11-15T12:00:00.000Z";
const yearlyEnd = "2027-10-15T12:00:00.000Z";
const paddle = (overrides: Partial<Paddle> = {}): Paddle => ({
  id: "481bbe71-018f-4207-bf6e-9c3e9c96bdd5", source: "paddle", plan: "pro",
  created_at: past, starts_at: past, expires_at: null, indefinite: false,
  interval: "yearly", status: "active", eligible_period_end: yearlyEnd,
  grace_deadline: null, scheduled_action: null, scheduled_effective_at: null,
  unresolved: false, ...overrides,
});
const manual = (overrides: Partial<Manual> = {}): Manual => ({
  id: "44444444-4444-4444-8444-444444444444", source: "manual", plan: "pro",
  created_at: past, starts_at: past, expires_at: future, indefinite: false,
  manual: { revoked_at: null }, ...overrides,
});
const summary = (subscriptions: Subscription[], plan: Partial<BillingSummaryWire["plan"]> = {}): BillingSummaryWire => ({
  enforcement_enabled: false,
  plan: { plan: "pro", connection_limit: null, connection_usage: 0, over_limit: false,
    effective_until: yearlyEnd, next_change_at: yearlyEnd, server_time: now, ...plan },
  subscriptions, checkout: { state: "none", attempt_id: null, reference: null, interval: null, transaction_id: null },
  permitted_intervals: ["monthly", "yearly"], transactions: [],
});
const example = (id: string, title: string, subscriptions: Subscription[], plan?: Partial<BillingSummaryWire["plan"]>): SubscriptionCase => ({ id, title, data: summary(subscriptions, plan) });
const free = { plan: "free", connection_limit: 3, effective_until: null, next_change_at: null } as const;
const hiddenManual: ReadonlyArray<readonly [string, Manual]> = [
  ["revoked", manual({ manual: { revoked_at: now } })],
  ["future", manual({ starts_at: future })],
  ["expired", manual({ expires_at: past })],
  ["expires-now", manual({ expires_at: now })],
];

export const subscriptionCases: SubscriptionCase[] = [
  example("yearly-active", "Yearly · Current (screenshot)", [paddle()]),
  ...(["monthly", "yearly"] as const).flatMap(interval =>
    ["active", "past_due", "paused", "trialing", "canceled"].filter(status => interval !== "yearly" || status !== "active").map(status => ({
      ...example(`${interval}-${status}`, `${interval} · ${status}`, [paddle({ interval, status, trial_end: status === "trialing" ? future : null, eligible_period_end: status === "trialing" ? null : interval === "yearly" ? yearlyEnd : future })], status === "canceled" ? free : undefined),
      ...(status === "canceled" ? { note: "Cancellation is effective. The account is Free unless another subscription or manual grant provides Pro." } : {}),
    }))),
  example("free-empty", "Free · no subscriptions", [], { ...free }),
  example("free-at-limit", "Free · 3 of 3 sources", [], { ...free, connection_usage: 3 }),
  example("free-over-limit", "Free · over the source limit", [], { ...free, connection_usage: 8, over_limit: true }),
  example("pro-many-sources", "Pro · many sources", [paddle()], { connection_usage: 128 }),
  example("manual-finite", "Manual Pro · finite", [manual()]),
  example("manual-indefinite", "Manual Pro · indefinite", [manual({ indefinite: true, expires_at: null })], { effective_until: null, next_change_at: null }),
  ...hiddenManual.map(([name, subscription]) => ({
    ...example(`manual-${name}`, `Manual Pro · ${name} (hidden)`, [subscription], { ...free }),
    note: "The existing component filters this grant out.",
  })),
  example("manual-starts-now", "Manual Pro · starts exactly now", [manual({ starts_at: now })]),
  example("active-no-paid-through", "Current · payment period not confirmed", [paddle({ eligible_period_end: null })]),
  { id: "past-due-grace", title: "Payment overdue · failed transaction", data: {
    ...summary([paddle({ status: "past_due", eligible_period_end: past, grace_deadline: future })]),
    transactions: [{
      id: "66666666-6666-4666-8666-666666666666", source: "paddle",
      subscription_id: "481bbe71-018f-4207-bf6e-9c3e9c96bdd5", interval: "yearly",
      created_at: past, updated_at: past, collected_at: null, outcome: "failed", currency: "USD",
      purchase_amount: "1000", payable_amount: "1000", collected_amount: "0", invoice_available: false,
    }],
  } },
  example("past-due-no-period", "Payment overdue · grace without paid period", [paddle({ status: "past_due", eligible_period_end: null, grace_deadline: future })]),
  example("active-grace", "Current · expired paid period and recovery deadline", [paddle({ eligible_period_end: past, grace_deadline: future })]),
  example("active-period-boundary", "Current · paid period ends exactly now", [paddle({ eligible_period_end: now, grace_deadline: future })]),
  { ...example("active-hidden-grace", "Current · future paid period hides recovery deadline", [paddle({ grace_deadline: future })]), note: "Grace is present in the mock, but the component hides it while payment is current." },
  { ...example("paused-hidden-grace", "Paused · recovery deadline hidden", [paddle({ status: "paused", eligible_period_end: past, grace_deadline: future })]), note: "Grace is present in the mock, but is hidden for paused subscriptions." },
  example("scheduled-cancel", "Current · scheduled cancellation", [paddle({ scheduled_action: "cancel", scheduled_effective_at: yearlyEnd })]),
  example("scheduled-pause", "Current · scheduled pause", [paddle({ scheduled_action: "pause", scheduled_effective_at: future })]),
  example("unresolved", "Billing still being checked", [paddle({ unresolved: true })]),
  example("unknown-status", "Unknown status · awaiting confirmation", [paddle({ status: "provider_new_status", eligible_period_end: null })]),
  example("multiple", "Multiple subscriptions · Paddle + finite and indefinite manual", [paddle(), manual(), manual({ id: "55555555-5555-4555-8555-555555555555", indefinite: true, expires_at: null })], { connection_usage: 17 }),
  example("free-past-due", "Free · Paddle payment overdue", [paddle({ status: "past_due", eligible_period_end: past, grace_deadline: past })], { ...free }),
  { ...example("loading", "Loading", []), response: "loading", note: "The mock request stays pending; this is the real Skeleton." },
  { ...example("server-error", "Server failure · retry available", []), response: "error", note: "The real request/retry policy runs; the mock keeps returning 503." },
  { ...example("forbidden", "Access refused · no retry", []), response: "forbidden" },
  { ...example("stale-error", "Cached data · background refresh fails", [paddle()]), response: "stale", note: "The existing component keeps the last successful data visible." },
];
