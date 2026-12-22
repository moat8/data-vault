import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe } from "vitest";
import { FetchHttpTransport, type HttpRequest, type HttpTransport } from "../../src/modules/ingestion/transport.js";
import {
  AIRWEAVE_BACKEND_ENV,
  forkEnvironment,
  forkInterpreter,
} from "../../src/modules/ingestion/vendored/fork-environment.js";
import { VendoredWorkerRead, type VendoredWorkerOptions } from "../../src/modules/ingestion/vendored/worker-channel.js";
import type { TestJob } from "./vendored-worker.js";

/**
 * **How the suite finds a checkout of the Airweave fork, and the places it looks**.
 *
 * The vendored package is present in the repository. Tests that need it skip with a named
 * reason until one of the package directories below has a prepared Python environment.
 *
 * Three places are looked in, in order:
 *
 * 1. `MOAT8_AIRWEAVE_BACKEND`, pointing at the fork's `backend/` directory;
 * 2. `vendor/airweave/backend`, the vendored package's directory in this checkout;
 * 3. `../airweave/backend`, a sibling checkout beside this repository.
 *
 * ⚠ A path is not enough on its own: the fork pins `>=3.13,<3.14` and brings four dependencies, so
 * the worker has to be run by the fork's **own** interpreter. A directory whose `.venv` has not been
 * built is treated as absent rather than as a broken configuration, because "run `uv venv` there"
 * and "the suite is red" should not look the same.
 */

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

/** A candidate directory, but only if it holds the `airweave` package **and** a built venv. */
function usableCheckout(candidate: string | undefined): string | undefined {
  if (candidate === undefined || candidate === "") return undefined;
  const backend = resolve(candidate);
  return existsSync(resolve(backend, "airweave")) && existsSync(forkInterpreter(backend)) ? backend : undefined;
}

/** The fork's `backend/` directory, or `undefined` when there is no usable checkout. */
export function airweaveBackendDir(): string | undefined {
  return (
    usableCheckout(process.env[AIRWEAVE_BACKEND_ENV]) ??
    usableCheckout(resolve(repositoryRoot, "vendor/airweave/backend")) ??
    usableCheckout(resolve(repositoryRoot, "../airweave/backend"))
  );
}

/** Why the vendored suites are being skipped, for a reader of the run summary. */
export const NO_FORK_REASON =
  `no usable Airweave Python environment: set ${AIRWEAVE_BACKEND_ENV} to a backend/ directory with a built .venv, ` +
  "build a venv in vendor/airweave/backend, " +
  "or place a checkout at ../airweave/backend beside this repository";

/**
 * `describe` when a fork is here, `describe.skip` when it is not — and a line saying which.
 *
 * The line is printed once per file rather than per test: skipped silently is how a suite dies, and
 * a skip whose reason is only in a comment is a skip nobody notices has become permanent.
 */
export const describeWithFork: typeof describe.skip = (() => {
  if (airweaveBackendDir() !== undefined) return describe;
  console.warn(`[vendored] skipping the Vendored Extractor suites — ${NO_FORK_REASON}`);
  return describe.skip;
})();

/**
 * The channel options a vendored read needs: the fork's own interpreter, and the environment that
 * lets one of its Source classes import.
 *
 * ⚠ No `PATH`. The interpreter is absolute, so nothing needs resolving — and a `PATH` handed to the
 * worker is one more thing it was given that it did not need.
 */
export function forkWorkerOptions(backendDir: string, extra: VendoredWorkerOptions = {}): VendoredWorkerOptions {
  return {
    python: forkInterpreter(backendDir),
    ...extra,
    env: { ...forkEnvironment(backendDir), ...extra.env },
  };
}

export function beginForkRead(
  backendDir: string,
  job: TestJob,
  extra: VendoredWorkerOptions = {},
): VendoredWorkerRead {
  return VendoredWorkerRead.begin({ ...job, selection: job.selection ?? [], experimental: job.experimental ?? false }, forkWorkerOptions(backendDir, extra));
}

/**
 * **The transport a vendored read is given when its provider is a fake on an ephemeral port.**
 *
 * A vendored Source's provider URLs are the vendor's own hard-coded ones and are not ours to edit
 *  — which is fine, because they resolve nothing on their own: the request
 * travels back out and *this* decides what to do with the address. So a Source written against
 * `https://api.linear.app/graphql` is pointed at a server on `127.0.0.1` by rewriting the host here,
 * and no file under the vendor's Source tree changes to make it happen.
 *
 * ⚠ The inner transport is the real `FetchHttpTransport`, allowed-host list and all, so the address
 * validation a vendored read runs under is the one production runs under. `host` is what the Source
 * asks for; `provider.host` is what answers.
 */
export function rewritingTransport(host: string, provider: { readonly origin: string; readonly host: string }): HttpTransport {
  const inner = new FetchHttpTransport({
    allowedHosts: [provider.host],
    authorize: (request: HttpRequest): HttpRequest => request,
  });
  return {
    async send(request) {
      const url = new URL(request.url);
      if (url.host === host) {
        url.protocol = "http:";
        url.host = provider.host;
      }
      return inner.send({ ...request, url: url.toString() });
    },
  };
}
