import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import pgModule from "pg";
import type { HostResolver } from "../../src/platform/net/outbound-address-guard.js";
import { mintCertificateAuthority } from "./mint-certificate.js";

const { Client, escapeLiteral, escapeIdentifier } = pgModule;

/**
 * **The customer's database**
 * — what a PostgreSQL Source reads in the integration suite: a **customer role** (`LOGIN`, `USAGE` +
 * `SELECT` only) and a **customer database** on the **customer PostgreSQL** (`docker-compose.dev.yml`'s
 * `customer-postgres`, TLS on, never our own store's server), seeded with the cases the spec lists and
 * dropped after.
 *
 * Two halves:
 *
 * - {@link prepareCustomerServer}, from the integration project's global setup, once per run: it mints
 *   a CA and a server certificate (SANs `IP:127.0.0.1` and `DNS:customer-db.test`), writes them into
 *   the server's data directory, turns `ssl = on` and reloads — or, when a run before it already did,
 *   reads the CA back and reuses it, under an advisory lock so two runs at once agree. It publishes the
 *   CA through the environment, as `global-setup.ts` publishes the template schema.
 * - {@link createCustomerDatabase}, per test file: one role and one database with a name only this
 *   file knows, the cases seeded, and a `drop()`.
 *
 * Every connect **dials `127.0.0.1`** — admitted by the guard's allowlist, never `localhost` —
 * and pastes the minted CA. A test that needs a *name* uses {@link customerResolver}, or
 * {@link withCustomerDns} through a booted app.
 *
 * What it cannot prove: a managed provider, a pooler or a standby — one PostgreSQL 17 in a container.
 */

/** The customer server's superuser, plaintext on loopback: the harness's own door, never the Source's. */
export function customerServerUrl(): string {
  return process.env.CUSTOMER_DATABASE_URL ?? "postgres://moat8:moat8@127.0.0.1:5435/moat8";
}

/** `OUTBOUND_GUARD_ALLOW` for a boot or a guard that dials the customer server (and, later, the bastion). */
export const CUSTOMER_GUARD_ALLOW = ["127.0.0.0/8", "::1/128", "172.16.0.0/12"] as const;

/** The synthetic name the customer server's certificate carries, answered by {@link customerResolver}. */
export const CUSTOMER_DB_NAME = "customer-db.test";

const CA_ENV = "MOAT8_CUSTOMER_DB_CA";
const TLS_DIRECTORY = "moat8-tls";
const DATABASE_PREFIX = "moat8_cust_";
const ABANDONED_AFTER_MS = 6 * 60 * 60 * 1000;
const LOCK = "moat8-customer-server-tls";

/**
 * **The test resolver for synthetic `*.test` names** — the guard's one test seam (its `resolver`
 * option), for a test that needs a *name*: SNI, a name mismatch. It answers from `names` alone and
 * never asks real DNS; anything else is `ENOTFOUND`. Production always resolves on
 * `OUTBOUND_DNS_SERVERS`.
 */
export function customerResolver(
  names: Readonly<Record<string, readonly string[]>> = { [CUSTOMER_DB_NAME]: ["127.0.0.1"] },
): () => HostResolver {
  const answer = (family: 4 | 6) => async (hostname: string) => {
    const found = (names[hostname] ?? []).filter((address) => isIP(address) === family);
    if (!(hostname in names) || !hostname.endsWith(".test")) throw Object.assign(new Error("queryA ENOTFOUND"), { code: "ENOTFOUND" });
    if (found.length === 0) throw Object.assign(new Error("queryAaaa ENODATA"), { code: "ENODATA" });
    return [...found];
  };
  return () => ({ resolve4: answer(4), resolve6: answer(6), cancel: () => undefined });
}

