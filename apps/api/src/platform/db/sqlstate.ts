/**
 * **The Postgres SQLSTATE behind an error, and nothing else about it** — for a log line or a stored
 * reason that must say *which kind* of database failure happened without quoting the failure.
 *
 * Drizzle ≥ 0.44 wraps a driver error in a `DrizzleQueryError` whose message is *"Failed query: …
 * params: …"* — the statement and its **values** — so a caller that logged `error.message` would log
 * whatever the statement carried. The code is five characters from a closed vocabulary and quotes
 * nothing. The `cause` chain is walked with a depth bound, as `connection-lifecycle.service.ts`'s
 * unique-violation predicate walks it, so a self-referential `cause` cannot spin.
 */
export function sqlStateOf(error: unknown): string | undefined {
  for (let candidate = error, depth = 0; candidate !== undefined && candidate !== null && depth < 8; depth += 1) {
    if (typeof candidate !== "object") return undefined;
    const fields = candidate as { code?: unknown; cause?: unknown };
    if (typeof fields.code === "string" && /^[0-9A-Z]{5}$/.test(fields.code)) return fields.code;
    candidate = fields.cause;
  }
  return undefined;
}

/**
 * **The error's class — `DrizzleQueryError`, say — and never its message**, which for a failed query
 * quotes the statement's values: a log line's other half, beside {@link sqlStateOf}.
 */
export function errorClassOf(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  return error.name !== "Error" ? error.name : error.constructor.name;
}
