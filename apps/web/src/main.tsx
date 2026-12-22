import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { onSessionEnded } from "./api/session-ended.js";
import { onVaultSwitched } from "./api/vault-context.js";
import { createQueryClient } from "./api/query-client.js";
import { createAppRouter } from "./router.js";
import { handleSessionEnded } from "./session/session-ended-handler.js";
import { recoverShownVault } from "./session/vault-recovery.js";
import "@fontsource-variable/archivo/wght.css";
import "@fontsource-variable/jetbrains-mono/wght.css";
import "./styles/global.css";

/**
 * The entry point, and the three wirings that have to happen exactly once.
 *
 * **Fonts are self-hosted**, and that is a decision rather than a default. The landing links Archivo
 * and JetBrains Mono from `fonts.googleapis.com`; an app whose whole promise is custody of a
 * person's data would then make a third-party request — carrying their IP and `Referer` — on every page load, *including the
 * signed-out one*. It is also a render-blocking dependency on somebody else's uptime for the
 * difference between the brand's typefaces and a fallback. The npm packages ship the same variable
 * `woff2` files; Vite fingerprints them and the router serves them `immutable`.
 * Rejected: the landing's `<link>`, which is one line shorter and costs the above; and
 * committing the binaries by hand, which is the same bytes with no version in the lockfile.
 *
 * The `wght` stylesheets rather than the packages' `index.css`: upright only. Nothing in the design
 * is italic, and shipping an italic axis nobody uses is 60 KB of woff2 for nothing.
 */

const queryClient = createQueryClient();
const router = createAppRouter(queryClient);

/**
 * **The one `401` handler**.
 *
 * Registered here because it is the only place that holds both the cache and the router. Drop
 * everything, drop the one-shot resume key, and land on `/sign-in` with a sentence — *you were
 * signed out* — rather than on a screen full of stale answers.
 *
 * The in-flight mutation that caused it is **discarded, never replayed**: nothing here queues
 * anything for after sign-in, and that absence is the decision.
 */
onSessionEnded(() => handleSessionEnded(queryClient, router));
onVaultSwitched(() => { void recoverShownVault(queryClient, router); });

const container = document.getElementById("root");
if (!container) throw new Error("index.html is missing #root");

createRoot(container).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
