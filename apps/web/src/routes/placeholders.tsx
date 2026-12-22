import { requireBilling } from "../billing/enabled.js";
import { sessionQueryOptions } from "../session/session.js";
import { QuotaSelectionScreen } from "../screens/quota-selection.js";
import { DEVICE_NAME_MAX_LENGTH, connectReturnSearchSchema, type ConnectReturnSearch } from "@moat8/contract";
import { createRoute, redirect } from "@tanstack/react-router";
import { useShownVault, shownVault, setVaultDeletion } from "../api/vault-context.js";
import { z } from "zod";
import { AccountScreen } from "../screens/account.js";
import { VaultsScreen } from "../screens/vaults.js";
import { ConnectedInAnotherVault } from "../screens/connect-return.js";
import { ConnectAppScreen } from "../screens/connect-app.js";
import { DeviceScopeScreen } from "../screens/device-scope.js";
import { DeviceNewScreen } from "../screens/device-new.js";
import { DevicesScreen } from "../screens/devices.js";
import { SourceConnectScreen } from "../screens/source-connect.js";
import { SourceDetailScreen } from "../screens/source-detail.js";
import { SourceNewScreen } from "../screens/source-new.js";
import { SourcesScreen } from "../screens/sources.js";
import { StartScreen } from "../screens/start.js";
import { accountQueryOptions, connectionsQueryOptions, devicesQueryOptions } from "../dashboard/queries.js";
import { neverSetUp } from "../dashboard/setup.js";
import { CONNECT_APP_PATH, readStepUpResume, takeStepUpResume } from "../session/step-up-resume.js";
import { authenticatedRoute } from "./authenticated.js";

/**
 * **The eight authenticated routes**.
 *
 * The route objects are what this file is: a path, its params, its search params, and its place
 * under the authenticated layout. The screens themselves live in `src/screens/` — an earlier pass
 * put placeholder bodies here and the next one replaced each `component:` with the real screen,
 * leaving every `createRoute` call untouched, because these paths are also what
 * `step-up-resume.ts`'s validator validates against. **Nothing here is a placeholder any more**; the
 * filename is kept because it is what the route table has always been called and renaming it would
 * churn every import for a word.
 *
 * **`/sources/new` and `/sources/new/$sourceType` arrived in pass 2.** They were deliberately absent
 * before, because connecting anything at all waited on `google-integrations`' route that makes a
 * Connection exist, and a route that exists but cannot work is a resume target the validator would
 * accept. That route exists now.
 *
 * There is **no separate
 * `/sources/new/:type/consent` route**. The form and the consent are one screen. A third route would
 * have to carry the filled-in config between two addresses, and both ways of doing that are refused
 * here. For Drive the difference is invisible: its config schema
 * has no required field, so there is nothing to fill in.
 *
 * No user-facing string appears in this file.
 */

/**
 * **What the callback puts in the address bar, on the two screens it can land on**.
 *
 * `GET /api/oauth/callback` redirects to `/sources/<id>?connect=ok`, `…?connect=failed&reason=<code>`,
 * or — when there was no usable `state` and therefore no Connection to name — `/?connect=failed…`.
 * Both landings validate with the same schema, which is `packages/contract`'s and not this file's.
 *
 * ⚠ **It never throws.** `validateSearch` runs *before* a route renders, so a schema that refused
 * would turn an old link in somebody's history into a screen that will not load. Every field falls
 * back to `undefined`, and `undefined` means the banner is simply not shown — which is the right
 * answer for a value this build does not recognise, including a seventh `reason` from a newer
 * server.
 */
export const validateConnectReturn = (search: Record<string, unknown>): ConnectReturnSearch =>
  connectReturnSearchSchema.parse(search);

/**
 * `/` — Sources. The only screen carrying state: the Vault line, the cards, one poll.
 *
 * **A Vault that was never set up opens on `/start` instead** — see `neverSetUp()`. One exception: a
 * failed read stays, so the screen's own error state is what the person sees, not a redirect guess.
 *
 * ⚠ **A connect return is no longer an exception**. It used to be kept here so a failed
 * first connect showed its banner on `/`; now the wizard is where the retry lives, so the landing
 * `#landing()` makes when it has no Connection to name (`/?connect=failed&reason=…`) travels on to
 * `/start` with its params, exactly as the `/sources/:id` landing does.
 */
