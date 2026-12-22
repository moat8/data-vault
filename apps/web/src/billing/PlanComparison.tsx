import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { billingCheckoutResponseSchema, type BillingCheckoutResponseWire, type BillingLocationWire } from "@moat8/contract";
import { isApiFailure, isNetworkFailure, ContractViolation } from "../api/api-failure.js";
import { mutate } from "../api/request.js";
import { copy } from "../copy.js";
import { money } from "../format/intl.js";
import { Button } from "../ui/Button.js";
import { Card } from "../ui/Card.js";
import { InlineFailure, ScreenFailure } from "../ui/Failure.js";
import { Skeleton } from "../ui/Skeleton.js";
import { PurchaseTerms } from "../legal/LegalLinks.js";
import { BILLING_PATH, BILLING_QUERY_KEY, billingPricesQueryOptions, billingQueryOptions } from "./queries.js";
import { initializePaddle } from "./paddle.js";
import styles from "./PlanComparison.module.css";

/** Onboarding supplies its Account-owned completion actions; this component never stores a choice. */
export function PlanComparison({ onFree, onContinue, location }: {
  readonly onFree: () => void | Promise<void>;
  readonly onContinue?: () => void | Promise<void>;
  readonly location?: BillingLocationWire;
}) {
  const billing = useQuery(billingQueryOptions());
  const [interval, setInterval] = useState<"monthly" | "yearly">("yearly");
  const priceOptions = billingPricesQueryOptions(billing.data?.permitted_intervals ?? [], location);
  const prices = useQuery({...priceOptions, enabled: (billing.data?.permitted_intervals.length ?? 0) > 0});
  const queryClient = useQueryClient();
  const [failure, setFailure] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [waiting, setWaiting] = useState<false | "submitted" | "unknown">(false);
  const waitingRead = useRef(0);
  const [longWait, setLongWait] = useState(false);
  const [opening, setOpening] = useState<{checkout: Extract<BillingCheckoutResponseWire, {state:"ready"}>; key: string; refreshPrices: boolean} | null>(null);
  const buyButton = useRef<HTMLButtonElement>(null);
  const confirmation = useRef<HTMLDivElement>(null);
  const mounted = useRef(false);
  const paymentOpen = useRef(false);
  const [checkoutClosed, setCheckoutClosed] = useState(false);
  const contextKey = JSON.stringify([interval, location ?? null]);
  const currentKey = useRef(contextKey);
  currentKey.current = contextKey;
  const data = billing.data;
  const pro = data?.plan.plan === "pro";
  const occupied = data?.subscriptions.some(subscription => subscription.source === "paddle" && subscription.status !== "canceled");
  const checking = !pro && (waiting !== false || data?.purchase_checking || (data && ["pending", "confirming", "unresolved"].includes(data.checkout.state)));
  const offer = prices.data?.offers.find(offer => offer.interval === interval);
  const available = data?.permitted_intervals.includes(interval) === true;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; if (paymentOpen.current) window.Paddle?.Checkout.close(); };
  }, []);
  useEffect(() => {
    if (checkoutClosed) (confirmation.current ?? buyButton.current)?.focus();
  }, [checkoutClosed]);
  useEffect(() => {
    const refresh = () => { if (document.visibilityState === "visible") void billing.refetch(); };
    const timer = globalThis.setInterval(refresh, 5_000);
    globalThis.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => { clearInterval(timer); globalThis.removeEventListener("focus", refresh); document.removeEventListener("visibilitychange", refresh); };
  }, [billing.refetch]);
  useEffect(() => {
    if (billing.dataUpdatedAt <= waitingRead.current) return;
    // A completed checkout can appear in the summary before its Pro entitlement.
    if (pro || data?.checkout.state === "canceled" || (waiting === "unknown" && (data?.checkout.state === "ready" || (data?.checkout.state === "none" && data.checkout.attempt_id !== null)))) setWaiting(false);
  }, [pro, data?.checkout.state, data?.checkout.attempt_id, waiting, billing.dataUpdatedAt]);
  useEffect(() => {
    if (!checking) { setLongWait(false); return; }
    const timer = setTimeout(() => setLongWait(true), 120_000);
    return () => clearTimeout(timer);
  }, [checking]);
  useEffect(() => {
    if (!opening) return;
    const key = opening.key;
    let active = true;
    void initializePaddle({enabled:true,environment:opening.checkout.environment,client_token:opening.checkout.client_token}, name => {
      if (!mounted.current) return;
      if (name === "checkout.payment.initiated" || name === "checkout.completed") waitForVerification("submitted");
      if (name === "checkout.payment.failed") { waitForVerification("unknown"); void billing.refetch(); }
      if (name === "checkout.closed" || name === "checkout.completed" || name === "checkout.error" || name === "checkout.payment.error") {
        paymentOpen.current = false;
        if (name === "checkout.error" || name === "checkout.payment.error") setFailure(new Error(copy.billing.paymentUnavailable));
        void billing.refetch();
        if (name === "checkout.closed") setCheckoutClosed(true);
      }
    }).then(paddle => {
      if (active && mounted.current && currentKey.current === key) {
        paymentOpen.current = true;
        setCheckoutClosed(false);
        paddle.Checkout.open({transactionId:opening.checkout.transaction_id});
        if (opening.refreshPrices) void prices.refetch();
      }
    }).catch(error => { if (active) { paymentOpen.current = false; setFailure(error); } }).finally(() => { if (active) { setOpening(null); setBusy(false); } });
    return () => { active = false; };
  }, [opening, contextKey, billing.refetch]);

  function waitForVerification(kind: "submitted" | "unknown") {
    waitingRead.current = queryClient.getQueryState(BILLING_QUERY_KEY)?.dataUpdatedAt ?? 0;
    setWaiting(kind);
  }
  async function buy() {
    if (busy || checking || !offer || !available || prices.isFetching || prices.isError) return;
    const key = contextKey;
    setBusy(true); setFailure(null);
    try {
      const result = await mutate({method:"POST",path:`${BILLING_PATH}/checkout`,schema:billingCheckoutResponseSchema,body:{interval,...(location ? {location} : {})}});
      if (!mounted.current || currentKey.current !== key) return;
      if (result.state === "ready") {
        // A changed provider offer must render before the effect opens the corresponding overlay.
        if (result.offer?.environment !== result.environment || !result.offer?.offers.some(offer => offer.interval === interval)) throw new ContractViolation(`${BILLING_PATH}/checkout`, result);
        const fresh = result.offer;
        const previous = prices.data;
        const sameContext = previous?.environment === fresh.environment && previous.currency === fresh.currency &&
          previous.location?.country_code === fresh.location?.country_code && previous.location?.postal_code === fresh.location?.postal_code;
        queryClient.setQueryData(priceOptions.queryKey, {...fresh, offers: [
          ...(sameContext ? previous.offers.filter(offer => !fresh.offers.some(updated => updated.interval === offer.interval)) : []),
          ...fresh.offers,
        ]});
        setOpening({checkout: result, key, refreshPrices: !sameContext});
      } else { waitForVerification("unknown"); setBusy(false); }
      void billing.refetch();
    } catch (error) {
      if (!mounted.current || currentKey.current !== key) return;
      setFailure(error); setBusy(false);
      if (isNetworkFailure(error) || error instanceof ContractViolation || (isApiFailure(error) && ["billing_operation_unresolved", "billing_checkout_pending"].includes(error.error))) waitForVerification("unknown");
      void billing.refetch();
    } finally { if (currentKey.current !== key) setBusy(false); }
  }
  async function choose(action: () => void | Promise<void>) {
    if (choosing) return;
    setChoosing(true); setFailure(null);
    try { await action(); } catch (error) { if (mounted.current) setFailure(error); }
    finally { if (mounted.current) setChoosing(false); }
  }
  if (!data) return billing.isError
    ? <ScreenFailure error={billing.error} onRetry={() => void billing.refetch()}/>
    : <Skeleton className={styles.confirmation} rows={3}/>;
  if (checking || pro) return <div className={styles.confirmation}>
    <Card>
      <div ref={confirmation} role="status" tabIndex={-1}>
        <h2>{pro ? copy.billing.currentPlan : copy.billing.checking}</h2>
        <p>{pro ? copy.billing.proActiveLede : copy.billing.checkingLede}</p>
        {checking && (longWait || data?.checkout.state === "unresolved") ? <p>{copy.billing.checkingSupport(data?.checkout.reference ?? null)}</p> : null}
      </div>
      {pro && onContinue ? <Button tone="primary" disabled={choosing} onClick={() => void choose(onContinue)}>{copy.billing.continue}</Button> : null}
      {checking && (longWait || billing.isError || data?.checkout.state === "unresolved") ? <Button tone="secondary" disabled={billing.isFetching} onClick={() => void billing.refetch()}>{copy.billing.checkStatus}</Button> : null}
      {checking && billing.isError ? <InlineFailure error={billing.error}/> : null}
      {failure ? <InlineFailure error={failure}/> : null}
    </Card>
  </div>;
  return <>
    <div className={styles.cards}>
      <Card aria-labelledby="free-plan-title">
        <h2 id="free-plan-title">{copy.billing.freeTitle}</h2>
        <p className={styles.price}>{copy.billing.freePrice}</p>
        <ul className={styles.features}>{copy.billing.freeFeatures.map(feature => <li key={feature}>{feature}</li>)}</ul>
        <Button disabled={choosing} onClick={() => void choose(onFree)}>{copy.billing.stayFree}</Button>
      </Card>
      <Card aria-labelledby="pro-plan-title" data-selected="true">
        <div className={styles.planHeader}>
          <h2 id="pro-plan-title">{copy.billing.proTitle}</h2>
          <fieldset className={styles.intervals} aria-label={copy.billing.billingInterval} disabled={busy}>
            {(["yearly", "monthly"] as const).map(value => <label key={value}><input type="radio" name="billing-interval" value={value} checked={interval === value} onChange={() => { setInterval(value); setFailure(null); }}/><span>{copy.billing.intervals[value]}</span></label>)}
          </fieldset>
        </div>
        <div className={styles.priceGroup} aria-live="polite" aria-atomic="true" aria-busy={prices.isFetching}>
          {!available ? <p>{copy.billing.paymentUnavailable}</p> : prices.isError ? <ScreenFailure error={prices.error} onRetry={() => void prices.refetch()}/> : prices.isFetching || !offer || !prices.data ? <>
            <Skeleton className={styles.price} height="1lh"/>
            <Skeleton height="1lh"/>
            <div className={styles.note}>
              <span className={styles.notePlaceholder} aria-hidden="true">{copy.billing.taxNote}</span>
              <Skeleton height="100%"/>
            </div>
          </> : <>
            <p className={styles.price}>{copy.billing.monthlyPrice(money(interval === "yearly" ? ((BigInt(offer.subtotal) + 6n) / 12n).toString() : offer.subtotal, prices.data.currency))}</p>
            <p>{interval === "yearly" ? copy.billing.annualTotal(money(offer.subtotal, prices.data.currency)) : copy.billing.monthlyTotal}</p>
            <p className={styles.note}>{copy.billing.taxNote}</p>
          </>}
        </div>
        <ul className={styles.features}>{copy.billing.proFeatures.map(feature => <li key={feature}>{feature}</li>)}</ul>
        {!occupied ? <PurchaseTerms className={styles.terms}/> : null}
        {!occupied ? <Button ref={buyButton} tone="primary" disabled={busy || choosing || !available || !offer || prices.isFetching || prices.isError} onClick={() => void buy()}>{busy ? copy.billing.opening : copy.billing.buyPro}</Button> : null}
        {occupied ? <>
          <p>{copy.billing.recovery}</p>
          <Link className="link" to="/billing">{copy.billing.settings}</Link>
        </> : null}
      </Card>
    </div>
    {failure ? <InlineFailure error={failure}/> : null}
  </>;
}
