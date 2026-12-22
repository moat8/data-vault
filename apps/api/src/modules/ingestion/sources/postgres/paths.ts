import { createHash } from "node:crypto";
import { stableIdToken } from "../../../export/path-rules.js";
import { routeHostAndDatabase } from "./route.js";

/**
 * **Where a PostgreSQL Connection's files land, and the ids that address them**.
 *
 * ```
 * postgres/shop@db.acme.com__3f9a1c2e/
 *   README.md
 *   public.orders.csv
 *   public.orders.md
 *   public.Orders~74e5f6f1.csv
 *   public.Orders~74e5f6f1.md
 * ```
 *
 * One flat folder per Connection, no schema folder, two files per relation under one stem, and the
 * README beside them. The leaf is the id token plus the extension, so it carries the stable id by
 * construction. Segments are returned unsanitised: the Exporter sanitises every one.
 */

/** The three kinds of file, one census entry each (§10.1). */
export const POSTGRES_ROWS_KIND = "postgresRows";
export const POSTGRES_SUMMARY_KIND = "postgresSummary";
export const POSTGRES_README_KIND = "postgresReadme";

export type PostgresFileKind = typeof POSTGRES_ROWS_KIND | typeof POSTGRES_SUMMARY_KIND | typeof POSTGRES_README_KIND;

/** The README's stable id. No relation id can equal it: every relation id holds a `.` (§11.7). */
export const POSTGRES_README_ID = "README";

/**
 * The corpus segment — a statement about the tree, not the source type re-exported, so a renamed
 * catalog key never renames a person's folder (`FATHOM_CORPUS_SEGMENT`'s reason).
 */
export const POSTGRES_CORPUS_SEGMENT = "postgres";

const EXTENSION: Readonly<Record<PostgresFileKind, string>> = {
  postgresRows: ".csv",
  postgresSummary: ".md",
  postgresReadme: ".md",
};

/** The name class an id keeps as it is: the same one browse's node ids use (§9.3). */
const PLAIN_NAME = /^[a-z0-9_$]+$/;
// `s`: a name may hold a newline, and `.` must still match it.
const EXOTIC_ID = /^(.+\..+)~([0-9a-f]{8})$/s;

/** A relation's two names: its schema's and its own. */
export interface RelationNames {
  readonly nspname: string;
  readonly relname: string;
}

/** A relation as the catalog names it: both names, and the server's `format('%I.%I', …)` of them. */
export interface RelationName extends RelationNames {
  /** The server's quoted name. Its spelling depends on the server's keyword list, so it is never rebuilt here. */
  readonly quoted: string;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * **A relation's stable id: its name, never its oid**.
 *
 * `<schema>.<relation>` when both names hold only `[a-z0-9_$]`, else `<schema>.<relation>~<h8>`, `<h8>`
 * being eight hex characters of SHA-256 of the server's quoted name. A plain id is lower-case with one
 * `.` and no `~`; every other id ends in `~<h8>`, so none collide on a case-insensitive disk. It
 * survives a drop-and-recreate and a dump/restore; a rename is a delete plus an add.
 */
export function relationStableId(name: RelationName): string {
  const readable = `${name.nspname}.${name.relname}`;
  if (PLAIN_NAME.test(name.nspname) && PLAIN_NAME.test(name.relname)) return readable;
  return `${readable}~${sha256Hex(name.quoted).slice(0, 8)}`;
}

/** What an id says about the relation it names — enough to find it in one catalog query (§11.2). */
export type ParsedRelationId =
  | ({ readonly kind: "plain" } & RelationNames)
  | { readonly kind: "exotic"; readonly readable: string; readonly hash: string };

/**
 * **An id, read back** — or `undefined` for anything {@link relationStableId} could not have given:
 * the README's id, a forged Prepare, a hand-edited row. The caller answers `undefined` as a relation
 * that is not there.
 *
 * A plain id splits on its one `.`. An exotic id is its readable half and its hash; the readable half
 * is never split, because a name may hold a `.` — the catalog query matches it whole.
 */
export function parseRelationId(id: string): ParsedRelationId | undefined {
  const exotic = EXOTIC_ID.exec(id);
  if (exotic !== null) return { kind: "exotic", readable: exotic[1] as string, hash: exotic[2] as string };
  const parts = id.split(".");
  if (parts.length !== 2) return undefined;
  const [nspname, relname] = parts as [string, string];
  if (!PLAIN_NAME.test(nspname) || !PLAIN_NAME.test(relname)) return undefined;
  return { kind: "plain", nspname, relname };
}

/**
 * **The Connection's folder: `<database>@<host>__<h8>`, a function of `account` alone** [§11.1].
 *
 * `<host>` is the database host when direct and the SSH host when tunnelled — behind a bastion the
 * database host is usually `localhost`, which tells a reader nothing. `<h8>` is eight hex characters
 * of SHA-256 of the whole route, which keeps apart the same host on two ports, direct and tunnelled,
 * and `Shop` beside `shop` on a case-insensitive disk. The readable half is a hint.
 */
export function postgresConnectionSegment(account: string): string {
  const { database, host } = routeHostAndDatabase(account);
  return `${database}@${host}__${sha256Hex(account).slice(0, 8)}`;
}

/** A file's leaf, unsanitised: the id token and the kind's extension. */
export function postgresLeaf(id: string, kind: PostgresFileKind): string {
  return `${stableIdToken(id)}${EXTENSION[kind]}`;
}

/** **A file's path**, directory levels then the leaf, unsanitised [§11.1]. */
export function postgresVaultPath(account: string, id: string, kind: PostgresFileKind): readonly string[] {
  return [POSTGRES_CORPUS_SEGMENT, postgresConnectionSegment(account), postgresLeaf(id, kind)];
}