export const sourcesRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: "/",
  validateSearch: (search: Record<string, unknown>): ConnectReturnSearch & {view?: "sources" | undefined} => ({...validateConnectReturn(search), view: z.literal("sources").optional().catch(undefined).parse(search.view)}),
  beforeLoad: async ({ context, search, cause }) => {
    // `stay` is `/` re-entering itself — the connect banner clearing its own query string.
    if (cause !== "enter" || search.view === "sources") return;
    if (context.isKnownPath) {
      if (readStepUpResume(context.isKnownPath)) return;
      takeStepUpResume(context.isKnownPath);
    }
    if (search.connect === undefined) {
      let completed: string | null;
      try { completed = (await context.queryClient.ensureQueryData(accountQueryOptions())).plan_choice_completed_at; }
      catch { throw redirect({to:"/start", search, replace:true}); }
      if (completed === null && (await context.queryClient.ensureQueryData(sessionQueryOptions())).billing_enabled !== false) throw redirect({to:"/start", search, replace:true});
    }
    let fresh: boolean;
    try {
      const [connections, devices] = await Promise.all([
        context.queryClient.ensureQueryData(connectionsQueryOptions()),
        context.queryClient.ensureQueryData(devicesQueryOptions()),
      ]);
      fresh = neverSetUp({ connections: connections.connections, devices: devices.devices });
    } catch {
      return;
    }
    // The search rides along, so a failed connect that had no Connection to name still shows its
    // banner — on the wizard, where the retry is.
    // Not while a return to `/connect` is waiting at `/` — it is the person's way back to where they were going.
    if (fresh) throw redirect({ to: "/start", search, replace: true });
  },
  component: SourcesScreen,
});

/**
 * `/sources/$sourceId` — one Connection.
 *
 * The param is the Connection's id, which is carried and never rendered. The
 * name in the address is `sources` because the class is never named on screen.
 *
 * ## Coming back from a connect, into a Vault that has no computer at all
 *
 * The server is not touched. no `return_to`, no request input in the one flow that
 * carries an authorization code. The client decides what that landing *means*, and it decides it in
 * one place, which is why all three `connect_via` paths are covered: `pasted_token` and
 * `direct_connection` navigate to `/sources/:id` themselves and pass through this same `beforeLoad`.
 *
 * **No Device row whatsoever** is the fact, the same one `sourcesRoute` uses and for the same reason:
 * a Connection is deleted when disconnected but a Device row survives being turned off, so
 * *no row at all* separates a Vault still being set up from one that was. Somebody whose only
 * computer is switched off is not pulled back into onboarding.
 *
 * Both outcomes travel. A refusal at the provider is the same interruption of the flow as a success,
 * and step one is where the retry lives — so the search rides along and `/start` shows the banner.
 * There is no loop to guard against: the banner clears `?connect=` out of the address itself, and
 * the rule is keyed on that param being present.
 */
export const quotaSelectionRoute = createRoute({getParentRoute: () => authenticatedRoute, path: "/sources/select", beforeLoad: requireBilling, component: QuotaSelectionScreen});

export const sourceDetailRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: "/sources/$sourceId",
  validateSearch: validateConnectReturn,
  beforeLoad: async ({ context, search }) => {
    if (search.connect === undefined) return;
    // The flow was started in another Vault than this tab shows: the Devices asked below are this
    // tab's, not that Vault's, so the screen says where the Source is and the wizard is not reached.
    if (search.vault !== undefined && search.vault !== shownVault()) return;
    let noComputer: boolean;
    try {
      const devices = await context.queryClient.ensureQueryData(devicesQueryOptions());
      noComputer = devices.devices.length === 0;
    } catch {
      // A read that failed is not evidence of anything. Leave the person where the callback put them.
      return;
    }
    if (noComputer) throw redirect({ to: "/start", search, replace: true });
  },
  component: SourceDetailRoute,
});

/**
 * `/sources/new` — the catalog. *What can I connect?*
 *
 * ⚠ **Declared before `/sources/$sourceId` in the tree** so the literal segment wins over the
 * parameter. Without that, *Add a source* lands on a Connection screen hunting for a Connection
 * whose id is the word `new` — `test/connect-routes.test.ts` is what holds the order.
 */
export const sourceNewRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: "/sources/new",
  component: SourceNewScreen,
});

/**
 * `/sources/new/$sourceType` — one Source's form **and** its consent, on one screen.
 *
 * The param is the catalog key (`google_drive`), not a Connection id: nothing exists yet. It is in
 * the address rather than in state because a step-up or a reload has to be able to rebuild this
 * screen.
 */
export const sourceConnectRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: "/sources/new/$sourceType",
  component: SourceConnectRoute,
});

