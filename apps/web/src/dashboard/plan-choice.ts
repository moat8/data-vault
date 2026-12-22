import { useMutation, useQueryClient } from "@tanstack/react-query";
import { completePlanChoiceResponseSchema, DASHBOARD_API_BASE_PATH } from "@moat8/contract";
import { ContractViolation, isNetworkFailure } from "../api/api-failure.js";
import { mutate } from "../api/request.js";
import { accountQueryOptions, ACCOUNT_QUERY_KEY, CONNECTIONS_QUERY_KEY, DEVICES_QUERY_KEY } from "./queries.js";
import { noteDashboardWrite } from "./poll.js";

/** A lost response advances only after an authoritative Account read proves completion. */
export function useCompletePlanChoice() {
  const queryClient = useQueryClient();
  return useMutation({mutationFn: async () => {
    let failure: unknown;
    try {
      await mutate({method:"PUT",path:`${DASHBOARD_API_BASE_PATH}/account/plan-choice`,schema:completePlanChoiceResponseSchema,body:{action:"free"}});
    } catch (error) { failure = error; }
    noteDashboardWrite();
    await Promise.all([ACCOUNT_QUERY_KEY, CONNECTIONS_QUERY_KEY, DEVICES_QUERY_KEY].map(queryKey => queryClient.invalidateQueries({queryKey})));
    const account = await queryClient.fetchQuery({...accountQueryOptions(), staleTime:0});
    if (failure && !(isNetworkFailure(failure) || failure instanceof ContractViolation)) throw failure;
    if (account.plan_choice_completed_at === null) throw failure ?? new ContractViolation(`${DASHBOARD_API_BASE_PATH}/account/plan-choice`, account);
    return account.plan_choice_completed_at;
  }});
}
