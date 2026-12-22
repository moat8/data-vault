import { promisify } from "node:util";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pgModule from "pg";
import { SEEDED_FIXTURE_DISPLAY_NAME } from "../../src/main.seed.js";
import { fixtureSource } from "../../src/modules/ingestion/sources/fixture-source.js";
import { parseConfig } from "../../src/platform/config/config.schema.js";
import { createDatabaseHandle, type DatabaseHandle } from "../../src/platform/db/database.js";
import { createTestAccount, type TestAccountFixture } from "./account-fixture.js";
import { cloneSchema, type IntegrationSchema } from "./database.js";
import { requireDatabaseUrl } from "./integration-env.js";
import { startFakeGoogle, type FakeGoogle, type FakeGoogleIdentity } from "./fake-google.js";
import { dropTestQueues } from "./queue.js";
import { dropTemplateSchema, ensureTemplateSchema, newTemplateSchemaName } from "./template-schema.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApiEndpoint, testApiEnv, signInThroughGoogle, putAsBrowser, postAsBrowser } from "./sign-in.js";

const { Pool } = pgModule;

/**
 * **The system, booted for a browser** — `apps/web`'s Playwright project talks to this and to
 * nothing else.
 *
 * A long-running process, started by `apps/web/test/browser/global-setup.ts` and killed by its
 * teardown. What it puts up is the whole of pass 1 with **no stub in the path**.
 *
 * ## Why it lives here and not in `apps/web/test/`
 *
 * Because the Account+Vault+Device factory does — `account-fixture.ts`, written once and reused. A browser harness that created an Account any other way would be the "second,
 * parallel test story" that file's own comment says means the layer was built wrong.
 *
 * The cost is paid at the process boundary rather than in the type graph: **`apps/web`'s tests
 * import nothing from here.** They read one JSON file this process writes and then speak HTTP.
 * `apps/web/tsconfig.test.json` therefore needs no reference to `apps/api`'s test project — which
 * it could not have anyway, since that project is `noEmit` and emits no declarations.
 *
 * ## ⚠ Two child processes, and the api is one of them
 *
 * Every integration test boots the api **in-process**, and this one deliberately does not.
 * `tsx` transpiles with esbuild, which does not emit `design:paramtypes`, so Nest's constructor
 * injection resolves nothing — `Reflect.getMetadata("design:paramtypes", PrincipalGuard)` is
 * `undefined` under it, and the container fails on the first guard. Vitest's pipeline does emit it,
 * which is why the integration suite is unaffected and why nothing noticed: the two `tsx` scripts
 * this package already had — `migrate` and `openapi` — build no DI container.
 *
 * So the api runs the way a deployment runs it: `node apps/api/dist/main.api.js`, the compiled
 * artifact, whose metadata `tsc` emitted for real. That is strictly *more* faithful than an
 * in-process boot, and the seed runs the same way — as the CLI it is. What this file keeps
 * in-process is only what has no decorators in it: the schema clone, the fake issuer, and the
 * sign-in factory, which is `fetch` all the way down.
 *
 * Rejected: adding a second transpiler (`@swc-node/register`) so the host could boot in-process.
 * That is a toolchain added to work around a limitation, in a repo whose first stated property is
 * one build and one test command.
 *
 * ## Ports, deliberately
 *
 * Nothing here assumes `3000`, or any other fixed number. `DEV_API_TARGET` names 3000 for the
 * ordinary dev loop and on at least one machine in this project that port is held by an unrelated
 * container; a harness that cared would fail for reasons that have nothing to do with the code.
 * Both ports are reserved up front, because `PUBLIC_ORIGIN` must be decided before the api starts
 * and the preview proxy's target must be decided before preview starts.
 *
 * The origin is `http://127.0.0.1:<port>` and the fake issuer is another port on the same host.
 * Cookies are scoped by host and not by port, so the issuer's origin shares a jar with the app's;
 * that is a property of the harness, not of production, and nothing here depends on the separation.
 * Using `localhost` for one and `127.0.0.1` for the other would separate the jars and introduce a
 * name-resolution difference (`::1`) between what vite binds and what the browser asks for, which
 * is a worse trade.
 */