/**
 * The two connect screens carry a route param apiece, so they are wrapped here exactly as
 * `/sources/:id` is — the route reads the param and the screen takes a plain prop, which is what
 * keeps a screen renderable in a test without a router around it.
 */
function SourceConnectRoute() {
  const { sourceType } = sourceConnectRoute.useParams();
  // Keyed by the param: navigating from one Source's form to another remounts rather than carrying
  // the first one's half-filled fields onto a form about something else.
  return <SourceConnectScreen key={sourceType} sourceType={sourceType} />;
}

function SourceDetailRoute() {
  const { sourceId } = sourceDetailRoute.useParams();
  const { connect, vault } = sourceDetailRoute.useSearch();
  const shown = useShownVault();
  if (connect !== undefined && vault !== undefined && vault !== shown) return <ConnectedInAnotherVault vaultId={vault} connect={connect} />;
  // Keyed by the param so navigating from one Source to another remounts rather than carrying the
  // previous one's confirmation dialog onto a screen about something else.
  return <SourceDetailScreen key={sourceId} sourceId={sourceId} />;
}

/**
 * `/start` — first run. *What do I have to do before this works?*.
 *
 * A route rather than a mode of `/`, for the reason every screen here is one.
 *
 * It sits outside `/sources/*` deliberately: a `/sources/start` would be a fourth thing under a
 * prefix whose literal-before-parameter ordering is already the subject of a test.
 */
export const startRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: "/start",
  validateSearch: validateStartSearch,
  component: StartScreen,
});

/**
 * **`/start`'s search: a connect return, plus the one position the facts under-determine**.
 *
 * *What is missing* stays derived from the two reads — `setupState()` is untouched. *Which step am I
 * on* is a different question, and it has an honest answer from the facts in every case but one: a
 * Vault with a source and no live Device could be on either step, because pressing **Next** is the
 * only thing that separates them. That one bit lives in the address. a second tab and a
 * step-up resume all rebuild it.
 *
 * Absent means *derive it*, which is why every existing link to a bare `/start` — `SetupNotice`'s two
 * arms, `sources.empty`, `sourcesRoute`'s redirect — keeps working without being touched.
 *
 * ⚠ **It never throws**, for `validateConnectReturn`'s reason: a hand-typed `?step=whatever` is not a
 * step, and the right answer to one is to derive the step rather than to refuse to render.
 */
const startStepSchema = z.object({ step: z.literal("computer").optional().catch(undefined) }).catch({ step: undefined });

export interface StartSearch extends ConnectReturnSearch {
  readonly step?: "computer" | undefined;
}

export function validateStartSearch(search: Record<string, unknown>): StartSearch {
  return { ...connectReturnSearchSchema.parse(search), ...startStepSchema.parse(search) };
}

/** `/devices` — is anything collecting my files? */
export const devicesRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: "/devices",
  component: DevicesScreen,
});

export const deviceScopeRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: "/devices/$deviceId/scope",
  component: () => { const {deviceId} = deviceScopeRoute.useParams(); return <DeviceScopeScreen key={deviceId} deviceId={deviceId} />; },
});

/** `/devices/new` — what it can read, then step up, then the code, shown once. */
export const deviceNewRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: "/devices/new",
  component: () => <DeviceNewScreen />,
});

/**
 * `/connect` — the page the desktop app opens: one choice, *Connect*, then back to the app. `?name=` is
 * the computer's name as the app reported it; anything that is not a usable name is dropped rather than
 * refused, for `validateConnectReturn`'s reason, and the screen's default stands in.
 */
const connectAppSearchSchema = z
  .object({
    name: z.string().trim().min(1).max(DEVICE_NAME_MAX_LENGTH).optional().catch(undefined),
    platform: z.enum(["darwin", "win32", "linux"]).optional().catch(undefined),
  })
  .catch({ name: undefined });

export const connectAppRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: CONNECT_APP_PATH,
  validateSearch: (search: Record<string, unknown>) => connectAppSearchSchema.parse(search),
  component: () => <ConnectAppScreen />,
});

/** `/account` — Settings: signed-in browsers and the way out. */
export const accountRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: "/account",
  component: AccountScreen,
});

export const vaultsRoute = createRoute({
  getParentRoute: () => authenticatedRoute,
  path: "/vaults",
  component: VaultsScreen,
  // A refused delete is said on the page until the tab leaves it; the page itself is remounted by a switch.
  onLeave: () => setVaultDeletion(undefined),
});
