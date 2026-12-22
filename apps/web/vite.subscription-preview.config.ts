import assert from "node:assert/strict";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { billingSummaryResponseSchema } from "@moat8/contract";
import { subscriptionCases } from "./src/billing/preview/cases.js";

assert.equal(new Set(subscriptionCases.map(example => example.id)).size, subscriptionCases.length);
for (const example of subscriptionCases) billingSummaryResponseSchema.parse(example.data);
for (const interval of ["monthly", "yearly"]) {
  for (const status of ["active", "past_due", "paused", "trialing", "canceled"]) {
    assert(subscriptionCases.some(example => example.data.subscriptions.some(subscription =>
      subscription.source === "paddle" && subscription.interval === interval && subscription.status === status)));
  }
}

const mocks: Plugin = {
  name: "subscription-preview",
  transformIndexHtml: {
    order: "pre",
    handler(html) {
      return html.replace("/src/main.tsx", "/src/billing/preview/main.tsx").replace("<title>Moat8 Data Vault</title>", "<title>Subscription preview</title>");
    },
  },
  configureServer(server) {
    server.middlewares.use((request, response, next) => {
      const path = new URL(request.url ?? "/", "http://localhost").pathname;
      if (path !== "/api" && !path.startsWith("/api/")) return next();
      response.setHeader("Cache-Control", "no-store");
      if (request.method === "GET" && path === "/api/dashboard/billing/portal") {
        response.setHeader("Content-Type", "text/html; charset=utf-8");
        response.end("<!doctype html><html lang='en'><meta charset='utf-8'><title>Mock Paddle portal</title><h1>Mock Paddle portal</h1><p>This preview does not connect to Paddle.</p></html>");
        return;
      }
      const id = new URL(request.headers.referer ?? "/", "http://localhost").searchParams.get("case");
      const example = subscriptionCases.find(example => example.id === id);
      if (request.method === "GET" && path === "/api/dashboard/billing" && example) {
        if (example.response === "loading") return;
        response.setHeader("Content-Type", "application/json");
        response.statusCode = example.response === "forbidden" ? 403 : example.response === "error" || example.response === "stale" ? 503 : 200;
        response.end(JSON.stringify(response.statusCode === 200 ? example.data : { error: response.statusCode === 403 ? "forbidden" : "internal_error", message: "Mock billing response" }));
        return;
      }
      response.statusCode = 404;
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ error: "not_found", message: "Unavailable in subscription preview" }));
    });
  },
};

export default defineConfig({ plugins: [mocks, react()], server: { host: "127.0.0.1", port: 5188, strictPort: true }, build: { outDir: "dist/subscription-preview" } });
