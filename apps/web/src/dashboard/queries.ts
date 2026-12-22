import { queryOptions, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  admissionsResponseSchema,
  sourcePermissionUpgradeResponseSchema,
  browseResponseSchema,
  cancelSetupCodeResponseSchema,
  catalogResponseSchema,
  connectionSchema,
  connectDatabaseResponseSchema,
  connectWithTokenResponseSchema,
  createConnectionResponseSchema,
  createPairingLinkResponseSchema,
  DASHBOARD_API_BASE_PATH,
  dashboardAppsResponseSchema,
  revokeApplicationResponseSchema,
  dashboardAccountResponseSchema,
  dashboardConnectionDetailResponseSchema,
  dashboardConnectionsResponseSchema,
  dashboardDevicesResponseSchema,
  dashboardSessionsResponseSchema,
  disconnectResponseSchema,
  editDatabaseResponseSchema,
  ensuredVaultSshKeysResponseSchema,
  leaveGroupResponseSchema,
  mintSetupCodeResponseSchema,
  pairingStateResponseSchema,
  reauthorizeResponseSchema,
  rereadHistoryResponseSchema,
  recordAnalyticsEventResponseSchema,
  renameDeviceResponseSchema,
  replaceDeviceScopeResponseSchema,
  type ReplaceDeviceScopeRequestWire,
  retireVaultSshKeyResponseSchema,
  revokeDeviceResponseSchema,
  setAnalyticsObjectionResponseSchema,
  updateConnectionConfigResponseSchema,
  vaultSshKeysResponseSchema,
  type ConnectDatabaseRequestWire,
  type ConnectDatabaseResponseWire,
  type ConnectWithTokenRequestWire,
  type ConnectWithTokenResponseWire,
  type CreateConnectionRequestWire,
  type CreateConnectionResponseWire,
  type CreatePairingLinkResponseWire,
  type EditDatabaseRequestWire,
  type EditDatabaseResponseWire,
  type EnsuredVaultSshKeysResponseWire,
  type MintSetupCodeRequestWire,
  type MintSetupCodeResponseWire,
  type PairingStateResponseWire,
  type ReauthorizeRequestWire,
  type ReauthorizeResponseWire,
  type ReconnectWithTokenRequestWire,
  type RecordAnalyticsEventRequestWire,
  type RequestSourceRequestWire,
  type SetOwnerGateRequestWire,
  type UpdateConnectionConfigResponseWire,
} from "@moat8/contract";
import { get, mutate } from "../api/request.js";
import { noteDashboardWrite, pollIntervalMs } from "./poll.js";

/**
 * **The Dashboard API, as the app sees it**.
 *
 * Every read is a `queryOptions()` and every write is a hook over `mutate()`. Two properties fall
 * out of that and are the reason this file exists at all:
 *
 * - **No component calls `fetch`, and no component names a path.** Data access is one layer; a screen asks for *the connections query*, not for a URL.
 * - **Every response is parsed by a `packages/contract` schema**. There is no cast at the
 *   wire edge, so a server that changes shape fails here rather than three components in.
 *
 * **No optimistic updates, anywhere**. Every write on this surface creates or destroys
 * a credential or a file set, so no mutation has an `onMutate`; each one invalidates and waits. A
 * screen that shows success and then takes it back is the failure mode a custody product cannot
 * afford, and the latency optimism buys at this frequency is worth nothing.
 *
 * Ids are interpolated into paths and **never rendered**. `encodeURIComponent` is
 * applied even though every id reaching here is a `z.uuid()` from the wire or a route param the
 * router matched: a path built by concatenation is a path that eventually meets a value nobody
 * checked.
 */

/**
 * The Sources screen's key. The detail query nests under it (`[...key, id]`) so invalidating the
 * list after a write invalidates the detail with it — the two are one statement about one moment.
 */
export const CONNECTIONS_QUERY_KEY = ["dashboard", "connections"] as const;
export const DEVICES_QUERY_KEY = ["dashboard", "devices"] as const;
export const ACCOUNT_QUERY_KEY = ["dashboard", "account"] as const;
export const SESSIONS_QUERY_KEY = ["dashboard", "sessions"] as const;

/**
 * The catalog's own key, and it is deliberately **not** under `CONNECTIONS_QUERY_KEY`.
 *
 * Nesting it would run the containment the wrong way: invalidating the catalog would invalidate the
 * Sources screen and its poll. The writes below invalidate **both** keys explicitly, which says the
 * same thing without making one screen a subtree of another.
 */
export const CATALOG_QUERY_KEY = ["dashboard", "catalog"] as const;

/**
 * The Vault's SSH key. Not under `CONNECTIONS_QUERY_KEY`: the key is the
 * Vault's, one for every database reached through a bastion, so no Connection's write owns it.
 */
