import type { Server } from "node:http";
import { VAULT_HEADER } from "@moat8/contract";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { bootstrap } from "../../src/main.api.js";
import { RegistrationRateLimit } from "../../src/modules/identity/registration-rate-limit.js";
import { REQUEST_BUDGET, type RequestBudget } from "../../src/modules/ingestion/request-budget.js";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { HARNESS_BIND_HOST } from "./ephemeral-server.js";
import type { FakeGoogle, FakeGoogleIdentity } from "./fake-google.js";
import { requireDatabaseUrl } from "./integration-env.js";
import { testObjectStorageEnv } from "./object-storage.js";
import { dropRateLimitKeys, dropTestQueues, testQueuePrefix, testRedisUrl } from "./queue.js";

/**
 * Booting the **real** api entrypoint against a test file's cloned schema, and driving the **real**
 * sign-in through it.
 *
 *  **Never seed a user, in any environment.** There is no
 * `SEED_USER_*`, no dev-admin fixture and no test-only insert into `accounts`: integration test
 * data is created by completing `GET /api/auth/google/start` → `GET /api/auth/google/callback`, which is
 * the same code path a real sign-in uses. The only thing standing in for production is *who signs
 * the `id_token`* — see `fake-google.ts` for exactly what that leaves unproven.
 */

export const TEST_CLIENT_ID = "test-sign-in-client";
export const TEST_CLIENT_SECRET = "test-sign-in-secret";
export const TEST_PUBLIC_ORIGIN = "https://vault.test";

