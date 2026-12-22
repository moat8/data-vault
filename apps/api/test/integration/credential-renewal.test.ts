import { SourceWorkPolicy, SourceWorkBlocked } from "../../src/modules/billing/source-work-policy.js";
import { captureOAuthBinding } from "../../src/modules/ingestion/oauth-binding.js";
import type { AuthKind } from "../../src/modules/ingestion/auth-kind.js";
import { OUTBOUND_ADDRESS_GUARD } from "../../src/platform/net/outbound-address-guard.js";
import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ConnectionLifecycleService } from "../../src/modules/connections/connection-lifecycle.service.js";
import type { ConnectionRow } from "../../src/modules/connections/connections.table.js";
import { CredentialStore, renewalLockKey } from "../../src/modules/connections/credential-store.js";
import { GOOGLE_OAUTH_CLIENT_KEY, OauthClientRegistry } from "../../src/modules/connections/oauth-clients.js";
import { revealSourceSecret } from "../../src/modules/connections/source-credential.js";
import {
  CredentialRenewalUnavailable,
  CredentialProbeRefused,
  Oauth2RefreshCredentialRenewal,
} from "../../src/modules/ingestion/credential-renewal.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { SourceRuntime } from "../../src/modules/ingestion/source-runtime.js";
import { HttpResponseError } from "../../src/modules/ingestion/transport.js";
import { DatabaseService } from "../../src/platform/db/database.module.js";
import type { VaultScope } from "../../src/platform/db/scope/vault-scope.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { createTestAccount } from "../support/account-fixture.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeIntegration } from "../support/describe-integration.js";
import { readStoring } from "../support/stored-read.js";
import { type FakeDoorkeeper, startFakeDoorkeeper } from "../support/fake-doorkeeper.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { aTestPlugin, anEntity, classifyAsFatal } from "../support/source-plugin.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **Credential renewal against a rotating, one-time-use refresh token — two processes, one
 * database**.
 *
 * The provider is `fake-doorkeeper.ts`: it rotates the refresh token on every use, **kills the old
 * access token at the moment of refresh**, and answers a replay with `400 invalid_grant`. Two
 * complete api processes are booted against one schema — two module graphs, two heaps, two
 * single-flight maps, two connection pools — so the only thing that can serialise their renewals is
 * the database's advisory lock, and the only thing that can stop the second one spending a dead
 * refresh token is the re-read under it.
 *
 * Every read goes through the real `SourceRuntime`, the real transport and the real credential
 * store. What the tests assert is what the fake was asked, the Connection's state and the stored
 * credential.
 */

/** Never the sign-in client — `parseConfig` refuses a boot where they match. */
const SOURCE_CLIENT_ID = "test-rotating-source-client";
const SOURCE_CLIENT_SECRET = "test-rotating-source-secret";
/** The account every Connection here is bound to; each lives in its own Vault. */
const ACCOUNT = "person@example.test";

