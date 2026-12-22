import { sha256Hex } from "../../src/modules/identity/credential-hash.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { mintVaultScopeForResolvedPrincipal } from "../../src/platform/db/scope/vault-scope.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { CLIENT_VERSION_HEADER } from "../../src/platform/http/client-version.guard.js";
import type { IntegrationSchema } from "./database.js";
import type { FakeGoogle, FakeGoogleIdentity } from "./fake-google.js";
import { type BrowserCredentials, type TestApiEndpoint, postAsBrowser, signInThroughGoogle } from "./sign-in.js";

/**
 * The one factory every integration test — and L4's Fixture Source, unchanged — builds an
 * authenticated caller on top of.
 *
 * **L2 filled in the body.** It creates its rows the way production does and only that way
 * [never seed a user, in any environment]:
 *
 * 1. a real `GET /api/auth/google/start` → `GET /api/auth/google/callback` against the fake issuer, which
 *    is what creates the Account, its Vault and a session;
 * 2. a real `POST /api/dashboard/setup-codes` from that session — through the CSRF layers, and after a step-up
 *    that is simply the sign-in it has just completed;
 * 3. a real `POST /api/device/redeem`, which is what mints the Device and its bearer token.
 *
 * There is no insert anywhere in this file but `addVault`'s, and there is no other path here that a
 * stranger could not walk. That is the point of it: a fixture that reached around the code under
 * test would prove the suite ran, not that the system works.
 */

export interface TestAccountFixture {
  readonly accountId: string;
  /**
   * The fixture's tenant, as the branded scope every repository method takes first. A test passes this
   * straight into a repository call and reads `scope.vaultId` when it needs the raw id for an
   * assertion — it never has to mint a scope of its own.
   *
   * Minted the way production mints one — `mintVaultScopeForResolvedPrincipal` off the principal
   * this fixture's own Device token resolves to, **not** `vaultScopeForTest`; the latter is for
   * tests that have no sign-in to run.
   */
  readonly scope: VaultScope;
  readonly deviceId: string;
  /** The Device's bearer token, plaintext. It exists here because redeem answered with it once. */
  readonly accessToken: string;
  /** The browser's credentials, for the tests that need the *other* principal as well. */
  readonly browser: BrowserCredentials;
  readonly client: AuthenticatedTestClient;
}

/**
 * A thin `fetch` wrapper carrying the Device API's authentication — `Authorization: Bearer …`, and
 * the `x-moat8-client-version` header every real Device sends. Every method resolves
 * against `baseUrl`, so a test writes `client.get("/api/device/manifest")` rather than reassembling a URL.
 */
export interface AuthenticatedTestClient {
  readonly baseUrl: string;
  request(path: string, init?: RequestInit): Promise<Response>;
  get(path: string, init?: RequestInit): Promise<Response>;
  post(path: string, body?: unknown, init?: RequestInit): Promise<Response>;
}

export interface CreateTestAccountOptions {
  /**
   * The api to drive, as something reachable over HTTP. `TestApiEndpoint` rather than `TestApi`
   * because `browser-host.ts` runs the api as a child process from `dist/` and does not own it —
   * and a factory that could only serve an in-process boot would be the second, parallel test story
   * this file exists not to have.
   */
  readonly api: TestApiEndpoint;
  readonly google: FakeGoogle;
  /** The per-file cloned schema [`database.ts`] this fixture's rows land in — read, never written. */
  readonly schema: IntegrationSchema;
  /** Distinct per fixture within a file — a repeated `sub` is a *returning* sign-in, not a new one. */
  readonly identity: FakeGoogleIdentity;
  /** The Device's display name, and the version it claims. Both default to something plausible. */
  readonly deviceName?: string;
  readonly clientVersion?: string;
  /** What the Setup code grants. `"all"` unless a test is about the subset. */
  readonly sources?: "all" | string[];
}

/** The client version a fixture's Device claims when a test does not care which. */
export const FIXTURE_CLIENT_VERSION = "9.9.9";

/**
 * Creates one Account, one Vault, and one Device belonging to it, then returns a client
 * authenticated as that Device.
 */
