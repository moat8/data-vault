import { requireBilling } from "../billing/enabled.js";
import { createRoute } from "@tanstack/react-router";
import { BILLING_PATH } from "../billing/queries.js";
import { copy } from "../copy.js";
import { StepUpFirst, useStepUpFirst } from "../screens/step-up-first.js";
import styles from "../screens/screens.module.css";
import { Panel } from "../ui/Card.js";
import { ExternalLinkIcon } from "../ui/icons.js";
import { PageHeader } from "../ui/PageHeader.js";
import { authenticatedRoute } from "./authenticated.js";

export const billingPortalRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: "/billing/portal",
  beforeLoad: requireBilling,
  component: BillingPortal,
});

function BillingPortal() {
  const first = useStepUpFirst();
  return <><PageHeader title={copy.billing.portalTitle}/>{first.needed ? <StepUpFirst intent="billing-portal"/> : <Panel>
    <div className={styles.sectionActions}>
      <a className={styles.primaryAction} href={`${BILLING_PATH}/portal`}>{copy.billing.portalContinue} <ExternalLinkIcon width={13} height={13}/></a>
    </div>
  </Panel>}</>;
}
