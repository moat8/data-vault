import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { vaultScopeForTest } from "../../src/platform/db/scope/vault-scope.testing.js";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createOutboundAddressGuard } from "../../src/platform/net/outbound-address-guard.js";
import type { AuthKind } from "../../src/modules/ingestion/auth-kind.js";
import { type DirectConnDocument, pastedAccess } from "../../src/modules/ingestion/credential-authorizer.js";
import { type SqlLimits, SessionSqlTransport } from "../../src/modules/ingestion/sql-adapter.js";
import { AccountDeleting } from "../../src/modules/billing/access.service.js";
import { SqlFailure } from "../../src/modules/ingestion/sql-failure.js";
import { ident, param, sql } from "../../src/modules/ingestion/sql-text.js";
import { ResponseTooLarge, type CopyStream } from "../../src/modules/ingestion/transport.js";
import { refusingTunnelOpeners } from "../../src/modules/ingestion/tunnel-opener.js";
import {
  CUSTOMER_DB_NAME,
  CUSTOMER_GUARD_ALLOW,
  type CustomerDatabase,
  createCustomerDatabase,
  customerResolver,
} from "../support/customer-database.js";
import { describeCustomerDatabase } from "../support/describe-integration.js";
import { silentServer } from "../support/postgres-stubs.js";
import { everyStringReachableFrom } from "../support/reachable-strings.js";

/**
 * **The SQL adapter and its opener, against the customer's database**. A real PostgreSQL 17 with TLS on (`customer-postgres`), a role
 * with `USAGE` + `SELECT` only, and the adapter exactly as a session builds it — from a session access,
 * through the outbound address guard (which admits loopback here only because the allowlist says so).
 * The timers are test-sized; nothing else is. The opener's moments no real server produces on demand
 * are `test/sql-opener.test.ts`'s, against loopback stubs.
 */

const DIRECT_CONN: AuthKind = { kind: "directConn", driver: "postgres" };
const HERE = dirname(fileURLToPath(import.meta.url));

