import http from "node:http";
import type { AddressInfo } from "node:net";
import { flavors } from "../../flavors.cjs";
import type { BuildInfo, Flavor } from "../../src/flavor.js";

/**
 * A stand-in for a releases repo on GitHub: the Update Feed a Release carries, the Update Policy on
 * `main`, and a Release's gzipped executables, served from `127.0.0.1` so no test ever talks to GitHub. Each path answers whatever the
 * test put in `routes` — a JSON body, raw text, or a status — and a path it was never given is a
 * `404`, which is exactly what a repo without a `policy.json` answers.
 */

export interface StubRoute {
  status?: number;
  /** Bytes are sent as they are, a string as text, anything else as JSON. */
  body?: unknown;
}

export interface ReleaseStub {
  url: string;
  routes: Map<string, StubRoute>;
  /** Every path asked for, in order. */
  requests: string[];
  /** A Flavor row whose Feed and Policy addresses point here — how the updater is aimed at the stub. */
  flavor(base?: Flavor): Flavor;
  /** A build of that row at `version`. */
  build(version: string, base?: Flavor): BuildInfo;
  close(): Promise<void>;
}

export const FEED_PATH = "/releases/latest/download/latest.json";
export const POLICY_PATH = "/main/policy.json";

export async function startReleaseStub(): Promise<ReleaseStub> {
  const routes = new Map<string, StubRoute>();
  const requests: string[] = [];

  const server = http.createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    requests.push(path);
    const route = routes.get(path);
    if (!route) {
      response.writeHead(404, { "content-type": "text/plain" });
      response.end("Not Found");
      return;
    }
    if (route.body instanceof Uint8Array) {
      response.writeHead(route.status ?? 200, { "content-type": "application/octet-stream" });
      response.end(route.body);
      return;
    }
    const body = route.body === undefined ? "" : typeof route.body === "string" ? route.body : JSON.stringify(route.body);
    response.writeHead(route.status ?? 200, { "content-type": "application/json" });
    response.end(body);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const flavor = (base: Flavor = flavors.prod): Flavor => ({
    ...base,
    updateFeedUrl: `${url}${FEED_PATH}`,
    updatePolicyUrl: `${url}${POLICY_PATH}`,
  });

  return {
    url,
    routes,
    requests,
    flavor,
    build: (version, base) => ({ flavor: flavor(base), version }),
    // Idempotent, so a test can take the server away mid-run and the teardown still closes cleanly.
    close: () =>
      new Promise<void>((resolve, reject) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

/** A well-formed Feed offering `version` for the given platform keys. */
export function feedFor(version: string, targets: readonly string[] = ["linux-x64", "darwin-arm64"]): unknown {
  return {
    schemaVersion: 1,
    version,
    artifacts: Object.fromEntries(
      targets.map((target) => [
        target,
        { url: `https://example.invalid/v${version}/cli-${target}.gz`, sha256: "d".repeat(64), size: 1024 },
      ]),
    ),
  };
}