describeIntegration("credential renewal against a rotating refresh token", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let doorkeeper: FakeDoorkeeper;
  const tokenFields: Record<string, unknown> = {};
  /** Two processes over one database. */
  let a: TestApi;
  let b: TestApi;

  /**
   * **The extractor's calls, counted across both processes**, and the ones a test parks. A parked
   * call has already been handed its credential and has not reached the provider yet — the window in
   * which another process's renewal kills the token it holds.
   */
  let calls = 0;
  /** What the probe answers — the bound account unless a test says otherwise. */
  let probedAccount = ACCOUNT;
  const parked = new Map<number, { readonly arrived: () => void; readonly released: Promise<void> }>();
  const parkCall = (n: number): { readonly arrived: Promise<void>; release(): void } => {
    let arrived = (): void => {};
    const arrival = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let release = (): void => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    parked.set(n, { arrived, released });
    return { arrived: arrival, release };
  };

  beforeAll(async () => {
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    // `expires_in: 0.001`, so a token the fake kills is past its `expires_at` too, and is renewed again. The one test about an unexpired token stores its own.
    doorkeeper = await startFakeDoorkeeper({
      clientId: SOURCE_CLIENT_ID,
      clientSecret: SOURCE_CLIENT_SECRET,
      expiresInSeconds: 0.001,
      tokenResponseFields: tokenFields,
    });
    const env = { BILLING_ENABLED: "true", BILLING_ENFORCEMENT_ENABLED: "true", GOOGLE_SOURCE_CLIENT_ID: SOURCE_CLIENT_ID, GOOGLE_SOURCE_CLIENT_SECRET: SOURCE_CLIENT_SECRET };
    a = await bootApi({ schema: schema.name, googleUrl: google.url, env });
    b = await bootApi({ schema: schema.name, googleUrl: google.url, env });

    const plugin = aTestPlugin({
      authKind: {
        kind: "oauth2-refresh",
        authorizationEndpoint: `${doorkeeper.url}/authorize`,
        tokenEndpoint: `${doorkeeper.url}/token`,
        scopes: ["public_api"],
        oauthClient: { from: "config", key: GOOGLE_OAUTH_CLIENT_KEY },
        permissionsUrl: "https://example.test/permissions",
        apiHosts: [doorkeeper.host],
      },
      budget: { [doorkeeper.host]: { quota: "rotating-test", capacity: 100, refillPerMinute: 400, costPerCall: 1 } },
      errorClassifier: (error) =>
        error instanceof HttpResponseError && error.response.status === 401
          ? { kind: "credentialStale", reason: "the provider answered 401" }
          : classifyAsFatal(error),
      // The probe asks the provider with the token, so a dead one is refused as a read would be.
      providerAccount: async (session) => {
        await session.http().send({ method: "GET", url: `${doorkeeper.url}/resource` });
        return { account: probedAccount, credentialOwner: null, accountName: null };
      },
      extractor: {
        enumerate: async function* (session) {
          calls += 1;
          const park = parked.get(calls);
          if (park) {
            park.arrived();
            await park.released;
          }
          await session.http().send({ method: "GET", url: `${doorkeeper.url}/resource` });
          yield anEntity("meeting");
        },
      },
    });
    // Registered in both processes, as the catalog would.
    a.app.get(SourceRegistry).register(plugin);
    b.app.get(SourceRegistry).register(plugin);
  });

  afterEach(() => {
    for (const key of Object.keys(tokenFields)) delete tokenFields[key];
    calls = 0;
    probedAccount = ACCOUNT;
    parked.clear();
    vi.restoreAllMocks();
    a.resetRegistrationLimit();
  });

  afterAll(async () => {
    // In reverse: each `close()` restores the environment its boot found.
    await b?.close();
    await a?.close();
    await doorkeeper?.close();
    await google?.close();
  });

  let seq = 0;
  /** A Vault with one active Connection holding a live pair, as a completed consent leaves it. */
  const aConnection = async (): Promise<{
    readonly scope: VaultScope;
    readonly connection: ConnectionRow;
    readonly accessToken: string;
    readonly account: string;
  }> => {
    seq += 1;
    const fixture = await createTestAccount({
      api: a,
      google,
      schema,
      identity: { sub: `renewal-${seq}-${newUuidV7()}`, email: `renewal-${seq}@example.com` },
    });
    const lifecycle = a.app.get(ConnectionLifecycleService);
    const pair = doorkeeper.grant();
    const account = ACCOUNT;
    const started = await lifecycle.beginConnect(fixture.scope, {
      sourceType: "test-source",
      typedName: "A rotating source",
      config: { folder: "meetings" },
    });
    const connection = await lifecycle.completeConnect(fixture.scope, started.id, {
      providerAccountId: account,
      accountName: null,
      nameEntersPath: false,
      credentialOwnerId: null,
      credential: { kind: "oauth2-refresh", secret: JSON.stringify(pair) },
    });
    return { scope: fixture.scope, connection, accessToken: pair.accessToken, account };
  };

  const read = (api: TestApi, scope: VaultScope, connectionId: string) =>
    readStoring(api.app.get(SourceRuntime), scope, { connectionId });

  const stateOf = async (scope: VaultScope, connectionId: string): Promise<string | undefined> =>
    (await a.app.get(ConnectionLifecycleService).find(scope, connectionId))?.state;

  const storedAccessToken = async (scope: VaultScope, connectionId: string): Promise<string | undefined> => {
    const stored = await a.app.get(CredentialStore).open(scope, connectionId);
    return stored && (JSON.parse(revealSourceSecret(stored)) as { accessToken: string }).accessToken;
  };

  const storedRefreshToken = async (scope: VaultScope, connectionId: string): Promise<string | undefined> => {
    const stored = await a.app.get(CredentialStore).open(scope, connectionId);
    return stored && (JSON.parse(revealSourceSecret(stored)) as { refreshToken: string }).refreshToken;
  };

  /** Backends waiting for this Connection's renewal lock, asked of Postgres rather than of a clock. */
  const renewalLockWaiters = async (connectionId: string): Promise<number> => {
    const { rows } = await schema.query<{ waiting: number }>(
      `select count(*)::int as waiting from pg_locks
        where locktype = 'advisory' and not granted and objsubid = 1
          and classid::text::bigint = ((hashtextextended($1, 0) >> 32) & 4294967295)
          and objid::text::bigint = (hashtextextended($1, 0) & 4294967295)`,
      [renewalLockKey(connectionId)],
    );
    return rows[0]?.waiting ?? 0;
  };

  /** Waits for a fact, bounded so a broken expectation is a red test rather than a hung file. */
  const waitFor = async (fact: () => Promise<boolean>): Promise<void> => {
    for (let attempt = 0; attempt < 500 && !(await fact()); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  it("preserves the rotated refresh token when quota stops processing during an admitted exchange", async () => {
    const {scope, connection, accessToken} = await aConnection();
    doorkeeper.expire(accessToken);
    const before = await storedRefreshToken(scope, connection.id);
    const held = doorkeeper.holdToken();
    const reading = read(a, scope, connection.id);
    const stopped = expect(reading).rejects.toBeInstanceOf(SourceWorkBlocked);
    await held.arrived;
    try {
      for (let i = 0; i < 3; i++) await schema.query("insert into connections (id,vault_id,source_type,account_label,config,state,connected_at) values ($1,$2,'test-source','existing','{}','active',now())", [newUuidV7(), scope.vaultId]);
    } finally {held.release();}
    await stopped;
    expect(await storedRefreshToken(scope, connection.id)).not.toBe(before);
    expect((await fetch(`${doorkeeper.url}/resource`, {headers: {authorization: `Bearer ${await storedAccessToken(scope, connection.id)}`}})).status).toBe(200);
    expect(await stateOf(scope, connection.id)).toBe("active");
  });

  it.each(["oauth2-refresh", "session"] as const)("rechecks quota after the %s token-budget wait without exchanging or breaking the credential", async (kind) => {
    const {scope, connection} = await aConnection();
    const credentials = a.app.get(CredentialStore);
    let authKind = a.app.get(SourceRegistry).require("test-source").authKind;
    if (kind === "session") {
      authKind = {kind: "session", apiHosts: [doorkeeper.host], header: "authorization", scheme: "Bearer", loginEndpoint: `${doorkeeper.url}/token`};
      await credentials.attach(scope, connection.id, {kind: "session", episode: connection.connectedAt, secret: JSON.stringify({accessToken: "expired-session", clientId: SOURCE_CLIENT_ID, clientSecret: SOURCE_CLIENT_SECRET})});
    }
    const current = (await credentials.open(scope, connection.id))!;
    const before = doorkeeper.tokenRequests.length;
    const renewal = new Oauth2RefreshCredentialRenewal(credentials, a.app.get(OauthClientRegistry), {
      guard: a.app.get(OUTBOUND_ADDRESS_GUARD),
      limiter: {
        describe: () => "quota-changing fixture token budget",
        check: async () => ({allowed: true, retryAfterMs: 0}),
        take: async () => {
          for (let i = 0; i < 3; i++) await schema.query("insert into connections (id,vault_id,source_type,account_label,config,state,connected_at) values ($1,$2,'test-source','existing','{}','active',now())", [newUuidV7(), scope.vaultId]);
          return {allowed: true, retryAfterMs: 0};
        },
      },
    });
    await expect(renewal.renew({scope, connectionId: connection.id, episode: connection.connectedAt,
      authKind, current,
      probe: async () => {}, admit: () => a.app.get(SourceWorkPolicy).assertAllowed(scope, connection.id),
    })).rejects.toBeInstanceOf(SourceWorkBlocked);
    expect(doorkeeper.tokenRequests.length).toBe(before);
    expect(await stateOf(scope, connection.id)).toBe("active");
    expect(revealSourceSecret((await credentials.open(scope, connection.id))!)).toBe(revealSourceSecret(current));
  });

  describe("two processes, one Connection", () => {
    it("a 401 that arrives after another process's renewal committed takes that token, and POSTs nothing", async () => {
      // The sequential case the in-heap single-flight missed even inside one process: B opened the
      // credential before A renewed, and its 401 arrives after A's renewal finished. Without the
      // re-read B spends the refresh token A already spent — `invalid_grant`, `needs_reconnect`.
      const { scope, connection, accessToken } = await aConnection();
      doorkeeper.expire(accessToken);
      const refreshesBefore = doorkeeper.refreshes();
      const bHolding = parkCall(1);

      const bRead = read(b, scope, connection.id);
      await bHolding.arrived;
      const aOutcome = await read(a, scope, connection.id);
      expect(aOutcome.enumeration.result.outcome).toBe("completed");
      expect(doorkeeper.refreshes()).toBe(refreshesBefore + 1);
      const requestsAfterA = doorkeeper.tokenRequests.length;

      bHolding.release();
      const bOutcome = await bRead;

      expect(bOutcome.enumeration.result.outcome).toBe("completed");
      expect(bOutcome.connectionBroken).toBe(false);
      expect(doorkeeper.tokenRequests.length).toBe(requestsAfterA);
      expect(doorkeeper.refreshes()).toBe(refreshesBefore + 1);
      expect(await stateOf(scope, connection.id)).toBe("active");
    });

    it("two renewals at once make exactly one POST — the second waits on the lock and re-reads", async () => {
      const { scope, connection, accessToken } = await aConnection();
      doorkeeper.expire(accessToken);
      const requestsBefore = doorkeeper.tokenRequests.length;
      const held = doorkeeper.holdToken();

      const aRead = read(a, scope, connection.id);
      const bRead = read(b, scope, connection.id);
      let released = false;
      try {
        // One process is inside its POST, holding the lock; the other is queued behind it.
        await held.arrived;
        await waitFor(async () => (await renewalLockWaiters(connection.id)) > 0);
        expect(await renewalLockWaiters(connection.id)).toBe(1);
        expect(doorkeeper.tokenRequests.length).toBe(requestsBefore + 1);
        held.release();
        released = true;
      } finally {
        if (!released) held.release();
      }
      const [aOutcome, bOutcome] = await Promise.all([aRead, bRead]);

      expect(aOutcome.enumeration.result.outcome).toBe("completed");
      expect(bOutcome.enumeration.result.outcome).toBe("completed");
      expect(doorkeeper.tokenRequests.length).toBe(requestsBefore + 1);
      expect(await stateOf(scope, connection.id)).toBe("active");
    });

    it("read A renews, process B renews, A's next call gets a 401 — and A continues on B's token", async () => {
      // The 401 lands on the token A's own renewal minted, which
      // used to be "a second stale answer in one read → needs_reconnect". Doorkeeper killed it when
      // B renewed; nobody revoked anything.
      const { scope, connection, accessToken } = await aConnection();
      doorkeeper.expire(accessToken);
      const refreshesBefore = doorkeeper.refreshes();
      const aRetry = parkCall(2);

      const aRead = read(a, scope, connection.id);
      await aRetry.arrived;
      expect(doorkeeper.refreshes()).toBe(refreshesBefore + 1);
      const mintedByA = await storedAccessToken(scope, connection.id);

      // A's token reaches its expiry while B reads; B renews for real.
      doorkeeper.expire(mintedByA ?? "");
      const bOutcome = await read(b, scope, connection.id);
      expect(bOutcome.enumeration.result.outcome).toBe("completed");
      expect(doorkeeper.refreshes()).toBe(refreshesBefore + 2);
      const mintedByB = await storedAccessToken(scope, connection.id);
      expect(mintedByB).not.toBe(mintedByA);

      aRetry.release();
      const aOutcome = await aRead;

      expect(aOutcome.enumeration.result.outcome).toBe("completed");
      expect(aOutcome.connectionBroken).toBe(false);
      expect(doorkeeper.refreshes()).toBe(refreshesBefore + 2);
      expect(await storedAccessToken(scope, connection.id)).toBe(mintedByB);
      expect(await stateOf(scope, connection.id)).toBe("active");
    });

    it("a reconnect landing during a renewal refuses the renewal's write by the episode", async () => {
      // The renewal holds only its advisory lock across the POST, so a disconnect does not wait on
      // the provider — and the reconnect that follows it must win over the pair the POST brings back.
      const { scope, connection, accessToken, account } = await aConnection();
      doorkeeper.expire(accessToken);
      const held = doorkeeper.holdToken();

      const aRead = read(a, scope, connection.id);
      const lifecycle = b.app.get(ConnectionLifecycleService);
      const regranted = doorkeeper.grant();
      try {
        await held.arrived;
        await lifecycle.disconnect(scope, connection.id);
        await lifecycle.beginReconnect(scope, connection.id);
        await lifecycle.reconnect(scope, connection.id, {
          providerAccountId: account,
          credentialOwnerId: null,
          credential: { kind: "oauth2-refresh", secret: JSON.stringify(regranted) },
          accountName: null,
          nameEntersPath: false,
        });
      } finally {
        held.release();
      }
      const outcome = await aRead;

      expect(outcome.enumeration.result.outcome).toBe("failed");
      expect(outcome.enumeration.result.outcome === "failed" && outcome.enumeration.result.kind).toBe("renewal");
      expect(outcome.connectionBroken).toBe(false);
      expect(await stateOf(scope, connection.id)).toBe("active");
      expect(await storedAccessToken(scope, connection.id)).toBe(regranted.accessToken);
    });
  });

  describe("sealed binding and rotated refresh custody", () => {
    it.each(["wrong-origin", "malformed-expiry", "malformed-scope"])("keeps binding and replacement refresh after %s refusal before probe", async (failure) => {
      const { scope, connection } = await aConnection();
      const store = a.app.get(CredentialStore);
      const current = await store.open(scope, connection.id);
      const original = JSON.parse(revealSourceSecret(current!));
      const authKind = { kind: "oauth2-refresh", authorizationEndpoint: "/authorize", tokenEndpoint: "/token", scopes: ["public_api"],
        oauthClient: { from: "connection" }, apiHosts: [], personSuppliedOrigin: true, tokenResponseOriginField: "instance_url" } as const satisfies AuthKind;
      const binding = captureOAuthBinding(authKind, { origin: doorkeeper.url, config: {}, admits: (address) => address === "127.0.0.1" })!;
      await store.attach(scope, connection.id, { kind: "oauth2-refresh", secret: JSON.stringify({ ...original, origin: binding.apiOrigin, binding,
        clientId: SOURCE_CLIENT_ID, clientSecret: SOURCE_CLIENT_SECRET }), episode: connection.connectedAt, expiresAt: new Date(0) });
      const bound = await store.open(scope, connection.id);
      if (failure === "wrong-origin") tokenFields.instance_url = "https://foreign.salesforce.com";
      if (failure === "malformed-expiry") tokenFields.expires_in = "3600";
      if (failure === "malformed-scope") tokenFields.scope = ["public_api"];
      const probe = vi.fn(async () => undefined);
      const renewal = new Oauth2RefreshCredentialRenewal(store, a.app.get(OauthClientRegistry), { guard: a.app.get(OUTBOUND_ADDRESS_GUARD) });
      await expect(renewal.renew({ scope, connectionId: connection.id, episode: connection.connectedAt,
        authKind, current: bound!, probe })).rejects.toBeInstanceOf(CredentialProbeRefused);
      expect(probe).not.toHaveBeenCalled();
      const after = JSON.parse(revealSourceSecret((await store.open(scope, connection.id))!));
      expect(after).toMatchObject({ accessToken: "", origin: doorkeeper.url, binding, clientId: SOURCE_CLIENT_ID, clientSecret: SOURCE_CLIENT_SECRET });
      expect(after.refreshToken).not.toBe(original.refreshToken);
      expect(after.refreshToken).toMatch(/^refresh-/);
    });
  });

  describe("what ends a Connection", () => {
    it("the probe refusing the token a renewal just minted ends it — after one POST, keeping the rotated refresh token and no access token", async () => {
      const { scope, connection, accessToken } = await aConnection();
      const refreshBefore = await storedRefreshToken(scope, connection.id);
      doorkeeper.expire(accessToken);
      const refreshesBefore = doorkeeper.refreshes();
      doorkeeper.refuseNextMinted = true;

      const outcome = await read(a, scope, connection.id);

      expect(outcome.connectionBroken).toBe(true);
      expect(doorkeeper.refreshes()).toBe(refreshesBefore + 1);
      expect(await stateOf(scope, connection.id)).toBe("needs_reconnect");
      // The refused access token is never stored, and nothing is left that could sign a request...
      expect(await storedAccessToken(scope, connection.id)).toBe("");
      // ...but the rotated refresh token is, so the grant is not lost: the old one is already spent.
      const refreshAfter = await storedRefreshToken(scope, connection.id);
      expect(refreshAfter).not.toBe(refreshBefore);
      expect(refreshAfter).toMatch(/^refresh-/);
    });

    it("the probe answering for another account ends it, and the token is not stored", async () => {
      const { scope, connection, accessToken } = await aConnection();
      doorkeeper.expire(accessToken);
      probedAccount = "somebody-else@example.test";

      const outcome = await read(a, scope, connection.id);

      expect(outcome.connectionBroken).toBe(true);
      expect(await stateOf(scope, connection.id)).toBe("needs_reconnect");
      expect(await storedAccessToken(scope, connection.id)).toBe("");
    });

    it("a token refused before its expires_at ends the read, not the Connection — and POSTs nothing", async () => {
      // It passed a probe and has not expired, so a renewal
      // would not help; the next pulse tries again.
      const { scope, connection, accessToken } = await aConnection();
      await schema.query("update credentials set expires_at = now() + interval '1 hour' where connection_id = $1", [
        connection.id,
      ]);
      doorkeeper.expire(accessToken);
      const requestsBefore = doorkeeper.tokenRequests.length;

      const outcome = await read(a, scope, connection.id);

      expect(outcome.enumeration.result.outcome).toBe("failed");
      expect(outcome.connectionBroken).toBe(false);
      expect(doorkeeper.tokenRequests.length).toBe(requestsBefore);
      expect(await stateOf(scope, connection.id)).toBe("active");
    });

    it.each([
      { answer: { status: 429 }, state: "active", name: "a 429, read by its status alone" },
      {
        answer: { status: 401, contentType: "application/json", body: JSON.stringify({ error: "invalid_client" }) },
        state: "active",
        name: "invalid_client — our configuration, not the person's grant",
      },
      {
        answer: { status: 400, contentType: "application/json", body: JSON.stringify({ error: "access_denied" }) },
        state: "active",
        name: "a code §5.2 does not list — only invalid_grant ends a Connection",
      },
      {
        answer: { status: 400, contentType: "application/json", body: JSON.stringify({ error: "invalid_grant" }) },
        state: "needs_reconnect",
        name: "invalid_grant",
      },
      {
        answer: { status: 400, contentType: "text/html", body: "<html><body>Bad Request</body></html>" },
        state: "active",
        name: "a 400 whose body is not RFC 6749's shape — discarded, not the person's to fix",
      },
    ])("$name → the Connection is $state", async ({ answer, state }) => {
      const errors = vi.spyOn(Logger.prototype, "error");
      const { scope, connection, accessToken } = await aConnection();
      doorkeeper.expire(accessToken);
      doorkeeper.answerNextToken(answer);

      const outcome = await read(a, scope, connection.id);

      expect(outcome.enumeration.result.outcome).toBe("failed");
      expect(await stateOf(scope, connection.id)).toBe(state);
      expect(outcome.connectionBroken).toBe(state === "needs_reconnect");
      if (state === "active") {
        // Nothing was written: the stored pair is the one the refused POST left alone.
        expect(await storedAccessToken(scope, connection.id)).toBe(accessToken);
      }
      const code = answer.body?.match(/"error":"(\w+)"/)?.[1];
      const namedTheCode = errors.mock.calls.some((call) => code !== undefined && String(call[0]).includes(code));
      expect(namedTheCode).toBe(code === "invalid_client");
      const loggedTheBody = errors.mock.calls.some((call) => String(call[0]).includes("Bad Request"));
      expect(loggedTheBody).toBe(false);
    });
  });

  describe("the lock", () => {
    /** A renewal whose lock wait is short enough to run out inside a test. */
    const impatient = (): Oauth2RefreshCredentialRenewal =>
      new Oauth2RefreshCredentialRenewal(a.app.get(CredentialStore), a.app.get(OauthClientRegistry), {
        lockTimeoutMs: 200,
        guard: a.app.get(OUTBOUND_ADDRESS_GUARD),
      });

    const renewalOf = async (scope: VaultScope, connection: ConnectionRow) => {
      const current = await a.app.get(CredentialStore).open(scope, connection.id);
      return {
        scope,
        connectionId: connection.id,
        episode: connection.connectedAt,
        authKind: a.app.get(SourceRegistry).require("test-source").authKind,
        current: current as NonNullable<typeof current>,
        probe: async () => undefined,
      };
    };

    it("a renewal that cannot take the lock in time is unavailable, and POSTs nothing", async () => {
      const { scope, connection, accessToken } = await aConnection();
      const requestsBefore = doorkeeper.tokenRequests.length;
      // Another renewal holds the lock — the real one, taken the way every renewal takes it.
      let releaseLock = (): void => {};
      const lockReleased = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      let lockTaken = (): void => {};
      const taken = new Promise<void>((resolve) => {
        lockTaken = resolve;
      });
      const holder = a.app.get(CredentialStore).withRenewalLock(connection.id, 60_000, async () => {
        lockTaken();
        await lockReleased;
      });
      await taken;

      try {
        await expect(impatient().renew(await renewalOf(scope, connection))).rejects.toBeInstanceOf(
          CredentialRenewalUnavailable,
        );
      } finally {
        releaseLock();
        await holder;
      }

      expect(doorkeeper.tokenRequests.length).toBe(requestsBefore);
      expect(await storedAccessToken(scope, connection.id)).toBe(accessToken);
    });

    it("the bound covers only the renewal lock — attach waits out a held row after the POST instead of losing the pair", async () => {
      // After the POST the provider has already rotated: a timeout on attach's row lock would throw
      // away the only live pair, and the next renewal would meet `invalid_grant`. A reconciliation
      // holds that row for as long as it runs.
      const { scope, connection, accessToken } = await aConnection();
      const request = await renewalOf(scope, connection);
      doorkeeper.expire(accessToken);
      const held = doorkeeper.holdToken();
      const renewing = impatient().renew(request);

      let releaseRow = (): void => {};
      const rowReleased = new Promise<void>((resolve) => {
        releaseRow = resolve;
      });
      let rowTaken = (): void => {};
      const rowLocked = new Promise<void>((resolve) => {
        rowTaken = resolve;
      });
      let holderPid = 0;
      let rowHolder: Promise<void> | undefined;
      try {
        await held.arrived;
        rowHolder = a.app.get(DatabaseService).db.transaction(async (tx) => {
          const backend = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
          holderPid = backend.rows[0]?.pid ?? 0;
          await tx.execute(sql`select 1 from connections where id = ${connection.id} for update`);
          rowTaken();
          await rowReleased;
        });
        await rowLocked;
        held.release();
        // The renewal's attach is parked on the row — and stays parked past its 200 ms lock bound.
        await waitFor(async () => {
          const { rows } = await schema.query<{ waiting: number }>(
            "select count(*)::int as waiting from pg_stat_activity where $1 = any(pg_blocking_pids(pid))",
            [holderPid],
          );
          return (rows[0]?.waiting ?? 0) > 0;
        });
        await new Promise((resolve) => setTimeout(resolve, 600));
      } finally {
        held.release();
        releaseRow();
        await rowHolder;
      }
      const renewed = await renewing;

      expect(await storedAccessToken(scope, connection.id)).toBe(JSON.parse(revealSourceSecret(renewed.credential)).accessToken);
      expect(await storedAccessToken(scope, connection.id)).not.toBe(accessToken);
      expect(doorkeeper.refreshes()).toBeGreaterThan(0);
    });
  });
});
