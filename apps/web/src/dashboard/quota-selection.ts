import { queryOptions, useMutation, useQueryClient } from "@tanstack/react-query";
import { DASHBOARD_API_BASE_PATH, quotaSelectionResponseSchema, type QuotaSelectionRequest } from "@moat8/contract";
import { get, mutate } from "../api/request.js";
import { CONNECTIONS_QUERY_KEY } from "./queries.js";

/** The Account's, whichever Vault a tab shows — a switch keeps it (`dashboard/vaults.ts`). */
export const QUOTA_SELECTION_QUERY_KEY = [...CONNECTIONS_QUERY_KEY, "quota-selection"];
const key = QUOTA_SELECTION_QUERY_KEY;
export function quotaSelectionQueryOptions() {
  return queryOptions({queryKey: key,
    queryFn: ({signal}) => get({path: `${DASHBOARD_API_BASE_PATH}/connections/quota-selection`, schema: quotaSelectionResponseSchema, signal}),
    refetchInterval: 15_000,
  });
}
export function useConfirmQuotaSelection() {
  const client = useQueryClient();
  return useMutation({mutationFn: (body: QuotaSelectionRequest) => mutate({method: "POST", path: `${DASHBOARD_API_BASE_PATH}/connections/quota-selection`, schema: quotaSelectionResponseSchema, body}),
    onSuccess: async (data) => {
      client.setQueryData(key, data);
      await client.invalidateQueries({queryKey: CONNECTIONS_QUERY_KEY});
    },
  });
}
