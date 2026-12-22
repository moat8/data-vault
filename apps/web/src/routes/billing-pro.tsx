import { requireBilling } from "../billing/enabled.js";
import { useQuery } from "@tanstack/react-query";
import { createRoute, useNavigate } from "@tanstack/react-router";
import { useCompletePlanChoice } from "../dashboard/plan-choice.js";
import { PlanComparison } from "../billing/PlanComparison.js";
import { billingQueryOptions } from "../billing/queries.js";
import { copy } from "../copy.js";
import { PageHeader } from "../ui/PageHeader.js";
import { authenticatedRoute } from "./authenticated.js";

export const billingProRoute = createRoute({getParentRoute: () => authenticatedRoute, path:"/billing/pro", beforeLoad: requireBilling, component: BuyPro});
function BuyPro() {
  const navigate = useNavigate();
  const complete = useCompletePlanChoice();
  const billing = useQuery(billingQueryOptions());
  async function continueToSources() {
    await complete.mutateAsync();
    const current = await billing.refetch({throwOnError:true});
    if (current.data?.plan.over_limit) await navigate({to:"/sources/select"});
    else await navigate({to:"/",search:{view:"sources"}});
  }
  return <><PageHeader title={copy.billing.buyPro}/><PlanComparison onFree={continueToSources} onContinue={continueToSources}/></>;
}