export const VAULT_SSH_KEY_QUERY_KEY = ["dashboard", "vault", "ssh-key"] as const;

/**
 * `GET /api/dashboard/connections` — **the whole `/` screen in one call**. The Vault line
 * and the cards are one consistent statement about one moment, and two calls can disagree about it.
 *
 * `refetchInterval` is a function of the response because the pace is served on it. It
 * runs on **visible tabs only** and refetches on focus — both are `createQueryClient()`'s defaults,
 * set once so no screen re-decides them.
 */
export function connectionsQueryOptions() {
  return queryOptions({
    queryKey: CONNECTIONS_QUERY_KEY,
    queryFn: ({ signal }) =>
      get({ path: `${DASHBOARD_API_BASE_PATH}/connections`, schema: dashboardConnectionsResponseSchema, signal }),
    refetchInterval: (query) => pollIntervalMs(query.state.data),
  });
}

/** `GET /api/dashboard/connections/:id` — one Connection. No poll: this screen carries no live state. */
export function connectionQueryOptions(connectionId: string) {
  return queryOptions({
    queryKey: [...CONNECTIONS_QUERY_KEY, connectionId],
    queryFn: ({ signal }) =>
      get({
        path: `${DASHBOARD_API_BASE_PATH}/connections/${encodeURIComponent(connectionId)}`,
        schema: dashboardConnectionDetailResponseSchema,
        signal,
      }),
  });
}

/**
 * `GET /api/dashboard/devices` — devices, then the codes waiting to be used.
 *
 * And
 * the only field here that moves without a person acting is `last_seen_at`. Focus refetch —
 * `createQueryClient()`'s default — covers the case that matters, which is coming back to the tab
 * after setting a machine up. Rejected: polling this screen at the connections interval, which would
 * mean reading one query's served pace out of another query's cache and turning an open Devices tab
 * into a background request stream for a list that changes when the person changes it.
 */
export function devicesQueryOptions() {
  return queryOptions({
    queryKey: DEVICES_QUERY_KEY,
    queryFn: ({ signal }) =>
      get({ path: `${DASHBOARD_API_BASE_PATH}/devices`, schema: dashboardDevicesResponseSchema, signal }),
  });
}

/**
 * `GET /api/dashboard/catalog` — **every registered Source, including the ones nobody can connect right
 * now**. The `/sources/new` screen is this call and nothing else.
 *
 * **No interval, and no `staleTime` either.** What moves in this response is `available`, and it
 * moves because *this person* connected something — which the writes below invalidate explicitly.
 * A timer would poll a list of registered plugins, which changes when the server is redeployed.
 */
export function catalogQueryOptions() {
  return queryOptions({
    queryKey: CATALOG_QUERY_KEY,
    queryFn: ({ signal }) => get({ path: `${DASHBOARD_API_BASE_PATH}/catalog`, schema: catalogResponseSchema, signal }),
  });
}

/**
 * `POST /api/dashboard/analytics/events` — the catalog's click, counted in product analytics. Fire and forget: nothing waits on it and a failure is dropped,
 * so the Link it rides on navigates as if it were not there.
 */
export function reportSourceClicked(sourceType: string): void {
  mutate({
    method: "POST",
    path: `${DASHBOARD_API_BASE_PATH}/analytics/events`,
    schema: recordAnalyticsEventResponseSchema,
    body: { event: "source_clicked", source_type: sourceType } satisfies RecordAnalyticsEventRequestWire,
  }).catch(() => undefined);
}

/**
 * `POST /api/dashboard/analytics/source-requests` — a Source the catalog lacks, asked for. Fire and forget, like `reportSourceClicked`: the person is thanked either way and a
 * failure is dropped. The server normalises what was typed.
 */
export function requestSource(body: RequestSourceRequestWire): void {
  mutate({
    method: "POST",
    path: `${DASHBOARD_API_BASE_PATH}/analytics/source-requests`,
    schema: recordAnalyticsEventResponseSchema,
    body,
  }).catch(() => undefined);
}

/**
 * `GET /api/dashboard/connections/:id/config` — **the configuration view, not the card's**.
 *
 * A different question from `connectionQueryOptions` above, on a different route, and the two were
 * deliberately not collapsed. The response is a
 * **bare** Connection object rather than a `{connection: …}` wrapper — the server's shape, parsed as
 * it is.
 *
 * Nested under `CONNECTIONS_QUERY_KEY` with its own leaf, so a write that invalidates the list
 * invalidates this too: after a config write the card's `sync_mode_reason` and this view's are one
 * statement about one moment.
 */
export function connectionConfigQueryOptions(connectionId: string) {
  return queryOptions({
    queryKey: [...CONNECTIONS_QUERY_KEY, connectionId, "config"],
    queryFn: ({ signal }) =>
      get({
        path: `${DASHBOARD_API_BASE_PATH}/connections/${encodeURIComponent(connectionId)}/config`,
        schema: connectionSchema,
        signal,
      }),
  });
}

