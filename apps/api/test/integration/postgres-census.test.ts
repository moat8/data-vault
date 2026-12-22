import { randomUUID } from "node:crypto";
import { vaultScopeForTest } from "../../src/platform/db/scope/vault-scope.testing.js";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { SignInService } from "../../src/modules/identity/sign-in.service.js";
import { pastedAccess } from "../../src/modules/ingestion/credential-authorizer.js";
import { type CensusEntry, type ExtractorContext, type SourcePlugin, isEnumerating } from "../../src/modules/ingestion/source-plugin.js";
import { ObjectReadFailure } from "../../src/modules/ingestion/source-outcome.js";
import { SourceRuntime } from "../../src/modules/ingestion/source-runtime.js";
import type { SourceSession } from "../../src/modules/ingestion/source-session.js";
import type { PostgresConfig } from "../../src/modules/ingestion/sources/postgres/config.js";
import { NothingReadable } from "../../src/modules/ingestion/sources/postgres/errors.js";
import { postgresSource } from "../../src/modules/ingestion/sources/postgres/postgres.js";
import type { PostgresRaw } from "../../src/modules/ingestion/sources/postgres/raw.js";
import { CUSTOMER_GUARD_ALLOW, type CustomerDatabase, createCustomerDatabase } from "../support/customer-database.js";
import { useIntegrationSchema } from "../support/database.js";
import { describeCustomerDatabase } from "../support/describe-integration.js";
import { type TestApi, bootApi } from "../support/sign-in.js";

/**
 * **The census and `fetchObject` against a real server**  — the plugin's two read slots through a session the real
 * runtime opens on the customer PostgreSQL, below the refresh. `postgres-read.test.ts` drives the same
 * plugin through the refresh, where the version diff and reconciliation are real.
 *
 * What it cannot prove: a managed provider, a pooler or a standby.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const ROUTE_ACCOUNT = "127.0.0.1:5435/customer";

/** The relations the shared seed lists for the customer role (§9.2): no unpopulated matview, no child, no hidden schema. */
const SEEDED_IDS = [
  "public.Orders~74e5f6f1",
  "public.mv_totals",
  "public.nokey",
  "public.orders",
  "public.p",
  "public.parent",
  "public.types",
  "public.uniq",
  "public.uniq_partial",
  "public.users",
  "public.v_orders",
];

const plugin = postgresSource;
if (isEnumerating(plugin)) throw new Error("PostgreSQL declares a census (§10.1)");
const extractor = plugin.extractor;

