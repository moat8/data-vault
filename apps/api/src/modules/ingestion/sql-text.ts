import pg from "pg";

/**
 * **`SqlText`: the only thing the SQL adapter accepts as a statement**.
 *
 * `SqlTransport` used to take `(text: string, params)`, which kept its promise — *concatenation is
 * not expressible* — only for as long as no statement needed an identifier. A census names tables,
 * and a table name cannot be a bind parameter, so the promise now lives here: a statement comes from
 * the `sql` tagged template, and every interpolation in it is one of three things —
 *
 * - `ident(name)` — an identifier, quoted with `pg`'s `escapeIdentifier` (a dot or a quote inside it
 *   stays part of the one name);
 * - `param(value)` — a bind parameter: `string | number | boolean | null | readonly string[]`;
 * - another `SqlText` — a fragment, such as an `ORDER BY` built from parts.
 *
 * A bare string or number is a **type error** (and a `TypeError` at runtime, for a caller that cast
 * its way past the compiler). The three kinds are classes with private state and private
 * constructors, built and read only through functions this module assigns in their static blocks, so
 * nothing outside this file can make one — not even by a structurally identical object.
 *
 * ## Two renderings, both the adapter's
 *
 * - {@link parameterisedSql} — for `query`: `$1`, `$2`, … and the values beside them.
 * - {@link inlinedSql} — for `copyOut`: `COPY` takes no bind parameters, so the values are written
 *   into the text as literals **here, inside the builder, and never in a plugin**. Every scalar is a
 *   quoted literal — `'42'`, `'true'` — which is exactly what a bind parameter is to the server: an
 *   untyped literal whose type the context decides. `pg`'s `escapeLiteral` returns `''` for anything
 *   that is not a string, so numbers and booleans are converted to text first. A string array is
 *   `ARRAY[…]::text[]`. `null` is `NULL`.
 *
 * Nothing in this file knows a catalog, a table or a column: it is protocol, not policy.
 */

/** What a bind parameter may hold. */
export type SqlParamValue = string | number | boolean | null | readonly string[];

type Token =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "ident"; readonly quoted: string }
  | { readonly kind: "param"; readonly value: SqlParamValue };

// Assigned in the static blocks below: the only way to build or read one of the three kinds.
let makeIdentifier!: (quoted: string) => SqlIdentifier;
let quotedOf!: (identifier: SqlIdentifier) => string;
let makeParam!: (value: SqlParamValue) => SqlParam;
let valueOf!: (parameter: SqlParam) => SqlParamValue;
let makeText!: (tokens: readonly Token[]) => SqlText;
let tokensOf!: (text: SqlText) => readonly Token[];

/** A quoted identifier. Built by {@link ident} only. */
export class SqlIdentifier {
  readonly #quoted: string;
  private constructor(quoted: string) {
    this.#quoted = quoted;
  }
  static {
    makeIdentifier = (quoted) => new SqlIdentifier(quoted);
    quotedOf = (identifier) => identifier.#quoted;
  }
}

/** A bind parameter. Built by {@link param} only. */
export class SqlParam {
  readonly #value: SqlParamValue;
  private constructor(value: SqlParamValue) {
    this.#value = value;
  }
  static {
    makeParam = (value) => new SqlParam(value);
    valueOf = (parameter) => parameter.#value;
  }
}

/** A statement or a fragment of one. Built by the {@link sql} tag only. */
export class SqlText {
  readonly #tokens: readonly Token[];
  private constructor(tokens: readonly Token[]) {
    this.#tokens = tokens;
  }
  static {
    makeText = (tokens) => new SqlText(tokens);
    tokensOf = (text) => text.#tokens;
  }
}

/** What may appear inside `${…}` in a {@link sql} template. */
export type SqlFragment = SqlText | SqlIdentifier | SqlParam;

const NUL = String.fromCharCode(0);

function refuseNul(value: string, what: string): void {
  // A NUL is refused by every server and would end a protocol string early, cutting the statement.
  if (value.includes(NUL)) throw new TypeError(`${what} may not contain a NUL character`);
}

/** An identifier: a schema, a relation, a column. Quoted, so a dot or a quote stays inside the one name. */
export function ident(name: string): SqlIdentifier {
  refuseNul(name, "an SQL identifier");
  return makeIdentifier(pg.escapeIdentifier(name));
}

/** A bind parameter. */
export function param(value: SqlParamValue): SqlParam {
  return makeParam(value);
}

/** The tag. Every interpolation must be an `ident`, a `param` or another `SqlText`. */
export function sql(strings: TemplateStringsArray, ...fragments: readonly SqlFragment[]): SqlText {
  const tokens: Token[] = [];
  strings.forEach((text, at) => {
    if (text !== "") tokens.push({ kind: "text", text });
    if (at >= fragments.length) return;
    const fragment: unknown = fragments[at];
    if (fragment instanceof SqlText) tokens.push(...tokensOf(fragment));
    else if (fragment instanceof SqlIdentifier) tokens.push({ kind: "ident", quoted: quotedOf(fragment) });
    else if (fragment instanceof SqlParam) tokens.push({ kind: "param", value: valueOf(fragment) });
    else throw new TypeError("an sql`…` interpolation must be ident(…), param(…) or another sql`…` — never a bare value");
  });
  return makeText(tokens);
}

/** For `query`: the text with `$n` placeholders, and the values in order. */
export function parameterisedSql(statement: SqlText): { readonly text: string; readonly values: SqlParamValue[] } {
  const values: SqlParamValue[] = [];
  const text = tokensOf(statement)
    .map((token) => {
      if (token.kind === "text") return token.text;
      if (token.kind === "ident") return token.quoted;
      values.push(token.value);
      return `$${values.length}`;
    })
    .join("");
  return { text, values };
}

function literalOf(value: string): string {
  refuseNul(value, "an inlined SQL literal");
  return pg.escapeLiteral(value);
}

function inlinedValue(value: SqlParamValue): string {
  if (value === null) return "NULL";
  if (typeof value === "string") return literalOf(value);
  if (typeof value === "number" || typeof value === "boolean") return literalOf(String(value));
  return `ARRAY[${value.map(literalOf).join(", ")}]::text[]`;
}

/** For `copyOut`: the text with every parameter written in as a literal. */
export function inlinedSql(statement: SqlText): string {
  return tokensOf(statement)
    .map((token) => (token.kind === "text" ? token.text : token.kind === "ident" ? token.quoted : inlinedValue(token.value)))
    .join("");
}