/**
 * `GET /api/dashboard/connections/:id/browse` — **one node's children per call**.
 *
 * `node` omitted asks for the roots (for Drive: a synthetic *My Drive* plus one per shared drive);
 * `page_token` is the provider's own, passed back verbatim. Both are in the query key, because a
 * lazy tree holds many pages open at once and a key that ignored them would make every expanded
 * folder overwrite the last.
 *
 * **No interval.** Every call here is a provider call against somebody's Drive quota. A tree also cannot be refreshed under a cursor without moving
 * what somebody is about to click (§6: *nothing re-orders or disappears under the cursor*).
 *
 * **It is only ever asked after the Connection is `active`.** `ConnectService.browse` demands a live
 * Credential, so browsing before consent is impossible rather than merely awkward — the screen that
 * offers a tree is reached from a connected Source and from nowhere else.
 */
export function browseQueryOptions(connectionId: string, node: string | null, pageToken: string | undefined) {
  const query = new URLSearchParams();
  if (node !== null) query.set("node", node);
  if (pageToken !== undefined) query.set("page_token", pageToken);
  const suffix = query.size === 0 ? "" : `?${query.toString()}`;

  return queryOptions({
    queryKey: [...CONNECTIONS_QUERY_KEY, connectionId, "browse", node, pageToken ?? null],
    queryFn: ({ signal }) =>
      get({
        path: `${DASHBOARD_API_BASE_PATH}/connections/${encodeURIComponent(connectionId)}/browse${suffix}`,
        schema: browseResponseSchema,
        signal,
      }),
  });
}

/**
 * `GET /api/dashboard/connections/:id/pairing` — **the pairing panel's read**: the switch, the linked account or `null`, and the add-to-group link. Never a
 * code, and never step-up gated.
 *
 * **Polled every three seconds while a link is live**, and only then: `pollMs` is the panel's to set
 * (`null` when no link is showing), so an open bot page with nothing in flight makes no requests. The
 * poll runs on visible tabs only — `createQueryClient()`'s default — which is the spec's *while the tab
 * is visible*. Nested under the Connection, so a disconnect's invalidation takes it with it.
 */
export function pairingQueryOptions(connectionId: string, pollMs: number | null = null) {
  return queryOptions({
    queryKey: [...CONNECTIONS_QUERY_KEY, connectionId, "pairing"],
    queryFn: ({ signal }) =>
      get({
        path: `${DASHBOARD_API_BASE_PATH}/connections/${encodeURIComponent(connectionId)}/pairing`,
        schema: pairingStateResponseSchema,
        signal,
      }),
    refetchInterval: pollMs ?? false,
  });
}

/**
 * `GET /api/dashboard/connections/:id/admissions` — **the group list**: every group the bot has heard from, in the order the page draws it, each with its
 * sentences as the server resolved them, and its row id alone. Never step-up gated, and not polled: it is read when
 * the page opens and again when linking an account moves the groups that waited for it. Nested under the
 * Connection, so a disconnect's invalidation takes it with it.
 */
export function admissionsQueryOptions(connectionId: string) {
  return queryOptions({
    queryKey: admissionsQueryKey(connectionId),
    queryFn: ({ signal }) =>
      get({
        path: `${DASHBOARD_API_BASE_PATH}/connections/${encodeURIComponent(connectionId)}/admissions`,
        schema: admissionsResponseSchema,
        signal,
      }),
  });
}

/** The group list's key — what the pairing panel invalidates when an account is linked. */
export function admissionsQueryKey(connectionId: string) {
  return [...CONNECTIONS_QUERY_KEY, connectionId, "admissions"] as const;
}

/**
 * Never step-up gated. The list confirms first, and is read again, so the group shows as
 * removed.
 */
export function useLeaveGroup(connectionId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (groupId: string) =>
      mutate({
        method: "POST",
        path: `${DASHBOARD_API_BASE_PATH}/connections/${encodeURIComponent(connectionId)}/admissions/${encodeURIComponent(groupId)}/leave`,
        schema: leaveGroupResponseSchema,
      }),
    onSettled: async () => {
      noteDashboardWrite();
      await queryClient.invalidateQueries({ queryKey: admissionsQueryKey(connectionId) });
    },
  });
}

export function accountQueryOptions() {
  return queryOptions({
    queryKey: ACCOUNT_QUERY_KEY,
    queryFn: ({ signal }) =>
      get({ path: `${DASHBOARD_API_BASE_PATH}/account`, schema: dashboardAccountResponseSchema, signal }),
  });
}

/**
 * `PUT /api/dashboard/account/analytics` — never gated: the *Usage analytics* switch. The answer is written straight into the account query, so the switch shows
 * what the server stored without waiting for a refetch.
 */
