import { describe, expect, it } from "vitest";
import { Exporter } from "../src/modules/export/exporter.js";
import { CsvRecordScanner } from "../src/modules/ingestion/csv-record-scanner.js";
import { type EffectiveOrder, type OrderFacts, effectiveOrder } from "../src/modules/ingestion/sources/postgres/order.js";
import { postgresSource } from "../src/modules/ingestion/sources/postgres/postgres.js";
import {
  type PostgresRaw,
  type PostgresSummaryRaw,
  type PrintedFacts,
  postgresEntity,
} from "../src/modules/ingestion/sources/postgres/raw.js";
import { expectGoldenFile } from "./support/golden.js";

/**
 * **What a relation becomes on disk**. The goldens pin the Normalizer — bytes in, files out — through the real Exporter.
 * What the server prints is pinned by `integration/postgres-read.test.ts` against a real server.
 *
 * Every table, name, value and host here is synthetic. The byte-cut case cuts its bytes
 * with the adapter's own record scanner at a test-sized ceiling; `integration/postgres-big-reads.test.ts`
 * cuts a real COPY through the whole read.
 */

const ACCOUNT = "db.acme.test:5432/shop";
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

const ORDERS_FACTS: OrderFacts = {
  columns: [
    { name: "id", notNull: true, sortable: true },
    { name: "status", notNull: true, sortable: true },
    { name: "note", notNull: false, sortable: true },
  ],
  uniqueIndexes: [{ name: "orders_pkey", primary: true, valid: true, partial: false, replicaIdentity: false, columns: ["id"] }],
};

const ORDERS_PRINTED: PrintedFacts = {
  kind: "r",
  comment: "Orders placed in the web shop.",
  columns: [
    { name: "id", type: "bigint", notNull: true, default: "nextval('orders_id_seq'::regclass)", comment: null },
    { name: "status", type: "order_status", notNull: true, default: "'new'::order_status", comment: "Lifecycle | see docs" },
    { name: "note", type: "character varying(80)", notNull: false, default: null, comment: null },
  ],
  leftOut: 0,
  constraints: [
    { type: "p", name: "orders_pkey", definition: "PRIMARY KEY (id)", columns: null, target: null, targetColumns: null },
    { type: "u", name: "orders_external_ref_key", definition: "UNIQUE (external_ref)", columns: null, target: null, targetColumns: null },
    {
      type: "f",
      name: "orders_customer_id_fkey",
      definition: "FOREIGN KEY (customer_id) REFERENCES customers(id)",
      columns: ["customer_id"],
      target: "public.customers",
      targetColumns: ["id"],
    },
    { type: "c", name: "orders_total_check", definition: "CHECK ((total >= (0)::numeric))", columns: null, target: null, targetColumns: null },
  ],
  definition: null,
};

function summary(overrides: Partial<PostgresSummaryRaw> & { order?: EffectiveOrder } = {}): PostgresSummaryRaw {
  return {
    kind: "postgresSummary",
    account: ACCOUNT,
    id: "public.orders",
    quoted: "public.orders",
    facts: ORDERS_PRINTED,
    count: "4182",
    order: effectiveOrder(ORDERS_FACTS, {}),
    rowLimit: 5000,
    ...overrides,
  };
}

const ORDERS_CSV = 'id,status,note\n1,new,\n2,paid,""\n3,paid,"two\nlines, and a ""quote"""\n';

