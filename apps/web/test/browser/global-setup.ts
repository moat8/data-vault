import { spawn } from "node:child_process";
import { access, mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { BROWSER_HOST_ENTRY, HANDOFF_PATH, REPO_ROOT, WEB_DIST } from "./harness.js";

/**
 * **Puts the system up, then takes it down**.
 *
 * One child process — `apps/api/test/support/browser-host.ts` — owns everything: the cloned schema,
 * the fake issuer, the real `apps/api`, the seeded Fixture Connection and `vite preview` in front of
 * both. This file starts it, waits for the handoff it writes, and kills it afterwards.
 *
 * **There is no `webServer` block in `playwright.config.ts`, deliberately.** The api's
 * `PUBLIC_ORIGIN` has to be decided before the api boots and the preview proxy's target only exists
 * after it has bound a port, so the two servers have an order — and Playwright's `webServer` and
 * `globalSetup` do not contractually have one between them. Owning both inside one child removes
 * the question rather than betting on the answer.
 *
 * **Prerequisites are checked here and named in the failure**, because every one of them is
 * something a person can fix in one command, and "the browser could not reach the page" is not that
 * sentence.
 */

const HOST_READY_TIMEOUT_MS = 180_000;

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function requirePrerequisites(): Promise<void> {
  const missing: string[] = [];
  if (!process.env.DATABASE_URL) {
    missing.push(
      "DATABASE_URL is not set. The browser suite runs against the real stack, like every other " +
        "integration test here:\n" +
        "  docker compose -f docker-compose.dev.yml up -d\n" +
        "  DATABASE_URL=postgres://moat8:moat8@127.0.0.1:5434/moat8 pnpm --filter @moat8/web test:browser",
    );
  }
  if (!(await exists(WEB_DIST))) {
    missing.push(`${WEB_DIST} does not exist — run \`pnpm --filter @moat8/web build\`.`);
  }
  if (!(await exists(join(REPO_ROOT, "apps", "api", "dist", "main.api.js")))) {
    // The host runs the api and the seed as compiled entrypoints, because Nest's constructor
    // injection needs metadata `tsx` does not emit [browser-host.ts].
    missing.push("apps/api/dist is not built — run `pnpm build`.");
  }
  if (missing.length > 0) throw new Error(`the browser suite cannot start:\n\n${missing.join("\n\n")}\n`);
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  await requirePrerequisites();

  await mkdir(dirname(HANDOFF_PATH), { recursive: true });
  // A stale handoff from a previous run must never be mistaken for a live host.
  await rm(HANDOFF_PATH, { force: true });

  const host = spawn("node", ["--import", "tsx", BROWSER_HOST_ENTRY, HANDOFF_PATH], {
    // `apps/api`, because `tsx` is *its* devDependency and pnpm does not hoist to the root. The
    // host needs decorator metadata to boot Nest, which Node's own type stripping does not do, so
    // `tsx` is not optional here. Rejected: adding `tsx` to the root `package.json` so this could
    // run from anywhere, which would put a transpiler in the workspace root to save one line.
    cwd: join(REPO_ROOT, "apps", "api"),
    stdio: ["ignore", "inherit", "inherit"],
    // Its own process group, so teardown can signal `vite preview` — the host's own child — with
    // one kill rather than trusting a chain of handlers to forward it.
    detached: true,
  });

  let hostExited: number | null = null;
  host.on("exit", (code) => {
    hostExited = code ?? 1;
  });

  const deadline = Date.now() + HOST_READY_TIMEOUT_MS;
  while (!(await exists(HANDOFF_PATH))) {
    if (hostExited !== null) throw new Error(`the browser host exited with ${hostExited} before it was ready`);
    if (Date.now() > deadline) {
      host.kill("SIGKILL");
      throw new Error(`the browser host did not become ready within ${HOST_READY_TIMEOUT_MS}ms`);
    }
    await new Promise((done) => setTimeout(done, 250));
  }

  return async () => {
    if (hostExited !== null || host.pid === undefined) return;
    // SIGINT and not SIGTERM: `platform/shutdown.ts` hooks SIGTERM inside the api and exits the
    // process from there, which would strand `vite preview`. The negative pid signals the whole
    // group, so the host runs its own teardown — dropping the schema, closing the api — while
    // preview is stopped beside it.
    process.kill(-host.pid, "SIGINT");
    const stopped = new Promise<void>((done) => host.on("exit", () => done()));
    await Promise.race([stopped, new Promise((done) => setTimeout(done, 20_000))]);
    if (hostExited === null) process.kill(-host.pid, "SIGKILL");
  };
}