export function useSetAnalyticsObjection() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (objected: boolean) =>
      mutate({
        method: "PUT",
        path: `${DASHBOARD_API_BASE_PATH}/account/analytics`,
        schema: setAnalyticsObjectionResponseSchema,
        body: { objected },
      }),
    onSuccess: ({ analytics_objected_at }) => {
      queryClient.setQueryData(accountQueryOptions().queryKey, (account) =>
        account === undefined ? account : { ...account, analytics_objected_at },
      );
    },
    onSettled: async () => {
      noteDashboardWrite();
      await queryClient.invalidateQueries({ queryKey: ACCOUNT_QUERY_KEY });
    },
  });
}

/** `GET /api/dashboard/sessions` — the Account's signed-in browsers, the caller's own marked `current`. */
export function sessionsQueryOptions() {
  return queryOptions({
    queryKey: SESSIONS_QUERY_KEY,
    queryFn: ({ signal }) =>
      get({ path: `${DASHBOARD_API_BASE_PATH}/sessions`, schema: dashboardSessionsResponseSchema, signal }),
  });
}

/**
 * ⚠ **The two writes that end or repair one Connection, named so each can see the other in flight**. *Replace the key* and *Remove* sit on one page; a disconnect that
 * commits while a replacement's key is being checked would otherwise race it. The server refuses the
 * loser (`invalid_transition`); the page does not offer the race in the first place — each control is
 * disabled while the other's write is pending (`useIsMutating` on these keys).
 */
export const disconnectMutationKey = (connectionId: string) =>
  ["dashboard", "connection-write", connectionId, "disconnect"] as const;
export const reconnectWithTokenMutationKey = (connectionId: string) =>
  ["dashboard", "connection-write", connectionId, "token"] as const;
/** The database login's edit — the third write on the same page, for a database Source. */
export const editDatabaseMutationKey = (connectionId: string) =>
  ["dashboard", "connection-write", connectionId, "database"] as const;

/**
 * **step-up gated**, and it takes no
 * body. `mutate()` omits the body entirely when none is given.
 *
 * **Nothing is read out of the response.** It is parsed because every call on this surface is —
 * a body that does not match the contract is a failure, not a shrug — and then discarded: the
 * queries below it are invalidated and the screen re-reads. `disconnectResponseSchema` is the
 * connect path's, and carries what became of the grant at the provider; that is the confirmation
 * screen's material for when pass 2 builds it, not this mutation's.
 */
export function useDisconnectConnection(connectionId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: disconnectMutationKey(connectionId),
    mutationFn: () =>
      mutate({
        method: "POST",
        path: `${DASHBOARD_API_BASE_PATH}/connections/${encodeURIComponent(connectionId)}/disconnect`,
        schema: disconnectResponseSchema,
      }),
    onSettled: async () => {
      noteDashboardWrite();
      await queryClient.invalidateQueries({ queryKey: CONNECTIONS_QUERY_KEY });
    },
  });
}

/**
 * `POST /api/dashboard/connections` — **creates the Connection row and answers a URL. It does not
 * redirect**.
 *
 * The caller is an XHR, so a `302` here would be followed by `fetch` and would hand the SPA Google's
 * consent HTML as a response body. The screen assigns `authorize_url` to the browser's own location
 * instead; that assignment lives on the screen and never in this layer.
 *
 * **The row exists before the person leaves**, in `connecting`, which is what gives the callback
 * somewhere to land — `/sources/<connection_id>?connect=ok`.
 *
 * **`typed_name` travels only when the form asked for a name**. It used to be required, so this layer sent *the catalog's own name for the Source type* — the
 * string `Gmail` — as the Connection's name, and the row ended up holding it. The type is now the
 * card's first line, straight from the catalog, so nothing needs a copy of it in a row: the field is
 * sent for the two Sources whose provider names no account (Fathom, tl;dv) and omitted for every
 * other.
 *
 * ⚠ **The catalog is invalidated alongside the Connections list for history, not for a live
 * dependency.** `available` used to be computed against this Vault's Connections — connecting Drive
 * made *Connect Google Docs* unavailable — and that corpus check is deleted:
 * `ConnectService.catalog` now reads no Vault at all, so nothing here can go stale. The invalidation
 * stays because refetching the catalog after a write is cheap and correct even when it changes
 * nothing, and removing it buys no simplicity a reader would notice.
 */
export function useCreateConnection() {
  const queryClient = useQueryClient();

  return useMutation<CreateConnectionResponseWire, unknown, CreateConnectionRequestWire>({
    mutationFn: (body) =>
      mutate({
        method: "POST",
        path: `${DASHBOARD_API_BASE_PATH}/connections`,
        schema: createConnectionResponseSchema,
        body,
      }),
    onSettled: async () => {
      noteDashboardWrite();
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: CONNECTIONS_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: CATALOG_QUERY_KEY }),
      ]);
    },
  });
}