/** Everything `apps/web`'s browser tests are given. Written as JSON; never imported as a module. */
export interface BrowserHostHandoff {
  /** Where the browser goes. The SPA and the api are both behind it. */
  readonly platformApplication: {readonly clientId: string; readonly clientSecret: string; readonly name: string; readonly redirectUri: string};
  readonly origin: string;
  /** The cookie names *this* boot resolved — development ones, since a browser cannot hold `__Host-` over http. */
  readonly cookies: { readonly session: string; readonly csrf: string };
  readonly accounts: {
    /** The end-to-end claim's account: a fresh session, and one seeded Fixture Connection. */
    readonly walk: BrowserHostAccount;
    /** Its session is deliberately **stale**, so a gated write answers `step_up_required`. */
    readonly stepUp: BrowserHostAccount;
    readonly consent: BrowserHostAccount;
    readonly consentOther: BrowserHostAccount;
    /** For the storage invariant, which signs out and must not disturb the other two. */
    readonly storage: BrowserHostAccount;
    /**
     * For the connect return. **Its own account, deliberately**: the walk asserts a Vault holding
     * exactly the seeded Fixture Connection and its §1.3 line, and a refused connect leaves a Drive
     * Connection in `connecting` behind it — a card, a state word and a different ranked line. The
     * two tests share one host process, so isolating them costs one sign-in and buys the walk's
     * assertions back.
     */
    readonly connect: BrowserHostAccount;
    readonly onboarding: BrowserHostAccount;
    readonly onboardingOther: BrowserHostAccount;
  };
  /** The seeded Connection, as the Sources screen will show it. */
  readonly seededConnection: { readonly sourceName: string; readonly accountLabel: string };
  /** The Device the factory enrolled while creating `walk`. The walk's own Device is the CLI's. */
  readonly walkFactoryDeviceName: string;
}

export interface BrowserHostAccount {
  readonly email: string;
  /** The session cookie's value, minted by a real sign-in against the fake issuer. */
  readonly session: string;
  /** The double-submit CSRF cookie. The SPA reads it and echoes it; the browser must be given both. */
  readonly csrf: string;
}

/** The factory's Device for the walk account, named so the walk can tell it from the CLI's. */
const WALK_FACTORY_DEVICE_NAME = "harness seed device";

const HERE = dirname(fileURLToPath(import.meta.url));
/** The repository root, four levels up from `apps/api/test/support/`. */
const REPO_ROOT = resolve(HERE, "..", "..", "..", "..");
const API_DIST = join(REPO_ROOT, "apps", "api", "dist");

interface HostState {
  readonly close: () => Promise<void>;
}

/** A port nothing is listening on, right now. Reserved by binding and releasing it. */
async function reservePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("could not reserve a TCP port");
  const { port } = address;
  await new Promise<void>((done, fail) => server.close((error) => (error ? fail(error) : done())));
  return port;
}

/** Polls a URL until it answers anything at all, or gives up loudly. */
async function waitForHttp(url: string, whatItIs: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await fetch(url, { redirect: "manual" });
      return;
    } catch {
      if (Date.now() > deadline) throw new Error(`${whatItIs} did not answer at ${url} within ${timeoutMs}ms`);
      await new Promise((done) => setTimeout(done, 200));
    }
  }
}

/** `process.env` plus a boot's own environment, with `undefined` meaning *absent*. */
function environmentFor(overrides: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete merged[key];
    else merged[key] = value;
  }
  return merged;
}

/**
 * `useIntegrationSchema` without vitest. Same clone-per-run isolation, same `search_path`
 * mechanism; it simply cannot use `beforeAll`/`afterAll` from a process that is not a test run.
 */
async function cloneOwnSchema(): Promise<{ schema: IntegrationSchema; drop: () => Promise<void> }> {
  const name = `browser_${randomUUID().replaceAll("-", "")}`;
  // The browser suite runs after the `integration` project, which has already built a template —
  // but it must also work run on its own, so it builds its own rather than assuming one. Its own,
  // and not the `integration` run's: a template belongs to the run that built it and is dropped
  // when that run ends [`template-schema.ts`].
  const template = newTemplateSchemaName();
  const admin = new Pool({ connectionString: requireDatabaseUrl() });
  try {
    await ensureTemplateSchema(admin, template);
    await cloneSchema(admin, template, name);
  } finally {
    await admin.end();
  }

  const handle: DatabaseHandle = createDatabaseHandle({ connectionString: requireDatabaseUrl(), searchPath: name });
  const schema: IntegrationSchema = {
    name,
    query: (text, params) => handle.pool.query(text, params as unknown[]),
    get db() {
      return handle.db;
    },
    get pool() {
      return handle.pool;
    },
  };

  return {
    schema,
    drop: async () => {
      await handle.close();
      const cleanup = new Pool({ connectionString: requireDatabaseUrl() });
      try {
        await cleanup.query(`drop schema if exists "${name}" cascade`);
        await dropTemplateSchema(cleanup, template);
      } finally {
        await cleanup.end();
      }
    },
  };
}

