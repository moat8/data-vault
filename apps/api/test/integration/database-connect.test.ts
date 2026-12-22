import { type Server, createServer } from "node:net";
import { connectDatabaseResponseSchema, connectionSchema, dashboardConnectionsResponseSchema, rateLimitedDetailsSchema } from "@moat8/contract";
import { ConfigService } from "../../src/platform/config/config.service.js";
import { refreshJobsFor } from "../support/queue.js";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { AnalyticsService } from "../../src/platform/analytics/analytics.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { logsDuring } from "../support/captured-logs.js";
import { CUSTOMER_GUARD_ALLOW, type CustomerDatabase, createCustomerDatabase } from "../support/customer-database.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeCustomerDatabase } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **A database connects directly**  — through the HTTP
 * surface a browser uses, against the customer PostgreSQL (TLS on, the minted CA pasted with
 * `verify-full`, dialled at `127.0.0.1` under the boot's allowlist).
 *
 * Every refusal is reproduced once against the real server and leaves no row behind; the validation
 * errors are answered before any socket; the probe is limited per Account; the password — which holds
 * a space, both quotes and a backslash — reaches no log line.
 *
 * What it cannot prove: a managed provider. a pooler or a standby. The TLS refusals and names are `database-tls.test.ts`'s, through the booted app's resolver seam;
 * this file keeps production's resolvers, so `host_not_found` asks them about a name under `.invalid`,
 * which RFC 6761 reserves as never resolving.
 */

const DATABASE_PATH = "/api/dashboard/connections/database";

/** Every table a connect writes. A refusal leaves each without a row for the Vault. */
const WRITTEN_BY_A_CONNECT = ["connections", "credentials"] as const;

describeCustomerDatabase("PostgreSQL: a database connects directly", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let customer: CustomerDatabase;
  /** A loopback port that accepts and counts connections, for the checks that must open none. */
  let listener: Server;
  let dialled = 0;
  /** A loopback port nothing listens on. */
  let closedPort: number;

  beforeAll(async () => {
    customer = await createCustomerDatabase();
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { OUTBOUND_GUARD_ALLOW: CUSTOMER_GUARD_ALLOW.join(",") } });
    listener = createServer((socket) => {
      dialled += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    closedPort = (closed.address() as { port: number }).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
  }, 60_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => (listener ? listener.close(() => resolve()) : resolve()));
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
      identity: { sub: `postgres-${seq}-${newUuidV7()}`, email: `postgres-${seq}@example.com` },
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
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
  };

  /** The customer's own login, with any field overridden. */
  const login = (overrides: Record<string, unknown> = {}) => ({
    host: customer.host,
    port: customer.port,
    name: customer.database,
    user: customer.user,
    password: customer.password,
    tls: { mode: "verify-full", ca: customer.ca },
    ...overrides,
  });

  const connect = (fixture: TestAccountFixture, database: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    asBrowser(fixture, "POST", DATABASE_PATH, { source_type: "postgres", config: {}, database, ...extra });

  const reasonOf = async (response: Response): Promise<unknown> =>
    ((await response.json()) as { details?: { reason?: unknown } }).details?.reason;

  const rowsIn = async (fixture: TestAccountFixture): Promise<Record<(typeof WRITTEN_BY_A_CONNECT)[number], number>> => {
    const count = async (sql: string): Promise<number> =>
      Number((await schema.query<{ n: string }>(sql, [fixture.scope.vaultId])).rows[0]?.n ?? "0");
    return {
      connections: await count("select count(*)::text as n from connections where vault_id = $1"),
      credentials: await count(
        "select count(*)::text as n from credentials c join connections k on k.id = c.connection_id where k.vault_id = $1",
      ),
    };
  };
  const NOTHING = { connections: 0, credentials: 0 };

  it("refuses a valid database at the cap, dispatches no read, and retains the admitted repair place after retry", async () => {
    const fixture = await enrol();
    const ids = [newUuidV7(), newUuidV7(), newUuidV7()];
    for (const id of ids) await schema.query("insert into connections (id,vault_id,source_type,config,state) values ($1,$2,'google_drive','{}','active')", [id, fixture.scope.vaultId]);
    Object.assign(api.app.get(ConfigService).config, {billingEnabled: true, billingEnforcementEnabled: true});
    try {
      const refused = await connect(fixture, login());
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({error: "connection_limit_reached", details: {plan: "free", connection_limit: 3, connection_usage: 3}});
      expect(await rowsIn(fixture)).toEqual({connections: 3, credentials: 0});
      expect(await refreshJobsFor(api.queuePrefix, fixture.scope.vaultId)).toEqual([]);
      expect((await asBrowser(fixture, "POST", `/api/dashboard/connections/${ids[0]}/disconnect`)).status).toBe(200);
      const accepted = await connect(fixture, login());
      expect(accepted.status).toBe(201);
      const id = connectDatabaseResponseSchema.parse(await accepted.json()).connection_id;
      await schema.query("update connections set state='needs_reconnect' where id=$1", [id]);
      expect((await asBrowser(fixture, "POST", `/api/dashboard/connections/${id}/database`, {})).status).toBe(200);
      expect(dashboardConnectionsResponseSchema.parse(await (await asBrowser(fixture, "GET", "/api/dashboard/connections")).json()).plan.connection_usage).toBe(3);
      expect(await refreshJobsFor(api.queuePrefix, fixture.scope.vaultId)).toHaveLength(1);
    } finally {Object.assign(api.app.get(ConfigService).config, {billingEnabled: false, billingEnforcementEnabled: false});}
  });

  it("connects the customer's database: 201, named <database> @ 127.0.0.1, its account the route", async () => {
    const fixture = await enrol();

    const { result: created, logs } = await logsDuring(async () => {
      const response = await connect(fixture, login());
      return { status: response.status, body: await response.text() };
    });

    expect(created.status, created.body).toBe(201);
    const { connection_id } = connectDatabaseResponseSchema.parse(JSON.parse(created.body));
    const read = await asBrowser(fixture, "GET", `/api/dashboard/connections/${connection_id}/config`);
    const connection = connectionSchema.parse(await read.json());
    expect(connection).toMatchObject({
      source_type: "postgres",
      state: "active",
      provider_account_id: `127.0.0.1:${customer.port}/${customer.database}`,
      config: { row_limit: 5000, selection: [], node_settings: [] },
    });
    // ⚠ **The route is the account's name and it goes in one column**: `account_label` holds `<database> @ <host>`, which the form never asked for and
    // the probe answered, and a PostgreSQL path carries no name at all, so the frozen column is null.
    const { rows: named } = await schema.query<{ path_name: string | null; account_label: string | null }>(
      "select path_name, account_label from connections where id = $1",
      [connection_id],
    );
    expect(named[0]).toEqual({ path_name: null, account_label: `${customer.database} @ 127.0.0.1` });

    // The password (a space, `'`, `"` and `\`) in no log line, whatever the path logged on the way.
    expect(logs).not.toContain(customer.password);
    expect(logs).not.toContain(customer.password.slice(-12));

    // The same route twice is one Connection per route per Vault (§7).
    const again = await connect(fixture, login());
    expect(again.status).toBe(409);
    expect(await reasonOf(again)).toBe("already_connected");
  });

  it("counts a database connect and its repair in the funnel: started, then succeeded or failed with its reason [posthog-analytics spec]", async () => {
    const captured: { accountId: string; event: string; properties: Readonly<Record<string, string | boolean>> }[] = [];
    const capture = vi.spyOn(api.app.get(AnalyticsService), "capture").mockImplementation((event, subject, properties) => {
      const accountId = subject === "anonymous" ? "anonymous" : subject.accountId;
      captured.push({ accountId, event, properties });
    });
    try {
      const fixture = await enrol();
      const POSTGRES = { source_type: "postgres", experimental: false, purpose: "connect" };

      expect((await connect(fixture, login({ password: `${customer.password} wrong` }))).status).toBe(409);
      expect((await connect(fixture, login({ port: closedPort }))).status).toBe(409);
      const created = await connect(fixture, login());
      expect(created.status).toBe(201);
      // And the login's repair, as `reauthorize`: refused, then good.
      const { connection_id } = connectDatabaseResponseSchema.parse(await created.json());
      const edit = (body: Record<string, unknown>) =>
        asBrowser(fixture, "POST", `/api/dashboard/connections/${connection_id}/database`, body);
      expect((await edit({ password: `${customer.password} wrong` })).status).toBe(409);
      expect((await edit({})).status).toBe(200);

      const REPAIR = { ...POSTGRES, purpose: "reauthorize" };
      await vi.waitFor(() =>
        expect(
          captured
            // The funnel only: enrolling signs in, and that sends its own events.
            .filter((one) => one.accountId === fixture.accountId && one.event.startsWith("connect_"))
            .map(({ event, properties }) => ({ event, properties })),
        ).toEqual([
          { event: "connect_started", properties: POSTGRES },
          { event: "connect_failed", properties: { ...POSTGRES, reason: "credential_rejected", detail: "login_rejected" } },
          { event: "connect_started", properties: POSTGRES },
          { event: "connect_failed", properties: { ...POSTGRES, reason: "unreachable", detail: "host_unreachable" } },
          { event: "connect_started", properties: POSTGRES },
          { event: "connect_succeeded", properties: POSTGRES },
          { event: "connect_started", properties: REPAIR },
          { event: "connect_failed", properties: { ...REPAIR, reason: "credential_rejected", detail: "login_rejected" } },
          { event: "connect_started", properties: REPAIR },
          { event: "connect_succeeded", properties: REPAIR },
        ]),
      );
    } finally {
      capture.mockRestore();
    }
  });

  it("refuses each fixable mistake once, with its reason, and writes nothing", async () => {
    const fixture = await enrol();
    const noLogin = await customer.role("nologin", { login: false, connect: true });
    const noConnect = await customer.role("noconnect", { login: true, connect: false });
    const readsNothing = await customer.role("reader", { login: true, connect: true });

    const cases: readonly [string, Record<string, unknown>][] = [
      ["host_refused", login({ host: "10.20.30.40" })],
      ["host_not_found", login({ host: "moat8-no-such-host.invalid" })],
      ["host_unreachable", login({ port: closedPort })],
      ["login_rejected", login({ password: `${customer.password} wrong` })],
      ["login_not_allowed", login({ user: noLogin })],
      ["database_not_found", login({ name: `${customer.database}_missing` })],
      ["database_not_allowed", login({ user: noConnect })],
      ["nothing_readable", login({ user: readsNothing })],
    ];

    const { result: answers, logs } = await logsDuring(async () => {
      const seen: [string, number, unknown][] = [];
      for (const [expected, database] of cases) {
        const response = await connect(fixture, database);
        seen.push([expected, response.status, await reasonOf(response)]);
      }
      return seen;
    });

    for (const [expected, status, reason] of answers) {
      expect([status, reason], expected).toEqual([409, expected]);
    }
    expect(await rowsIn(fixture)).toEqual(NOTHING);
    expect(logs).not.toContain(customer.password);
  });

  it("answers a Unix-socket host, a port of 0 and a 1 025-character password 400, before any socket", async () => {
    const fixture = await enrol();
    const listening = (listener.address() as { port: number }).port;
    const before = dialled;

    for (const database of [
      login({ host: "/var/run/postgresql", port: listening }),
      login({ host: "127.0.0.1", port: 0 }),
      login({ port: listening, password: "p".repeat(1025) }),
      // §5.1's pairs, before any socket too.
      login({ port: listening, tls: { mode: "encrypt", ca: customer.ca } }),
      login({ port: listening, tls: { mode: "off" } }),
      login({ port: listening, tls: { mode: "verify-full", ca: "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n" } }),
    ]) {
      const response = await connect(fixture, database);
      expect(response.status, JSON.stringify(database.tls)).toBe(400);
      expect(((await response.json()) as { error: string }).error).toBe("validation_failed");
    }
    expect(dialled).toBe(before);
    expect(await rowsIn(fixture)).toEqual(NOTHING);
  });

  it("refuses the wrong connect path both ways", async () => {
    const fixture = await enrol();

    const byToken = await asBrowser(fixture, "POST", "/api/dashboard/connections/token", {
      source_type: "postgres",
      config: {},
      token: "not-a-database-login",
    });
    expect(byToken.status).toBe(409);
    expect(await byToken.json()).toMatchObject({ details: { reason: "wrong_connect_path", connect_via: "direct_connection" } });

    const byDatabase = await connect(fixture, login(), { source_type: "slack" });
    expect(byDatabase.status).toBe(409);
    expect(await byDatabase.json()).toMatchObject({ details: { reason: "wrong_connect_path", connect_via: "pasted_token" } });
  });

  it("⚠ refuses a typed_name 409 name_not_allowed, as the other two creates do, before any socket", async () => {
    // The body schema used to strip it without a word: a database names its own account.
    const fixture = await enrol();
    const listening = (listener.address() as { port: number }).port;
    const before = dialled;

    const response = await connect(fixture, login({ port: listening }), { typed_name: "Our warehouse" });

    expect(response.status).toBe(409);
    expect(await reasonOf(response)).toBe("name_not_allowed");
    expect(dialled).toBe(before);
    expect(await rowsIn(fixture)).toEqual(NOTHING);
  });

  it("accepts a 300 KB body on the database route, and still answers 413 to 150 KB elsewhere", async () => {
    const fixture = await enrol();

    // Parsed, not refused at the edge: the probe ran and named the closed port.
    const large = await connect(fixture, login({ port: closedPort }), { padding: "x".repeat(300_000) });
    expect(large.status).toBe(409);
    expect(await reasonOf(large)).toBe("host_unreachable");

    const elsewhere = await asBrowser(fixture, "POST", "/api/dashboard/connections/token", {
      source_type: "slack",
      config: {},
      token: "x",
      padding: "x".repeat(150_000),
    });
    expect(elsewhere.status).toBe(413);
  });

  it("answers the 31st probe in ten minutes from one Account 429, with retry_after_seconds", async () => {
    const fixture = await enrol();

    for (let probe = 1; probe <= 30; probe++) {
      const response = await connect(fixture, login({ host: "10.20.30.40" }));
      expect(response.status, `probe ${probe}`).toBe(409);
    }
    const limited = await connect(fixture, login({ host: "10.20.30.40" }));
    expect(limited.status).toBe(429);
    const body = (await limited.json()) as { error: string; details: unknown };
    expect(body.error).toBe("rate_limited");
    expect(rateLimitedDetailsSchema.parse(body.details).retry_after_seconds).toBeGreaterThan(0);

    // Another Account is not limited by this one's probes.
    const other = await enrol();
    expect((await connect(other, login({ host: "10.20.30.40" }))).status).toBe(409);
  });
});
