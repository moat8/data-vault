import type { BillingSummaryWire } from "@moat8/contract";
import { copy } from "../copy.js";
import { money } from "../format/intl.js";
import { useSession } from "../session/session.js";
import { useStepUp } from "../session/step-up.js";
import { ExternalLinkIcon } from "../ui/icons.js";
import { BILLING_PATH } from "./queries.js";
import styles from "./RecentTransactions.module.css";

const dateTime = new Intl.DateTimeFormat("en", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

export function ManageSubscription() {
  const session = useSession();
  const stepUp = useStepUp();
  return <a className={styles.actionLink} href={`${BILLING_PATH}/portal`} target="_blank" rel="noopener noreferrer" aria-label={copy.billing.newTab(copy.billing.manage)} onClick={(event) => {
    // Keep fresh sessions on a native link: opening a tab after an awaited check can be blocked.
    if (session.reauthenticated_until !== undefined && Date.parse(session.reauthenticated_until) <= Date.now()) {
      event.preventDefault();
      stepUp.ask("billing-portal");
    }
  }}>{copy.billing.manage}<ExternalLinkIcon width={13} height={13}/></a>;
}

export function RecentTransactions({ data }: { data: BillingSummaryWire }) {
  const payments = data.transactions.filter(payment => payment.outcome === "paid" || payment.outcome === "failed");
  if (!payments.length) return <p>{copy.billing.transactionsEmpty}</p>;
  return <ul className={styles.transactions}>{payments.map(payment => {
    const name = copy.billing.transactionPlan(payment.interval);
    const date = dateTime.format(new Date(payment.created_at));
    return <li key={payment.id} className={styles.row}>
      <span className={styles.plan}>{name}</span>
      <time className={styles.date} dateTime={payment.created_at}>{date}</time>
      <span className={styles.status}>{payment.outcome}</span>
      <span className={styles.amount}>{payment.purchase_amount === null ? "—" : money(payment.purchase_amount, payment.currency)}</span>
      <span className={styles.action}>{payment.outcome === "failed" ?
        <a className={styles.actionLink} href={`${BILLING_PATH}/portal`} target="_blank" rel="noopener noreferrer" aria-label={copy.billing.newTab(copy.billing.fixPayment)}>{copy.billing.fixPayment}<ExternalLinkIcon width={13} height={13}/></a> :
        payment.invoice_available ?
          <a className={styles.actionLink} href={`${BILLING_PATH}/transactions/${payment.id}/invoice`} target="_blank" rel="noopener noreferrer" aria-label={copy.billing.invoiceLabel(name, date)}>{copy.billing.invoice}<ExternalLinkIcon width={13} height={13}/></a> :
          <button className={styles.actionLink} type="button" disabled title={copy.billing.invoiceUnavailable}>{copy.billing.invoice}<ExternalLinkIcon width={13} height={13}/></button>
      }</span>
    </li>;
  })}</ul>;
}
