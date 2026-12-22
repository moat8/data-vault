import {
  bastionAuthorizedKeysLine,
  connectDatabaseResponseSchema,
  connectionSchema,
  dashboardConnectionDetailResponseSchema,
  ensuredVaultSshKeysResponseSchema,
  sshHostKeyUnconfirmedDetailsSchema,
  vaultSshKeysResponseSchema,
} from "@moat8/contract";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { Client } from "ssh2";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { CredentialStore } from "../../src/modules/connections/credential-store.js";
import type { AuthKind } from "../../src/modules/ingestion/auth-kind.js";
import {
  type DirectConnDocument,
  authorizerFor,
  pastedAccess,
  storedDirectConnDocument,
} from "../../src/modules/ingestion/credential-authorizer.js";
import { connectionScopedBudgetAccount } from "../../src/modules/ingestion/request-budget.js";
import { SourceRegistry } from "../../src/modules/ingestion/source-registry.js";
import { SourceRuntime } from "../../src/modules/ingestion/source-runtime.js";
import { SessionSqlTransport } from "../../src/modules/ingestion/sql-adapter.js";
import { SqlFailure } from "../../src/modules/ingestion/sql-failure.js";
import { sql } from "../../src/modules/ingestion/sql-text.js";
import { TUNNEL_OPENERS, type TunnelOpeners } from "../../src/modules/ingestion/tunnel-opener.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { OUTBOUND_ADDRESS_GUARD, type OutboundAddressGuard } from "../../src/platform/net/outbound-address-guard.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { readVault } from "../support/bounded-refresh.js";
import {
  BASTION_CUSTOMER_DATABASE,
  BASTION_PLAIN_DATABASE,
  type BastionUser,
  bastionAddress,
  bastionHostKeys,
  createBastionUser,
  startBastionInstance,
} from "../support/bastion.js";
import { testKeyPair } from "../support/fake-bastion.js";
import { mintCertificateAuthority } from "../support/mint-certificate.js";
import { CUSTOMER_GUARD_ALLOW, type CustomerDatabase, createCustomerDatabase } from "../support/customer-database.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeBastion } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **A database connects through a bastion**  — through the HTTP surface a browser uses, against the customer PostgreSQL behind
 * `docker-compose.dev.yml`'s OpenSSH bastion (dialled at `127.0.0.1:2225`, admitted by the boot's
 * allowlist; the database host `customer-postgres` is resolved by the bastion, never by us).
 *
 * Every test logs in as a bastion user of its own, whose `authorized_keys` holds the line the form
 * suggests for its Vault's key; the re-key uses a throwaway sshd of its own. The customer server's
 * certificate names `127.0.0.1` and `customer-db.test`, not `customer-postgres`, so TLS through the
 * tunnel is *Verify certificate only* with the minted CA.
 *
 * What it cannot prove: OpenSSH 7.x (reason 1 for a name the bastion cannot resolve), a FIPS kernel,
 * the penalty of OpenSSH ≥ 9.8 (the fixture turns it off; `ssh-tunnel.test.ts` proves the code).
 */

const DATABASE_PATH = "/api/dashboard/connections/database";
const KEY_PATH = "/api/dashboard/vault/ssh-key";
const DIRECT_CONN: AuthKind = { kind: "directConn", driver: "postgres" };

