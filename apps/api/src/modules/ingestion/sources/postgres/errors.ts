import type { SourceOutcome } from "../../source-outcome.js";
import { SqlFailure, type SqlStage, isSqlSocketCode, isSqlTlsCode } from "../../sql-failure.js";
import { ResponseTooLarge } from "../../transport.js";

/**
 * **A browsed schema id under which the listing holds nothing**  — dropped, emptied,
 * its `USAGE` revoked, or never a schema id. Classified `itemGone`, which the browse route reports as
 * `unresolvable`: the id stays in the selection and the screen says it is no longer available.
 *
 * ⚠ Raised only by browse, from a listing that **succeeded** — positive evidence of absence, on a path
 * that cannot reach the census. `itemGone` is the one skip that keeps the deletion permit, so the read
 * must never raise it for a relation it merely failed to read (`google-calendar/errors.ts`'s rule).
 */
export class SchemaNotListed extends Error {
  constructor() {
    super("the listing holds no relation under this schema id");
    this.name = "SchemaNotListed";
  }
}

/**
 * **The census found nothing readable**  — zero listed relations, or
 * a selection that resolves to none. Thrown, never an empty census (a complete census of nothing
 * empties the Connection) and never `undefined` (which reads as *nothing changed* and hides a revoked
 * grant). Classified `forbidden`: the read fails and deletes nothing, the Connection stays `active`,
 * and it heals when a grant returns.
 */
export class NothingReadable extends Error {
  constructor() {
    super("the census found no relation this role can read");
    this.name = "NothingReadable";
  }
}

/**
 * **An id the listing does not hold**  — the relation was dropped or renamed since
 * the census, or its grant was revoked, or the id is not one a relation could have. Raised by
 * `fetchObject` from a catalog query that **succeeded**: positive evidence of absence, so `itemGone`,
 * which Prepare answers and a body pass skips without costing the census.
 */
export class RelationNotListed extends Error {
  constructor() {
    super("the listing holds no relation under this id");
    this.name = "RelationNotListed";
  }
}

/**
 * **A read with no route to name its folder**. The
 * folder segment is a function of the account, so a read without one fails loudly rather than
 * inventing a segment that would move every file once the account is known.
 */
export class AccountNotKnown extends Error {
  constructor() {
    super("the Connection's route is not known yet; its folder cannot be named");
    this.name = "AccountNotKnown";
  }
}

/**
 * **The server refusing load** — out of connections, disk or memory: class `53` but our own sort's
 * `53400` [§12.1, §12.2]. `throttled` at every stage, and read-wide even when wrapped: their server is
 * short of something, and the next relation's statement would only meet it again. The census throws
 * one out of a version statement for the same reason (§10.3).
 */
export const LOAD_REFUSALS: ReadonlySet<string> = new Set(["53100", "53200", "53300"]);

/**
 * The server going away under a session — shutting down, crashing, starting, a standby's replay, our
 * idle-in-transaction timeout — known by SQLSTATE.
 */
const SERVER_GONE: ReadonlySet<string> = new Set(["57P01", "57P02", "57P03", "57P04", "57P05", "25P03"]);

/** The adapter's own codes for a connection that ended — known from its state, never from a text (§2.5). */
const ADAPTER_LOSSES: ReadonlySet<string> = new Set(["connection_lost", "connect_timeout", "statement_timeout"]);

/** *Can't get in* at startup: the login, `pg_hba`, the database, its `CONNECT`, a pooler's refusal (§12.1). */
const LOGIN_REFUSALS: ReadonlySet<string> = new Set(["28000", "3D000", "42501", "55000", "08P01"]);

/** The bastion refusing us for something the person fixes on their side or in our form (§6.6). */
const SSH_REFUSALS: ReadonlySet<string> = new Set(["host_key_changed", "host_key_unconfirmed", "auth_refused", "forward_denied"]);

/** The bastion, or the database behind it, not reachable right now (§6.6). */
const SSH_UNREACHABLE: ReadonlySet<string> = new Set(["unreachable", "timeout", "target_unreachable"]);

/** What a rule can answer. `unretrievable` needs an object and a code, and no `SqlFailure` is one. */
type SqlOutcomeKind = Exclude<SourceOutcome["kind"], "unretrievable">;