/**
 * **The booted app's DNS: the synthetic `*.test` names, at the network edge**. `bootstrap()` takes no module or provider override
 * (`main.api.ts` closed that seam on purpose), so a file that needs a *name* through the HTTP surface
 * fakes the one external system a name touches — DNS — for its own module graph: `node:dns/promises`'s
 * `Resolver`, answering `names` as {@link customerResolver} does.
 *
 * ```ts
 * vi.mock("node:dns/promises", async (importOriginal) =>
 *   (await import("../support/customer-database.js")).withCustomerDns(await importOriginal(), { … }),
 * );
 * ```
 *
 * The guard is untouched — its name rule, its allowlist, its resolver's construction, `setServers`,
 * the timeout and `cancel()` all run as in production; only the answers come from here. A name outside
 * `names` is `ENOTFOUND`, as on public DNS, and nothing asks real DNS.
 */
export function withCustomerDns<Module extends { readonly Resolver: unknown }>(
  actual: Module,
  names: Readonly<Record<string, readonly string[]>>,
): Module {
  const answers = customerResolver(names);
  /** The part of `dns.promises.Resolver` a caller may use, answering from `names`. */
  class CustomerDnsResolver implements HostResolver {
    readonly #answers = answers();
    setServers(): void {}
    getServers(): string[] {
      return [];
    }
    resolve4(hostname: string): Promise<string[]> {
      return this.#answers.resolve4(hostname);
    }
    resolve6(hostname: string): Promise<string[]> {
      return this.#answers.resolve6(hostname);
    }
    cancel(): void {}
  }
  return { ...actual, Resolver: CustomerDnsResolver };
}

/** Whether the global setup reached the customer server this run. */
export function hasCustomerServer(): boolean {
  return typeof process.env[CA_ENV] === "string" && process.env[CA_ENV] !== "";
}

/** The CA every connect to the customer server pastes. */
export function customerServerCa(): string {
  const ca = process.env[CA_ENV];
  if (!ca) throw new Error("the customer server was not prepared — this should be unreachable behind describeCustomerDatabase");
  return ca;
}

async function superuser(database?: string): Promise<pgModule.Client> {
  const url = new URL(customerServerUrl());
  if (database !== undefined) url.pathname = `/${database}`;
  const client = new Client({ connectionString: url.toString(), ssl: false, connectionTimeoutMillis: 5_000 });
  client.on("error", () => undefined);
  await client.connect();
  return client;
}