/** Runs one of the api's compiled one-shot entrypoints to completion, failing loudly. */
function runEntrypoint(script: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((done, fail) => {
    const child = spawn("node", [join(API_DIST, script), ...args], { stdio: ["ignore", "inherit", "inherit"], env });
    child.on("error", fail);
    child.on("exit", (code) => (code === 0 ? done() : fail(new Error(`${script} exited with ${code ?? "a signal"}`))));
  });
}

export async function startBrowserHost(handoffPath: string): Promise<HostState> {
  await Promise.all(["sign-in", "step-up"].map(kind => rm(join(dirname(handoffPath), `${kind}.json`), {force: true})));
  const [previewPort, apiPort] = [await reservePort(), await reservePort()];
  const origin = `http://127.0.0.1:${previewPort}`;
  const apiBaseUrl = `http://127.0.0.1:${apiPort}`;

  const { schema, drop } = await cloneOwnSchema();
  const google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
  const seedDirectory = await mkdtemp(join(tmpdir(), "moat8-browser-host-"));

  const apiEnv = testApiEnv({
    schema: schema.name,
    googleUrl: google.url,
    env: {
      BILLING_ENABLED: "true",
      API_PORT: String(apiPort),
      OAUTH_JWKS: JSON.stringify({keys: [{...generateKeyPairSync("ed25519").privateKey.export({format: "jwk"}), kid: "browser-test", use: "sig", alg: "EdDSA"}]}),
      // The browser's own origin. False`), so the
      // check runs for real rather than being dodged by the harness.
      PUBLIC_ORIGIN: origin,
      // The one Source with no provider. Without it the seeded Connection's `source_type`
      // is unregistered, `/account` reports it as not read-only for the fail-closed reason, and
      // nothing can ever read it.
      FIXTURE_SOURCE_ENABLED: "true",
      /**
       * ⚠ **The Source OAuth client, without which Drive arrives `available: false`.**
       *
       * `testApiEnv` unsets the pair on purpose — exactly one integration file is *about* it — and
       * this host is the second place that is. Without it `catalogEntryOf` marks every Google Source
       * `not_configured`, the catalog screen renders a card with no button, and the
       * connect-return test has nothing to press.
       *
       * **Nothing here talks to Google.** The browser test intercepts the authorization request in
       * the page and answers it with the provider's own refusal, so this pair is only what makes the
       * *server* willing to mint an `authorize_url`. Never the sign-in client, and never in its Cloud project:
       * `parseConfig` refuses both, in development too.
       */
      GOOGLE_SOURCE_CLIENT_ID: "test-source-client",
      GOOGLE_SOURCE_CLIENT_SECRET: "test-source-secret",
    },
  });
  const environment = environmentFor(apiEnv);
  const appName = "Browser example application";
  const callback = "https://platform-browser.example/callback";
  const {stdout} = await promisify(execFile)(process.execPath, [join(API_DIST, "main.apps.js"), "create", "--name", appName, "--json"], {env: environment});
  const application = JSON.parse(stdout) as {client_id: string; client_secret: string};
  await promisify(execFile)(process.execPath, [join(API_DIST, "main.apps.js"), "callbacks", "add", "--client", application.client_id, "--url", callback], {env: environment});

  // The same validated config the child will resolve, derived from the same environment rather than
  // guessed — `session` in development, `__Host-session` under a production-shaped boot. Nothing
  // here spells a cookie name.
  const config = parseConfig(environment);

  const api: TestApiEndpoint = {
    baseUrl: apiBaseUrl,
    cookies: {
      session: config.sessionCookie.name,
      signIn: config.signInCookie.name,
      csrf: config.csrfCookie.name,
    },
    publicOrigin: origin,
  };

  const apiProcess: ChildProcess = spawn("node", [join(API_DIST, "main.api.js")], {
    stdio: ["ignore", "pipe", "inherit"],
    env: environment,
  });
  // Development mail is the real mailer's stdout; expose only its last link to the test runner.
  let apiOutput = "";
  apiProcess.stdout!.on("data", (chunk: Buffer) => {
    apiOutput += chunk.toString();
    const lines = apiOutput.split("\n");
    apiOutput = lines.pop()!;
    for (const line of lines) {
      const mail = /^email-(sign-in|step-up) link: (http:\/\/\S+)$/.exec(line);
      if (mail) void writeFile(join(dirname(handoffPath), `${mail[1]}.json`), JSON.stringify(mail[2]));
      else process.stdout.write(`${line}\n`);
    }
  });
  apiProcess.on("exit", (code) => {
    if (code !== 0 && code !== null) console.error(`browser-host: apps/api exited with ${code}`);
  });
  await waitForHttp(`${apiBaseUrl}/health`, "apps/api");

  // ── Four setup fixtures plus one untouched Account through the real sign-in door ────────────────────────────
  //
  // No `resetRegistrationLimit` between them: the api is a process this host just started, so its
  // per-IP counter is empty and five is well under `MAX_ACCOUNTS_PER_IP_PER_WINDOW`.
  const enrol = async (label: string, deviceName: string): Promise<TestAccountFixture & { email: string }> => {
    const nonce = randomUUID();
    const identity: FakeGoogleIdentity = { sub: `${label}-${nonce}`, email: `${label}-${nonce}@example.com` };
    const fixture = await createTestAccount({ api, google, schema, identity, deviceName });
    return { ...fixture, email: identity.email };
  };

  const walk = await enrol("walk", WALK_FACTORY_DEVICE_NAME);
  const stepUp = await enrol("step-up", "step-up seed device");
  const consentIdentity = {sub: `step-up-return-${randomUUID()}`, email: stepUp.email};
  const consentSession = await signInThroughGoogle({api, google, identity: consentIdentity});
  const consent = {...stepUp, browser: {session: consentSession.sessionCookie, csrf: consentSession.csrfCookie}};
  const consentOther = await signInThroughGoogle({api, google, identity: consentIdentity});
  const storage = await enrol("storage", "storage seed device");
  const connect = await enrol("connect", "connect seed device");
  // Existing walks have already chosen Free; the new first-run fixture has no Connection or Device.
  for (const fixture of [walk, stepUp, storage, connect]) {
    const completed = await putAsBrowser(api, "/api/dashboard/account/plan-choice", fixture.browser, {action:"free"});
    if (completed.status !== 200) throw new Error(`Could not complete fixture plan choice: ${completed.status}`);
  }
  const onboardingIdentity = {sub:`onboarding-${randomUUID()}`,email:`onboarding-${randomUUID()}@example.com`};
  const onboarding = await signInThroughGoogle({api,google,identity:onboardingIdentity});
  const onboardingOther = await signInThroughGoogle({api,google,identity:onboardingIdentity});


  // ── The seed [src/main.seed.ts] ─────────────────────────────────────────────────────────────
  //
  // ⚠ **This was written as the line pass 2 deletes, and pass 2 did not delete it.** The owner
  // ruled that the server is not touched to make non-OAuth Sources connectable, and
  // `ConnectService.create` always enters the OAuth flow — so the Fixture, whose AuthKind is
  // `apiKey`, **cannot be connected through the UI at all**, and the walk still starts from here. What pass 2 added instead is a Drive connect
  // on its own account, which proves the *refusing* return; the successful one is proven at the
  // integration level, where the token exchange can be answered.
  //
  // It is the *command* a developer runs (`pnpm --filter @moat8/api seed`), not a function this
  // process calls: one creation path, exercised by the browser suite and by a person the same way.
  await runEntrypoint("main.seed.js", ["--vault", walk.scope.vaultId, "--directory", seedDirectory], environment);
  await runEntrypoint("main.seed.js", ["--vault", stepUp.scope.vaultId, "--directory", seedDirectory], environment);
  const revoked = await postAsBrowser(api, `/api/dashboard/devices/${stepUp.deviceId}/revoke`, stepUp.browser, {});
  if (revoked.status !== 200) throw new Error(`Could not prepare computer-step fixture: ${revoked.status}`);


  // ── The step-up account's session, deliberately stale ───────────────────────────────────────
  //
  // So a gated write
  // would simply succeed. Rejected: shrinking `REAUTH_WINDOW_MS` to its 5-minute floor and waiting,
  // which costs the browser suite five minutes to prove a clock. `integration/step-up.test.ts`
  // ages a session the same way, for the same reason.
  await schema.query("update sessions set authenticated_at = now() - interval '2 hours' where account_id = $1", [
    stepUp.accountId,
  ]);

  // The identity the browser's own trip through `/api/auth/google/step-up` will consume. Queued here
  // because `fake-google.ts` hands out one identity per `/authorize`, and the browser cannot queue
  // one for itself. Two, so a `--repeat-each` or a manual re-run against a live host still works;
  // a *retry* cannot need one, because the Playwright project runs with no retries by design.
  const stepUpReturn: FakeGoogleIdentity = consentIdentity;
  google.next(consentIdentity);
  google.next(consentIdentity);
  google.next(stepUpReturn);
  google.next(stepUpReturn);

  // ── The router in front of both  ─────────────────────────────────────────────────
  //
  // `vite preview`, serving the **production build** with the proxy generated from
  // `api-prefixes.ts` — the same one list the production Caddy config is generated from, so the
  // harness cannot route differently from the deployment. Rejected: a hand-written static+proxy
  // server here, which would be a third consumer of that table and the first one nothing generates.
  //
  // It serves `apps/web/dist`, so the browser walk runs against the same artifact
  // `web-invariants.test.ts` scans for internal state strings.
  //
  // `vite` directly rather than `pnpm --filter @moat8/web preview`: the teardown signals this
  // process group, and pnpm turns its child's SIGINT into `ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL` on
  // the way out — a red error printed after a green run, about a shutdown that went exactly to
  // plan. One less process in the chain and the signal lands where it is meant to.
  const previewCwd = join(REPO_ROOT, "apps", "web");
  const preview: ChildProcess = spawn(
    join(previewCwd, "node_modules", ".bin", "vite"),
    ["preview", "--port", String(previewPort), "--strictPort", "--host", "127.0.0.1"],
    {
      cwd: previewCwd,
      stdio: ["ignore", "inherit", "inherit"],
      env: { ...process.env, MOAT8_PREVIEW_API_TARGET: apiBaseUrl },
    },
  );
  preview.on("exit", (code) => {
    if (code !== 0 && code !== null) console.error(`browser-host: vite preview exited with ${code}`);
  });
  await waitForHttp(origin, "vite preview");

  const account = (fixture: { email: string; browser: { session?: string; csrf?: string } }): BrowserHostAccount => {
    const { session, csrf } = fixture.browser;
    if (!session || !csrf) throw new Error(`the harness account ${fixture.email} has no session or no csrf cookie`);
    return { email: fixture.email, session, csrf };
  };

  const handoff: BrowserHostHandoff = {
    platformApplication: {clientId: application.client_id, clientSecret: application.client_secret, name: appName, redirectUri: callback},
    origin,
    cookies: { session: api.cookies.session, csrf: api.cookies.csrf },
    accounts: {
      walk: account(walk),
      stepUp: account(stepUp),
      consent: account(consent),
      consentOther: account({email: consent.email, browser: {session: consentOther.sessionCookie, csrf: consentOther.csrfCookie}}),
      storage: account(storage),
      connect: account(connect),
      onboarding: account({email:onboardingIdentity.email,browser:{session:onboarding.sessionCookie,csrf:onboarding.csrfCookie}}),
      onboardingOther: account({email:onboardingIdentity.email,browser:{session:onboardingOther.sessionCookie,csrf:onboardingOther.csrfCookie}}),
    },
    seededConnection: { sourceName: fixtureSource.display.name, accountLabel: SEEDED_FIXTURE_DISPLAY_NAME },
    walkFactoryDeviceName: WALK_FACTORY_DEVICE_NAME,
  };
  await writeFile(handoffPath, JSON.stringify(handoff, null, 2), "utf8");

  return {
    close: async () => {
      preview.kill("SIGTERM");
      apiProcess.kill("SIGTERM");
      await google.close();
      // The prefix names the keys; a long-lived compose Redis must not accumulate one keyspace per
      // browser run [`queue.ts`].
      await dropTestQueues(apiEnv.QUEUE_PREFIX ?? "");
      await drop();
      await rm(seedDirectory, { recursive: true, force: true });
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const handoffPath = process.argv[2];
  if (!handoffPath) throw new Error("usage: browser-host.ts <handoff.json>");

  void startBrowserHost(handoffPath).then((host) => {
    // The handoff file is the readiness signal; this line is for a human watching the output.
    console.log(`browser-host: ready, handoff written to ${handoffPath}`);
    let closing = false;
    const stop = (): void => {
      if (closing) return;
      closing = true;
      void host.close().then(
        () => process.exit(0),
        (error: unknown) => {
          console.error("browser-host: shutdown failed", error);
          process.exit(1);
        },
      );
    };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
  });
}