/** One row of a decision table: when it holds, and the outcome. The spec's row is the comment above it. */
interface Rule {
  readonly when: (failure: SqlFailure) => boolean;
  readonly kind: SqlOutcomeKind;
}

const always = (): boolean => true;
const sqlstateIn = (set: ReadonlySet<string>) => (failure: SqlFailure) => failure.sqlstate !== undefined && set.has(failure.sqlstate);
const sqlstateIs = (sqlstate: string) => (failure: SqlFailure) => failure.sqlstate === sqlstate;
const codeIn = (set: ReadonlySet<string>) => (failure: SqlFailure) => failure.code !== undefined && set.has(failure.code);
const codeIs = (code: string) => (failure: SqlFailure) => failure.code === code;
const socketErrno = (failure: SqlFailure): boolean => failure.code !== undefined && isSqlSocketCode(failure.code);

/**
 * **A startup that ended with no SQLSTATE: a reset, a pooler dropping us** [§12.1, §17 C46]. Every
 * failure the opener builds is `connectionLost` — the socket is closed behind it — so the flag decides
 * only when the server said nothing specific. A startup ErrorResponse the table does not name is
 * something we do not understand, and stays loud (`fatal`) rather than laddering quietly.
 */
const lostWithoutASqlstate = (failure: SqlFailure): boolean =>
  failure.sqlstate === undefined && (socketErrno(failure) || failure.connectionLost);

/**
 * **Rows that hold at any stage** [§12.1], asked first. A SQLSTATE is the first specific fact the
 * client saw (§2.5), so the SQLSTATE rows come before the adapter's codes.
 */
const ANY_STAGE: readonly Rule[] = [
  // 53300, 53100, 53200 → throttled, default pause.
  { when: sqlstateIn(LOAD_REFUSALS), kind: "throttled" },
  // 57P01, 57P02, 57P03, 57P04, 57P05, 25P03 → retry.
  { when: sqlstateIn(SERVER_GONE), kind: "retry" },
  // connection_lost, connect_timeout, statement_timeout at any stage → retry (§17 C46).
  { when: codeIn(ADAPTER_LOSSES), kind: "retry" },
];

/**
 * **§12.2 — per relation: every statement failure is that relation's, never the read's.** `fetchObject`
 * wraps every `statement`- and `stream`-stage failure (§17 C33), and a wrapped `fatal` would end the
 * read — so the last row answers everything, and no statement-stage failure is ever `fatal`. The census's
 * one unwrapped statement (a catalog page) maps by the same table and fails the read on the ladder.
 */
const PER_RELATION: readonly Rule[] = [
  // connectionLost set, whatever the SQLSTATE → retry: skipped; the next relation reopens, and if the
  // server is really down that connect fails read-wide.
  { when: (failure) => failure.connectionLost, kind: "retry" },
  // 42P01 → itemGone: dropped since the census; the permissive skip, and Prepare answers it too.
  { when: sqlstateIs("42P01"), kind: "itemGone" },
  // 42501 → itemGone: the grant was revoked since the listing — access to the relation is lost, and
  // we do not keep what the role can no longer read.
  { when: sqlstateIs("42501"), kind: "itemGone" },
  // 57014, 55P03 (our statement or lock timeout); 40001, 40P01 (a hot-standby conflict or a deadlock);
  // 42703 (a column dropped between listing and read); 53400 (our sort over their `temp_file_limit`);
  // 22021, 42704, class 22, XX, 58, anything else → retry: skipped, and the next pass asks again (§12.3).
  { when: always, kind: "retry" },
];

/**
 * **§12.1 — read-wide: *can't get in* ends the Connection, *can't reach it* keeps trying** (⚑ owner),
 * one table per opener stage, asked after {@link ANY_STAGE}; `statement` and `stream` are §12.2's. A
 * failure the person must fix is `needsReconnect`; one that can heal by itself is `retry` or
 * `throttled`, and the Connection stays `active`. What no row answers — anything else at
 * `resolve`…`auth` — is `fatal`: loud, and the Connection still stays `active`.
 */