describe("a relation's two files", () => {
  it("t1: a keyed table under its limit", () => {
    expectGoldenFile("t1-orders", postgresSource, postgresEntity({ kind: "postgresRows", account: ACCOUNT, id: "public.orders", csv: encode(ORDERS_CSV) }), {
      kind: "postgresRows",
    });
    expectGoldenFile("t1-orders", postgresSource, postgresEntity(summary()), { kind: "postgresSummary" });
  });

  it("t2: a keyed table at its limit, read by a person's column descending", () => {
    const order = effectiveOrder(ORDERS_FACTS, { orderBy: "status", direction: "desc" });
    expectGoldenFile("t2-at-limit", postgresSource, postgresEntity(summary({ count: "5000", order })), { kind: "postgresSummary" });
  });

  it("t3: a table with no rows is its header, and its summary says none", () => {
    expectGoldenFile(
      "t3-empty",
      postgresSource,
      postgresEntity({ kind: "postgresRows", account: ACCOUNT, id: "public.archive", csv: encode("id,kept_at\n") }),
      { kind: "postgresRows" },
    );
    expectGoldenFile(
      "t3-empty",
      postgresSource,
      postgresEntity(
        summary({
          id: "public.archive",
          quoted: "public.archive",
          count: "0",
          facts: {
            ...ORDERS_PRINTED,
            comment: null,
            columns: [
              { name: "id", type: "integer", notNull: true, default: null, comment: null },
              { name: "kept_at", type: "timestamp with time zone", notNull: false, default: "now()", comment: null },
            ],
            constraints: [ORDERS_PRINTED.constraints[0]!],
          },
          order: effectiveOrder({ columns: [{ name: "id", notNull: true, sortable: true }], uniqueIndexes: ORDERS_FACTS.uniqueIndexes }, {}),
        }),
      ),
      { kind: "postgresSummary" },
    );
  });

  it("t4: an exotic name lands under its hashed id", () => {
    expectGoldenFile(
      "t4-exotic",
      postgresSource,
      postgresEntity({ kind: "postgresRows", account: ACCOUNT, id: "public.Orders~74e5f6f1", csv: encode("id,v\n1,upper-case twin\n") }),
      { kind: "postgresRows" },
    );
    expectGoldenFile(
      "t4-exotic",
      postgresSource,
      postgresEntity(
        summary({
          id: "public.Orders~74e5f6f1",
          quoted: 'public."Orders"',
          count: "1",
          facts: {
            kind: "r",
            comment: null,
            columns: [
              { name: "id", type: "integer", notNull: true, default: null, comment: null },
              { name: "v", type: "text", notNull: false, default: null, comment: null },
            ],
            leftOut: 0,
            constraints: [{ type: "p", name: "Orders_pkey", definition: "PRIMARY KEY (id)", columns: null, target: null, targetColumns: null }],
            definition: null,
          },
        }),
      ),
      { kind: "postgresSummary" },
    );
  });

  it("t5: a view with no key is ordered by every column, and prints its definition", () => {
    const facts: OrderFacts = {
      columns: [
        { name: "id", notNull: false, sortable: true },
        { name: "customer", notNull: false, sortable: true },
      ],
      uniqueIndexes: [],
    };
    expectGoldenFile(
      "t5-view",
      postgresSource,
      postgresEntity(
        summary({
          id: "public.v_orders",
          quoted: "public.v_orders",
          count: "12",
          order: effectiveOrder(facts, {}),
          facts: {
            kind: "v",
            comment: "Orders worth more than ten.",
            columns: [
              { name: "id", type: "bigint", notNull: false, default: null, comment: null },
              { name: "customer", type: "text", notNull: false, default: null, comment: null },
            ],
            leftOut: 0,
            constraints: [],
            definition: " SELECT id,\n    customer\n   FROM orders\n  WHERE (total > (10)::numeric);",
          },
        }),
      ),
      { kind: "postgresSummary" },
    );
  });

  it("t6: a column-granted table says how many columns it leaves out", () => {
    expectGoldenFile(
      "t6-column-granted",
      postgresSource,
      postgresEntity(
        summary({
          id: "public.users",
          quoted: "public.users",
          count: "2",
          order: effectiveOrder({ columns: [{ name: "id", notNull: true, sortable: true }, { name: "email", notNull: true, sortable: true }], uniqueIndexes: ORDERS_FACTS.uniqueIndexes }, {}),
          facts: {
            kind: "r",
            comment: null,
            columns: [
              { name: "id", type: "integer", notNull: true, default: null, comment: null },
              { name: "email", type: "text", notNull: true, default: null, comment: null },
            ],
            leftOut: 2,
            constraints: [],
            definition: null,
          },
        }),
      ),
      { kind: "postgresSummary" },
    );
  });

  it("t9: a relation cut at the byte ceiling keeps whole rows, a multi-line value near the cut dropped whole", () => {
    // The server's COPY bytes (§11.3). Row 2 spans two lines and fits; row 3 doubles its quotes; row 4's
    // first line ends at byte 64, inside the ceiling, and the rest of its value runs past it.
    const printed = encode(
      'id,body\n1,short\n2,"two\nlines"\n3,"a ""quoted"" word"\n4,"line one\nline two\nline three, longer than the ceiling allows"\n5,after\n',
    );
    // A test-sized ceiling of 70 bytes, fed in 9-byte chunks as `copyOut` meets the stream (§11.6): the
    // chunk from byte 63 to 72 straddles the ceiling.
    const scanner = new CsvRecordScanner(70);
    for (let at = 0; at < printed.byteLength; at += 9) {
      if (!scanner.push(printed.subarray(at, at + 9))) break;
    }
    const csv = Buffer.concat(scanner.kept());
    const id = "public.notes";
    expectGoldenFile("t9-byte-cut", postgresSource, postgresEntity({ kind: "postgresRows", account: ACCOUNT, id, csv }), { kind: "postgresRows" });
    // The summary counts what the table holds — five — beside a file of three rows (§11.5).
    expectGoldenFile(
      "t9-byte-cut",
      postgresSource,
      postgresEntity(
        summary({
          id,
          quoted: id,
          count: "5",
          facts: {
            kind: "r",
            comment: null,
            columns: [
              { name: "id", type: "integer", notNull: true, default: null, comment: null },
              { name: "body", type: "text", notNull: false, default: null, comment: null },
            ],
            leftOut: 0,
            constraints: [{ type: "p", name: "notes_pkey", definition: "PRIMARY KEY (id)", columns: null, target: null, targetColumns: null }],
            definition: null,
          },
        }),
      ),
      { kind: "postgresSummary" },
    );
  });
});

