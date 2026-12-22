import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { AccountPlanWire, DashboardVaultLineWire } from "@moat8/contract";
import { useBillingEnabled } from "../billing/enabled.js";
import { copy } from "../copy.js";
import { quotaSelectionQueryOptions } from "../dashboard/quota-selection.js";
import { vaultLineIsProblem, vaultLineSentence } from "../dashboard/vault-line.js";
import { cx } from "../ui/cx.js";
import styles from "./screens.module.css";

/**
 * One notice, not two that look
 * different. Coloured only on variant 1 — `needs_reconnect` is the one thing that is true regardless
 * of who is collecting and is fixable on the spot — or over the plan's limit. Cold is neutral and
 * stated as design; a failed read says *we keep trying*, because that is what is happening.
 *
 * ⚠ **The one notice for the plan's limit, wherever a screen speaks of it** — Sources, the catalog
 * and a Source's connect screen. The catalog's own limit notice, drawn differently, was folded into
 * this one. A screen that has to say the limit renders this; a new state of the
 * limit is a line or a button here, never a notice of its own (AGENTS.md, *Notices*).
 *
 * The ways out, in this order: *Choose sources* while a selection is owed, then *Get Pro* while Free
 * is at its limit or past it. A reconnect alone is not a reason to buy.
 */
export function VaultLine({ line, plan, needsComputer = false }: { readonly line: DashboardVaultLineWire; readonly plan: AccountPlanWire; readonly needsComputer?: boolean }) {
  const billingEnabled = useBillingEnabled();
  // Read on arrival and on focus: Sources, whose cards it pauses, is the screen that polls it.
  const quota = useQuery({ ...quotaSelectionQueryOptions(), enabled: billingEnabled && plan.over_limit, refetchInterval: false });
  const shown = billingEnabled ? plan : null;
  const choose = quota.data?.state === "required";
  const atLimit = shown?.plan === "free" && shown.connection_limit !== null && shown.connection_usage >= shown.connection_limit;
  return (
    <div className={cx(styles.vaultLine, (vaultLineIsProblem(line) || shown?.over_limit === true) && styles.vaultLineProblem)}>
      <div className={styles.vaultLineText}>
        {shown === null ? null : (
          <>
            <p>{copy.billing.plan(shown.plan)}</p>
            <p>{copy.billing.quota(shown.connection_usage, shown.connection_limit)}</p>
          </>
        )}
        {/* On a phone the plan's two lines are the notice; the Vault's sentence stays on a computer. */}
        <p className={shown === null ? undefined : styles.vaultLineAside}>{vaultLineSentence(line)}</p>
      </div>
      {choose || needsComputer || atLimit ? (
        <div className={styles.vaultLineActions}>
          {choose ? <Link to="/sources/select" className={styles.secondaryActionSm}>{copy.quotaSelection.action}</Link> : null}
          {needsComputer ? <Link to="/start" search={{ step: "computer" }} className={styles.secondaryActionSm}>{copy.setupNotice.needsComputerAction}</Link> : null}
          {atLimit ? <Link to="/billing/pro" className={styles.primaryActionSm}>{copy.billing.buyPro}</Link> : null}
        </div>
      ) : null}
    </div>
  );
}