const ENV_KEYS = [
  "BILLING_ENABLED", "BILLING_ENVIRONMENT", "BILLING_PURCHASES_ENABLED", "BILLING_ENFORCEMENT_ENABLED", "PADDLE_API_KEY", "PADDLE_CLIENT_TOKEN", "PADDLE_WEBHOOK_SECRET", "PADDLE_PRODUCT_ID", "PADDLE_MONTHLY_PRICE_ID", "PADDLE_YEARLY_PRICE_ID", "PADDLE_CURRENCY", "PADDLE_PAYMENT_PAGE_URL",
  "NODE_ENV",
  "API_PORT",
  // The interface the api under test accepts on [`ephemeral-server.ts`]. Loopback, so that no other
  // listener on the machine — least of all one of this suite's own fake issuers — can be handed the
  // same port and answer this file's requests in the api's place.
  "API_HOST",
  "DATABASE_URL",
  "SESSION_SECRET",
  "OAUTH_JWKS",
  "CREDENTIAL_ENCRYPTION_KEY",
  "GOOGLE_OIDC_CLIENT_ID",
  "GOOGLE_OIDC_CLIENT_SECRET",
  "GOOGLE_OIDC_ISSUER_URL",
  // The **Source** OAuth client, which is never the sign-in
  // client — `parseConfig` refuses a boot where the two are equal or share a Cloud project, in
  // development too. Listed here rather than set below because exactly one file is *about* it:
  // `integration/connect-path.test.ts` passes its own pair through `bootApi`'s `env`, and `close()`
  // then puts the process back as it found it, so no other file in the same worker inherits a
  // connectable Google Source.
  "GOOGLE_SOURCE_CLIENT_ID",
  "GOOGLE_SOURCE_CLIENT_SECRET",
  // The Fathom OAuth client, optional in every environment. Unset unless
  // the file booting the app renews a Fathom credential — `integration/fathom-read.test.ts` passes the
  // fake Fathom's pair through `env`.
  "FATHOM_SOURCE_CLIENT_ID",
  "FATHOM_SOURCE_CLIENT_SECRET",
  // Jira's, on the same terms.
  "JIRA_SOURCE_CLIENT_ID",
  "JIRA_SOURCE_CLIENT_SECRET",
  "MICROSOFT_SOURCE_CLIENT_ID",
  "MICROSOFT_SOURCE_CLIENT_SECRET",
  "NOTION_SOURCE_CLIENT_ID",
  "NOTION_SOURCE_CLIENT_SECRET",
  "PUBLIC_ORIGIN",
  "SESSION_COOKIE_NAME",
  "SESSION_COOKIE_SECURE",
  "DEVICE_MIN_CLIENT_VERSION",
  // [L3] The Delivery Buffer's bucket. Pointed at the compose stack's MinIO by default, so a test
  // that resolves `DeliveryBufferService` gets a real bucket rather than a lazy-construction throw.
  "OBJECT_STORAGE_ENDPOINT",
  "OBJECT_STORAGE_BUCKET",
  "OBJECT_STORAGE_ACCESS_KEY_ID",
  "OBJECT_STORAGE_SECRET_ACCESS_KEY",
  "DELIVERY_BUFFER_RETENTION_MS",
  // The queues. `REDIS_URL` points at the compose stack's Redis so a test that
  // pulses gets a real `refresh` queue rather than a lazy-construction throw; `QUEUE_PREFIX` is
  // this file's own cloned schema name, so two test files running in parallel cannot see each
  // other's jobs [`queue.ts`].
  "REDIS_URL",
  "QUEUE_PREFIX",
  // The assistant grant's key and the internal role's port.
  // Unset unless the file is about them: `integration/assistant-internal.test.ts` passes both.
  "ASSISTANT_GRANT_KEY",
  "ASSISTANT_API_PORT",
  "PULSE_INTERVAL_SECONDS",
  // The two redeem ceilings. Unset below, so every file boots on the production defaults
  // and only `integration/redeem-rate-limit.test.ts` — which is *about* them — passes numbers small
  // enough to reach in a test without sending six hundred requests.
  "REDEEM_FAILURES_PER_MINUTE",
  "REDEEM_PER_CALLER_PER_MINUTE",
  // The database probe's limit. Unset below, so every file boots on
  // production's numbers.
  "DATABASE_PROBES_PER_WINDOW",
  "DATABASE_PROBE_WINDOW_SECONDS",
  // The Fixture Source's registration flag. Listed here — rather than set below —
  // because it is off by default and exactly one test file is *about* it: a file that boots with
  // it on passes it through `bootApi`'s `env`, and `close()` then puts the process back as it
  // found it, so no other file in the same worker inherits a registered Source.
  "SOURCE_OPERATIONS_ENABLED",
  "FIXTURE_SOURCE_ENABLED",
  // The outbound address guard's allowlist and resolvers, both
  // validated at boot. Unset below — the production rule and the public resolvers — so a
  // developer's `.env` allowlist never decides what a test's guard admits; a file whose app dials
  // a local database passes the allowlist through `env`.
  "OUTBOUND_GUARD_ALLOW",
  "OUTBOUND_DNS_SERVERS",
  // The metrics listener, off unless the boot is about it: `integration/telegram-webhook.test.ts`
  // reads its outcome counter and passes both through `env`, and `close()` puts the process back.
  "METRICS_PORT",
  "METRICS_HOST",
  // The Vendored Extractor's three: the
  // flag for the Fixture flag's reason, the two paths so a developer's checkout never decides what a
  // test boots into. A boot spawns a worker only when a vendored Source is *configured*
  // [`vendored-worker-check.ts`]; a file about that passes its keys and paths through `env`.
  "VENDORED_SOURCES_ENABLED",
  "AIRWEAVE_BACKEND_DIR",
  "AIRWEAVE_WORKER_PYTHON",
  // The Loops key. Unset below, so a developer's `.env`
  // never makes a test sign-in mail a real contact; a file that is about it passes one through `env`.
  "LOOPS_API_KEY",
  // The transactional template IDs, unset below for the same reason: a developer's `.env`
  // never decides which notices a test's Loops would send.
  "LOOPS_TX_WELCOME",
  "LOOPS_TX_RECONNECT",
  "LOOPS_TX_UPDATES_STOPPED",
  "LOOPS_TX_UPDATES_STOPPED_REMINDER",
  "LOOPS_TX_PRO_ACTIVE",
] as const;

/**
 * **A booted api, as something to talk to over HTTP** — and nothing about how it was started.
 *
 * Everything below that drives the app as a browser would (`signInThroughGoogle`, `postAsBrowser`,
 * `getAsBrowser`, and `account-fixture.ts`'s factory on top of them) takes *this*, not
 * {@link TestApi}. The two values beside `baseUrl` are exactly what a caller cannot guess: the
 * cookie names this boot resolved, and the origin its CSRF layer will accept.
 *
 * The split exists because one caller does not own the process it is talking to.
 * `browser-host.ts` runs the api as a **child process from `dist/`** — the compiled artifact,
 * because Nest's constructor injection needs `design:paramtypes`, which `tsx` (esbuild) does not
 * emit, so an in-process boot is available to `vitest` and to nothing else. Rather than let that
 * fork the factory into two parallel stories. the factory was narrowed to what it actually needs. Every existing caller passes a
 * `TestApi` and is unaffected, because `TestApi` is one of these.
 */
