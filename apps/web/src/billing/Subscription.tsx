import { useEffect } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { copy } from "../copy.js";
import { calendarDate } from "../format/intl.js";
import { Panel } from "../ui/Card.js";
import { ScreenFailure } from "../ui/Failure.js";
import { Skeleton } from "../ui/Skeleton.js";
import styles from "../screens/screens.module.css";
import { billingQueryOptions } from "./queries.js";
import { ManageSubscription, RecentTransactions } from "./RecentTransactions.js";

export function Subscription() {
  const billing = useQuery(billingQueryOptions());
  const data = billing.data;
  const subscriptions = data?.subscriptions.filter((subscription)=>subscription.source === "paddle" ? subscription.status !== "canceled" : subscription.manual.revoked_at === null && Date.parse(subscription.starts_at) <= Date.parse(data.plan.server_time) && (subscription.indefinite || (subscription.expires_at !== null && Date.parse(subscription.expires_at) > Date.parse(data.plan.server_time)))) ?? [];
  const hasPaddleSubscription = subscriptions.some((subscription) => subscription.source === "paddle");
  useEffect(()=> {
    const refresh=()=> { if(document.visibilityState==="visible") void billing.refetch(); };
    const timer=setInterval(refresh,5_000);
    globalThis.addEventListener("focus",refresh);
    document.addEventListener("visibilitychange",refresh);
    return ()=> { clearInterval(timer);globalThis.removeEventListener("focus",refresh);document.removeEventListener("visibilitychange",refresh); };
  },[billing.refetch]);

  return <div className={styles.sections}><Panel><h2 className={styles.sectionTitle}>{copy.billing.title}</h2>
    {!data ? billing.isError ? <ScreenFailure error={billing.error} onRetry={()=>void billing.refetch()}/> : <Skeleton rows={3}/> : <>
      {data.plan.plan === "free" || !hasPaddleSubscription ? <p>{copy.billing.plan(data.plan.plan)}</p> : null}
      {data.plan.plan === "free" ? <p>{copy.billing.sourcesUsed(data.plan.connection_usage, data.plan.connection_limit)}</p> : null}
      {subscriptions.length ? subscriptions.map((subscription)=><div key={subscription.id}>
        {subscription.source === "manual" ? <>
          <p>{subscription.indefinite ? copy.billing.indefinite : copy.billing.manualUntil(calendarDate(subscription.expires_at!))}</p>
        </> : <>
        <p>{copy.billing.plan(subscription.plan)} ({copy.billing.intervals[subscription.interval]})</p>
        {subscription.status === "trialing" ? subscription.trial_end ? <p>{copy.billing.trialUntil(calendarDate(subscription.trial_end))}</p> : null : subscription.eligible_period_end ? <p>{subscription.status === "active" && Date.parse(subscription.eligible_period_end) > Date.parse(data.plan.server_time) && !subscription.scheduled_action && !subscription.unresolved
          ? copy.billing.renewsOn(calendarDate(subscription.eligible_period_end))
          : copy.billing.validUntil(calendarDate(subscription.eligible_period_end))}</p> : null}
        {subscription.scheduled_action === "pause" && subscription.scheduled_effective_at ? <p>{copy.billing.pausesOn(calendarDate(subscription.scheduled_effective_at))}</p> : null}
        {subscription.unresolved ? <p>{copy.billing.unresolved}</p> : null}
        </>}
      </div>) : data.plan.plan === "pro" ? <p>{copy.billing.noSubscription}</p> : null}
      <div className={styles.sectionActions}>
        {data.plan.plan === "free" ? <Link className={styles.primaryAction} to="/billing/pro">{copy.billing.buyPro}</Link> : null}
        {hasPaddleSubscription ? <ManageSubscription/> : null}
      </div>
    </>}
  </Panel>{data ? <Panel>
    <h2 className={styles.sectionTitle}>{copy.billing.transactionsTitle}</h2>
    <RecentTransactions data={data}/>
  </Panel> : null}</div>;
}
