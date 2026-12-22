import { describe, expect, it } from "vitest";
import { isEnumerating } from "../src/modules/ingestion/source-plugin.js";
import { RuntimeSourceSession } from "../src/modules/ingestion/source-session.js";
import { SqlProbeRefusal } from "../src/modules/ingestion/sql-probe-refusal.js";
import { SqlText } from "../src/modules/ingestion/sql-text.js";
import { SqlFailure } from "../src/modules/ingestion/sql-failure.js";
import { AccountNotKnown } from "../src/modules/ingestion/sources/postgres/errors.js";
import { postgresSource } from "../src/modules/ingestion/sources/postgres/postgres.js";
import type { SqlRow, SqlTarget, SqlTransport } from "../src/modules/ingestion/transport.js";

/**
 * **The PostgreSQL plugin's identity slot and the census's two read-wide failures**. The route
 * comes from `target()`, never the server; the server answers the role, its version and whether anything
 * is readable, in one statement.
 *
 * The transport here is a stub: what it cannot prove — the statements against a real server, the
 * listing predicate — `integration/database-connect.test.ts`, `integration/postgres-census.test.ts` and
 * `integration/postgres-read.test.ts` prove against the customer PostgreSQL.
 */

const TARGET: SqlTarget = { host: "DB.Example.Test", port: 6432, database: "shop", user: "moat8_reader", ssh: null };

function sessionAnswering(row: SqlRow): { session: RuntimeSourceSession; statements: SqlText[] } {
  const statements: SqlText[] = [];
  const sql: SqlTransport = {
    query: (statement) => {
      statements.push(statement);
      return Promise.resolve([row]);
    },
    copyOut: () => {
      throw new Error("the probe copies nothing");
    },
    target: () => TARGET,
  };
  const session = new RuntimeSourceSession({
    sourceType: "postgres",
    connectionId: "c",
    cursor: undefined,
    mode: "full",
    signal: new AbortController().signal,
    sql,
  });
  return { session, statements };
}

describe("providerAccount", () => {
  it("answers the route as the account, the login role as the owner and <database> @ <host> as the name", async () => {
    const { session, statements } = sessionAnswering({ role: "moat8_reader", server_version_num: "170002", readable: "t" });

    await expect(postgresSource.providerAccount(session)).resolves.toEqual({
      account: "db.example.test:6432/shop",
      credentialOwner: "moat8_reader",
      accountName: "shop @ db.example.test",
    });
    // One statement, and only one: the probe's whole cost on the customer's server (§7, §17 C36).
    expect(statements).toHaveLength(1);
  });

  it("refuses a server below PostgreSQL 12 as server_too_old, before judging what it can read", async () => {
    const { session } = sessionAnswering({ role: "moat8_reader", server_version_num: "110022", readable: "f" });

    const refused = await postgresSource.providerAccount(session).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(SqlProbeRefusal);
    expect((refused as SqlProbeRefusal).reason).toBe("server_too_old");
  });

  it("accepts PostgreSQL 12 itself", async () => {
    const { session } = sessionAnswering({ role: "r", server_version_num: "120000", readable: "t" });

    await expect(postgresSource.providerAccount(session)).resolves.toMatchObject({ credentialOwner: "r" });
  });

  it("refuses a role that can read no relation as nothing_readable", async () => {
    const { session } = sessionAnswering({ role: "moat8_reader", server_version_num: "170002", readable: "f" });

    const refused = await postgresSource.providerAccount(session).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(SqlProbeRefusal);
    expect((refused as SqlProbeRefusal).reason).toBe("nothing_readable");
  });
});

describe("the census's read-wide failures [spec §10.3, §16]", () => {
  const plugin = postgresSource;
  if (isEnumerating(plugin)) throw new Error("PostgreSQL declares a census (§10.1)");
  const extractor = plugin.extractor;

  /** One census page of one relation, as `censusPage` answers it. */
  const PAGE_ROW: SqlRow = {
    nspname: "public",
    relname: "orders",
    kind: "r",
    quoted: "public.orders",
    node_id: "public.orders",
    columns: JSON.stringify([{ name: "id", notNull: true, sortable: true, type: "integer", collation: null }]),
    unique_indexes: JSON.stringify([
      { name: "orders_pkey", primary: true, valid: true, partial: false, replicaIdentity: false, columns: ["id"] },
    ]),
    printed_sha: "a".repeat(64),
  };

  /** A session whose first statement answers the page and whose second — the version statement — throws `failure`. */
  function sessionFailingTheVersion(failure: unknown): RuntimeSourceSession {
    let calls = 0;
    const sql: SqlTransport = {
      query: () => (calls++ === 0 ? Promise.resolve([PAGE_ROW]) : Promise.reject(failure)),
      copyOut: () => {
        throw new Error("the census copies nothing");
      },
      target: () => TARGET,
    };
    return new RuntimeSourceSession({
      sourceType: "postgres",
      connectionId: "c",
      cursor: undefined,
      mode: "full",
      signal: new AbortController().signal,
      sql,
    });
  }

  /** `account: null` is a Connection whose route is not bound yet. */
  async function drain(session: RuntimeSourceSession, account: string | null = "db.example.test:6432/shop"): Promise<unknown[]> {
    const context = {
      config: { rowLimit: 5000, selection: [], nodeSettings: [] },
      connectionId: "c",
      pathName: null,
      cursor: undefined,
      mode: "full" as const,
      providerAccountId: account ?? undefined,
    };
    const walk = await extractor.census(session, context);
    const entries: unknown[] = [];
    for await (const entry of walk ?? []) entries.push(entry);
    return entries;
  }

  it("throws a lost connection out of the census rather than marking every relation unread", async () => {
    const lost = new SqlFailure({ stage: "statement", sqlstate: "57P01", connectionLost: true });
    await expect(drain(sessionFailingTheVersion(lost))).rejects.toBe(lost);
  });

  it("throws the server's refusals of load (53100, 53200, 53300) out of the census, as read-wide (§12.2)", async () => {
    for (const sqlstate of ["53100", "53200", "53300"]) {
      const refused = new SqlFailure({ stage: "statement", sqlstate });
      await expect(drain(sessionFailingTheVersion(refused)), sqlstate).rejects.toBe(refused);
    }
  });

  it("marks a relation-level failure unread and walks on", async () => {
    const entries = await drain(sessionFailingTheVersion(new SqlFailure({ stage: "statement", sqlstate: "57014" })));
    expect(entries.slice(0, 2)).toEqual([
      { sourceObjectId: "public.orders", kind: "postgresRows", version: "unread:57014" },
      { sourceObjectId: "public.orders", kind: "postgresSummary", version: "unread:57014" },
    ]);
  });

  it("fails a read with no route to name its folder, before a statement runs", async () => {
    const { session, statements } = sessionAnswering({});
    await expect(drain(session, null)).rejects.toBeInstanceOf(AccountNotKnown);
    expect(statements).toHaveLength(0);
    expect(postgresSource.errorClassifier(new AccountNotKnown()).kind).toBe("fatal");
  });
});
