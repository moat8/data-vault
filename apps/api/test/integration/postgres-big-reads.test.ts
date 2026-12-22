import { connectDatabaseResponseSchema } from "@moat8/contract";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { ReadBounds } from "../../src/modules/ingestion/source-runtime.js";
import type { RefreshService } from "../../src/modules/refresh/refresh.service.js";
import { PulseService } from "../../src/modules/vault/pulse.service.js";
import { newUuidV7 } from "../../src/platform/db/uuid.js";
import { CSRF_HEADER } from "../../src/platform/http/csrf.js";
import { type TestAccountFixture, createTestAccount } from "../support/account-fixture.js";
import { boundedRefresh, readVault } from "../support/bounded-refresh.js";
import { logsDuring } from "../support/captured-logs.js";
import { CUSTOMER_GUARD_ALLOW, type CustomerDatabase, createCustomerDatabase } from "../support/customer-database.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeCustomerDatabase } from "../support/describe-integration.js";
import { type FakeGoogle, startFakeGoogle } from "../support/fake-google.js";
import { TEST_CLIENT_ID, TEST_CLIENT_SECRET, TEST_PUBLIC_ORIGIN, type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **Big relations land whole rows, big Connections land in portions**  — the real Source through the real refresh, against the
 * customer PostgreSQL and real Postgres, Redis and MinIO, with the two byte bounds shrunk to kilobytes.
 *
 * The bounds are the only thing not production's: the runtime is built with test-sized ones through
 * its constructor (`boundedRefresh`), because the spec's numbers — a 32 MiB ceiling per relation and a
 * 512 MiB budget per pass — would need that many bytes of rows in the customer database. Everything
 * the bounds act on — the COPY's own bytes, the whole-record cut, the reopen, the version diff that
 * resumes a portioned read — is real.
 *
 * What it cannot prove: a managed provider, a pooler or a standby; the spec's numbers
 * themselves (`source-runtime.ts` and `sql-adapter.ts` hold them; `census-reads.test.ts` reaches the
 * real 512 MiB with a fake Source).
 */

const DATABASE_PATH = "/api/dashboard/connections/database";
const MINUTE = 60_000;

const sha256 = (bytes: string | Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

interface ManifestRow {
  readonly path: string;
  readonly source_version: string | null;
  readonly content_hash: string | null;
}

describeCustomerDatabase("PostgreSQL: big relations land whole rows, big Connections land in portions", () => {
  const schema = useIntegrationSchema();
  let google: FakeGoogle;
  let api: TestApi;
  let customer: CustomerDatabase;
  let pulses: PulseService;
  let clock = Date.now();

  beforeAll(async () => {
    customer = await createCustomerDatabase();
    google = await startFakeGoogle(TEST_CLIENT_ID, TEST_CLIENT_SECRET);
    api = await bootApi({ schema: schema.name, googleUrl: google.url, env: { OUTBOUND_GUARD_ALLOW: CUSTOMER_GUARD_ALLOW.join(",") } });
    pulses = api.app.get(PulseService);
  }, 60_000);

  afterAll(async () => {
    await api?.close();
    await google?.close();
    await customer?.drop();
  });

  interface Connected {
    readonly fixture: TestAccountFixture;
    /** `postgres/<database>@<host>__<h8>/`, from the spec's formula (§11.1). */
    readonly folder: string;
    /** A refresh whose runtime reads under this Connection's test-sized bounds. */
    readonly refresh: RefreshService;
  }

  function asBrowser(fixture: TestAccountFixture, path: string, body: unknown): Promise<Response> {
    return fetch(`${api.baseUrl}${path}`, {
      method: "POST",
      headers: {
        origin: TEST_PUBLIC_ORIGIN,
        cookie: `session=${fixture.browser.session}; session_csrf=${fixture.browser.csrf}`,
        "x-moat8-vault": fixture.browser.vault!, [CSRF_HEADER]: fixture.browser.csrf ?? "",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  }

  /** A Vault with one active PostgreSQL Connection selecting one schema, made through the route a browser uses. */
  async function aConnection(selected: string, bounds: ReadBounds): Promise<Connected> {
    api.resetRegistrationLimit();
    const fixture = await createTestAccount({
      api,
      google,
      schema,
      identity: { sub: `postgres-big-${newUuidV7()}`, email: `postgres-big-${newUuidV7()}@example.com` },
    });
    const created = await asBrowser(fixture, DATABASE_PATH, {
      source_type: "postgres",
      config: { selection: [selected] },
      database: {
        host: customer.host,
        port: customer.port,
        name: customer.database,
        user: customer.user,
        password: customer.password,
        tls: { mode: "verify-full", ca: customer.ca },
      },
    });
    const text = await created.text();
    expect(created.status, text).toBe(201);
    connectDatabaseResponseSchema.parse(JSON.parse(text));
    const account = `${customer.host}:${customer.port}/${customer.database}`;
    return {
      fixture,
      folder: `postgres/${customer.database}@${customer.host}__${sha256(account).slice(0, 8)}/`,
      refresh: boundedRefresh(api.app, bounds),
    };
  }

  /** One refresh, sixteen minutes after the last (`minReadInterval`'s floor is real here too). */
  async function read(connected: Connected): Promise<{ readonly failedReads: number; readonly logs: string }> {
    clock += 16 * MINUTE;
    const at = new Date(clock);
    await pulses.pulse(connected.fixture.scope, { manifestVersion: null }, at);
    const { result, logs } = await logsDuring(() => readVault(connected.refresh, connected.fixture.scope, at));
    if (result.kind !== "refreshed") throw new Error(`the refresh did not run: ${result.kind}`);
    return { failedReads: result.failedReads, logs };
  }

  async function rowsOf(connected: Connected): Promise<ManifestRow[]> {
    const { rows } = await schema.query<ManifestRow>(
      "select path, source_version, content_hash from manifest_files where vault_id = $1 order by path",
      [connected.fixture.scope.vaultId],
    );
    return rows;
  }

  /** A landed file's bytes, as a Device downloads them. */
  async function download(connected: Connected, leaf: string): Promise<string> {
    const response = await connected.fixture.client.get(`/api/device/files/download?path=${encodeURIComponent(connected.folder + leaf)}`);
    expect(response.status, leaf).toBe(200);
    return response.text();
  }

  /** A schema of the scenario's own, readable by the customer role, with what `ddl` creates in it. */
  async function aSchema(name: string, ddl: string): Promise<void> {
    const to = `"${customer.user}"`;
    await customer.admin(`CREATE SCHEMA ${name}; SET search_path = ${name}; ${ddl}; RESET search_path;
      GRANT USAGE ON SCHEMA ${name} TO ${to}; GRANT SELECT ON ALL TABLES IN SCHEMA ${name} TO ${to};`);
  }

  // ── The byte ceiling [§11.6] ───────────────────────────────────────────────────────────────────────

  /**
   * A test-sized ceiling of 1 100 bytes. `big` prints a 5-byte header and then 100-byte rows (ids 10 to
   * 99, each `NN,` + 96 bytes + LF), except id 20: a quoted value whose first line ends inside the
   * ceiling and whose rest runs past it. So the last LF before the ceiling is *inside* a value, and the
   * whole-record prefix is the header and ids 10–19 — 1 005 bytes.
   */
  const CUT_CEILING = 1_100;

  it("lands the whole-row prefix of a relation over the ceiling, a header alone when its first row is over, and reads the next relation normally", async () => {
    await aSchema(
      "s_cut",
      `CREATE TABLE big (id int PRIMARY KEY, v text);
       INSERT INTO big SELECT n, repeat('x', 96) FROM generate_series(10, 99) n WHERE n <> 20;
       INSERT INTO big VALUES (20, E'line one\\nline two ' || repeat('z', 200));
       CREATE TABLE first_too_big (id int PRIMARY KEY, v text);
       INSERT INTO first_too_big VALUES (1, repeat('y', 2000)), (2, 'fits');
       CREATE TABLE small (id int PRIMARY KEY, v text);
       INSERT INTO small VALUES (1, 'a'), (2, 'b')`,
    );
    const connected = await aConnection("s_cut", { copyCeilingBytes: CUT_CEILING });

    const { failedReads, logs } = await read(connected);

    // A cut is a success: nothing failed, nothing was skipped, nothing reached the classifier.
    expect(failedReads, logs).toBe(0);
    expect(logs).toContain("with 0 object(s) skipped");
    expect((await rowsOf(connected)).map((row) => row.path.slice(connected.folder.length))).toEqual([
      "s_cut.big.csv",
      "s_cut.big.md",
      "s_cut.first_too_big.csv",
      "s_cut.first_too_big.md",
      "s_cut.small.csv",
      "s_cut.small.md",
    ]);

    const rows = Array.from({ length: 10 }, (_, index) => `${10 + index},${"x".repeat(96)}\n`).join("");
    const big = await download(connected, "s_cut.big.csv");
    expect(big).toBe(`id,v\n${rows}`);
    expect(big).toHaveLength(1_005);
    // The summary counts what the table holds (89 + the multi-line row = 90), more than the file's 10.
    expect(await download(connected, "s_cut.big.md")).toContain("**Rows:** 90 in the table.");

    expect(await download(connected, "s_cut.first_too_big.csv")).toBe("id,v\n");
    expect(await download(connected, "s_cut.first_too_big.md")).toContain("**Rows:** 2 in the table.");

    // After two cuts dropped the connection, the same session reopened and read the rest whole.
    expect(await download(connected, "s_cut.small.csv")).toBe("id,v\n1,a\n2,b\n");
  }, 60_000);

  // ── The byte budget [§10.5] ────────────────────────────────────────────────────────────────────────

  /**
   * A test-sized budget of one byte. Three relations name seven files; the body pass's four workers
   * take the first four — `a`'s and `b`'s — at once, the first of them to land passes the budget, so
   * no fifth is taken and the pass lands the four in flight. A budget of kilobytes would let a small
   * `.md` landing first free a worker for a fifth, and which one lands first is not this test's to pin.
   */
  const PORTION_BUDGET = 1;

  it("lands a Connection over the byte budget in two reads, the second fetching only what the first did not land", async () => {
    const table = (name: string): string =>
      `CREATE TABLE ${name} (id int PRIMARY KEY, v text); INSERT INTO ${name} SELECT n, repeat('x', 96) FROM generate_series(10, 29) n`;
    await aSchema("s_portions", [table("a"), table("b"), table("c")].join(";\n"));
    const connected = await aConnection("s_portions", { bodyFetchBudgetBytes: PORTION_BUDGET });
    const leaves = async (): Promise<string[]> => (await rowsOf(connected)).map((row) => row.path.slice(connected.folder.length));

    const first = await read(connected);
    expect(first.failedReads, first.logs).toBe(0);
    expect(first.logs).toContain("census named 6 entries, 6 changed after the diff");
    expect(await leaves()).toEqual(["s_portions.a.csv", "s_portions.a.md", "s_portions.b.csv", "s_portions.b.md"]);
    const portion = await rowsOf(connected);
    expect(portion.every((row) => row.source_version !== null && row.content_hash !== null)).toBe(true);

    const second = await read(connected);
    expect(second.failedReads, second.logs).toBe(0);
    expect(second.logs).toContain("census named 6 entries, 2 changed after the diff");
    expect(await leaves()).toEqual([
      "s_portions.a.csv",
      "s_portions.a.md",
      "s_portions.b.csv",
      "s_portions.b.md",
      "s_portions.c.csv",
      "s_portions.c.md",
    ]);
    // The first portion was not fetched again: its rows are as the first read left them.
    expect((await rowsOf(connected)).filter((row) => portion.some((landed) => landed.path === row.path))).toEqual(portion);

    // And the whole Connection is now held: nothing is left to fetch.
    const third = await read(connected);
    expect(third.logs).toContain("census named 6 entries, 0 changed after the diff");
  }, 60_000);
});
