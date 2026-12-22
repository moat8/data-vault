import { useEffect, useState } from "react";
import { createRoute, redirect } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { billingPublicConfigResponseSchema } from "@moat8/contract";
import { copy } from "../copy.js";
import { get } from "../api/request.js";
import { Button } from "../ui/Button.js";
import { PageHeader } from "../ui/PageHeader.js";
import { rootRoute } from "./root.js";
import { LegalFooter, PurchaseTerms } from "../legal/LegalLinks.js";
import styles from "./screens.module.css";
import { initializePaddle } from "../billing/paddle.js";

export const billingPayRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/billing/pay",
  // Keep the original query in the address bar; Paddle.js owns its transaction recovery.
  validateSearch: (search: Record<string, unknown>) => search,
  beforeLoad: async ({context}) => {
    const config = await context.queryClient.ensureQueryData(publicConfigQueryOptions());
    if (config.billing_enabled === false) throw redirect({to: "/", replace: true});
  },
  component: BillingPayScreen,
});

function publicConfigQueryOptions() {
  return {
    queryKey: ["paddle-public-config"],
    queryFn: ({signal}: {signal: AbortSignal}) => get({path: "/api/billing/paddle/config", schema: billingPublicConfigResponseSchema, signal}),
    retry: false as const,
    staleTime: Number.POSITIVE_INFINITY,
  };
}

function BillingPayScreen() {
  const search = billingPayRoute.useSearch();
  const valid = typeof search._ptxn === "string" && /^txn_[0-9a-z]{26}$/.test(search._ptxn);
  const [failed, setFailed] = useState(false);
  const [completed, setCompleted] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const config = useQuery({
    ...publicConfigQueryOptions(),
    enabled: valid,
    retry: false,
  });
  useEffect(() => {
    const data = config.data;
    if (!valid || !data?.enabled || !data.client_token) return;
    let active = true;
    // Initialize alone preserves Paddle's automatic _ptxn recovery and its original purpose.
    void initializePaddle(data, name => {
      if (active && name === "checkout.completed") setCompleted(true);
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [valid, config.data, loadAttempt]);
  return <main className={styles.centered}><div className={styles.signInCard}>
    <PageHeader title={copy.billing.paymentTitle} lede={copy.billing.paymentLede} />
    {!valid ? <p role="alert">{copy.billing.invalidLink}</p> : completed ? <p role="status">{copy.billing.paymentCompleted}</p> : failed || config.isError || config.data?.enabled === false || (config.data !== undefined && !config.data.client_token) ? <p role="alert">{copy.billing.paymentUnavailable}</p> : <p role="status">{copy.billing.opening}</p>}
    {config.isError || failed ? <Button tone="secondary" onClick={() => { setFailed(false); setLoadAttempt((attempt) => attempt + 1); void config.refetch(); }}>{copy.failure.retry}</Button> : null}
    {valid && !completed ? <PurchaseTerms /> : null}
    <p><a href="/app/sign-in" target="_blank" rel="noopener noreferrer">{copy.billing.signIn}</a>{" · "}<a href="/app/billing" target="_blank" rel="noopener noreferrer">{copy.billing.settingsLink}</a></p>
  </div><LegalFooter /></main>;
}