export interface TestApiEndpoint {
  readonly baseUrl: string;
  /**
   * The three cookie names **this** app resolved.
   *
   * A boot under a production-shaped config gets `__Host-session` and its two derived siblings; every other one gets the development names. Hard-coding
   * `session` was correct while every boot was a development one, and became a trap the moment
   * `integration/production-cookies.test.ts` booted one that is not.
   */
  readonly cookies: { readonly session: string; readonly signIn: string; readonly csrf: string };
  /**
   * `TEST_PUBLIC_ORIGIN` for every boot
   * that did not override it; a real `http://127.0.0.1:<port>` for the one that a browser talks to.
   */
  readonly publicOrigin: string;
}

export interface TestApi extends TestApiEndpoint {
  /** This file's BullMQ key prefix, so a test can read the real queue beside the app [`queue.ts`]. */
  readonly queuePrefix: string;
  /**
   * The booted application. Exposed for the tests that assert over the *whole* surface rather than
   * over one route — `devices.test.ts` walks the route table to prove no endpoint anywhere can
   * return a credential, which is a claim that has to be made against every registered route or it
   * is not the claim.
   */
  readonly app: NestExpressApplication;
  /**
   * Empties the per-IP account-creation counter — the same thing a process restart does
   * [`registration-rate-limit.ts`]. Every integration test in this repo signs in from `127.0.0.1`,
   * so a file that creates more Accounts than the hourly ceiling would otherwise start tripping a
   * limiter meant for strangers. Call it from `afterEach` in any file that signs in repeatedly.
   */
  resetRegistrationLimit(): void;
  close(): Promise<void>;
}