describeCustomerDatabase("PostgreSQL: the census and fetchObject", () => {
  const schema = useIntegrationSchema();
  let api: TestApi;
  let customer: CustomerDatabase;
  let vaultId: string;
  const sessions: AbortController[] = [];

  beforeAll(async () => {
    customer = await createCustomerDatabase();
    const to = `"${customer.user}"`;
    // A view whose rows version fails and whose COPY does not: its function refuses to run inside the
    // version statement, which is the only statement that hashes rows (§10.3).
    await customer.admin(`
      CREATE FUNCTION public.refuse_the_hash() RETURNS int LANGUAGE plpgsql VOLATILE AS $$
      BEGIN
        IF strpos(current_query(), 'bit(64)') > 0 THEN RAISE EXCEPTION 'no hashing here' USING ERRCODE = '22023'; END IF;
        RETURN 1;
      END $$;
      CREATE VIEW public.unhashable AS SELECT id, public.refuse_the_hash() AS one FROM public.orders WHERE id <= 3;
      GRANT SELECT ON public.unhashable TO ${to};
    `);
    api = await bootApi({ schema: schema.name, env: { OUTBOUND_GUARD_ALLOW: CUSTOMER_GUARD_ALLOW.join(",") } });
  }, 60_000);

  beforeEach(async () => {
    // Each schema is cleared between tests. Register a real Account/Vault so runtime admission
    // exercises its normal database lookup before the customer's SQL boundary.
    const account = await api.app.get(SignInService).resolveByEmail("postgres-census@example.test", { clientIp: null, tipsOptOut: true });
    vaultId = account.vaultId;
  });

  afterEach(() => {
    for (const session of sessions.splice(0)) session.abort();
  });

  afterAll(async () => {
    await api?.close();
    await customer?.drop();
  });

  function sessionAs(user: string = customer.user): SourceSession {
    const signal = new AbortController();
    sessions.push(signal);
    return api.app.get(SourceRuntime).openSession({
      connectionId: randomUUID(),
      scope: vaultScopeForTest(vaultId),
      budgetIdentity: { kind: "identified", providerAccount: `${customer.host}:${customer.port}/${customer.database}`, credentialOwner: null },
      plugin: plugin as unknown as SourcePlugin,
      access: pastedAccess(plugin.authKind, {
        host: customer.host,
        port: customer.port,
        database: customer.database,
        user,
        password: customer.password,
        tls: { mode: "verify-full", ca: customer.ca },
      }),
      signal: signal.signal,
    });
  }

  function contextOf(config: Partial<PostgresConfig> = {}): ExtractorContext<PostgresConfig> {
    return {
      config: { rowLimit: 5000, selection: [], nodeSettings: [], ...config },
      connectionId: randomUUID(),
      pathName: null,
      cursor: undefined,
      mode: "full",
      providerAccountId: ROUTE_ACCOUNT,
    };
  }

  async function censusOf(session: SourceSession, context: ExtractorContext<PostgresConfig>): Promise<CensusEntry[]> {
    const walk = await extractor.census(session, context);
    if (walk === undefined) throw new Error("the PostgreSQL census never declines (§10.7)");
    const entries: CensusEntry[] = [];
    for await (const entry of walk) entries.push(entry);
    return entries;
  }

  const idsOf = (entries: readonly CensusEntry[], kind: string): string[] =>
    entries.filter((entry) => entry.kind === kind).map((entry) => entry.sourceObjectId).sort();

  it("names every listed relation twice without creating a legacy README", async () => {
    const entries = await censusOf(sessionAs(), contextOf());

    const relations = [...SEEDED_IDS, "public.unhashable"].sort();
    expect(idsOf(entries, "postgresRows")).toEqual(relations);
    expect(idsOf(entries, "postgresSummary")).toEqual(relations);
    expect(idsOf(entries, "postgresReadme")).toEqual([]);
    expect(entries).toHaveLength(relations.length * 2);
    for (const entry of entries.filter((each) => each.sourceObjectId !== "public.unhashable")) {
      expect(entry.version, `${entry.sourceObjectId} ${entry.kind}`).toMatch(/^v1:[0-9a-f]{64}$/);
    }
  });

  it("names the same versions on a second census of an unchanged database", async () => {
    const first = await censusOf(sessionAs(), contextOf());
    const second = await censusOf(sessionAs(), contextOf());
    expect(second).toEqual(first);
  });

  it("moves the rows version with any column, even beside a column named like the statement's row alias", async () => {
    // `t` is the version statement's alias for the row: a column of that name must not become what is hashed.
    await customer.admin(`CREATE SCHEMA shadow; CREATE TABLE shadow.rows (id int PRIMARY KEY, t text, other text);
      INSERT INTO shadow.rows VALUES (1, 'same', 'before');
      GRANT USAGE ON SCHEMA shadow TO "${customer.user}"; GRANT SELECT ON shadow.rows TO "${customer.user}"`);
    const rowsVersion = async (): Promise<string | undefined> =>
      (await censusOf(sessionAs(), contextOf({ selection: ["shadow"] }))).find((entry) => entry.kind === "postgresRows")?.version;

    const before = await rowsVersion();
    await customer.admin("UPDATE shadow.rows SET other = 'after'");
    expect(await rowsVersion()).not.toBe(before);
  });

  it("yields a relation whose version statement fails with unread:<sqlstate> for both its entries (§10.3)", async () => {
    const entries = await censusOf(sessionAs(), contextOf());
    expect(entries.filter((entry) => entry.sourceObjectId === "public.unhashable").map((entry) => entry.version)).toEqual([
      "unread:22023",
      "unread:22023",
    ]);
  });

  it("narrows to the selection: a relation's id and a schema's id, matched on the server", async () => {
    const one = await censusOf(sessionAs(), contextOf({ selection: ["public.orders"] }));
    expect(idsOf(one, "postgresRows")).toEqual(["public.orders"]);

    // The exotic twin is selected by its browse node id (`~` + 16 hex), which is not its stable id.
    const whole = await censusOf(sessionAs(), contextOf({ selection: ["public"] }));
    expect(idsOf(whole, "postgresRows")).toContain("public.Orders~74e5f6f1");
  });

  it("throws NothingReadable, never an empty census, when the role reads nothing or the selection resolves to nothing (§10.7)", async () => {
    await expect(censusOf(sessionAs(), contextOf({ selection: ["public.no_such_relation"] }))).rejects.toBeInstanceOf(NothingReadable);

    const blind = await customer.role("blind", { login: true, connect: true });
    await expect(censusOf(sessionAs(blind), contextOf())).rejects.toBeInstanceOf(NothingReadable);
  });

  it("lands one Entity of the asked kind for each of the three kinds", async () => {
    const session = sessionAs();
    const context = contextOf();
    for (const [sourceObjectId, kind] of [
      ["public.orders", "postgresRows"],
      ["public.Orders~74e5f6f1", "postgresSummary"],
      ["README", "postgresReadme"],
    ] as const) {
      const entity = await extractor.fetchObject(session, context, { sourceObjectId, kind });
      expect(entity.kind).toBe(kind);
      expect((entity.raw as PostgresRaw).kind).toBe(kind);
      expect(String(entity.stableId)).toBe(sourceObjectId);
    }
  });

  it("reads one row of every type as the committed CSV, byte for byte (§11.4)", async () => {
    const entity = await extractor.fetchObject(sessionAs(), contextOf(), { sourceObjectId: "public.types", kind: "postgresRows" });
    const raw = entity.raw as PostgresRaw;
    if (raw.kind !== "postgresRows") throw new Error("a rows fetch lands rows");
    expect(Buffer.from(raw.csv).toString("utf8")).toBe(readFileSync(resolve(HERE, "../fixtures/postgres/pg17-types.csv"), "utf8"));
  });

  it("answers an id the listing does not hold as that object's itemGone (§10.6)", async () => {
    for (const kind of ["postgresRows", "postgresSummary"] as const) {
      const thrown = await extractor
        .fetchObject(sessionAs(), contextOf(), { sourceObjectId: "public.dropped_long_ago", kind })
        .catch((error: unknown) => error);
      expect(thrown).toBeInstanceOf(ObjectReadFailure);
      expect(plugin.errorClassifier((thrown as ObjectReadFailure).failure).kind).toBe("itemGone");
    }
  });
});
