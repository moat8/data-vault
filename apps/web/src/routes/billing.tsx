import { requireBilling } from "../billing/enabled.js";
import { createRoute } from "@tanstack/react-router";
import { Subscription } from "../billing/Subscription.js";
import { copy } from "../copy.js";
import { PageHeader } from "../ui/PageHeader.js";
import { authenticatedRoute } from "./authenticated.js";

export const billingRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: "/billing",
  beforeLoad: requireBilling,
  component: () => <><PageHeader title={copy.billing.pageTitle} /><Subscription /></>,
});