/** Whether a TLS login with `ca` against `127.0.0.1` succeeds — the proof the server serves what we minted. */
async function tlsAccepts(ca: string): Promise<boolean> {
  const url = new URL(customerServerUrl());
  const client = new Client({
    host: "127.0.0.1",
    port: Number(url.port),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: url.pathname.slice(1),
    ssl: { rejectUnauthorized: true, ca, host: "127.0.0.1" },
    connectionTimeoutMillis: 5_000,
  });
  client.on("error", () => undefined);
  try {
    await client.connect();
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Writes `content` into the data directory as the server's own user, `0600`, via `COPY … TO PROGRAM`. */
async function writeServerFile(client: pgModule.Client, directory: string, name: string, content: string): Promise<void> {
  // Base64 on one line, so COPY's text format escapes nothing; `umask 077` because PostgreSQL refuses a
  // key file anybody else can read.
  const encoded = Buffer.from(content, "utf8").toString("base64");
  const program = `sh -c 'umask 077 && mkdir -p ${directory} && base64 -d > ${directory}/${name}'`;
  await client.query(`COPY (SELECT ${escapeLiteral(encoded)}) TO PROGRAM ${escapeLiteral(program)}`);
}

/**
 * The global setup's half: TLS on the customer server, and the CA it trusts. `undefined` when the
 * server is not reachable — the customer-database suites then skip, loudly.
 */
export async function prepareCustomerServer(): Promise<string | undefined> {
  let client: pgModule.Client;
  try {
    client = await superuser();
  } catch {
    return undefined;
  }
  try {
    await client.query("SELECT pg_advisory_lock(hashtext($1))", [LOCK]);
    await dropAbandonedCustomerDatabases(client);

    const found = await client.query<{ ssl: string; ca: string | null }>(
      "SELECT current_setting('ssl') AS ssl, pg_read_file($1, true) AS ca",
      [`${TLS_DIRECTORY}/ca.crt`],
    );
    const existing = found.rows[0];
    if (existing?.ssl === "on" && existing.ca && (await tlsAccepts(existing.ca))) return existing.ca;

    const authority = mintCertificateAuthority("Moat8 Customer Test CA");
    const server = authority.issue({ commonName: CUSTOMER_DB_NAME, subjectAltNames: ["IP:127.0.0.1", `DNS:${CUSTOMER_DB_NAME}`] });
    const dataDirectory = (await client.query<{ data_directory: string }>("SHOW data_directory")).rows[0]!.data_directory;
    const directory = `${dataDirectory}/${TLS_DIRECTORY}`;
    await writeServerFile(client, directory, "server.crt", server.certificate);
    await writeServerFile(client, directory, "server.key", server.privateKey);
    await writeServerFile(client, directory, "ca.crt", authority.certificate);
    await client.query(`ALTER SYSTEM SET ssl_cert_file = ${escapeLiteral(`${directory}/server.crt`)}`);
    await client.query(`ALTER SYSTEM SET ssl_key_file = ${escapeLiteral(`${directory}/server.key`)}`);
    await client.query("ALTER SYSTEM SET ssl = on");
    await client.query("SELECT pg_reload_conf()");

    // The reload is a signal; wait for the postmaster to have acted on it.
    for (let attempt = 0; attempt < 50; attempt++) {
      if (await tlsAccepts(authority.certificate)) return authority.certificate;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error("the customer PostgreSQL did not start serving the minted certificate after a reload — see its log");
  } finally {
    await client.end().catch(() => undefined);
  }
}

export function publishCustomerServer(ca: string): void {
  process.env[CA_ENV] = ca;
}

function nameIsAbandoned(name: string): boolean {
  const stamp = parseInt(name.slice(DATABASE_PREFIX.length).split("_")[0] ?? "", 36);
  return Number.isFinite(stamp) && Date.now() - stamp > ABANDONED_AFTER_MS;
}

/** A run that never reached its `drop()` leaves a role and a database; sweep them once they are old. */
async function dropAbandonedCustomerDatabases(client: pgModule.Client): Promise<void> {
  const databases = await client.query<{ datname: string }>("SELECT datname FROM pg_database WHERE starts_with(datname, $1)", [DATABASE_PREFIX]);
  for (const { datname } of databases.rows.filter((row) => nameIsAbandoned(row.datname))) {
    await client.query(`DROP DATABASE IF EXISTS ${escapeIdentifier(datname)} WITH (FORCE)`);
  }
  const roles = await client.query<{ rolname: string }>("SELECT rolname FROM pg_roles WHERE starts_with(rolname, $1)", [DATABASE_PREFIX]);
  for (const { rolname } of roles.rows.filter((row) => nameIsAbandoned(row.rolname))) {
    await client.query(`DROP ROLE IF EXISTS ${escapeIdentifier(rolname)}`);
  }
}

export interface CustomerDatabase {
  /** Always the IP literal: the guard's name rule has no exemption (§3.4). */
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly database: string;
  /** The customer role — `LOGIN`, `USAGE` + `SELECT` only. */
  readonly user: string;
  /** Synthetic, with a space and both quotes and a backslash in it. */
  readonly password: string;
  /** The CA the server's certificate chains to. */
  readonly ca: string;
  /** SQL as the server's superuser, inside the customer database. */
  admin<Row extends Record<string, unknown> = Record<string, unknown>>(text: string, values?: unknown[]): Promise<Row[]>;
  /**
   * One more role on the server, named after this database so the abandoned-run sweep finds it, with
   * the customer role's password and no grant on any table. `login: false` is a role that may not log
   * in (`28000`); `connect: false` has no `CONNECT` on the customer database (`42501`). Dropped by
   * {@link drop}.
   */
  role(suffix: string, options: { readonly login: boolean; readonly connect: boolean }): Promise<string>;
  drop(): Promise<void>;
}

/**
 * The seeded cases [Testing Decisions]. Every table, name and value is synthetic. The type
 * row uses the same type coverage as the PostgreSQL 17 fixture.
 */
function seedSql(role: string): string {
  const to = escapeIdentifier(role);
  return `
-- One column for each PostgreSQL type exercised by these tests.
CREATE TYPE public.mood AS ENUM ('sad', 'ok', 'happy');
CREATE TABLE public.types (
  id int PRIMARY KEY,
  i8 bigint, num numeric, num_nan numeric, num_inf numeric, num_arr numeric[],
  f8 float8, f8_ninf float8, f8_nan float8, f4 real,
  d date, d_bc date, d_inf date,
  ts timestamp, ts_inf timestamp, tstz timestamptz, tstz_kolkata timestamptz, tstz_bc timestamptz,
  t time, ttz timetz,
  iv interval, iv_neg interval,
  b bool, by bytea,
  j json, jb jsonb,
  ia int[], ta text[],
  m money, e public.mood, r int4range, tsr tstzrange,
  u uuid, ip inet, bits varbit,
  s_empty text, s_null text, s_nl text, s_crlf text, s_quote text, s_comma text, s_uni text, s_bsdot text, s_bs text, s_tab text
);
INSERT INTO public.types VALUES (1,
  9007199254740993, 12345678901234567890.123456789, 'NaN', 'Infinity', '{1.10,2.000000000000000000001,NULL}',
  0.1, '-Infinity', 'NaN', 0.1,
  '2024-02-29', '0044-03-15 BC', 'infinity',
  '2024-01-02 03:04:05.123456', '-infinity', '2024-01-02 03:04:05.123456+00', '2024-01-02 08:34:05.123456+05:30', '0001-01-01 00:00:00+00 BC',
  '23:59:59.999999', '12:00:00+05:30',
  '1 year 2 mons 3 days 04:05:06.789', '-1 day +02:00:00',
  true, '\\xdeadbeef',
  '{"b": 1,  "a": [1,2], "a": 3}', '{"b": 1,  "a": [1,2], "a": 3}',
  '{1,NULL,3}', '{"a,b","c\\"d",NULL,""}',
  12.34, 'happy', '[1,5)', '["2024-01-01 00:00+00","2024-02-01 00:00+00")',
  'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', '192.168.0.1/24', B'1010',
  '', NULL, E'line1\\nline2', E'crlf\\r\\nend', 'say "hi"', 'a,b', 'Grüße, 日本語 🐘', E'\\\\.', E'back\\\\slash', E'tab\\there');
INSERT INTO public.types (id, s_bsdot) VALUES (2, E'\\\\.');

-- A keyed table, with a json column a person may choose as the sort.
CREATE TABLE public.orders (id bigint PRIMARY KEY, customer text NOT NULL, total numeric(12,2), created_at timestamptz, note text, attrs json);
INSERT INTO public.orders
  SELECT g, 'c' || (g % 7), g * 1.5, timestamptz '2024-01-01 00:00:00+00' + g * interval '1 hour',
         CASE WHEN g % 3 = 0 THEN NULL ELSE 'n' || g END, json_build_object('rank', 50 - g)
  FROM generate_series(1, 50) g;
-- An exotic name beside its plain twin.
CREATE TABLE public."Orders" (id int PRIMARY KEY, v text);
INSERT INTO public."Orders" VALUES (1, 'upper-case twin');
-- Only a qualifying unique index; a partial unique index; no key at all.
CREATE TABLE public.uniq (code text NOT NULL, other int, UNIQUE (code));
INSERT INTO public.uniq VALUES ('z', 1), ('y', 2);
CREATE TABLE public.uniq_partial (code text NOT NULL, active bool NOT NULL, v int);
CREATE UNIQUE INDEX uniq_partial_code ON public.uniq_partial (code) WHERE active;
INSERT INTO public.uniq_partial VALUES ('k', true, 1), ('k', false, 2), ('k', false, 3);
CREATE TABLE public.nokey (a text, b int);
INSERT INTO public.nokey VALUES ('b', 2), ('a', 10), ('a', 9), (NULL, 1), ('a', 9);
-- A view; a populated and an unpopulated materialized view.
CREATE VIEW public.v_orders AS SELECT id, customer, total FROM public.orders WHERE total > 10;
CREATE MATERIALIZED VIEW public.mv_totals AS SELECT customer, sum(total) AS s FROM public.orders GROUP BY customer;
CREATE MATERIALIZED VIEW public.mv_empty AS SELECT 1 AS x WITH NO DATA;
-- A partitioned table with two partitions; an inheritance parent with a child.
CREATE TABLE public.p (id int, region text, amount int, PRIMARY KEY (id, region)) PARTITION BY LIST (region);
CREATE TABLE public.p_eu PARTITION OF public.p FOR VALUES IN ('eu');
CREATE TABLE public.p_us PARTITION OF public.p FOR VALUES IN ('us');
INSERT INTO public.p VALUES (1, 'eu', 10), (2, 'us', 20), (3, 'eu', 30);
CREATE TABLE public.parent (id int PRIMARY KEY, kind text);
CREATE TABLE public.child (extra text) INHERITS (public.parent);
INSERT INTO public.parent VALUES (1, 'parent-own');
INSERT INTO public.child VALUES (2, 'child-row', 'x');
-- A table the role cannot SELECT; a column-granted table; a schema without USAGE.
CREATE TABLE public.writeonly (x int);
CREATE TABLE public.users (id int PRIMARY KEY, email text NOT NULL, password_hash text);
INSERT INTO public.users VALUES (1, 'a@customer.test', 'h1'), (2, 'b@customer.test', 'h2');
CREATE SCHEMA hidden;
CREATE TABLE hidden.secret (x int);

GRANT USAGE ON SCHEMA public TO ${to};
GRANT SELECT ON public.types, public.orders, public."Orders", public.uniq, public.uniq_partial, public.nokey,
  public.v_orders, public.mv_totals, public.mv_empty, public.p, public.p_eu, public.p_us, public.parent, public.child
  TO ${to};
GRANT SELECT (id, email) ON public.users TO ${to};
GRANT SELECT ON hidden.secret TO ${to};
`;
}

/** One role and one database, seeded, with a name only this test file knows. */
export async function createCustomerDatabase(): Promise<CustomerDatabase> {
  const name = `${DATABASE_PREFIX}${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
  const password = `customer pass 'q' "d" \\ ${randomBytes(6).toString("hex")}`;
  const port = Number(new URL(customerServerUrl()).port);

  const server = await superuser();
  try {
    await server.query(`CREATE ROLE ${escapeIdentifier(name)} LOGIN PASSWORD ${escapeLiteral(password)}`);
    await server.query(`CREATE DATABASE ${escapeIdentifier(name)}`);
    await server.query(`REVOKE ALL ON DATABASE ${escapeIdentifier(name)} FROM PUBLIC`);
    await server.query(`GRANT CONNECT ON DATABASE ${escapeIdentifier(name)} TO ${escapeIdentifier(name)}`);
  } finally {
    await server.end();
  }

  const inside = await superuser(name);
  await inside.query(seedSql(name));
  const extraRoles: string[] = [];

  return {
    host: "127.0.0.1",
    port,
    database: name,
    user: name,
    password,
    ca: customerServerCa(),
    admin: async <Row extends Record<string, unknown>>(text: string, values?: unknown[]) =>
      (await inside.query<Row>(text, values)).rows,
    role: async (suffix, options) => {
      const role = `${name}_${suffix}`;
      extraRoles.push(role);
      await inside.query(
        `CREATE ROLE ${escapeIdentifier(role)} ${options.login ? "LOGIN" : "NOLOGIN"} PASSWORD ${escapeLiteral(password)}`,
      );
      if (options.connect) await inside.query(`GRANT CONNECT ON DATABASE ${escapeIdentifier(name)} TO ${escapeIdentifier(role)}`);
      return role;
    },
    drop: async () => {
      await inside.end().catch(() => undefined);
      const cleanup = await superuser();
      try {
        await cleanup.query(`DROP DATABASE IF EXISTS ${escapeIdentifier(name)} WITH (FORCE)`);
        for (const role of extraRoles) await cleanup.query(`DROP ROLE IF EXISTS ${escapeIdentifier(role)}`);
        await cleanup.query(`DROP ROLE IF EXISTS ${escapeIdentifier(name)}`);
      } finally {
        await cleanup.end();
      }
    },
  };
}
