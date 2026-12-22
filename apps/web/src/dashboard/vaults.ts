import { type QueryClient, hashKey, queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  DASHBOARD_CURRENT_VAULT_PATH,
  DASHBOARD_VAULTS_PATH,
  dashboardVaultsResponseSchema,
  deleteVaultResponseSchema,
  switchVaultResponseSchema,
  vaultEntrySchema,
} from "@moat8/contract";
import { get, mutate } from "../api/request.js";
import { setShownVault, shownVault } from "../api/vault-context.js";
import { SESSION_QUERY_KEY, sessionQueryOptions } from "../session/session.js";
import { BILLING_QUERY_KEY } from "../billing/queries.js";
import { ACCOUNT_QUERY_KEY } from "./queries.js";
import { QUOTA_SELECTION_QUERY_KEY } from "./quota-selection.js";
import { noteDashboardWrite } from "./poll.js";

/**
 * **The Account's Vaults, for the picker, Settings and the OAuth return**. The routes and their errors are `packages/contract/src/dashboard-vaults.ts`.
 */

export const VAULTS_QUERY_KEY = ["vaults"] as const;

/** `GET /api/dashboard/vaults` — every Vault of the Account, oldest first, and the one this Session shows. */
export function vaultsQueryOptions() {
  return queryOptions({
    queryKey: VAULTS_QUERY_KEY,
    queryFn: ({ signal }) => get({ path: DASHBOARD_VAULTS_PATH, schema: dashboardVaultsResponseSchema, signal }),
  });
}

export function useVaults() {
  return useQuery(vaultsQueryOptions());
}

/** `POST /api/dashboard/vaults` — the new Vault is listed; the tab stays where it is. */
export function useCreateVault() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ name }: { readonly name: string }) =>
      mutate({ method: "POST", path: DASHBOARD_VAULTS_PATH, schema: vaultEntrySchema, body: { name } }),
    onSettled: async () => {
      noteDashboardWrite();
      await queryClient.invalidateQueries({ queryKey: VAULTS_QUERY_KEY });
    },
  });
}

/** `PATCH /api/dashboard/vaults/:vaultId` — display only; the Session does not move. */
export function useRenameVault() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ vaultId, name }: { readonly vaultId: string; readonly name: string }) =>
      mutate({
        method: "PATCH",
        path: `${DASHBOARD_VAULTS_PATH}/${encodeURIComponent(vaultId)}`,
        schema: vaultEntrySchema,
        body: { name },
      }),
    onSettled: async () => {
      noteDashboardWrite();
      await queryClient.invalidateQueries({ queryKey: VAULTS_QUERY_KEY });
    },
  });
}

export interface SwitchVault {
  readonly vaultId: string;
  /** Stay on the current address instead of going to Sources — the OAuth return's "Open" (Task 12). */
  readonly stay?: boolean;
}

/** The Account's own answers — the same whichever Vault the tab shows. A switch keeps them on screen. */
const ACCOUNT_QUERIES = new Set([SESSION_QUERY_KEY, VAULTS_QUERY_KEY, ACCOUNT_QUERY_KEY, BILLING_QUERY_KEY, QUOTA_SELECTION_QUERY_KEY].map(hashKey));

/**
 * The tab follows the Session to another Vault: the shown Vault changes first (its generation moves,
 * so `send()` drops any answer the old Vault's requests still bring back), then everything the old
 * Vault answered is dropped. The Account's own answers stay, so the picker and the account card do not
 * blank; the two that name the shown Vault are read again — the session before the tab moves on,
 * because `beforeLoad` trusts its cache. `undefined` when the server chose the Vault (after a delete):
 * the session read then carries no header to be refused, and its answer names the Vault.
 */
async function followVault(queryClient: QueryClient, vaultId: string | undefined): Promise<void> {
  setShownVault(vaultId);
  queryClient.removeQueries({ predicate: (query) => !ACCOUNT_QUERIES.has(query.queryHash) });
  const session = await queryClient.fetchQuery({ ...sessionQueryOptions(), staleTime: 0 });
  setShownVault(session.vault_id);
  void queryClient.invalidateQueries({ queryKey: VAULTS_QUERY_KEY });
}

/**
 * `PUT /api/dashboard/vaults/current`, then the tab follows, then it goes to Sources — or re-enters
 * its own address with `stay`.
 */
export function useSwitchVault() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  return useMutation({
    mutationFn: ({ vaultId }: SwitchVault) =>
      mutate({
        method: "PUT",
        path: DASHBOARD_CURRENT_VAULT_PATH,
        schema: switchVaultResponseSchema,
        body: { vault_id: vaultId },
      }),
    onSuccess: async (_answer, { vaultId, stay }) => {
      await followVault(queryClient, vaultId);
      await (stay ? navigate({ to: ".", search: true, replace: true }) : navigate({ to: "/" }));
    },
  });
}

/**
 * `DELETE /api/dashboard/vaults/:vaultId`: the server has already moved every Session
 * that showed the Vault, this one included, to Main. So the tab follows the Session there and goes to
 * Sources.
 */
export function useDeleteVault() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  return useMutation({
    mutationFn: async ({ vaultId }: { readonly vaultId: string }) => {
      // The server deletes only the Vault the Session shows [D22], so the Session opens it first — the tab
      // does not: it would show a Vault about to go. Refused, the tab follows the Session there, as a switch.
      const opened = shownVault() !== vaultId;
      if (opened) await mutate({ method: "PUT", path: DASHBOARD_CURRENT_VAULT_PATH, schema: switchVaultResponseSchema, body: { vault_id: vaultId } });
      try {
        await mutate({ method: "DELETE", path: `${DASHBOARD_VAULTS_PATH}/${encodeURIComponent(vaultId)}`, schema: deleteVaultResponseSchema, vault: vaultId });
      } catch (error) {
        if (opened) await followVault(queryClient, vaultId);
        throw error;
      }
    },
    onSuccess: async () => {
      noteDashboardWrite();
      await followVault(queryClient, undefined);
      await navigate({ to: "/" });
    },
  });
}
