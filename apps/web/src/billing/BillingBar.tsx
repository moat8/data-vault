import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { copy } from "../copy.js";
import { quotaSelectionQueryOptions } from "../dashboard/quota-selection.js";
import { cx } from "../ui/cx.js";
import { useBillingEnabled } from "./enabled.js";
import { billingQueryOptions } from "./queries.js";
import styles from "./BillingBar.module.css";

/**
 * **The Account's billing problem, above every screen** — the sources over the plan's limit with
 * nothing chosen yet, and a Paddle payment that did not go through. Both are the Account's, not a
 * Vault's, so the bar does not change with the Vault a tab shows. Nothing to say, no bar.
 *
 * **One link, no sentences and no close**: "Billing Issue", underlined, is the whole bar, and it stays
 * until the problem is gone. No button and no "Fix …" beside it: in a bar this thin they looked wrong. A payment that did not go through leads to Billing, where it is fixed; sources
 * over the limit lead to Pro. Both at once lead to Billing: the Sources notice still offers the choice.
 */
export function BillingBar() {
  const billingEnabled = useBillingEnabled();
  const billing = useQuery({ ...billingQueryOptions(), enabled: billingEnabled });
  // Read on arrival and on focus, not every 15 seconds: only Sources, whose cards it pauses, polls it.
  const quota = useQuery({ ...quotaSelectionQueryOptions(), enabled: billingEnabled, refetchInterval: false });
  const choose = quota.data?.state === "required";
  const overdue = billing.data?.subscriptions.some((subscription) => subscription.source === "paddle" && subscription.status === "past_due") === true;
  if (!choose && !overdue) return null;

  return (
    <section ref={pinSidebarBelow} className={styles.bar} aria-label={copy.billing.issue}>
      <Link to={overdue ? "/billing" : "/billing/pro"} className={cx("link", styles.cta)}>{copy.billing.issue}</Link>
    </section>
  );
}

/** The bar's height, whatever its sentences wrap to, as `--billing-bar-height` on the frame: the sidebar sticks under it. */
function pinSidebarBelow(bar: HTMLElement | null) {
  const frame = bar?.parentElement;
  // Detached (React passes null when no cleanup came back), or jsdom, which lays nothing out.
  if (!bar || !frame || typeof ResizeObserver === "undefined") return;
  const observer = new ResizeObserver(() => frame.style.setProperty("--billing-bar-height", `${bar.offsetHeight}px`));
  observer.observe(bar);
  return () => {
    observer.disconnect();
    frame.style.removeProperty("--billing-bar-height");
  };
}
