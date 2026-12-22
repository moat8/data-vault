import { connectDatabaseResponseSchema } from "@moat8/contract";
import pgModule from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SourceRuntime, type SourceReadOutcome } from "../../src/modules/ingestion/source-runtime.js";
import { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { quickLadder, runtimeFrom, readVault } from "../support/bounded-refresh.js";
import { logsDuring } from "../support/captured-logs.js";
import { CUSTOMER_GUARD_ALLOW, type CustomerDatabase, createCustomerDatabase, customerServerUrl } from "../support/customer-database.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeCustomerDatabase } from "../support/describe-integration.js";
import { readStoring } from "../support/stored-read.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { mintCertificateAuthority } from "../support/mint-certificate.js";
import { type SwitchingProxy, startupCapturingServer, switchingProxy } from "../support/postgres-stubs.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";

const { Client, escapeIdentifier, escapeLiteral } = pgModule;

/**
 * **Every failure lands on the right side**  — the failures §12's tables name, reproduced against the customer PostgreSQL through the real
 * Source and the real runtime, each landing the outcome the tables give it, with the Connection's state
 * following: `needs_reconnect` only for *can't get in*.
 *
 * - **Per relation**: a relation's statement fails, it is skipped with one warn line naming it
 *   and the reason, and every other relation lands — through `RefreshService`, the path a pulse takes.
 * - **Read-wide**: *can't get in* (`28P01`, `28000`, `3D000`, a certificate the CA does not
 *   trust) moves the Connection, through `RefreshService`; *can't reach it* (a refused host, a reset
 *   during startup) and *their server is short* (`53300`) fail the read and leave it `active`. Those
 *   three ride the retry ladder and the bucket pause, so they run through a `SourceRuntime` built from
 *   the booted app's own parts with a ladder of three rungs at no delay and a budget on a clock a pause
 *   advances in one hop — a real `throttled` pauses the route's bucket for a minute, and five of them
 *   are five minutes of a test.
 *
 * Stand-ins, each for a moment a shared server must not be put through:
 *
 * - **`57P01` from a fast restart** is `pg_terminate_backend` on our own backend mid-COPY: the FATAL a
 *   fast shutdown sends every backend, without restarting a server other suites are using.
 * - **`57014` under a test-sized `statement_timeout`** is `pg_cancel_backend` on our own backend after
 *   300 ms: the server's cancel, the same SQLSTATE and the same surviving session. The pinned
 *   `SET LOCAL statement_timeout = 60s` outranks any role or database setting (and a function's `SET`
 *   clause does not re-arm the running statement's timer), so a real one would cost 60 s a pass;
 *   `integration/sql-adapter.test.ts` pins the 60 s itself.
 *
 * What it cannot prove: a pooler (`08P01`). a full disk or memory (`53100`. the decision table (`postgres-classifier.test.ts`) holds
 * those.
 */

const DATABASE_PATH = "/api/dashboard/connections/database";
const MINUTE = 60_000;
/** A value only the customer's tables hold: a log line that prints it has printed a value. */
const CELL = "cell-value-9f3e1c";

interface Login {
  readonly user: string;
  readonly password: string;
}

interface Connected {
  readonly fixture: TestAccountFixture;
  readonly connectionId: string;
}

describeCustomerDatabase("PostgreSQL: every failure lands on the right side", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let customer: CustomerDatabase;
  let refresh: RefreshService;
  let pulses: PulseService;
  let clock = Date.now();
  const roles: string[] = [];
  const databases: string[] = [];
  const proxies: SwitchingProxy[] = [];

  beforeAll(async () => {
    customer = await createCustomerDatabase();
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { OUTBOUND_GUARD_ALLOW: CUSTOMER_GUARD_ALLOW.join(",") } });
    refresh = api.app.get(RefreshService);
    pulses = api.app.get(PulseService);
  }, 60_000);

  afterAll(async () => {
    await api?.close();
    await google?.close();
    for (const proxy of proxies) await proxy.close().catch(() => undefined);
    await withServer(async (server) => {
      for (const database of databases) await server.query(`DROP DATABASE IF EXISTS ${escapeIdentifier(database)} WITH (FORCE)`);
    }).catch(() => undefined);
    // This file's roles before the database their grants live in; the abandoned-run sweep finds any
    // left behind by the customer database's prefix.
    for (const role of roles) {
      await customer?.admin(`DROP OWNED BY ${escapeIdentifier(role)}`).catch(() => undefined);
      await customer?.admin(`DROP ROLE IF EXISTS ${escapeIdentifier(role)}`).catch(() => undefined);
    }
    await customer?.drop();
  });

  // ── Harness ─────────────────────────────────────────────────────────────────────────────────────────

  /** A superuser client of this file's own, on `database` (the server's own by default). */
  async function withServer<T>(use: (client: pgModule.Client) => Promise<T>, database?: string): Promise<T> {
    const url = new URL(customerServerUrl());
    if (database !== undefined) url.pathname = `/${database}`;
    const client = new Client({ connectionString: url.toString(), ssl: false });
    client.on("error", () => undefined);
    await client.connect();
    try {
      return await use(client);
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  function asBrowser(fixture: TestAccountFixture, method: string, path: string, body?: unknown): Promise<Response> {
    const headers: Record<string, string> = {
      origin: TEST_PUBLIC_ORIGIN,
      cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
    };
    if (fixture.browser.vault) headers["x-moat8-vault"] = fixture.browser.vault;
    if (fixture.browser.csrf) headers[CSRF_HEADER] = fixture.browser.csrf;
    if (body !== undefined) headers["content-type"] = "application/json";
    return fetch(`${api.baseUrl}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }

  /** A Vault with one active PostgreSQL Connection, made through the route a browser uses. */
  async function aConnection(options: {
    readonly selection: readonly string[];
    readonly login?: Login;
    readonly port?: number;
    readonly database?: string;
  }): Promise<Connected> {
    api.resetRegistrationLimit();
    const fixture = await createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `postgres-failures-${newUuidV7()}`, email: `postgres-failures-${newUuidV7()}@example.com` },
    });
    const login = options.login ?? { user: customer.user, password: customer.password };
    const created = await asBrowser(fixture, "POST", DATABASE_PATH, {
      source_type: "postgres",
      config: { selection: options.selection },
      database: {
        host: customer.host,
        port: options.port ?? customer.port,
        name: options.database ?? customer.database,
        user: login.user,
        password: login.password,
        tls: { mode: "verify-full", ca: customer.ca },
      },
    });
    const text = await created.text();
    expect(created.status, text).toBe(201);
    return { fixture, connectionId: connectDatabaseResponseSchema.parse(JSON.parse(text)).connection_id };
  }

  /** One refresh, sixteen minutes after the last (`minReadInterval`'s floor is real here too). */
  async function read(connected: Connected): Promise<{ readonly failedReads: number; readonly logs: string }> {
    clock += 16 * MINUTE;
    const at = new Date(clock);
    await pulses.pulse(connected.fixture.scope, { manifestVersion: null }, at);
    const { result, logs } = await logsDuring(() => readVault(refresh, connected.fixture.scope, at));
    if (result.kind !== "refreshed") throw new Error(`the refresh did not run: ${result.kind}`);
    return { failedReads: result.failedReads, logs };
  }

  async function readCleanly(connected: Connected): Promise<string> {
    const { failedReads, logs } = await read(connected);
    expect(failedReads, logs).toBe(0);
    return logs;
  }

  /**
   * **A `SourceRuntime` from the booted app's own parts, with a quick ladder** — for the read-wide
   * `retry` and `throttled` cases, whose real ladder and minute-long bucket pause a test cannot wait
   * out. Only the retry policy's numbers and the budget's clock differ from the booted one.
   */
  const quickLadderRuntime = (): SourceRuntime => runtimeFrom(api.app, quickLadder());

  async function readThrough(runtime: SourceRuntime, connected: Connected): Promise<{ outcome: SourceReadOutcome; logs: string }> {
    const { result, logs } = await logsDuring(() => readStoring(runtime, connected.fixture.scope, { connectionId: connected.connectionId }));
    return { outcome: result, logs };
  }

  async function stateOf(connected: Connected): Promise<string | undefined> {
    const { rows } = await schema.query<{ state: string }>("select state from connections where id = $1", [connected.connectionId]);
    return rows[0]?.state;
  }

  /** The landed files, as `<source_object_id> <kind>` → version. */
  async function landed(connected: Connected): Promise<Map<string, string | null>> {
    const { rows } = await schema.query<{ source_object_id: string; kind: string; source_version: string | null }>(
      "select source_object_id, kind, source_version from manifest_files where vault_id = $1",
      [connected.fixture.scope.vaultId],
    );
    return new Map(rows.map((row) => [`${row.source_object_id} ${row.kind}`, row.source_version]));
  }

  /** A schema of the scenario's own, readable by the customer role, with what `body` creates in it. */
  async function aSchema(name: string, body: string, reader = customer.user): Promise<void> {
    const to = escapeIdentifier(reader);
    await customer.admin(`CREATE SCHEMA ${name}; SET search_path = ${name}; ${body}; RESET search_path;
      GRANT USAGE ON SCHEMA ${name} TO ${to}; GRANT SELECT ON ALL TABLES IN SCHEMA ${name} TO ${to};`);
  }

  /** A login role of this file's own, allowed into the customer database, so its settings touch nobody else. */
  async function ownRole(): Promise<Login> {
    const user = `${customer.database}_f${roles.length + 1}`;
    const password = `failures 'q' "d" \\ ${newUuidV7().slice(-12)}`;
    roles.push(user);
    await customer.admin(`CREATE ROLE ${escapeIdentifier(user)} LOGIN PASSWORD ${escapeLiteral(password)}`);
    await customer.admin(`GRANT CONNECT ON DATABASE ${escapeIdentifier(customer.database)} TO ${escapeIdentifier(user)}`);
    return { user, password };
  }

  /**
   * **A watchdog over this file's own backends** — polls `pg_stat_activity` for a backend of `user`
   * whose statement matches `query` and has run (or waited) for `after`, and acts on it: cancels the
   * statement, terminates the backend, or runs `act`. `once` stops after the first.
   */
  function watchdog(options: {
    readonly user: string;
    readonly query: string;
    readonly after?: string;
    readonly waitingOnALock?: boolean;
    readonly act: "cancel" | "terminate" | ((pid: number) => Promise<void>);
    readonly once?: boolean;
  }): { stop(): Promise<number> } {
    let stopped = false;
    let acted = 0;
    const running = withServer(async (server) => {
      while (!stopped) {
        const { rows } = await server.query<{ pid: number }>(
          `SELECT pid FROM pg_stat_activity
            WHERE usename = $1 AND application_name = 'moat8-data-vault' AND state = 'active'
              AND query ILIKE $2 AND now() - query_start > $3::interval
              AND ($4::boolean IS FALSE OR wait_event_type = 'Lock')`,
          [options.user, options.query, options.after ?? "0", options.waitingOnALock ?? false],
        );
        for (const { pid } of options.once ? rows.slice(0, 1) : rows) {
          if (options.act === "cancel") await server.query("SELECT pg_cancel_backend($1)", [pid]);
          else if (options.act === "terminate") await server.query("SELECT pg_terminate_backend($1)", [pid]);
          else await options.act(pid);
          acted += 1;
        }
        if (options.once && acted > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    });
    // Kept, never left unhandled: a watchdog that could not connect fails the test at `stop()`.
    const outcome = running.then(
      () => undefined,
      (error: unknown) => error,
    );
    return {
      stop: async () => {
        stopped = true;
        const failed = await outcome;
        if (failed !== undefined) throw failed;
        return acted;
      },
    };
  }

  /** `run` with `dog` watching, and how many times it acted — asserted after, so a read's own failure shows first. */
  async function watched<T>(dog: { stop(): Promise<number> }, run: () => Promise<T>): Promise<{ result: T; acted: number }> {
    let result: T;
    try {
      result = await run();
    } catch (error) {
      await dog.stop().catch(() => undefined);
      throw error;
    }
    return { result, acted: await dog.stop() };
  }

  /** No value, password, host or login in a log line (§12.4). A relation's name may appear: it is its id. */
  function expectNothingPrivate(logs: string, login: Login = customer): void {
    expect(logs).not.toContain(CELL);
    expect(logs).not.toContain(login.password);
    expect(logs).not.toContain(login.user);
    expect(logs).not.toContain(customer.host);
  }

  // ── §12.2: per relation ────────────────────────────────────────────────────────────────────────────

  describe("§12.2 — a relation's statement failure skips that relation, and the rest land", () => {
    it("lands every other relation, every pass, beside one that always fails; one warn line names it and the reason (§12.3, §12.4)", async () => {
      await aSchema(
        "s_always",
        `CREATE TABLE fine (id int PRIMARY KEY, v text); INSERT INTO fine VALUES (1, '${CELL}');
         CREATE TABLE also_fine (id int PRIMARY KEY); INSERT INTO also_fine VALUES (1);
         -- A view whose every row raises: class 22, every pass.
         CREATE VIEW broken AS SELECT id, 1 / (id - id) AS boom FROM s_always.fine`,
      );
      const connected = await aConnection({ selection: ["s_always"] });

      for (const pass of [1, 2]) {
        if (pass === 2) await customer.admin(`UPDATE s_always.fine SET v = '${CELL}-2'`);
        const before = await landed(connected);
        const logs = await readCleanly(connected);
        const after = await landed(connected);

        expect(after.get("s_always.fine postgresRows"), `pass ${pass}`).toBeDefined();
        expect(after.get("s_always.fine postgresRows"), `pass ${pass}: the change landed`).not.toBe(before.get("s_always.fine postgresRows"));
        expect(after.get("s_always.also_fine postgresRows"), `pass ${pass}`).toBeDefined();
        expect(after.has("s_always.broken postgresRows"), `pass ${pass}`).toBe(false);
        expect(logs).toMatch(/skipped postgresRows s_always\.broken \(retry\): pg:statement:22012/);
        expectNothingPrivate(logs);
      }
      expect(await stateOf(connected)).toBe("active");
    }, 60_000);

    it("42501 — a grant revoked since the listing: itemGone, skipped, its files kept while listed", async () => {
      await aSchema(
        "s_grant",
        `CREATE TABLE base (id int PRIMARY KEY, v text); INSERT INTO base VALUES (1, '${CELL}');
         CREATE TABLE other (id int PRIMARY KEY); INSERT INTO other VALUES (1);
         -- Listed on the view's own grant; read through the base table's, with the reader's rights.
         CREATE VIEW through WITH (security_invoker = true) AS SELECT id, v FROM s_grant.base`,
      );
      const connected = await aConnection({ selection: ["s_grant"] });
      await readCleanly(connected);
      const before = await landed(connected);
      expect(before.get("s_grant.through postgresRows")).toBeDefined();

      await customer.admin(`REVOKE SELECT ON s_grant.base FROM ${escapeIdentifier(customer.user)}`);
      await customer.admin("INSERT INTO s_grant.other VALUES (2)");
      const logs = await readCleanly(connected);
      const after = await landed(connected);

      expect(logs).toMatch(/skipped postgresRows s_grant\.through \(itemGone\): pg:statement:42501/);
      // Kept, at the version it landed under: the census still names it, and under a census only the
      // listing's absence deletes.
      expect(after.get("s_grant.through postgresRows")).toBe(before.get("s_grant.through postgresRows"));
      expect(after.get("s_grant.other postgresRows")).not.toBe(before.get("s_grant.other postgresRows"));
      expect(await stateOf(connected)).toBe("active");
      expectNothingPrivate(logs);
    }, 60_000);

    it("57014 — our statement cancelled: retry, skipped, and the rest land", async () => {
      await aSchema(
        "s_slow",
        `CREATE TABLE quick (id int PRIMARY KEY); INSERT INTO quick VALUES (1);
         CREATE VIEW dawdle AS SELECT q.id FROM s_slow.quick q, pg_sleep(3)`,
      );
      const connected = await aConnection({ selection: ["s_slow"] });
      // Every statement on the view, as a real timeout would: the census's version statement (the
      // relation is then `unread:57014`), the COPY and the summary's count.
      const dog = watchdog({ user: customer.user, query: "%dawdle%", after: "300 milliseconds", act: "cancel" });
      const { result: logs, acted } = await watched(dog, () => readCleanly(connected));

      expect(acted).toBeGreaterThanOrEqual(3);
      expect(logs).toMatch(/skipped postgresRows s_slow\.dawdle \(retry\): pg:statement:57014/);
      expect((await landed(connected)).get("s_slow.quick postgresRows")).toBeDefined();
      expect(await stateOf(connected)).toBe("active");
      expectNothingPrivate(logs);
    }, 60_000);

    it("55P03 — behind their ACCESS EXCLUSIVE: our lock timeout, retry, skipped, and the rest land", async () => {
      await aSchema(
        "s_lock",
        "CREATE TABLE held (id int PRIMARY KEY); INSERT INTO held VALUES (1); CREATE TABLE free (id int PRIMARY KEY); INSERT INTO free VALUES (1)",
      );
      const connected = await aConnection({ selection: ["s_lock"] });
      const logs = await withServer(async (holder) => {
        await holder.query("BEGIN");
        await holder.query("LOCK TABLE s_lock.held IN ACCESS EXCLUSIVE MODE");
        try {
          return await readCleanly(connected);
        } finally {
          await holder.query("ROLLBACK");
        }
      }, customer.database);

      expect(logs).toMatch(/skipped postgresRows s_lock\.held \(retry\): pg:statement:55P03/);
      expect((await landed(connected)).get("s_lock.free postgresRows")).toBeDefined();
      expect(await stateOf(connected)).toBe("active");
      expectNothingPrivate(logs);
    }, 90_000);

    it("57P01 mid-read (our backend terminated, as a fast restart does): retry, skipped, the next relation reopens and lands", async () => {
      await aSchema(
        "s_restart",
        `CREATE TABLE after_it (id int PRIMARY KEY); INSERT INTO after_it VALUES (1);
         CREATE TABLE zz_last (id int PRIMARY KEY); INSERT INTO zz_last VALUES (1);
         CREATE VIEW cut AS SELECT a.id FROM s_restart.after_it a, pg_sleep(1)`,
      );
      const connected = await aConnection({ selection: ["s_restart"] });
      // Only the COPY: a version statement terminated would throw the census read-wide (§10.3).
      const dog = watchdog({ user: customer.user, query: "COPY%cut%", after: "200 milliseconds", act: "terminate", once: true });
      const { result: logs, acted } = await watched(dog, () => readCleanly(connected));

      expect(acted).toBe(1);
      expect(logs).toMatch(/skipped postgresRows s_restart\.cut \(retry\): pg:statement:57P01/);
      const files = await landed(connected);
      expect(files.get("s_restart.after_it postgresRows")).toBeDefined();
      expect(files.get("s_restart.zz_last postgresRows")).toBeDefined();
      expect(await stateOf(connected)).toBe("active");

      // The next pass asks again, and the relation lands.
      await readCleanly(connected);
      expect((await landed(connected)).get("s_restart.cut postgresRows")).toBeDefined();
    }, 60_000);

    it("57P01 during the census (unwrapped): read-wide retry, and the ladder's next attempt lands everything (§10.3)", async () => {
      await aSchema(
        "s_census_cut",
        `CREATE TABLE plain (id int PRIMARY KEY); INSERT INTO plain VALUES (1);
         CREATE VIEW rewind AS SELECT p.id FROM s_census_cut.plain p, pg_sleep(1)`,
      );
      const connected = await aConnection({ selection: ["s_census_cut"] });
      // The first statement to name the view is its version statement, in the census: marking every
      // remaining relation unread over a lost connection would fetch and fail each of them, so it throws.
      const dog = watchdog({ user: customer.user, query: "%rewind%", after: "200 milliseconds", act: "terminate", once: true });
      const { result: logs, acted } = await watched(dog, () => readCleanly(connected));

      expect(acted).toBe(1);
      expect(logs).toMatch(/attempt 1 ended retry .* pg:statement:57P01/);
      expect(logs).not.toContain("skipped postgres");
      const files = await landed(connected);
      expect(files.get("s_census_cut.rewind postgresRows")).toBeDefined();
      expect(files.get("s_census_cut.plain postgresRows")).toBeDefined();
      expect(await stateOf(connected)).toBe("active");
      expectNothingPrivate(logs);
    }, 60_000);
  });

  // ── §12.1: read-wide ───────────────────────────────────────────────────────────────────────────────

  describe("§12.1 — can't get in moves the Connection; can't reach it keeps trying", () => {
    /** A Connection as `login`, onto a schema that role can read, read once cleanly. */
    async function aReadConnection(login: Login, name: string, database?: string): Promise<Connected> {
      if (database === undefined) await aSchema(name, `CREATE TABLE t (id int PRIMARY KEY, v text); INSERT INTO t VALUES (1, '${CELL}')`, login.user);
      const connected = await aConnection({ selection: [name], login, ...(database === undefined ? {} : { database }) });
      await readCleanly(connected);
      return connected;
    }

    async function expectNeedsReconnect(connected: Connected, reason: string, login: Login): Promise<void> {
      const { logs } = await read(connected);
      expect(logs).toContain(`connection ${connected.connectionId} needs reconnect: ${reason}`);
      expect(await stateOf(connected)).toBe("needs_reconnect");
      expectNothingPrivate(logs, login);
    }

    it("28P01 — the password rotated on the server: credentialStale, and needs_reconnect (directConn is not renewable)", async () => {
      const login = await ownRole();
      const connected = await aReadConnection(login, "s_rotated");
      await customer.admin(`ALTER ROLE ${escapeIdentifier(login.user)} PASSWORD ${escapeLiteral(`rotated 'q' ${newUuidV7()}`)}`);

      await expectNeedsReconnect(connected, "pg:auth:28P01", login);
    }, 60_000);

    it("a TLS failure — the server now presents a certificate the pasted CA does not trust: needs_reconnect", async () => {
      const proxy = await switchingProxy(customer.port);
      proxies.push(proxy);
      await aSchema("s_tls", "CREATE TABLE t (id int PRIMARY KEY); INSERT INTO t VALUES (1)");
      const connected = await aConnection({ selection: ["s_tls"], port: proxy.port });
      await readCleanly(connected);

      // Same route, another server behind it: its certificate chains to a CA nobody pasted.
      const stranger = mintCertificateAuthority("A CA nobody pasted").issue({ commonName: "db.test", subjectAltNames: ["IP:127.0.0.1"] });
      const impostor = await startupCapturingServer(stranger);
      proxy.forwardTo(impostor.port);
      try {
        await expectNeedsReconnect(connected, "pg:tls:UNABLE_TO_VERIFY_LEAF_SIGNATURE", customer);
      } finally {
        await impostor.close();
      }
      expect(impostor.accepted()).toBe(false);
    }, 60_000);

    it("a refused host: retry on the ladder, the read fails, and the Connection stays active", async () => {
      const proxy = await switchingProxy(customer.port);
      proxies.push(proxy);
      await aSchema("s_refused", "CREATE TABLE t (id int PRIMARY KEY); INSERT INTO t VALUES (1)");
      const connected = await aConnection({ selection: ["s_refused"], port: proxy.port });
      await readCleanly(connected);

      await proxy.close();
      const { outcome, logs } = await readThrough(quickLadderRuntime(), connected);

      expect(outcome.enumeration.result).toMatchObject({ outcome: "failed", kind: "retry", reason: "pg:connect:ECONNREFUSED" });
      expect(await stateOf(connected)).toBe("active");
      expectNothingPrivate(logs);
    }, 60_000);

    it("a reset during startup (a pooler dropping us): retry, and the Connection stays active (§17 C46)", async () => {
      const proxy = await switchingProxy(customer.port);
      proxies.push(proxy);
      await aSchema("s_reset", "CREATE TABLE t (id int PRIMARY KEY); INSERT INTO t VALUES (1)");
      const connected = await aConnection({ selection: ["s_reset"], port: proxy.port });
      await readCleanly(connected);

      proxy.resetEach();
      const { outcome, logs } = await readThrough(quickLadderRuntime(), connected);

      expect(outcome.enumeration.result).toMatchObject({ outcome: "failed", kind: "retry", reason: "pg:auth:ECONNRESET" });
      expect(await stateOf(connected)).toBe("active");
      expectNothingPrivate(logs);
    }, 60_000);

    it("53300 — the role's CONNECTION LIMIT is reached: throttled, the read fails, and the Connection stays active", async () => {
      const login = await ownRole();
      const connected = await aReadConnection(login, "s_limit");
      await customer.admin(`ALTER ROLE ${escapeIdentifier(login.user)} CONNECTION LIMIT 0`);

      const { outcome, logs } = await readThrough(quickLadderRuntime(), connected);

      expect(outcome.enumeration.result).toMatchObject({ outcome: "failed", kind: "throttled", reason: "pg:auth:53300" });
      expect(await stateOf(connected)).toBe("active");
      expectNothingPrivate(logs, login);
    }, 60_000);
  });
});