/** A loopback port nothing listens on. */
async function closedLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describeBastion("PostgreSQL: a database connects through a bastion", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let customer: CustomerDatabase;
  const users: BastionUser[] = [];
  const aborts: AbortController[] = [];

  afterEach(() => {
    for (const controller of aborts.splice(0)) controller.abort();
  });

  beforeAll(async () => {
    customer = await createCustomerDatabase();
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { OUTBOUND_GUARD_ALLOW: CUSTOMER_GUARD_ALLOW.join(",") } });
  }, 60_000);

  afterAll(async () => {
    for (const user of users) await user.drop().catch(() => undefined);
    await api?.close();
    await google?.close();
    await customer?.drop();
  });

  let seq = 0;
  const enrol = async (): Promise<TestAccountFixture> => {
    seq += 1;
    api.resetRegistrationLimit();
    return createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `postgres-bastion-${seq}-${newUuidV7()}`, email: `postgres-bastion-${seq}@example.com` },
    });
  };

  const asBrowser = (fixture: TestAccountFixture, method: string, path: string, body?: unknown): Promise<Response> => {
    const headers: Record<string, string> = {
      origin: TEST_PUBLIC_ORIGIN,
      cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
    };
    if (fixture.browser.vault) headers["x-moat8-vault"] = fixture.browser.vault;
    if (fixture.browser.csrf) headers[CSRF_HEADER] = fixture.browser.csrf;
    if (body !== undefined) headers["content-type"] = "application/json";
    return fetch(`${api.baseUrl}${path}`, {
      method,
      redirect: "manual",
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  };

  /** The Vault's key, made if it has none — what the form's SSH switch calls. */
  const ensureKey = async (fixture: TestAccountFixture): Promise<string> =>
    ensuredVaultSshKeysResponseSchema.parse(await (await asBrowser(fixture, "POST", KEY_PATH)).json()).current.public_key;

  /** A bastion user of this test's own, holding the line the form suggests for `publicKey`. */
  const bastionUser = async (publicKey: string, database: { host: string; port: number } = BASTION_CUSTOMER_DATABASE): Promise<BastionUser> => {
    const user = await createBastionUser();
    users.push(user);
    await user.authorize([bastionAuthorizedKeysLine(publicKey, [database])]);
    return user;
  };

  /** The customer's login through the bastion as `sshUser`, with any field overridden. */
  const login = (sshUser: string, overrides: Record<string, unknown> = {}, ssh: Record<string, unknown> = {}) => ({
    host: BASTION_CUSTOMER_DATABASE.host,
    port: BASTION_CUSTOMER_DATABASE.port,
    name: customer.database,
    user: customer.user,
    password: customer.password,
    tls: { mode: "verify-ca", ca: customer.ca },
    ssh: { host: bastionAddress().host, port: bastionAddress().port, user: sshUser, ...ssh },
    ...overrides,
  });

  const connect = (fixture: TestAccountFixture, database: Record<string, unknown>) =>
    asBrowser(fixture, "POST", DATABASE_PATH, { source_type: "postgres", config: {}, database });

  const refusalOf = async (response: Response): Promise<{ status: number; reason: unknown; details: Record<string, unknown> }> => {
    const body = (await response.json()) as { details?: Record<string, unknown> };
    return { status: response.status, reason: body.details?.reason, details: body.details ?? {} };
  };

  /** The sealed document, opened the way the edit route opens it. */
  const storedDocument = async (fixture: TestAccountFixture, connectionId: string): Promise<DirectConnDocument> => {
    const credential = await api.app.get(CredentialStore).open(fixture.scope, connectionId);
    if (credential === undefined) throw new Error("no credential stored");
    return storedDirectConnDocument(credential);
  };

  const edit = (fixture: TestAccountFixture, connectionId: string, body: Record<string, unknown>) =>
    asBrowser(fixture, "POST", `/api/dashboard/connections/${connectionId}/database`, body);

  const stateOf = async (fixture: TestAccountFixture, connectionId: string): Promise<string> =>
    connectionSchema.parse(await (await asBrowser(fixture, "GET", `/api/dashboard/connections/${connectionId}/config`)).json()).state;

  /** What a read meets at the Connection's first statement: the read's door onto the stored document. */
  const readFailureOf = async (fixture: TestAccountFixture, connectionId: string): Promise<unknown> => {
    const credential = await api.app.get(CredentialStore).open(fixture.scope, connectionId);
    if (credential === undefined) throw new Error("no credential stored");
    const plugin = api.app.get(SourceRegistry).require("postgres");
    const controller = new AbortController();
    try {
      const opened = api.app.get(SourceRuntime).openSession({
        connectionId,
        scope: fixture.scope,
        budgetIdentity: { kind: "discovery", connectionId: connectionId },
        plugin,
        access: authorizerFor(plugin.authKind, credential),
        signal: controller.signal,
      });
      return await opened
        .sql()
        .query(sql`SELECT 1`)
        .then(
          () => undefined,
          (error: unknown) => error,
        );
    } finally {
      controller.abort();
    }
  };

  /** First attempt, then the confirmed repeat: the Connection's id. */
  const connectConfirmed = async (fixture: TestAccountFixture, database: Record<string, unknown>): Promise<string> => {
    const first = await refusalOf(await connect(fixture, database));
    expect(first.reason).toBe("ssh_host_key_unconfirmed");
    const { fingerprint } = sshHostKeyUnconfirmedDetailsSchema.parse(first.details);
    const ssh = (database as { ssh: Record<string, unknown> }).ssh;
    const confirmed = await connect(fixture, { ...database, ssh: { ...ssh, host_key: fingerprint } });
    const body = await confirmed.text();
    expect(confirmed.status, body).toBe(201);
    return connectDatabaseResponseSchema.parse(JSON.parse(body)).connection_id;
  };

  it("refuses the first attempt with the bastion's key and nothing pinned; the confirmed repeat connects and pins the announced set", async () => {
    const fixture = await enrol();
    const user = await bastionUser(await ensureKey(fixture));
    const announced = await bastionHostKeys();

    const first = await refusalOf(await connect(fixture, login(user.name)));
    expect(first).toMatchObject({ status: 409, reason: "ssh_host_key_unconfirmed" });
    const shown = sshHostKeyUnconfirmedDetailsSchema.parse(first.details);
    expect(shown.changed).toBe(false);
    expect(announced).toContainEqual({ type: shown.key_type, fingerprint: shown.fingerprint });
    // Refused at the host key: the bastion never learnt who was asking, let alone saw our key.
    expect(await user.authLog()).toBe("");

    const confirmed = await connect(fixture, login(user.name, {}, { host_key: shown.fingerprint }));
    const body = await confirmed.text();
    expect(confirmed.status, body).toBe(201);
    const { connection_id } = connectDatabaseResponseSchema.parse(JSON.parse(body));

    const connection = connectionSchema.parse(await (await asBrowser(fixture, "GET", `/api/dashboard/connections/${connection_id}/config`)).json());
    const { host, port } = bastionAddress();
    expect(connection).toMatchObject({
      state: "active",
      provider_account_id: `ssh://${host}:${port}/customer-postgres:5432/${customer.database}`,
    });
    // The page draws the bastion's panels from the server's boolean, never from that route.
    const card = dashboardConnectionDetailResponseSchema.parse(
      await (await asBrowser(fixture, "GET", `/api/dashboard/connections/${connection_id}`)).json(),
    ).connection;
    expect(card).toMatchObject({
      source_name: "PostgreSQL",
      account_label: `${customer.database} @ customer-postgres via ${host}`,
      via_bastion: true,
    });
    const stored = await storedDocument(fixture, connection_id);
    expect(new Set(stored.ssh?.hostKeys.map((key) => key.fingerprint))).toEqual(new Set(announced.map((key) => key.fingerprint)));
    expect(stored.ssh?.hostKeys).toHaveLength(3);
    expect(await user.authLog()).toContain(`Accepted publickey for ${user.name}`);
  });

  it("answers each SSH mistake with its own refusal, and writes nothing", async () => {
    const fixture = await enrol();
    const publicKey = await ensureKey(fixture);
    const hostKey = (await refusalOf(await connect(fixture, login("nobody")))).details.fingerprint as string;
    const confirmed = (sshUser: string, overrides: Record<string, unknown> = {}, ssh: Record<string, unknown> = {}) =>
      login(sshUser, overrides, { host_key: hostKey, ...ssh });

    // Our key's line removed.
    const bare = await createBastionUser();
    users.push(bare);
    expect(await refusalOf(await connect(fixture, confirmed(bare.name)))).toMatchObject({ status: 409, reason: "ssh_key_refused" });

    // A `permitopen` for another port: reason 1.
    const wrongPermit = await bastionUser(publicKey, { host: BASTION_CUSTOMER_DATABASE.host, port: 5433 });
    expect(await refusalOf(await connect(fixture, confirmed(wrongPermit.name)))).toMatchObject({ status: 409, reason: "ssh_forward_denied" });

    // A port nothing listens on behind the bastion: reason 2.
    const closedBehind = await bastionUser(publicKey, { host: BASTION_CUSTOMER_DATABASE.host, port: 5999 });
    expect(await refusalOf(await connect(fixture, confirmed(closedBehind.name, { port: 5999 })))).toMatchObject({
      status: 409,
      reason: "ssh_target_unreachable",
    });

    // A bastion port nothing listens on.
    expect(await refusalOf(await connect(fixture, confirmed(bare.name, {}, { port: await closedLoopbackPort() })))).toMatchObject({
      status: 409,
      reason: "ssh_unreachable",
    });

    const rows = await schema.query("select 1 from connections where vault_id = $1", [fixture.scope.vaultId]);
    expect(rows.rows).toHaveLength(0);
  });

  it("answers host_refused when the guard refuses the bastion's address", async () => {
    const fixture = await enrol();

    expect(await refusalOf(await connect(fixture, login("nobody", {}, { host: "10.1.2.3" })))).toMatchObject({ status: 409, reason: "host_refused" });
  });

  it("takes No TLS inside a tunnel, and answers tls_unavailable from a server without TLS behind it", async () => {
    const fixture = await enrol();
    const publicKey = await ensureKey(fixture);
    const user = await bastionUser(publicKey);

    const id = await connectConfirmed(fixture, login(user.name, { tls: { mode: "off" } }));
    expect(id).toBeTruthy();

    const plain = await bastionUser(publicKey, BASTION_PLAIN_DATABASE);
    const hostKey = (await refusalOf(await connect(fixture, login(plain.name)))).details.fingerprint as string;
    const verifying = login(plain.name, { host: BASTION_PLAIN_DATABASE.host, port: BASTION_PLAIN_DATABASE.port, tls: { mode: "verify-full" } }, { host_key: hostKey });
    expect(await refusalOf(await connect(fixture, verifying))).toMatchObject({ status: 409, reason: "tls_unavailable" });
  });

  it("answers a wrong CA through the tunnel as tls_untrusted, not as a lost connection", async () => {
    const fixture = await enrol();
    const user = await bastionUser(await ensureKey(fixture));
    const hostKey = (await refusalOf(await connect(fixture, login(user.name)))).details.fingerprint as string;
    const stranger = mintCertificateAuthority("Stranger Bastion Test CA");

    const refused = await refusalOf(await connect(fixture, login(user.name, { tls: { mode: "verify-ca", ca: stranger.certificate } }, { host_key: hostKey })));

    expect(refused).toMatchObject({ status: 409, reason: "tls_untrusted" });
  });

  it("keeps the old key working after a regenerate, and refuses it once retired", async () => {
    const fixture = await enrol();
    const oldKey = await ensureKey(fixture);
    const user = await bastionUser(oldKey);
    const connectionId = await connectConfirmed(fixture, login(user.name));

    const rotated = ensuredVaultSshKeysResponseSchema.parse(await (await asBrowser(fixture, "POST", `${KEY_PATH}/regenerate`)).json());
    expect(rotated.previous?.public_key).toBe(oldKey);
    // The bastion still holds only the old line: `previous` is offered after `current`.
    const edited = await edit(fixture, connectionId, {});
    expect(edited.status, await edited.clone().text()).toBe(200);

    expect((await asBrowser(fixture, "DELETE", `${KEY_PATH}/previous`)).status).toBe(204);
    expect(await refusalOf(await edit(fixture, connectionId, {}))).toMatchObject({ status: 409, reason: "ssh_key_refused" });
  });

  it("changes the SSH user in place: a user without our line is refused and nothing is written", async () => {
    const fixture = await enrol();
    const publicKey = await ensureKey(fixture);
    const user = await bastionUser(publicKey);
    const connectionId = await connectConfirmed(fixture, login(user.name));
    const other = await bastionUser(publicKey);
    const bare = await createBastionUser();
    users.push(bare);

    expect(await refusalOf(await edit(fixture, connectionId, { ssh_user: bare.name }))).toMatchObject({ status: 409, reason: "ssh_key_refused" });
    expect((await storedDocument(fixture, connectionId)).ssh?.user).toBe(user.name);

    expect((await edit(fixture, connectionId, { ssh_user: other.name })).status).toBe(200);
    expect((await storedDocument(fixture, connectionId)).ssh?.user).toBe(other.name);
  });

  it("puts a Connection whose bastion was re-keyed on needs_reconnect; the edit shows the new key, changed, and re-pins it", async () => {
    const fixture = await enrol();
    const user = await bastionUser(await ensureKey(fixture));
    const instance = await startBastionInstance();
    try {
      const connectionId = await connectConfirmed(fixture, login(user.name, {}, { host: instance.host, port: instance.port }));
      const before = await instance.hostKeys();
      expect(new Set((await storedDocument(fixture, connectionId)).ssh?.hostKeys.map((key) => key.fingerprint))).toEqual(
        new Set(before.map((key) => key.fingerprint)),
      );

      await instance.rekey();
      const after = await instance.hostKeys();

      // What a read meets at its door onto the stored document — and the read itself, which the
      // classifier (§12.1: `ssh`, `host_key_changed` → needsReconnect) ends.
      expect(await readFailureOf(fixture, connectionId)).toMatchObject({ stage: "ssh", code: "host_key_changed" });
      expect((await asBrowser(fixture, "PUT", `/api/dashboard/connections/${connectionId}/config`, { config: { row_limit: 5000, selection: ["public.orders"], node_settings: [] } })).status).toBe(200);
      const at = new Date(Date.now() + 16 * 60_000);
      await api.app.get(PulseService).pulse(fixture.scope, { manifestVersion: null }, at);
      expect(await readVault(api.app.get(RefreshService), fixture.scope, at)).toMatchObject({ kind: "refreshed", failedReads: 1 });
      expect(await stateOf(fixture, connectionId)).toBe("needs_reconnect");

      const refused = await refusalOf(await edit(fixture, connectionId, {}));
      expect(refused).toMatchObject({ status: 409, reason: "ssh_host_key_unconfirmed" });
      const shown = sshHostKeyUnconfirmedDetailsSchema.parse(refused.details);
      expect(shown.changed).toBe(true);
      expect(after).toContainEqual({ type: shown.key_type, fingerprint: shown.fingerprint });
      expect(await stateOf(fixture, connectionId)).toBe("needs_reconnect");

      const trusted = await edit(fixture, connectionId, { ssh_host_key: shown.fingerprint });
      expect(trusted.status, await trusted.clone().text()).toBe(200);
      expect(await stateOf(fixture, connectionId)).toBe("active");
      expect(new Set((await storedDocument(fixture, connectionId)).ssh?.hostKeys.map((key) => key.fingerprint))).toEqual(
        new Set(after.map((key) => key.fingerprint)),
      );
    } finally {
      await instance.close();
    }
  });

  it("reads a tunnelled Connection into a folder named after the SSH host", async () => {
    const fixture = await enrol();
    const user = await bastionUser(await ensureKey(fixture));
    const connectionId = await connectConfirmed(fixture, login(user.name));
    expect((await asBrowser(fixture, "PUT", `/api/dashboard/connections/${connectionId}/config`, { config: { row_limit: 5000, selection: ["public.orders"], node_settings: [] } })).status).toBe(200);

    const at = new Date(Date.now() + 16 * 60_000);
    await api.app.get(PulseService).pulse(fixture.scope, { manifestVersion: null }, at);
    const result = await readVault(api.app.get(RefreshService), fixture.scope, at);
    expect(result).toMatchObject({ kind: "refreshed", failedReads: 0 });

    const { host, port } = bastionAddress();
    const account = `ssh://${host}:${port}/customer-postgres:5432/${customer.database}`;
    const folder = `postgres/${customer.database}@${host}__${createHash("sha256").update(account).digest("hex").slice(0, 8)}/`;
    const { rows } = await schema.query<{ path: string }>("select path from manifest_files where vault_id = $1 order by path", [fixture.scope.vaultId]);
    expect(rows.map((row) => row.path)).toEqual([`${folder}public.orders.csv`, `${folder}public.orders.md`]);
  });

  describe("the adapter through the bastion", () => {
    /** A SQL session through the app's own tunnel openers, bound to the Vault, with `ssh.hostKeys` pinned. */
    const session = (fixture: TestAccountFixture, sshUser: string, hostKeys: readonly { type: string; fingerprint: string }[], tls: DirectConnDocument["tls"]) => {
      const controller = new AbortController();
      aborts.push(controller);
      const access = pastedAccess(DIRECT_CONN, {
        host: BASTION_CUSTOMER_DATABASE.host,
        port: BASTION_CUSTOMER_DATABASE.port,
        database: customer.database,
        user: customer.user,
        password: customer.password,
        tls,
        ssh: { host: bastionAddress().host, port: bastionAddress().port, user: sshUser, hostKeys },
      });
      if (access.kind !== "sql") throw new Error("directConn answered an HTTP access");
      return new SessionSqlTransport({
        access,
        guard: api.app.get<OutboundAddressGuard>(OUTBOUND_ADDRESS_GUARD),
        tunnel: api.app.get<TunnelOpeners>(TUNNEL_OPENERS).forSession(fixture.scope),
        signal: controller.signal,
      });
    };

    it("negotiates rsa-sha2-* on a dial whose pinned set holds only the RSA key", async () => {
      const fixture = await enrol();
      const user = await bastionUser(await ensureKey(fixture));
      const rsa = (await bastionHostKeys()).filter((key) => key.type === "ssh-rsa");
      expect(rsa).toHaveLength(1);

      const rows = await session(fixture, user.name, rsa, { mode: "verify-ca", ca: customer.ca }).query(sql`SELECT current_user AS who`);

      expect(rows).toEqual([{ who: customer.user }]);
    });

    it("carries TLS through the tunnel, and No TLS as plaintext inside it", async () => {
      const fixture = await enrol();
      const user = await bastionUser(await ensureKey(fixture));
      const pinned = await bastionHostKeys();
      const ssl = sql`SELECT ssl::text AS ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()`;

      expect(await session(fixture, user.name, pinned, { mode: "verify-ca", ca: customer.ca }).query(ssl)).toEqual([{ ssl: "true" }]);
      expect(await session(fixture, user.name, pinned, { mode: "off" }).query(ssl)).toEqual([{ ssl: "false" }]);
    });

    it("fails a wrong CA at stage tls with the certificate's code", async () => {
      const fixture = await enrol();
      const user = await bastionUser(await ensureKey(fixture));
      const stranger = mintCertificateAuthority("Stranger Adapter Test CA");

      const thrown = await session(fixture, user.name, await bastionHostKeys(), { mode: "verify-ca", ca: stranger.certificate })
        .query(sql`SELECT 1`)
        .catch((error: unknown) => error);

      expect(thrown).toBeInstanceOf(SqlFailure);
      expect(thrown).toMatchObject({ stage: "tls", code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" });
    });
  });

  describe("the line the form suggests, on this bastion", () => {
    it("lets the key forward to the database and nowhere else, and refuses a shell, a command and SFTP", async () => {
      const pair = testKeyPair("rsa");
      const user = await bastionUser(pair.publicKey);
      const client = new Client();
      await new Promise<void>((resolve, reject) => {
        client.once("ready", () => resolve());
        client.once("error", reject);
        client.connect({ ...bastionAddress(), username: user.name, privateKey: pair.privateKey, hostVerifier: () => true });
      });
      client.on("error", () => undefined);
      try {
        const forward = (port: number) =>
          new Promise<unknown>((resolve) =>
            client.forwardOut("127.0.0.1", 0, BASTION_CUSTOMER_DATABASE.host, port, (error, channel) => {
              channel?.destroy();
              resolve(error ? (error as { reason?: unknown }).reason : "open");
            }),
          );
        expect(await forward(BASTION_CUSTOMER_DATABASE.port)).toBe("open");
        expect(await forward(5433)).toBe(1);

        const command = await new Promise<{ code: number | null; output: string }>((resolve, reject) =>
          client.exec("id", (error, channel) => {
            if (error) return reject(error);
            let output = "";
            channel.on("data", (chunk: Buffer) => (output += chunk.toString()));
            channel.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
            channel.on("close", (code: number | null) => resolve({ code, output }));
          }),
        );
        expect(command).toEqual({ code: 1, output: "" });

        const shell = await new Promise<unknown>((resolve) =>
          client.shell({ term: "xterm" }, (error, channel) => {
            if (error) return resolve("refused");
            channel.on("close", (code: number | null) => resolve(code));
          }),
        );
        expect(["refused", 1]).toContain(shell);

        const sftp = await new Promise<unknown>((resolve) => client.sftp((error) => resolve(error ? "refused" : "open")));
        expect(sftp).toBe("refused");
      } finally {
        client.end();
      }
    });
  });

  it("ensures the Vault's key itself before dialling, for a create that skipped the form's call", async () => {
    const fixture = await enrol();
    const before = vaultSshKeysResponseSchema.parse(await (await asBrowser(fixture, "GET", KEY_PATH)).json());
    expect(before.current).toBeNull();

    const first = await refusalOf(await connect(fixture, login("nobody")));

    expect(first.reason).toBe("ssh_host_key_unconfirmed");
    const after = vaultSshKeysResponseSchema.parse(await (await asBrowser(fixture, "GET", KEY_PATH)).json());
    expect(after.current).not.toBeNull();
  });
});