/**
 * `POST /api/dashboard/connections/token` — **the second creation path: no redirect, no consent
 * screen, a key the person already holds**.
 *
 * `201 {connection_id}` and **nothing else**, so the body is provably free of anything derived from
 * the secret. The browser does not travel anywhere: there is no `authorize_url`, because there is
 * nowhere to go. The screen navigates to the new Source's own page itself.
 *
 * **Not step-up gated**: it was, with the screen taking the step-up
 * before drawing the field, and the owner took the gate out on both sides.
 *
 * **`typed_name` is sent only when the account cannot give one**. For a
 * Source whose probe answers a readable account name — a Slack workspace's — the body carries none
 * and the card's second line is that answer. For tl;dv there is no such answer, so the connect form
 * asks the person and sends it here.
 *
 * The catalog is invalidated alongside the Connections list for the same reason create does it:
 * `available` is computed against this Vault's Connections.
 */
export function useConnectWithToken() {
  const queryClient = useQueryClient();

  return useMutation<ConnectWithTokenResponseWire, unknown, ConnectWithTokenRequestWire>({
    mutationFn: (body) =>
      mutate({
        method: "POST",
        path: `${DASHBOARD_API_BASE_PATH}/connections/token`,
        schema: connectWithTokenResponseSchema,
        body,
      }),
    onSettled: async () => {
      noteDashboardWrite();
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: CONNECTIONS_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: CATALOG_QUERY_KEY }),
      ]);
    },
  });
}

/**
 * `POST /api/dashboard/connections/database` — **the third creation path: a database login the person
 * fills in**.
 *
 * The token create's shape: `201 {connection_id}` and nothing else, no redirect, no step-up, no
 * name field — the server names the account after the route (`<database> @ <host>`). The body
 * carries the login field by field; a connection string never leaves the browser. The catalog
 * and the Connections list are invalidated, as after every create.
 */
export function useConnectDatabase() {
  const queryClient = useQueryClient();

  return useMutation<ConnectDatabaseResponseWire, unknown, ConnectDatabaseRequestWire>({
    mutationFn: (body) =>
      mutate({
        method: "POST",
        path: `${DASHBOARD_API_BASE_PATH}/connections/database`,
        schema: connectDatabaseResponseSchema,
        body,
      }),
    onSettled: async () => {
      noteDashboardWrite();
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: CONNECTIONS_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: CATALOG_QUERY_KEY }),
      ]);
    },
  });
}

/**
 * `POST /api/dashboard/connections/:id/database` — **the edit and the repair of a database login**.
 *
 * Absent means keep: the body carries only what the person changed, and an empty one asks the server
 * to check the stored login again — the diagnosis on *reconnect needed*. The server probes the merged
 * login before writing anything and swaps it in place, so a success moves a broken Connection back to
 * `active` with the same files. `200 {connection_id}` and nothing else; not step-up gated.
 */
export function useEditDatabase(connectionId: string) {
  const queryClient = useQueryClient();

  return useMutation<EditDatabaseResponseWire, unknown, EditDatabaseRequestWire>({
    mutationKey: editDatabaseMutationKey(connectionId),
    mutationFn: (body) =>
      mutate({
        method: "POST",
        path: `${DASHBOARD_API_BASE_PATH}/connections/${encodeURIComponent(connectionId)}/database`,
        schema: editDatabaseResponseSchema,
        body,
      }),
    onSettled: async () => {
      noteDashboardWrite();
      await queryClient.invalidateQueries({ queryKey: CONNECTIONS_QUERY_KEY });
    },
  });
}

/**
 * `POST /api/dashboard/connections/:id/token` — **the repair for a Source connected by pasting a key**.
 *
 * A pasted key is not renewable, so the first time the provider refuses it the Connection lands on
 * `needs_reconnect`, and this is what a person does about it: paste a new one. The server probes it
 * before writing anything, swaps the Credential in place and moves the Connection to `active` —
 * same id, same config, same files, same read position. `200 {connection_id}` and nothing else, like
 * the create beside it, so the body is provably free of anything derived from the key.
 *
 * **Not step-up gated**, for the create's reason.
 *
 * Only the Connections are invalidated: a repair holds the same corpus it held, so nothing in the
 * catalog's `available` moves.
 */
export function useReconnectWithToken(connectionId: string) {
  const queryClient = useQueryClient();

  return useMutation<ConnectWithTokenResponseWire, unknown, ReconnectWithTokenRequestWire>({
    mutationKey: reconnectWithTokenMutationKey(connectionId),
    mutationFn: (body) =>
      mutate({
        method: "POST",
        path: `${DASHBOARD_API_BASE_PATH}/connections/${encodeURIComponent(connectionId)}/token`,
        schema: connectWithTokenResponseSchema,
        body,
      }),
    onSettled: async () => {
      noteDashboardWrite();
      await queryClient.invalidateQueries({ queryKey: CONNECTIONS_QUERY_KEY });
    },
  });
}