describeCustomerDatabase("the SQL adapter against the customer's database", () => {
  let customer: CustomerDatabase;
  const sessions: AbortController[] = [];
  const guard = createOutboundAddressGuard({ allow: [...CUSTOMER_GUARD_ALLOW], resolver: customerResolver() });

  beforeAll(async () => {
    customer = await createCustomerDatabase();
  });

  afterEach(async () => {
    for (const session of sessions.splice(0)) session.abort();
  });

  afterAll(async () => {
    await customer?.drop();
  });

  function documentFor(overrides: Partial<DirectConnDocument> = {}): DirectConnDocument {
    return {
      host: customer.host,
      port: customer.port,
      database: customer.database,
      user: customer.user,
      password: customer.password,
      tls: { mode: "verify-full", ca: customer.ca },
      ...overrides,
    };
  }

  function transport(overrides: Partial<DirectConnDocument> = {}, limits: Partial<SqlLimits> = {}, admit?: () => Promise<void>): SessionSqlTransport {
    const session = new AbortController();
    sessions.push(session);
    const access = pastedAccess(DIRECT_CONN, documentFor(overrides));
    if (access.kind !== "sql") throw new Error("directConn answered an HTTP access");
    return new SessionSqlTransport({ access, guard, tunnel: refusingTunnelOpeners.forSession(vaultScopeForTest()), signal: session.signal, limits, admit });
  }

  async function failureOf(work: Promise<unknown>): Promise<SqlFailure> {
    const thrown = await work.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(thrown).toBeInstanceOf(SqlFailure);
    return thrown as SqlFailure;
  }

  async function bytesOf(copy: CopyStream): Promise<Buffer> {
    const chunks: Uint8Array[] = [];
    for await (const chunk of copy) chunks.push(chunk);
    return Buffer.concat(chunks);
  }

  const backendPid = async (sqlTransport: SessionSqlTransport): Promise<string> =>
    (await sqlTransport.query(sql`SELECT pg_backend_pid()::text AS pid`))[0]!.pid!;

  it("rechecks access when a lazy COPY actually starts", async () => {
    let eligible = true;
    const refused = new AccountDeleting();
    const reader = transport({}, {}, async () => {if (!eligible) throw refused;});
    const copy = reader.copyOut(sql`SELECT * FROM public.orders`);
    eligible = false;
    await expect(bytesOf(copy)).rejects.toBe(refused);
  });

  it("rechecks access after waiting for an admitted statement to finish", async () => {
    let eligible = true;
    let signalStarted!: () => void;
    const started = new Promise<void>(resolve => {signalStarted = resolve;});
    let checks = 0;
    const refused = new AccountDeleting();
    const reader = transport({}, {}, async () => {
      if (!eligible) throw refused;
      checks += 1;
      if (checks === 2) signalStarted();
    });
    const first = reader.query(sql`SELECT pg_sleep(0.1)`);
    await started;
    const waiting = reader.query(sql`SELECT 42 AS answer`);
    eligible = false;
    await expect(first).resolves.toHaveLength(1);
    await expect(waiting).rejects.toBe(refused);
    expect(checks).toBe(2);
  });

  it("runs every statement read-only, with every pinned setting in force", async () => {
    const [settings] = await transport().query(sql`
      SELECT current_setting('transaction_read_only') AS read_only,
             current_setting('statement_timeout') AS statement_timeout,
             current_setting('lock_timeout') AS lock_timeout,
             current_setting('idle_in_transaction_session_timeout') AS idle_in_transaction_session_timeout,
             current_setting('tcp_user_timeout') AS tcp_user_timeout,
             current_setting('DateStyle') AS date_style,
             current_setting('TimeZone') AS time_zone,
             current_setting('IntervalStyle') AS interval_style,
             current_setting('bytea_output') AS bytea_output,
             current_setting('extra_float_digits') AS extra_float_digits,
             current_setting('client_encoding') AS client_encoding`);

    expect(settings).toEqual({
      read_only: "on",
      statement_timeout: "1min",
      lock_timeout: "5s",
      idle_in_transaction_session_timeout: "30s",
      // Set as '70s'; the server shows this one in bare milliseconds.
      tcp_user_timeout: "70000",
      date_style: "ISO, YMD",
      time_zone: "UTC",
      interval_style: "iso_8601",
      bytea_output: "hex",
      extra_float_digits: "3",
      client_encoding: "UTF8",
    });
  });

  it("refuses a write, because the transaction is read-only whatever the role may do", async () => {
    const failure = await failureOf(transport().query(sql`CREATE TEMPORARY TABLE scratch (x int)`));
    expect(failure).toMatchObject({ stage: "statement", sqlstate: "25006", connectionLost: false });
  });

  it("answers rows as the server's text, identifiers quoted, parameters bound", async () => {
    const reader = transport();
    const rows = await reader.query(sql`
      SELECT (SELECT count(*) FROM ${ident("public")}.${ident("orders")}) AS lower,
             (SELECT count(*) FROM ${ident("public")}.${ident("Orders")}) AS upper,
             ${param(41)}::int + 1 AS answer,
             ${param(["b", "a"])}::text[] AS list,
             timestamptz '2024-01-02 03:04:05.123456+00' AS at,
             ${param(null)}::text AS nothing`);
    expect(rows).toEqual([{ lower: "50", upper: "1", answer: "42", list: "{b,a}", at: "2024-01-02 03:04:05.123456+00", nothing: null }]);
  });

  it("reads the server's UTF-8 whatever PGCLIENT_ENCODING says in the environment", async () => {
    // `pg` reads `PGCLIENT_ENCODING` into its parameters; 8.23 decodes UTF-8 regardless. Pinned, so an
    // upgrade that starts honouring it fails here rather than garbling a customer's rows.
    const saved = process.env.PGCLIENT_ENCODING;
    process.env.PGCLIENT_ENCODING = "latin1";
    try {
      expect(await transport().query(sql`SELECT ${param("Grüße, 日本語 🐘")}::text AS text`)).toEqual([{ text: "Grüße, 日本語 🐘" }]);
    } finally {
      if (saved === undefined) delete process.env.PGCLIENT_ENCODING;
      else process.env.PGCLIENT_ENCODING = saved;
    }
  });

  it("shows itself as moat8-data-vault in pg_stat_activity", async () => {
    const reader = transport();
    const pid = await backendPid(reader);
    const [activity] = await customer.admin<{ application_name: string }>(
      "SELECT application_name FROM pg_stat_activity WHERE pid = $1::int",
      [pid],
    );
    expect(activity?.application_name).toBe("moat8-data-vault");
  });

  it("verifies TLS on every verifying mode, by address and by name, and encrypts on encrypt", async () => {
    const byName = transport({ host: CUSTOMER_DB_NAME });
    expect(await byName.query(sql`SELECT ssl::text AS ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()`)).toEqual([{ ssl: "true" }]);
    expect(await transport({ tls: { mode: "verify-ca", ca: customer.ca } }).query(sql`SELECT 1 AS one`)).toEqual([{ one: "1" }]);
    expect(await transport({ tls: { mode: "encrypt" } }).query(sql`SELECT 1 AS one`)).toEqual([{ one: "1" }]);

    const untrusted = await failureOf(transport({ tls: { mode: "verify-full" } }).query(sql`SELECT 1`));
    expect(untrusted).toMatchObject({ stage: "tls", code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" });
  });

  it("inlines literals into a COPY for strings, numbers, booleans, null and a string array", async () => {
    const copy = transport().copyOut(
      sql`SELECT ${param("it's")} AS s, ${param("back\\slash")} AS b, ${param(42)}::int AS n, ${param(-1.5)}::numeric AS f,
                 ${param(true)}::bool AS t, ${param(null)}::text AS z, ${param(["a", "b'c"])} AS arr`,
    );
    expect((await bytesOf(copy)).toString("utf8")).toBe("s,b,n,f,t,z,arr\nit's,back\\slash,42,-1.5,t,,\"{a,b'c}\"\n");
    expect(copy.rowCount()).toBe(1);
    expect(copy.truncated).toBe(false);
  });

  it("counts a whole COPY from its tag once it has settled, and a zero-row COPY yields its header", async () => {
    const reader = transport();
    const all = reader.copyOut(sql`SELECT id, customer FROM public.orders ORDER BY id`);
    expect(() => all.rowCount()).toThrow(/settled/);
    const bytes = await bytesOf(all);
    expect(bytes.toString("utf8").split("\n")[0]).toBe("id,customer");
    expect(all.rowCount()).toBe(50);

    const none = reader.copyOut(sql`SELECT id, customer FROM public.orders WHERE false`);
    expect((await bytesOf(none)).toString("utf8")).toBe("id,customer\n");
    expect(none.rowCount()).toBe(0);
    expect(none.truncated).toBe(false);
  });

  it("prints every type as the server does under the pinned settings — the committed reference, byte for byte", async () => {
    const reference = readFileSync(resolve(HERE, "../fixtures/postgres/pg17-types.csv"));
    const copy = transport().copyOut(sql`SELECT * FROM public.types ORDER BY id`);
    expect((await bytesOf(copy)).toString("utf8")).toBe(reference.toString("utf8"));
  });

  it("⚠ cuts a COPY past the ceiling on a record boundary, drops a multi-line value that straddles it whole, and reopens", async () => {
    const CEILING = 64 * 1024;
    await customer.admin(`
      CREATE TABLE public.bigcut (id int PRIMARY KEY, body text);
      INSERT INTO public.bigcut SELECT g, repeat('x', 90) FROM generate_series(1, 2000) g;
      GRANT SELECT ON public.bigcut TO ${JSON.stringify(customer.user)};`);
    const statement = sql`SELECT id, body FROM public.bigcut ORDER BY id`;

    // Find the record the ceiling falls inside, and make it a quoted value with newlines in it.
    let full = await bytesOf(transport().copyOut(statement));
    const lineStart = full.lastIndexOf(0x0a, CEILING - 1) + 1;
    const straddling = Number(full.subarray(lineStart, full.indexOf(0x2c, lineStart)).toString());
    const value = Array.from({ length: 40 }, (_, at) => `line ${at}, with "quotes" and a comma`).join("\n");
    await customer.admin("UPDATE public.bigcut SET body = $1 WHERE id = $2", [value, straddling]);
    full = await bytesOf(transport().copyOut(statement));
    const recordStart = full.indexOf(Buffer.from(`\n${straddling},"`)) + 1;
    const recordEnd = full.indexOf(Buffer.from(`\n${straddling + 1},`)) + 1;
    expect(recordStart).toBeLessThan(CEILING);
    expect(recordEnd).toBeGreaterThan(CEILING);
    // Its first line ends inside the ceiling: a cut at "the last LF" would have split the value.
    expect(full.indexOf(0x0a, recordStart)).toBeLessThan(CEILING);

    const reader = transport({}, { copyCeilingBytes: CEILING });
    const pidBefore = await backendPid(reader);
    const cut = reader.copyOut(statement);
    const kept = await bytesOf(cut);

    expect(cut.truncated).toBe(true);
    expect(kept.equals(full.subarray(0, recordStart))).toBe(true);
    expect(cut.rowCount()).toBe(straddling - 1);
    // The cut dropped the connection; the next call is a new backend, and it works.
    expect(await backendPid(reader)).not.toBe(pidBefore);
  });

  it("answers ResponseTooLarge past the row ceiling, and the next call reopens", async () => {
    const reader = transport();
    const thrown = await reader.query(sql`SELECT g FROM generate_series(1, 11) g`, { rowCeiling: 10 }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(thrown).toBeInstanceOf(ResponseTooLarge);
    expect(await reader.query(sql`SELECT 1 AS one`)).toEqual([{ one: "1" }]);
  });

  it("⚠ a FATAL on an idle client yields its first SQLSTATE with connectionLost, and the next call reopens", async () => {
    const reader = transport();
    const pid = await backendPid(reader);
    await customer.admin("SELECT pg_terminate_backend($1::int)", [pid]);
    // Let the FATAL and the termination after it arrive while no call is running.
    await new Promise((resolveWait) => setTimeout(resolveWait, 300));

    const failure = await failureOf(reader.query(sql`SELECT 1`));
    expect(failure).toMatchObject({ stage: "statement", sqlstate: "57P01", connectionLost: true });
    expect(failure.message).toBe("statement: 57P01");
    expect(await backendPid(reader)).not.toBe(pid);
  });

  it("fires its own statement timer on a statement that never returns, and the next call reopens", async () => {
    const reader = transport({}, { statementMs: 400 });
    const startedAt = Date.now();
    const failure = await failureOf(reader.query(sql`SELECT pg_sleep(5)`));
    expect(failure).toMatchObject({ stage: "statement", code: "statement_timeout", connectionLost: true });
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(await reader.query(sql`SELECT 1 AS one`)).toEqual([{ one: "1" }]);
  });

  it("runs four concurrent COPYs one after another, none timing out while it waits its turn", async () => {
    const reader = transport({}, { statementMs: 1_500, copyIdleMs: 1_500, copyAbsoluteMs: 1_500 });
    const startedAt = Date.now();
    const copies = [1, 2, 3, 4].map((n) => reader.copyOut(sql`SELECT ${param(n)}::int AS n, pg_backend_pid() AS pid FROM pg_sleep(0.6)`));
    const outputs = await Promise.all(copies.map(async (copy) => (await bytesOf(copy)).toString("utf8")));

    expect(outputs.map((csv) => csv.split("\n")[1]?.split(",")[0])).toEqual(["1", "2", "3", "4"]);
    // One connection: every COPY ran on the same backend, and they took turns.
    expect(new Set(outputs.map((csv) => csv.split("\n")[1]?.split(",")[1])).size).toBe(1);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(2_400);
  });

  it("⚠ fails with the fact alone — no host, user, database or address on anything it throws", async () => {
    const closed = await silentServer();
    const closedPort = closed.port;
    await closed.close();

    const failures = [
      [await failureOf(transport({ password: "not the password" }).query(sql`SELECT 1`)), "auth: 28P01"],
      [await failureOf(transport({ database: `${customer.database}_missing` }).query(sql`SELECT 1`)), "auth: 3D000"],
      [await failureOf(transport({ port: closedPort }).query(sql`SELECT 1`)), "connect: ECONNREFUSED"],
      [await failureOf(transport().query(sql`SELECT * FROM public.writeonly`)), "statement: 42501"],
    ] as const;

    for (const [failure, message] of failures) {
      expect(failure.message).toBe(message);
      const quoted = [customer.user, customer.database, "127.0.0.1", String(customer.port), String(closedPort), "writeonly"];
      expect(everyStringReachableFrom(failure).filter((one) => quoted.some((word) => one.includes(word)))).toEqual([]);
    }
  });
});
