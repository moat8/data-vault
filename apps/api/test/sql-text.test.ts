import { describe, expect, it } from "vitest";
import { ident, inlinedSql, param, parameterisedSql, sql } from "../src/modules/ingestion/sql-text.js";

/**
 * **`SqlText`: no raw string reaches the SQL adapter**.
 *
 * A statement is a tagged template whose every interpolation is an identifier, a bind parameter or
 * another `SqlText`. The two renderings are the adapter's: `parameterisedSql` for `query` (bind
 * parameters as `$n`) and `inlinedSql` for `copyOut`, because `COPY` takes no bind parameters. The
 * expected texts below are written out by hand, never recomputed.
 */

describe("sql — the one way to build a statement", () => {
  it("refuses a bare string or number interpolation at the type level", () => {
    const table = "orders";
    // @ts-expect-error — a bare string is not an identifier, a parameter or a fragment.
    expect(() => sql`SELECT * FROM ${table}`).toThrow(TypeError);
    // @ts-expect-error — nor is a bare number.
    expect(() => sql`SELECT * FROM t LIMIT ${5}`).toThrow(TypeError);
  });

  it("numbers bind parameters in order and splices fragments", () => {
    const order = sql`ORDER BY ${ident("created_at")} DESC`;
    const statement = sql`SELECT ${ident("id")} FROM ${ident("public")}.${ident("orders")} WHERE ${ident("customer")} = ${param("c1")} AND id = ANY(${param(["1", "2"])}) ${order} LIMIT ${param(10)}`;

    expect(parameterisedSql(statement)).toEqual({
      text: 'SELECT "id" FROM "public"."orders" WHERE "customer" = $1 AND id = ANY($2) ORDER BY "created_at" DESC LIMIT $3',
      values: ["c1", ["1", "2"], 10],
    });
  });

  it("escapes identifiers holding quotes and dots, each as one name", () => {
    expect(parameterisedSql(sql`SELECT * FROM ${ident("a.b")}.${ident('q"x')}`).text).toBe('SELECT * FROM "a.b"."q""x"');
    expect(parameterisedSql(sql`SELECT * FROM ${ident("Orders")}`).text).toBe('SELECT * FROM "Orders"');
  });

  it("refuses a NUL inside an identifier, which no server accepts and a protocol string would cut", () => {
    expect(() => ident("a\u0000b")).toThrow(TypeError);
  });
});

describe("inlinedSql — the literals COPY needs, inside the builder and never in a plugin", () => {
  it("inlines strings, numbers, booleans and null the way a bind parameter would read", () => {
    const statement = sql`SELECT ${param("it's")} AS s, ${param("back\\slash")} AS b, ${param(42)} AS n, ${param(-1.5)} AS f, ${param(true)} AS t, ${param(false)} AS no, ${param(null)} AS z`;

    expect(inlinedSql(statement)).toBe(
      "SELECT 'it''s' AS s,  E'back\\\\slash' AS b, '42' AS n, '-1.5' AS f, 'true' AS t, 'false' AS no, NULL AS z",
    );
  });

  it("inlines a string array as a text array, the empty one included", () => {
    expect(inlinedSql(sql`SELECT ${param(["a", "b'c"])}`)).toBe("SELECT ARRAY['a', 'b''c']::text[]");
    expect(inlinedSql(sql`SELECT ${param([])}`)).toBe("SELECT ARRAY[]::text[]");
  });

  it("refuses a NUL inside a string it would inline", () => {
    expect(() => inlinedSql(sql`SELECT ${param("a\u0000b")}`)).toThrow(TypeError);
  });
});