export interface TestApiEnvOptions {
  readonly schema: string;
  /**
   * The fake issuer's origin, for the files that drive a real sign-in.
   *
   * **Optional, because a `NODE_ENV=production` boot cannot carry it**: `GOOGLE_OIDC_ISSUER_URL` is
   * refused outside development and refusing it is the point [`config.schema.ts`] — "who signs our
   * `id_token`s" is not a question a deployment's environment gets to answer. Omitting it is how
   * `integration/production-cookies.test.ts` boots the genuine article.
   */
  readonly googleUrl?: string;
  /**
   * Environment applied *after* the defaults, for the settings a test is about rather than a
   * setting it merely needs — `DEVICE_MIN_CLIENT_VERSION` is the one this exists for. Every key it
   * may set is in `ENV_KEYS`, so `bootApi`'s `close()` puts the process back as it found it.
   * `undefined` unsets a default, as it does in {@link testApiEnv} — a server with no `PUBLIC_ORIGIN`
   * is one such boot.
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * **The environment a test's api boots under**, as data rather than as a sequence of assignments.
 *
 * `undefined` means *unset it* — the difference matters for `GOOGLE_OIDC_ISSUER_URL` and
 * `FIXTURE_SOURCE_ENABLED`, which must be absent rather than empty when a boot is not about them,
 * whatever the developer's shell says.
 *
 * It is a returned record and not a side effect because there are two consumers: {@link bootApi},
 * which applies it to `process.env` and boots in-process, and `browser-host.ts`, which hands it to
 * a **child process** running the compiled `dist/main.api.js`. One list, so the browser suite
 * cannot be running the api under a configuration no integration test ever sees.
 */
export function testApiEnv(options: TestApiEnvOptions): Record<string, string | undefined> {
  const database = new URL(requireDatabaseUrl());
  // The same mechanism `createDatabaseHandle({ searchPath })` uses — libpq's `options` startup
  // parameter — reached without a production-only hook, so the app under test is unmodified.
  database.searchParams.set("options", `-c search_path=${options.schema}`);

  const storage = testObjectStorageEnv();

  return {
    NODE_ENV: "development",
    API_PORT: "0",
    // Loopback, so no other listener on the machine — least of all one of this suite's own fake
    // issuers — can be handed the same port and answer in the api's place [`ephemeral-server.ts`].
    API_HOST: HARNESS_BIND_HOST,
    DATABASE_URL: database.toString(),
    OAUTH_JWKS: undefined,
    SESSION_SECRET: "test-session-secret-that-is-long-enough",
    // [L4] The Source-credential key. Set for the same reason the bucket is: a test that resolves
    // `CredentialStore` should get a working cipher rather than the lazy-construction throw a real
    // development boot with no key would get. Distinct from `SESSION_SECRET` on purpose — the two
    // are different keys for different secrets, and reusing one would quietly assert they may be
    // the same.
    CREDENTIAL_ENCRYPTION_KEY: "test-credential-encryption-key-that-is-long-enough",
    GOOGLE_OIDC_CLIENT_ID: TEST_CLIENT_ID,
    GOOGLE_OIDC_CLIENT_SECRET: TEST_CLIENT_SECRET,
    GOOGLE_OIDC_ISSUER_URL: options.googleUrl,
    PUBLIC_ORIGIN: TEST_PUBLIC_ORIGIN,
    SESSION_COOKIE_NAME: undefined,
    SESSION_COOKIE_SECURE: undefined,
    DEVICE_MIN_CLIENT_VERSION: undefined,
    // Off unless the boot is about it.
    FIXTURE_SOURCE_ENABLED: undefined,
    // Fake token endpoints need loopback only in development. Production-shaped boots keep
    // the public-only invariant; refusal tests explicitly remove this development allow.
    OUTBOUND_GUARD_ALLOW: (options.env?.NODE_ENV ?? "development") === "development" ? "127.0.0.1/32" : undefined,
    OUTBOUND_DNS_SERVERS: undefined,
    // Off, whatever the developer's shell says: a checkout on the machine must not change what an
    // integration test boots into, and with no vendored Source's keys set the boot spawns no worker.
    VENDORED_SOURCES_ENABLED: undefined,
    AIRWEAVE_BACKEND_DIR: undefined,
    AIRWEAVE_WORKER_PYTHON: undefined,
    // The **Source** OAuth client. Unset unless the file
    // booting the app is about it, whatever the developer's shell says — `connect-path.test.ts`
    // passes its own pair through `env`.
    GOOGLE_SOURCE_CLIENT_ID: undefined,
    GOOGLE_SOURCE_CLIENT_SECRET: undefined,
    FATHOM_SOURCE_CLIENT_ID: undefined,
    FATHOM_SOURCE_CLIENT_SECRET: undefined,
    JIRA_SOURCE_CLIENT_ID: undefined,
    JIRA_SOURCE_CLIENT_SECRET: undefined,
    MICROSOFT_SOURCE_CLIENT_ID: undefined,
    MICROSOFT_SOURCE_CLIENT_SECRET: undefined,
    NOTION_SOURCE_CLIENT_ID: undefined,
    NOTION_SOURCE_CLIENT_SECRET: undefined,
    REDIS_URL: testRedisUrl(),
    QUEUE_PREFIX: testQueuePrefix(options.schema),
    PULSE_INTERVAL_SECONDS: undefined,
    // Off unless the boot is about them: a file that mints and redeems a handful of codes must run
    // under the same ceilings production has, or the ceiling is not what any other test exercises.
    REDEEM_FAILURES_PER_MINUTE: undefined,
    REDEEM_PER_CALLER_PER_MINUTE: undefined,
    // The database probe's limit, production's numbers whatever the shell says.
    DATABASE_PROBES_PER_WINDOW: undefined,
    DATABASE_PROBE_WINDOW_SECONDS: undefined,
    OBJECT_STORAGE_ENDPOINT: storage.endpoint,
    OBJECT_STORAGE_BUCKET: storage.bucket,
    OBJECT_STORAGE_ACCESS_KEY_ID: storage.accessKeyId,
    OBJECT_STORAGE_SECRET_ACCESS_KEY: storage.secretAccessKey,
    DELIVERY_BUFFER_RETENTION_MS: undefined,
    METRICS_PORT: undefined,
    METRICS_HOST: undefined,
    // No real Loops contact is ever created by a test, whatever the shell says.
    LOOPS_API_KEY: undefined,
    LOOPS_TX_WELCOME: undefined,
    LOOPS_TX_RECONNECT: undefined,
    LOOPS_TX_UPDATES_STOPPED: undefined,
    LOOPS_TX_UPDATES_STOPPED_REMINDER: undefined,
    LOOPS_TX_PRO_ACTIVE: undefined,
    ...options.env,
  };
}

/**
 * Boots the **real** api entrypoint in this process, against a per-file schema. The app is
 * otherwise unmodified: the real `bootstrap()`, the real module graph, the real global pipes,
 * filter and logger.
 *
 * It boots **`AppModule` itself** — no test-only controller is composed in. So that parameter and the stand-in controller behind it are both gone.
 * A test that needs a route now needs the route.
 */
export async function bootApi(options: TestApiEnvOptions): Promise<TestApi> {
  const saved: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];