const BY_STAGE: Readonly<Record<SqlStage, readonly Rule[]>> = {
  // resolve, any code → retry: DNS heals, or the host is gone — the owner's rule keeps trying either
  // way. A resolver code outside the closed set is dropped to nothing, and it is still the resolver.
  resolve: [{ when: always, kind: "retry" }],
  // guard → needsReconnect: the host now resolves somewhere we will not dial; the probe says the same.
  guard: [{ when: always, kind: "needsReconnect" }],
  // connect, any code → retry.
  connect: [{ when: always, kind: "retry" }],
  ssh: [
    // host_key_changed, host_key_unconfirmed, auth_refused, forward_denied → needsReconnect.
    { when: codeIn(SSH_REFUSALS), kind: "needsReconnect" },
    // unreachable, timeout, target_unreachable → retry.
    { when: codeIn(SSH_UNREACHABLE), kind: "retry" },
    // penalised → throttled, default pause: OpenSSH ≥ 9.8's per-source penalty after failed logins.
    { when: codeIs("penalised"), kind: "throttled" },
    // connectionLost set, or a socket errno → retry (§17 C46).
    { when: lostWithoutASqlstate, kind: "retry" },
  ],
  tls: [
    // A certificate code or tls_unavailable → needsReconnect. `tls_unavailable` is one of the adapter's
    // codes, but a tls-stage one: it ends the Connection as a certificate code does (§17 C7).
    { when: (failure) => failure.code !== undefined && (failure.code === "tls_unavailable" || isSqlTlsCode(failure.code)), kind: "needsReconnect" },
    // A socket errno → retry: a network failure during the handshake (§17 C7). `connection_lost`, the
    // row's other half, is ANY_STAGE's.
    { when: socketErrno, kind: "retry" },
  ],
  auth: [
    // 28P01 → credentialStale: `directConn` is not renewable, so the runtime moves the Connection to
    // `needs_reconnect` (§8.5).
    { when: sqlstateIs("28P01"), kind: "credentialStale" },
    // 28000, 3D000, 42501, 55000, 08P01 → needsReconnect.
    { when: sqlstateIn(LOGIN_REFUSALS), kind: "needsReconnect" },
    // connectionLost set, or a socket errno → retry (§17 C46).
    { when: lostWithoutASqlstate, kind: "retry" },
  ],
  statement: PER_RELATION,
  stream: PER_RELATION,
};

function sqlFailureKind(failure: SqlFailure): SqlOutcomeKind {
  const rule = [...ANY_STAGE, ...BY_STAGE[failure.stage]].find((candidate) => candidate.when(failure));
  return rule?.kind ?? "fatal";
}

/**
 * **The classifier**  — the plugin recognises, the runtime reacts.
 * The connect probe does not come through here: the connections module maps a probe's failure to a
 * refusal itself.
 *
 * - The Source's own errors: `ResponseTooLarge` → `unretrievable` (the arm every Source owes, and the
 *   registry checks it for `directConn` too, §17 C4); an id the listing lost → `itemGone`; the census's
 *   `NothingReadable` → `forbidden` (§17 C47); a read with no route → `fatal`.
 * - A `SqlFailure` → the two decision tables above, by its stage.
 * - Anything else → `fatal`, the honest answer for what it does not know.
 *
 * **The `reason` is `pg:<stage>:<sqlstate | code>`** — never driver text, host, user or
 * address, which a `SqlFailure` has no field for. It is what the `needs_reconnect` log line and the
 * per-skip warn print; the database keeps only the kind word.
 */
export function classifyPostgresError(error: unknown): SourceOutcome {
  if (error instanceof ResponseTooLarge) return { kind: "unretrievable", reason: "pg:statement:too_large", code: "too_large" };
  if (error instanceof SchemaNotListed) return { kind: "itemGone", reason: "pg:browse:schema_not_listed" };
  if (error instanceof RelationNotListed) return { kind: "itemGone", reason: "pg:fetch:relation_not_listed" };
  if (error instanceof NothingReadable) return { kind: "forbidden", reason: "pg:census:nothing_readable" };
  if (error instanceof AccountNotKnown) return { kind: "fatal", reason: "pg:read:account_not_known" };
  if (error instanceof SqlFailure) {
    return { kind: sqlFailureKind(error), reason: `pg:${error.stage}:${error.sqlstate ?? error.code ?? "failed"}` };
  }
  return { kind: "fatal", reason: error instanceof Error ? `pg:unclassified:${error.name}` : "pg:unclassified" };
}
