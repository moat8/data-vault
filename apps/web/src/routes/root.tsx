import type { KnownPathPredicate } from "../session/step-up-resume.js";
import type { QueryClient } from "@tanstack/react-query";
import { Outlet, createRootRouteWithContext, redirect } from "@tanstack/react-router";
import { APP_BASE_PATH } from "@moat8/contract";
import { isPaymentPath } from "../routing/security-headers.js";
import { NotFoundScreen } from "./not-found.js";

/**
 * The root of the route tree.
 *
 * It renders an `<Outlet />` and nothing else. Everything a signed-in person sees. the sidebar,
 * the step-up machinery.
 *
 * The context carries the `QueryClient` so a route's `beforeLoad` can await a query before its
 * children exist. That is the mechanism behind "nothing renders before `GET /api/auth/session`
 * answers"; a component-level `useQuery` cannot express it, because by then the component has
 * already rendered once.
 */

export interface RouterContext {
  readonly queryClient: QueryClient;
  readonly paymentDocument?: boolean;
  readonly isKnownPath?: KnownPathPredicate;
}

export const rootRoute = createRootRouteWithContext<RouterContext>()({
  beforeLoad: ({ context, location }) => {
    const path = `${APP_BASE_PATH}${location.pathname}`;
    // A SPA navigation cannot change the response CSP, in either direction.
    if (context.paymentDocument !== undefined && context.paymentDocument !== isPaymentPath(path)) {
      throw redirect({ href: `${path}${location.searchStr}${location.hash ? `#${location.hash}` : ""}`, reloadDocument: true });
    }
  },
  component: () => <Outlet />,
  notFoundComponent: NotFoundScreen,
});