export async function createTestAccount(options: CreateTestAccountOptions): Promise<TestAccountFixture> {
  const { api, google, identity } = options;

  const signedIn = await signInThroughGoogle({ api, google, identity });
  if (!signedIn.sessionCookie) {
    throw new Error(`the fixture's sign-in did not issue a session (callback answered ${signedIn.response.status})`);
  }
  const session = (await (
    await fetch(`${api.baseUrl}/api/auth/session`, { headers: { cookie: `session=${signedIn.sessionCookie}` } })
  ).json()) as { account_id: string; vault_id: string };
  // The tab shows the Vault the sign-in opened, as the SPA's would.
  const browser: BrowserCredentials = { session: signedIn.sessionCookie, csrf: signedIn.csrfCookie, vault: session.vault_id };

  const minted = await postAsBrowser(api, "/api/dashboard/setup-codes", browser, { device_name: options.deviceName ?? "fixture device", sources: options.sources ?? "all" });
  if (minted.status !== 201) {
    throw new Error(`the fixture could not mint a setup code: ${minted.status} ${await minted.text()}`);
  }
  const { code } = (await minted.json()) as { code: string };

  const redeemed = await fetch(`${api.baseUrl}/api/device/redeem`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, device_name: options.deviceName ?? "fixture device" }),
  });
  if (redeemed.status !== 200) {
    throw new Error(`the fixture could not redeem its setup code: ${redeemed.status} ${await redeemed.text()}`);
  }
  const { access_token: accessToken, vault_id: vaultId } = (await redeemed.json()) as {
    access_token: string;
    vault_id: string;
  };

  const deviceId = await deviceIdOf(options.schema, vaultId);

  return {
    accountId: session.account_id,
    scope: mintVaultScopeForResolvedPrincipal({ kind: "device-token", vaultId }),
    deviceId,
    accessToken,
    browser,
    client: deviceClient(api, accessToken, options.clientVersion ?? FIXTURE_CLIENT_VERSION),
  };
}

/**
 * The Device's id, read back through the database rather than from the redeem response — because
 * redeem deliberately answers `{access_token, vault_id}` and nothing else, and a
 * fixture must not be the reason a field is added to a wire contract.
 */
async function deviceIdOf(schema: IntegrationSchema, vaultId: string): Promise<string> {
  const { rows } = await schema.query<{ id: string }>(
    "select id from devices where vault_id = $1 order by created_at desc limit 1",
    [vaultId],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error("the fixture redeemed a setup code but no device row appeared");
  return id;
}

function deviceClient(api: TestApiEndpoint, accessToken: string, clientVersion: string): AuthenticatedTestClient {
  const request = (path: string, init: RequestInit = {}): Promise<Response> =>
    fetch(`${api.baseUrl}${path}`, {
      ...init,
      redirect: "manual",
      headers: {
        authorization: `Bearer ${accessToken}`,
        [CLIENT_VERSION_HEADER]: clientVersion,
        ...(init.headers as Record<string, string> | undefined),
      },
    });

  return {
    baseUrl: api.baseUrl,
    request,
    get: (path, init) => request(path, { ...init, method: "GET" }),
    post: (path, body, init) =>
      request(path, {
        ...init,
        method: "POST",
        headers: { "content-type": "application/json", ...(init?.headers as Record<string, string> | undefined) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
  };
}

/**
 * **A further Vault of an Account a test already has**. The one
 * insert in this file: until the Vaults API exists no route creates a second
 * Vault, so this writes the row that route will — an owner and a name, nothing a sign-in would not
 * also set. Answers the new Vault's id.
 */
export async function addVault(schema: IntegrationSchema, accountId: string, name: string): Promise<string> {
  const id = newUuidV7();
  await schema.query("insert into vaults (id, account_id, name) values ($1, $2, $3)", [id, accountId, name]);
  return id;
}

/**
 * **Moves a Session onto another Vault of its Account**. The composite foreign key
 * still refuses another Account's Vault.
 */
export async function showVault(schema: IntegrationSchema, sessionCookie: string, vaultId: string): Promise<void> {
  await schema.query("update sessions set vault_id = $1 where token_sha256 = $2", [vaultId, sha256Hex(sessionCookie)]);
}
