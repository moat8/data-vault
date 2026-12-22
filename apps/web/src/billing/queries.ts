import { queryOptions } from "@tanstack/react-query";
import { billingSummaryResponseSchema, billingPricesResponseSchema, type BillingLocationWire } from "@moat8/contract";
import { get, mutate } from "../api/request.js";

export const BILLING_QUERY_KEY = ["billing"] as const;
export const BILLING_PATH = "/api/dashboard/billing";

export function billingQueryOptions() {
  return queryOptions({
    queryKey: BILLING_QUERY_KEY,
    queryFn: ({ signal }) => get({ path: BILLING_PATH, schema: billingSummaryResponseSchema, signal }),
    staleTime: 5_000,
  });
}

export function billingPricesQueryOptions(intervals: ("monthly" | "yearly")[], location?: BillingLocationWire) {
  return queryOptions({
    queryKey: ["billing-prices", intervals, location ?? null],
    queryFn: ({signal}) => mutate({method: "POST", path: `${BILLING_PATH}/prices`, schema: billingPricesResponseSchema,
      body: {intervals, ...(location ? {location} : {})}, signal}),
    staleTime: 0,
  });
}