describe("the README", () => {
  it("t7: says what the folder is, the CSV dialect, and lists the relations by id", () => {
    expectGoldenFile(
      "t7-readme",
      postgresSource,
      postgresEntity({
        kind: "postgresReadme",
        account: ACCOUNT,
        target: { host: "DB.Acme.Test", port: 5432, database: "shop", user: "reader", ssh: null },
        rowLimit: 5000,
        relations: [
          { id: "public.v_orders", quoted: "public.v_orders", kind: "v", comment: "Orders worth\nmore than ten." },
          { id: "public.Orders~74e5f6f1", quoted: 'public."Orders"', kind: "r", comment: null },
          { id: "public.orders", quoted: "public.orders", kind: "r", comment: "Orders | placed in the web shop." },
          { id: "sales.p", quoted: "sales.p", kind: "p", comment: null },
        ],
      }),
    );
  });

  it("t8: names the bastion of a tunnelled route", () => {
    expectGoldenFile(
      "t8-readme-tunnelled",
      postgresSource,
      postgresEntity({
        kind: "postgresReadme",
        account: "ssh://bastion.acme.test:22/localhost:5432/shop",
        target: { host: "localhost", port: 5432, database: "shop", user: "reader", ssh: { host: "bastion.acme.test", port: 22, user: "tunnel" } },
        rowLimit: 1,
        relations: [{ id: "public.orders", quoted: "public.orders", kind: "r", comment: null }],
      }),
    );
  });
});

describe("one file per Entity, of its own kind", () => {
  const exporter = new Exporter();

  it("lands each Entity as exactly one file whose kind is the Entity's", () => {
    const raws: PostgresRaw[] = [
      { kind: "postgresRows", account: ACCOUNT, id: "public.orders", csv: encode(ORDERS_CSV) },
      summary(),
      { kind: "postgresReadme", account: ACCOUNT, target: { host: "db", port: 5432, database: "shop", user: "r", ssh: null }, rowLimit: 5, relations: [] },
    ];
    for (const raw of raws) {
      const files = exporter.export(postgresEntity(raw), postgresSource.normalizer);
      expect(files.map((file) => file.object.kind)).toEqual([raw.kind]);
    }
  });

  it("passes the rows through byte for byte", () => {
    const csv = encode(ORDERS_CSV);
    const [file] = exporter.export(postgresEntity({ kind: "postgresRows", account: ACCOUNT, id: "public.orders", csv }), postgresSource.normalizer);
    expect(Buffer.from(file!.content!)).toEqual(Buffer.from(csv));
  });

  it("refuses an Entity whose kind is not its raw pocket's", () => {
    const entity = { ...postgresEntity(summary()), kind: "postgresRows" };
    expect(() => postgresSource.normalizer(entity)).toThrow(/kind/);
  });
});