  for (const [key, value] of Object.entries(testApiEnv(options))) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  const app = await bootstrap();
  unpace(app.get<RequestBudget>(REQUEST_BUDGET));
  const address = (app.getHttpServer() as Server).address();
  if (address === null || typeof address === "string") throw new Error("the api entrypoint did not bind a TCP port");
  // The invariant, checked on the socket rather than trusted from the environment: a port this test
  // file is about to treat as the api's must be one nothing else can also be answering on
  // [`ephemeral-server.ts`]. `API_HOST` above is what makes it true; this is what would notice if a
  // refactor stopped passing it, instead of the 404s such a refactor otherwise produces.
  if (address.address !== HARNESS_BIND_HOST) {
    throw new Error(
      `the api under test bound ${address.address}, not ${HARNESS_BIND_HOST} — a port bound on the ` +
        "unspecified address can be held by a loopback listener in another process at the same time, and that " +
        "listener answers every request; see test/support/ephemeral-server.ts",
    );
  }
  const baseUrl = `http://${HARNESS_BIND_HOST}:${address.port}`;

  const config = app.get(ConfigService).config;

  return {
    app,
    baseUrl,
    cookies: {
      session: config.sessionCookie.name,
      signIn: config.signInCookie.name,
      csrf: config.csrfCookie.name,
    },
    publicOrigin: config.publicOrigin ?? TEST_PUBLIC_ORIGIN,
    queuePrefix: testQueuePrefix(options.schema),
    resetRegistrationLimit: () => app.get(RegistrationRateLimit).clear(),
    close: async () => {
      await app.close();
      // Before the environment is restored: the prefix is what names the keys to drop.
      await dropTestQueues(testQueuePrefix(options.schema));
      await dropRateLimitKeys(testQueuePrefix(options.schema));
      for (const key of ENV_KEYS) {
        const value = saved[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}

/**
 * **Every Source's declared pace, a hundred times over.** A provider's pace is production's (Slack's file
 * downloads are one every 3 s, IBKR's a call every 6 s); a test waiting on it measures nothing, and the
 * rates themselves are asserted by each Source's unit test and `request-budget*.test.ts`.
 * A `429`'s pause is untouched.
 */
function unpace(budget: RequestBudget): void {
  const spend = budget.spend.bind(budget);
  budget.spend = (key, declaration, signal, options) => spend(key, {
    ...declaration,
    refillPerMinute: declaration.refillPerMinute * 100,
    ...(declaration.project && { project: { ...declaration.project, refillPerMinute: declaration.project.refillPerMinute * 100 } }),
  }, signal, options);
}

/**
 * The three cookie names this app resolved. A function rather than a field read at every call site
 * because it was one for the whole of this harness's life and forty call sites read better with it.
 */
export function cookieNames(api: TestApiEndpoint): { session: string; signIn: string; csrf: string } {
  return api.cookies;
}

function cookieValue(setCookies: string[], name: string): string | undefined {
  for (const header of setCookies) {
    const [pair] = header.split(";");
    if (!pair) continue;
    const separator = pair.indexOf("=");
    if (pair.slice(0, separator).trim() !== name) continue;
    const value = pair.slice(separator + 1).trim();
    if (value !== "") return value;
  }
  return undefined;
}

export interface BrowserCredentials {
  /** The session cookie's value. Omit to make the request anonymous. */
  readonly session?: string | undefined;
  /** The double-submit token, sent as a cookie *and* echoed in the header, as the SPA must. */
  readonly csrf?: string | undefined;
  /** Any other cookie this browser holds, as a raw `name=value` pair — the step-up link's, say. */
  readonly more?: string | undefined;
  /** The Vault the tab shows, sent as `x-moat8-vault`. Omit for a tab that sends none. */
  readonly vault?: string | undefined;
}

/**
 * **The Vault a Session shows**, read once where a test builds its {@link BrowserCredentials} — the tab
 * that just signed in names this Vault. Never re-read before a write:
 * a test that switches the Session writes `{...credentials, vault: other}` itself and keeps the old
 * object to play the stale tab.
 */
export async function sessionVaultOf(api: TestApiEndpoint, sessionCookie: string): Promise<string> {
  const response = await fetch(`${api.baseUrl}/api/auth/session`, { headers: { cookie: `session=${sessionCookie}` } });
  if (response.status !== 200) throw new Error(`the session read answered ${response.status}`);
  return ((await response.json()) as { vault_id: string }).vault_id;
}

/**
 * A state-changing request made the way the dashboard makes one: same-origin
 * `Origin`, the session cookie, and the CSRF token in both places. A test *about* logout should not be re-proving the
 * CSRF layers by accident, and should not be able to pass by dodging them either.
 */
export function postAsBrowser(
  api: TestApiEndpoint,
  path: string,
  credentials: BrowserCredentials = {},
  /** The JSON body, in the **wire's** `snake_case` — the SPA sends what the contract says. */
  body?: unknown,
): Promise<Response> {
  return writeAsBrowser("POST", api, path, credentials, body);
}

/**
 * A `DELETE` made the way the dashboard makes one — the same dressing as {@link postAsBrowser}, because
 * the guard asks the same of every unsafe method. `DELETE /api/dashboard/vault/ssh-key/
 * previous` is its first caller.
 */
export function deleteAsBrowser(api: TestApiEndpoint, path: string, credentials: BrowserCredentials = {}): Promise<Response> {
  return writeAsBrowser("DELETE", api, path, credentials, undefined);
}

/**
 * A `PUT` made the way the dashboard makes one — the same dressing as {@link postAsBrowser}.
 * `PUT /api/dashboard/devices/:deviceId/name` is its first caller.
 */
export function putAsBrowser(
  api: TestApiEndpoint,
  path: string,
  credentials: BrowserCredentials = {},
  /** The JSON body, in the **wire's** `snake_case`. */
  body?: unknown,
): Promise<Response> {
  return writeAsBrowser("PUT", api, path, credentials, body);
}

function writeAsBrowser(
  method: "POST" | "PUT" | "DELETE",
  api: TestApiEndpoint,
  path: string,
  credentials: BrowserCredentials,
  body: unknown,
): Promise<Response> {
  const names = cookieNames(api);
  const cookies: string[] = [];
  if (credentials.session !== undefined) cookies.push(`${names.session}=${credentials.session}`);
  if (credentials.csrf !== undefined) cookies.push(`${names.csrf}=${credentials.csrf}`);
  if (credentials.more !== undefined) cookies.push(credentials.more);

  const headers: Record<string, string> = { origin: api.publicOrigin };
  if (cookies.length > 0) headers.cookie = cookies.join("; ");
  if (credentials.csrf !== undefined) headers[CSRF_HEADER] = credentials.csrf;
  if (credentials.vault !== undefined) headers[VAULT_HEADER] = credentials.vault;
  if (body !== undefined) headers["content-type"] = "application/json";

  return fetch(`${api.baseUrl}${path}`, {
    method,
    redirect: "manual",
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/**
 * A **read** made the way the dashboard makes one: the session cookie, and nothing else. No CSRF
 * token and no `Origin` — a safe method carries neither, and the guard does not ask for them. The counterpart of `postAsBrowser`, and deliberately the *smaller* of the two, so
 * a test cannot accidentally prove a read works only when it is dressed as a write.
 */
export function getAsBrowser(api: TestApiEndpoint, path: string, credentials: BrowserCredentials = {}): Promise<Response> {
  const names = cookieNames(api);
  const headers: Record<string, string> = {};
  const cookies: string[] = [];
  if (credentials.session !== undefined) cookies.push(`${names.session}=${credentials.session}`);
  if (credentials.csrf !== undefined) cookies.push(`${names.csrf}=${credentials.csrf}`);
  if (cookies.length > 0) headers.cookie = cookies.join("; ");
  if (credentials.vault !== undefined) headers[VAULT_HEADER] = credentials.vault;

  return fetch(`${api.baseUrl}${path}`, { method: "GET", redirect: "manual", headers });
}

export interface SignInResult {
  /** The callback's response — 302 on success, an error envelope otherwise. */
  readonly response: Response;
  /** The session cookie's value, when one was issued. */
  readonly sessionCookie: string | undefined;
  /**
   * The double-submit CSRF cookie reissued on sign-in. A test that drives a
   * state-changing request has to play the SPA's part: send this cookie *and* echo it in
   * `x-moat8-csrf`, or the guard refuses — which is the point of layer 3.
   */
  readonly csrfCookie: string | undefined;
  readonly signInCookie: string | undefined;
  readonly state: string;
  readonly code: string;
  /** The authorization URL the browser was sent to — where `max_age=0` shows up on a step-up. */
  readonly authorizeUrl: URL;
}

/**
 * Walks the whole flow the way a browser would, minus the browser: start → Google's authorize →
 * our callback, carrying the sign-in cookie by hand. `redirect: "manual"` throughout, so every
 * hop's status and headers are assertable.
 *
 * `overrides` exists for the negative cases — a tampered `state`, a foreign cookie — which are
 * the tests that matter most here.
 */
export async function signInThroughGoogle(options: {
  readonly api: TestApiEndpoint;
  readonly google: FakeGoogle;
  readonly identity: FakeGoogleIdentity;
  /**
   * `/api/auth/google/start` by default; `/api/auth/google/step-up` drives the same flow the way a person
   * confirming a sensitive operation does.
   */
  readonly startPath?: string;
  /**
   * The session cookie the browser is already carrying, presented on the callback. Sending it is
   * what turns a completed flow into a step-up of that session rather than a new sign-in.
   */
  readonly sessionCookie?: string;
  readonly overrides?: {
    readonly state?: string;
    readonly code?: string;
    readonly signInCookie?: string | null;
  };
}): Promise<SignInResult> {
  const startPath = options.startPath ?? "/api/auth/google/start";
  const names = cookieNames(options.api);
  // The session cookie rides along on the *start* hop too when there is one: `/api/auth/google/step-up`
  // is not `@Public()` — only a signed-in person steps up — and a browser would send it anyway.
  const started = await fetch(`${options.api.baseUrl}${startPath}`, {
    redirect: "manual",
    headers: options.sessionCookie === undefined ? {} : { cookie: `${names.session}=${options.sessionCookie}` },
  });
  if (started.status !== 302) {
    // The body, because the status alone sent a diagnosis badly wrong once: a bare `404` here was
    // read as a routing problem in the api for far too long, when in fact the request had reached
    // another process's fake issuer entirely [`ephemeral-server.ts`].
    const body = await started.text().catch(() => "<unreadable>");
    throw new Error(
      `${startPath} answered ${started.status}, expected 302 — ${options.api.baseUrl} said ${JSON.stringify(body.slice(0, 200))}`,
    );
  }
  const signInCookie = cookieValue(started.headers.getSetCookie(), names.signIn);
  const authorizeUrl = started.headers.get("location");
  if (!authorizeUrl) throw new Error(`${startPath} sent no Location`);

  options.google.next(options.identity);
  const authorized = await fetch(authorizeUrl, { redirect: "manual" });
  if (authorized.status !== 302) throw new Error(`the fake issuer answered ${authorized.status}, expected 302`);
  const redirected = new URL(authorized.headers.get("location") ?? "");

  const code = options.overrides?.code ?? redirected.searchParams.get("code") ?? "";
  const state = options.overrides?.state ?? redirected.searchParams.get("state") ?? "";
  const presentedCookie =
    options.overrides?.signInCookie === null ? undefined : (options.overrides?.signInCookie ?? signInCookie);

  const callback = new URL(`${options.api.baseUrl}/api/auth/google/callback`);
  callback.searchParams.set("code", code);
  callback.searchParams.set("state", state);

  const cookies: string[] = [];
  if (presentedCookie !== undefined) cookies.push(`${names.signIn}=${presentedCookie}`);
  if (options.sessionCookie !== undefined) cookies.push(`${names.session}=${options.sessionCookie}`);

  const response = await fetch(callback, {
    redirect: "manual",
    headers: cookies.length === 0 ? {} : { cookie: cookies.join("; ") },
  });

  return {
    response,
    sessionCookie: cookieValue(response.headers.getSetCookie(), names.session),
    csrfCookie: cookieValue(response.headers.getSetCookie(), names.csrf),
    signInCookie,
    state,
    code,
    authorizeUrl: new URL(authorizeUrl),
  };
}
