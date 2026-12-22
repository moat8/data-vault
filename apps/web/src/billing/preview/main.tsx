import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { createQueryClient } from "../../api/query-client.js";
import { Subscription } from "../Subscription.js";
import { BILLING_QUERY_KEY } from "../queries.js";
import { subscriptionCases } from "./cases.js";
import styles from "./preview.module.css";
import "@fontsource-variable/archivo/wght.css";
import "@fontsource-variable/jetbrains-mono/wght.css";
import "../../styles/global.css";

const params = new URLSearchParams(location.search);
const selected = subscriptionCases.find(example => example.id === params.get("case"));
const container = document.getElementById("root");
if (!container) throw new Error("Preview is missing #root");

if (params.has("frame") && selected) {
  const queryClient = createQueryClient();
  if (selected.response === "stale") queryClient.setQueryData(BILLING_QUERY_KEY, selected.data);
  const root = createRootRoute({ component: Outlet });
  const index = createRoute({ getParentRoute: () => root, path: "/", component: Subscription });
  const pro = createRoute({ getParentRoute: () => root, path: "/billing/pro", component: () => <p>Preview destination: Buy Pro. <a className="link" href={location.href}>Back to subscription</a></p> });
  const router = createRouter({ routeTree: root.addChildren([index, pro]), history: createMemoryHistory({ initialEntries: ["/"] }) });
  createRoot(container).render(<QueryClientProvider client={queryClient}><RouterProvider router={router}/></QueryClientProvider>);
} else {
  createRoot(container).render(<main className={styles.gallery}>
    <h1>Subscription · existing component</h1>
    <p>{subscriptionCases.length} scenarios. Each frame renders the real Subscription component with mock billing responses, real fonts, styles and query behavior.</p>
    <nav className={styles.index} aria-label="Subscription scenarios">{subscriptionCases.map(example => <a className="link" key={example.id} href={`#${example.id}`}>{example.title}</a>)}</nav>
    <div className={styles.cases}>{subscriptionCases.map(example => <section id={example.id} key={example.id}>
      <h2><a href={`/?case=${example.id}&frame=1`} target="_blank" rel="noopener noreferrer">{example.title} ↗</a></h2>
      {example.note ? <p>{example.note}</p> : null}
      <iframe title={example.title} src={`/?case=${example.id}&frame=1`} className={styles.frame} onLoad={event => {
        const frame = event.currentTarget;
        const body = frame.contentDocument?.body;
        if (!body) return;
        const observer = new ResizeObserver(() => { frame.style.height = `${Math.ceil(body.getBoundingClientRect().height) + 2}px`; });
        observer.observe(body);
        frame.addEventListener("load", () => observer.disconnect(), { once: true });
      }}/>
    </section>)}</div>
  </main>);
}