/**
 * `POST /api/dashboard/connections/:id/reauthorize` — **replacing the Credential in place**, keeping the
 * identity, the config and the files.
 *
 * `200` and not `201`: it creates nothing. Like create, it answers a URL and the browser travels.
 *
 * **Offered on `needs_reconnect` only.** Not on `active`.
 *
 * **`oauth_client` travels only for a Source that asked for one**: reconnect never carries the old pair over, so `ReconnectSource` asks for it again and
 * this passes it straight through. Absent for every other Source, as the body always was.
 */
export function useReauthorizeConnection(connectionId: string) {
  const queryClient = useQueryClient();

  return useMutation<ReauthorizeResponseWire, unknown, ReauthorizeRequestWire | undefined>({
    mutationFn: (body) =>
      mutate({
        method: "POST",
        path: `${DASHBOARD_API_BASE_PATH}/connections/${encodeURIComponent(connectionId)}/reauthorize`,
        schema: reauthorizeResponseSchema,
        body,
      }),
    onSettled: async () => {
      noteDashboardWrite();
      await queryClient.invalidateQueries({ queryKey: CONNECTIONS_QUERY_KEY });
    },
  });
}

export function useUpgradeSourcePermissions(connectionId: string) {
  const queryClient = useQueryClient();
  return useMutation<{authorize_url: string} | {connection_id: string}, unknown, {choices: {family: string; profile: string}[]; oauth_client?: {client_id: string; client_secret: string}; token?: string}>({
    mutationFn: body => mutate({method: "POST", path: `${DASHBOARD_API_BASE_PATH}/connections/${encodeURIComponent(connectionId)}/operation-permissions`, schema: sourcePermissionUpgradeResponseSchema, body}),
    onSuccess: async result => {
      if ("connection_id" in result) {
        noteDashboardWrite();
        await queryClient.invalidateQueries({queryKey: CONNECTIONS_QUERY_KEY});
        await queryClient.invalidateQueries({queryKey: CATALOG_QUERY_KEY});
      }
    },
  });
}

/**
 * `PUT /api/dashboard/connections/:id/config` — **the whole config document, never a merge**.
 *
 * `PUT` because a partial merge into a `jsonb` bag whose shape the server does not know is an
 * ambiguity nobody can resolve later: the client sends everything and the plugin's `configSchema` is
 * what accepts or refuses it. A caller that holds a selection and sends only that is sending the
 * whole document, because for Drive the selection *is* the whole document.
 *
 * **The write deletes nothing.** It sets `force_full_next_read`; the next read enumerates the
 * narrowed selection and reconciliation removes what did not come back — so removing a person's
 * files never gains a second code path. The response comes back with `sync_mode_reason:
 * "selection_changed"`, which is the screen's cue for *these will go from your computers on their
 * next sync* rather than *they are gone*.
 *
 * No `onMutate` here either. A selection tree that ticked a box and untucked it on a
 * `409` is exactly the failure a custody product cannot afford.
 *
 * ## `confirmNarrowing`, and why it is a field of the *request* rather than of the config
 *
 * A write that narrows a Source's history horizon is refused
 * `409 horizon_narrowing_requires_confirmation` **before the write**, so nothing changes and the
 * screen can put the server's own warning in front of the person. The
 * same document re-sent with this flag is what lets it through — it confirms *this* write, and is
 * neither remembered nor stored, which is why it travels beside the config bag and never inside it.
 */
export function useRereadHistory(connectionId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (requestId: string) => mutate({
      method: "POST", path: `${DASHBOARD_API_BASE_PATH}/connections/${encodeURIComponent(connectionId)}/reread-history`,
      schema: rereadHistoryResponseSchema, body: { request_id: requestId },
    }),
    onSettled: async () => {
      noteDashboardWrite();
      await queryClient.invalidateQueries({ queryKey: CONNECTIONS_QUERY_KEY });
    },
  });
}

export function useUpdateConnectionConfig(connectionId: string) {
  const queryClient = useQueryClient();

  return useMutation<
    UpdateConnectionConfigResponseWire,
    unknown,
    { readonly config: Record<string, unknown>; readonly confirmNarrowing?: boolean }
  >({
    mutationFn: ({ config, confirmNarrowing }) =>
      mutate({
        method: "PUT",
        path: `${DASHBOARD_API_BASE_PATH}/connections/${encodeURIComponent(connectionId)}/config`,
        schema: updateConnectionConfigResponseSchema,
        body: confirmNarrowing === true ? { config, confirm_narrowing: true } : { config },
      }),
    onSettled: async () => {
      noteDashboardWrite();
      await queryClient.invalidateQueries({ queryKey: CONNECTIONS_QUERY_KEY });
    },
  });
}

