import { useBillingEnabled } from "../billing/enabled.js";
import { useQuery } from "@tanstack/react-query";
import type { AccountPlanWire } from "@moat8/contract";
import { billingQueryOptions } from "../billing/queries.js";

export function useSourceLimit(plan: AccountPlanWire | undefined) {
  const billingEnabled = useBillingEnabled();
  const atCapacity = billingEnabled && plan !== undefined && plan.connection_limit !== null && plan.connection_usage >= plan.connection_limit;
  // The plan summary also reports limits when server enforcement is switched off.
  const billing = useQuery({ ...billingQueryOptions(), enabled: atCapacity });
  const current = billing.data?.plan;
  return {
    limit: atCapacity && billing.data?.enforcement_enabled && current?.connection_limit != null && current.connection_usage >= current.connection_limit
      ? current.connection_limit : null,
    pending: plan === undefined || (atCapacity && billing.isPending),
    error: atCapacity ? billing.error : null,
    refetch: billing.refetch,
  };
}
