import { useState } from "react";
import { render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Assistant, type HelpState } from "../src/assistant/Assistant.js";

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** The help panel as `AppShell` holds it — open state and tab lifted — without the router around it. */
function Help() {
  const [help, setHelp] = useState<HelpState>({ open: false, tab: "ask" });
  return <Assistant help={help} onHelp={setHelp} />;
}

/** No retries: a refused read is the thing under test, and three attempts would only slow it down. */
export function renderHelp(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <Help />
    </QueryClientProvider>,
  );
}