/** `POST /api/dashboard/devices/:deviceId/revoke` — **never gated, and never tightened**. */
export function useRevokeDevice() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({deviceId, deleteData}: {deviceId: string; deleteData: boolean}) =>
      mutate({
        method: "POST",
        path: `${DASHBOARD_API_BASE_PATH}/devices/${encodeURIComponent(deviceId)}/revoke`,
        schema: revokeDeviceResponseSchema,
        ...(deleteData ? {body: {delete_data: true}} : {}),
      }),
    onSettled: async () => {
      noteDashboardWrite();
      await queryClient.invalidateQueries({ queryKey: DEVICES_QUERY_KEY });
    },
  });
}

/**
 * `PUT /api/dashboard/devices/:deviceId/name` — never gated: the name is display only and grants
 * nothing. The server normalises it (trim, collapse whitespace) and the refetched list shows what it kept.
 */
export function useRenameDevice() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ deviceId, name }: { readonly deviceId: string; readonly name: string }) =>
      mutate({
        method: "PUT",
        path: `${DASHBOARD_API_BASE_PATH}/devices/${encodeURIComponent(deviceId)}/name`,
        schema: renameDeviceResponseSchema,
        body: { name },
      }),
    onSettled: async () => {
      noteDashboardWrite();
      await queryClient.invalidateQueries({ queryKey: DEVICES_QUERY_KEY });
    },
  });
}

/** `POST /api/dashboard/setup-codes/:setupCodeId/cancel` — never gated, for the same reason as revoke. */
export function useCancelSetupCode() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (setupCodeId: string) =>
      mutate({
        method: "POST",
        path: `${DASHBOARD_API_BASE_PATH}/setup-codes/${encodeURIComponent(setupCodeId)}/cancel`,
        schema: cancelSetupCodeResponseSchema,
      }),
    onSettled: async () => {
      noteDashboardWrite();
      await queryClient.invalidateQueries({ queryKey: DEVICES_QUERY_KEY });
    },
  });
}

/**
 * `POST /api/dashboard/connections/:id/pairing` — *Create link*. **Step-up gated**, and it carries a secret: the link works once, for fifteen minutes, and
 * the server keeps only its hash. So, like the Setup code below, the answer lives in the panel's own
 * state and **never in the query cache**; only the pairing read is invalidated, to start the poll from
 * a fresh answer.
 */
export function useCreatePairingLink(connectionId: string) {
  const queryClient = useQueryClient();

  return useMutation<CreatePairingLinkResponseWire, unknown, void>({
    mutationFn: () =>
      mutate({
        method: "POST",
        path: `${DASHBOARD_API_BASE_PATH}/connections/${encodeURIComponent(connectionId)}/pairing`,
        schema: createPairingLinkResponseSchema,
      }),
    onSettled: async () => {
      noteDashboardWrite();
      await queryClient.invalidateQueries({ queryKey: [...CONNECTIONS_QUERY_KEY, connectionId, "pairing"] });
    },
  });
}

/**
 * `PUT /api/dashboard/connections/:id/pairing` — **the owner gate's switch**. **Step-up gated in both directions**, and it answers the pairing read, which
 * goes straight into that query's cache. The warning before turning it off is the panel's; the server
 * takes no confirmation flag. The group list is read again: nothing moves until the next read, but the
 * page should not keep showing what it read before the switch.
 */
export function useSetOwnerGate(connectionId: string) {
  const queryClient = useQueryClient();

  return useMutation<PairingStateResponseWire, unknown, boolean>({
    mutationFn: (gateOn) => {
      const body: SetOwnerGateRequestWire = { gate_on: gateOn };
      return mutate({
        method: "PUT",
        path: `${DASHBOARD_API_BASE_PATH}/connections/${encodeURIComponent(connectionId)}/pairing`,
        schema: pairingStateResponseSchema,
        body,
      });
    },
    onSuccess: (state) => {
      queryClient.setQueryData(pairingQueryOptions(connectionId).queryKey, state);
    },
    onSettled: async () => {
      noteDashboardWrite();
      await queryClient.invalidateQueries({ queryKey: admissionsQueryKey(connectionId) });
    },
  });
}

/**
 * `GET /api/dashboard/vault/ssh-key` — **Moat8's SSH key for this Vault**: `current`, and `previous` while a rotation overlaps. Public halves only, never step-up gated,
 * not polled.
 */
export function vaultSshKeyQueryOptions() {
  return queryOptions({
    queryKey: VAULT_SSH_KEY_QUERY_KEY,
    queryFn: ({ signal }) => get({ path: `${DASHBOARD_API_BASE_PATH}/vault/ssh-key`, schema: vaultSshKeysResponseSchema, signal }),
  });
}

