import type { QueryClient } from "@tanstack/react-query";
import { createRouter, type RouterHistory } from "@tanstack/react-router";
import { APP_BASE_PATH } from "@moat8/contract";
import { billingPayRoute } from "./routes/billing-pay.js";
import { billingPortalRoute } from "./routes/billing-portal.js";
import { billingProRoute } from "./routes/billing-pro.js";
import { billingRoute } from "./routes/billing.js";
import { makeKnownPathPredicate } from "./routing/known-path.js";
import { isPaymentPath } from "./routing/security-headers.js";
import { authenticatedRoute } from "./routes/authenticated.js";
import { authorizeRoute } from "./routes/authorize.js";
import {
  accountRoute,
  vaultsRoute,
  connectAppRoute,
  deviceNewRoute,
  deviceScopeRoute,
  devicesRoute,
  sourceConnectRoute,
  sourceDetailRoute,
  quotaSelectionRoute,
  sourceNewRoute,
  sourcesRoute,
  startRoute,
} from "./routes/placeholders.js";
import { confirmDoneRoute } from "./routes/confirm-done.js";
import { confirmEmailRoute } from "./routes/confirm-email.js";
import { rootRoute } from "./routes/root.js";
import { signInEmailRoute } from "./routes/sign-in-email.js";
import { signInRoute } from "./routes/sign-in.js";
import { BootShell } from "./ui/AppShell.js";

/**
 * **The route tree, written by hand**.
 *
 * Code-based routes rather than TanStack Router's file-based convention and its generated
 * `routeTree.gen.ts`. Two reasons, in order: the tree is *ten* routes and this file is shorter
 * than the codegen's configuration would be; and a generated file that must be committed, must be
 * regenerated, and must not be hand-edited is a second build step in a repo whose whole first
 * property is "one `pnpm typecheck` and one `pnpm test`". Rejected knowing the cost: the
 * file-based convention scales better past a few dozen routes, and this app has a fixed table of
 * six screens plus sign-in.
 *
 * **A screen is a route** (§3.1 property 4) — which is not a style preference here. So the address bar is the only thing a step-up can be resumed from. and
 * anything living in state instead of in the URL cannot be resumed at all.
 */

const routeTree = rootRoute.addChildren([
  signInRoute,
  billingPayRoute,
  // The page an emailed sign-in link opens. Outside
  // `authenticatedRoute` for the same reason `/sign-in` is: nobody arriving here has a session yet,
  // and a `beforeLoad` that redirects to `/sign-in` would bounce every link in every message.
  signInEmailRoute,
  // The step-up link's page and the Google window's landing. Outside
  // `authenticatedRoute` too: each has a sentence for a browser with no session, which that layout
  // would redirect before it could be said.
  confirmEmailRoute,
  confirmDoneRoute,
  // ⚠ The two `/sources/new…` routes come **before** `/sources/$sourceId`: a literal segment must
  // win over a parameter, or *Add a source* resolves to a Connection screen looking for a
  // Connection whose id is the word `new` [`test/connect-routes.test.ts`].
  authenticatedRoute.addChildren([
    authorizeRoute,
    sourcesRoute,
    sourceNewRoute,
    sourceConnectRoute,
    quotaSelectionRoute,
    sourceDetailRoute,
    startRoute,
    devicesRoute,
    deviceNewRoute,
    deviceScopeRoute,
    connectAppRoute,
    accountRoute,
    vaultsRoute,
    billingRoute,
    billingPortalRoute,
    billingProRoute,
  ]),
]);

/**
 * `history` is the one option a caller may supply, and only tests do: a memory history is how a
 * route tree is exercised without a browser address bar. Everything else about the router is fixed
 * here, so a test cannot accidentally run against a differently configured app.
 */
export function createAppRouter(queryClient: QueryClient, options: { history?: RouterHistory } = {}) {
  const router = createRouter({
    routeTree,
    /**
     * **Every route above is written relative to this** [`packages/contract/paths.ts`].
     *
     * The landing page owns `/`, so the SPA answers under `/app` and the route tree is unchanged:
     * `sourcesRoute` is still `/`, and the address it produces is `/app/`. The router keeps the two
     * coordinate systems apart, and the split is worth knowing by name because two other modules
     * sit on the seam:
     *
     * - **`router.state.location.pathname` is basepath-relative** — `/devices/new` while the
     *   address bar reads `/app/devices/new`. The router strips the prefix when it parses a
     *   location, and puts it back when it builds one (`publicHref`).
     * - **`matchRoutes()` does not strip anything.** It matches the route tree directly, so it must
     *   be handed a basepath-relative pathname — which is exactly what `location.pathname` is
     *   (`routing/known-path.ts`, `session/step-up-resume.ts`).
     */
    basepath: APP_BASE_PATH,
    context: { queryClient, paymentDocument: options.history || !globalThis.location ? undefined : isPaymentPath(globalThis.location.pathname) },
    ...(options.history ? { history: options.history } : {}),
    // The shell, and nothing on it, while `beforeLoad` waits on `GET /api/auth/session`. `0`
    // because the alternative is a blank white page for the default second: this *is* the loading
    // state, and it is deliberately not a spinner.
    defaultPendingMs: 0,
    defaultPendingComponent: BootShell,
    // `defaultPendingMinMs` defaults to 500ms — a floor that exists so a spinner cannot flash. Ours
    // is not a spinner: `BootShell` is the page background with `aria-busy` on it, visually
    // identical to the empty page, so there is no flash to protect against and the floor would only
    // hold every navigation blank for half a second after its data arrived.
    defaultPendingMinMs: 0,
    // Off. A preload fires a route's `beforeLoad` on hover, which for this app means an
    // authenticated request the person did not ask for.
    defaultPreload: false,
    // The SPA's own 404. A miss under an API prefix never reaches the SPA at all.
    defaultNotFoundComponent: rootRoute.options.notFoundComponent,
    /**
     * `scrollRestoration: true` makes TanStack Router write a `tsr-scroll-restoration-v1_3` key
     * into `sessionStorage` — a map of location keys to scroll offsets. It outlived `useSignOut()`, so a shared browser kept a record of which
     * screens the previous person had been on.
     *
     * It is **not** authentication material. what it cost was the
     * invariant's shape. Rejected: keeping the feature, clearing the key in `sign-out.ts`, and
     * softening §10's check from *at most one key* to *nothing that authenticates*. That trades a
     * property a test can state in one line for a judgement call somebody has to make again every
     * time a library reaches for storage — and it buys back scroll offsets on five short screens.
     *
     * The unit half of the invariant could never have seen this: it observes the module that writes
     * the resume key, and the whole point of the browser half is that it observes the *page*.
     */
    scrollRestoration: false,
  });
  router.update({context: {...router.options.context, isKnownPath: makeKnownPathPredicate(router)}});
  return router;
}

export type AppRouter = ReturnType<typeof createAppRouter>;

/**
 * Makes `<Link to="/devices">` a compile-time check and `to="/devcies"` a compile error. This is
 * the whole reason the router choice was TanStack Router: §2 made the URL a
 * correctness mechanism, so the URLs should be typed.
 */
declare module "@tanstack/react-router" {
  interface Register {
    router: AppRouter;
  }
}