/**
 * `POST /api/dashboard/vault/ssh-key` — **the Vault's key, made if it has none** (ensure): what the database form calls when SSH is turned on, so the line to install can be
 * shown before anything is connected. Idempotent; the answer goes straight into the read's cache.
 */
export function useEnsureVaultSshKey() {
  const queryClient = useQueryClient();

  return useMutation<EnsuredVaultSshKeysResponseWire>({
    mutationFn: () =>
      mutate({
        method: "POST",
        path: `${DASHBOARD_API_BASE_PATH}/vault/ssh-key`,
        schema: ensuredVaultSshKeysResponseSchema,
      }),
    onSuccess: (keys) => {
      queryClient.setQueryData(VAULT_SSH_KEY_QUERY_KEY, keys);
    },
    onSettled: () => {
      noteDashboardWrite();
    },
  });
}

/**
 * `POST /api/dashboard/vault/ssh-key/regenerate` — a new key, the old one kept as `previous` until it is
 * retired. `409 previous_key_exists` while an old key is still kept. It answers the keys, which go
 * straight into the read's cache.
 */
export function useRegenerateVaultSshKey() {
  const queryClient = useQueryClient();

  return useMutation<EnsuredVaultSshKeysResponseWire>({
    mutationFn: () =>
      mutate({
        method: "POST",
        path: `${DASHBOARD_API_BASE_PATH}/vault/ssh-key/regenerate`,
        schema: ensuredVaultSshKeysResponseSchema,
      }),
    onSuccess: (keys) => {
      queryClient.setQueryData(VAULT_SSH_KEY_QUERY_KEY, keys);
    },
    // A refusal (another tab rotated first) is read again, so the panel shows the keys there are now.
    onError: async () => {
      await queryClient.invalidateQueries({ queryKey: VAULT_SSH_KEY_QUERY_KEY });
    },
    onSettled: () => {
      noteDashboardWrite();
    },
  });
}

/** `DELETE /api/dashboard/vault/ssh-key/previous` — retire the old key; `204`. The panel confirms first. */
export function useRetireVaultSshKey() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: () =>
      mutate({
        method: "DELETE",
        path: `${DASHBOARD_API_BASE_PATH}/vault/ssh-key/previous`,
        schema: retireVaultSshKeyResponseSchema,
      }),
    onSettled: async () => {
      noteDashboardWrite();
      await queryClient.invalidateQueries({ queryKey: VAULT_SSH_KEY_QUERY_KEY });
    },
  });
}

/**
 * `POST /api/dashboard/setup-codes` — **step-up gated**, and the one response in this app
 * that carries a secret.
 *
 * The plaintext code exists in this response and nowhere else: only `code_sha256` is stored, so
 * there is no route that could return it again. It is therefore held in the screen's own
 * React state and **never written to the query cache**.
 */
export function useMintSetupCode() {
  const queryClient = useQueryClient();

  return useMutation<MintSetupCodeResponseWire, unknown, MintSetupCodeRequestWire>({
    mutationFn: (request) =>
      mutate({
        method: "POST",
        path: `${DASHBOARD_API_BASE_PATH}/setup-codes`,
        schema: mintSetupCodeResponseSchema,
        body: request,
      }),
    onSettled: async () => {
      noteDashboardWrite();
      await queryClient.invalidateQueries({ queryKey: DEVICES_QUERY_KEY });
    },
  });
}

const APPS_QUERY_KEY = ["dashboard", "apps"] as const;

export function appsQueryOptions() {
  return queryOptions({
    queryKey: APPS_QUERY_KEY,
    queryFn: ({signal}) => get({path: `${DASHBOARD_API_BASE_PATH}/apps`, schema: dashboardAppsResponseSchema, signal}),
  });
}

export function useRevokeApplication() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (clientId: string) => mutate({method: "POST", path: `${DASHBOARD_API_BASE_PATH}/apps/${encodeURIComponent(clientId)}/revoke`, schema: revokeApplicationResponseSchema}),
    onSettled: async () => {
      noteDashboardWrite();
      await Promise.all([
        queryClient.invalidateQueries({queryKey: APPS_QUERY_KEY}),
        queryClient.invalidateQueries({queryKey: DEVICES_QUERY_KEY}),
      ]);
    },
  });
}

export function useReplaceDeviceScope() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({deviceId, scope}: {deviceId: string; scope: ReplaceDeviceScopeRequestWire}) => mutate({method: "PUT", path: `${DASHBOARD_API_BASE_PATH}/devices/${encodeURIComponent(deviceId)}/scope`, schema: replaceDeviceScopeResponseSchema, body: scope}),
    onSettled: async () => { noteDashboardWrite(); await queryClient.invalidateQueries({queryKey: DEVICES_QUERY_KEY}); },
  });
}
